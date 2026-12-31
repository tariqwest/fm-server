// ============================================================================
// escalation.ts — Opt-in routing between `system` and `pcc`.
//
// Reached only through the `auto` pseudo-model or `x_route: "auto"`. Explicit
// requests never enter this module, so they can never spend PCC quota.
//
//   system → pcc → system (as-is when it fits, else map-reduce)
// ============================================================================

import type { ModelID } from "../backend/ModelBackend.js";
import type { BoundaryEnclosure } from "../context/enclosure.js";
import {
  HopBudgetError,
  type HopInferenceResult,
  HopLimitError,
  type HopUsage,
  UnusableReplyError,
  addUsage,
  partitionToolCalls,
  resolveVirtualizeHops,
  sanitizeClientContent,
  unusableReplyReason,
} from "../context/hop-loop.js";
import {
  MapReduceLimitError,
  collectMapSources,
  latestUserText,
  runMapReduce,
} from "../context/map-reduce.js";
import type { ContextStore } from "../context/store.js";
import { AfmError } from "../errors/AfmError.js";
import type { OpenAIMessage, OpenAITool } from "../openai/index.js";
import type { PccStatusProbe } from "../quota/QuotaService.js";
import { type ParsedToolCall, ToolCallHandler } from "../tools/ToolCallHandler.js";

export const PCC_DEFAULT_COOLDOWN_MS = 15 * 60_000;

/** Tracks whether `pcc` may be tried, including the cooldown after a 429. */
export class PccGate {
  private blockedUntil = 0;
  private blockedBy: AfmError = { kind: "pccQuotaExceeded" };

  constructor(
    private readonly probe: PccStatusProbe,
    private readonly now: () => number = Date.now,
  ) {}

  /** Returns why `pcc` cannot run, or null when it can. */
  async check(signal?: AbortSignal): Promise<AfmError | null> {
    if (this.now() < this.blockedUntil) return this.blockedBy;
    const status = await this.probe(signal);
    if (status.limitReached) {
      const resetsAt = this.futureReset(status.resetsAt);
      if (resetsAt) this.block({ kind: "pccQuotaExceeded" }, resetsAt);
      return { kind: "pccQuotaExceeded" };
    }
    if (!status.available) {
      return { kind: "pccUnavailable", reason: status.reason ?? "reported unavailable" };
    }
    return null;
  }

  async recordFailure(error: AfmError, signal?: AbortSignal): Promise<void> {
    if (error.kind !== "pccQuotaExceeded" && error.kind !== "rateLimited") return;
    this.block(error, this.now() + PCC_DEFAULT_COOLDOWN_MS);
    const status = await this.probe(signal);
    // Health reports `resets_at` even while quota remains, so a transient rate
    // limit must not be stretched to the daily reset.
    if (error.kind !== "pccQuotaExceeded" && !status.limitReached) return;
    const resetsAt = this.futureReset(status.resetsAt);
    if (resetsAt) this.block({ kind: "pccQuotaExceeded" }, resetsAt);
  }

  private block(error: AfmError, until: number): void {
    this.blockedBy = error;
    this.blockedUntil = until;
  }

  private futureReset(resetsAt: string | undefined): number | undefined {
    const parsed = resetsAt ? Date.parse(resetsAt) : Number.NaN;
    return parsed > this.now() ? parsed : undefined;
  }
}

const MULTI_FILE_THRESHOLD = 3;
const FILE_PATH =
  /(?:[\w.@~-]*\/)*[\w.-]+\.(?:tsx?|jsx?|mjs|cjs|py|rs|go|java|kt|swift|c|h|cc|cpp|hpp|mm?|rb|php|cs|scala|sh|sql|json|ya?ml|toml|xml|html|s?css|md|txt|vue|svelte)\b/gi;
const LIBRARY_NAME = /^(?:node|next|nuxt|vue|react|express|three|d3|ember|backbone)\.js$/i;

/** A turn whose latest user message names several distinct files. */
export function isMultiFileTurn(messages: OpenAIMessage[]): boolean {
  const text = latestUserText(messages).replace(/\b\w+:\/\/\S+/g, " ");
  const files = new Set((text.match(FILE_PATH) ?? []).filter((path) => !LIBRARY_NAME.test(path)));
  return files.size >= MULTI_FILE_THRESHOLD;
}

/** Explains why a reply is a broken tool call, or null when it is usable. */
export function invalidToolCallReason(
  rawContent: string,
  calls: ParsedToolCall[] | null,
  tools: OpenAITool[],
): string | null {
  if (!calls || calls.length === 0) {
    const attempted =
      /\{\s*"tool_calls"\s*:/.test(rawContent) && !ToolCallHandler.detectToolCall(rawContent);
    return attempted ? "the tool_calls JSON could not be parsed" : null;
  }
  for (const call of calls) {
    const tool = tools.find((candidate) => candidate.function.name === call.name);
    if (!tool) return `'${call.name}' is not an available function`;
    let args: unknown;
    try {
      args = JSON.parse(call.argumentsString);
    } catch {
      return `the arguments for '${call.name}' are not valid JSON`;
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      return `the arguments for '${call.name}' must be a JSON object`;
    }
    const problem = schemaProblem(args as Record<string, unknown>, tool.function.parameters);
    if (problem) return `the arguments for '${call.name}' ${problem}`;
  }
  return null;
}

/** Checks required keys and top-level primitive types only. */
function schemaProblem(args: Record<string, unknown>, parameters: unknown): string | null {
  if (!parameters || typeof parameters !== "object") return null;
  const schema = parameters as { required?: unknown; properties?: unknown };
  const required = Array.isArray(schema.required) ? schema.required : [];
  const missing = required.find((key) => typeof key === "string" && !(key in args));
  if (missing) return `are missing '${missing}'`;
  const properties = (schema.properties ?? {}) as Record<string, { type?: unknown } | undefined>;
  for (const [key, value] of Object.entries(args)) {
    const expected = properties[key]?.type;
    if (typeof expected === "string" && !matchesType(value, expected)) {
      return `need '${key}' to be of type ${expected}`;
    }
  }
  return null;
}

function matchesType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return typeof value === "number";
    case "integer":
      return Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    default:
      return true;
  }
}

export interface RouteTier {
  contextWindow: number;
  outputReserve: number;
}

export interface AutoRouteOptions {
  /** Model tried first; `pcc` when the client named it with `x_route: "auto"`. */
  startModel: ModelID;
  /** Prepared virtualize messages; map-reduce expands their artifacts. */
  messages: OpenAIMessage[];
  /** Latest user message as the client sent it. */
  question: string;
  instructions: string | undefined;
  prompt: string;
  /** `instructions` without the retrieval tools, for answering after repeated hops. */
  finalInstructions: string | undefined;
  /** Instructions without history or internal tools, for the map-reduce answer. */
  answerInstructions: string | undefined;
  /** Client-visible tools with their original schemas. */
  tools: OpenAITool[];
  multiFile: boolean;
  tiers: Record<ModelID, RouteTier>;
  gate: PccGate;
  enclosure: BoundaryEnclosure;
  maxInternalHops: number;
  store: Pick<ContextStore, "get">;
  sessionId: string;
  countTokens: (text: string, instructions?: string) => Promise<number>;
  /** `maxTokens` is the tier's output reserve, used when the request set no limit. */
  infer: (
    model: ModelID,
    prompt: string,
    instructions?: string,
    maxTokens?: number,
  ) => Promise<HopInferenceResult>;
  /** Like `infer` on `system`, without the client's output cap. */
  inferNotes: (prompt: string, instructions?: string) => Promise<HopInferenceResult>;
  signal?: AbortSignal;
  onProgress?: (event: string) => Promise<void> | void;
  debug?: (message: string) => void;
}

export interface AutoRouteResult {
  /** Model that produced the answer. */
  model: ModelID;
  content: string;
  finishReason: string;
  /** Usage of the tier that answered; abandoned attempts are excluded. */
  usage: HopUsage;
  clientCalls: ParsedToolCall[] | null;
}

type SystemOutcome =
  | { kind: "answered"; result: AutoRouteResult }
  | { kind: "invalidTools"; result: AutoRouteResult }
  | { kind: "exhausted" };

/** Artifact ids that hidden hops looked at, kept for map-reduce. */
type Retrieved = Set<string>;

export async function runAutoRoute(options: AutoRouteOptions): Promise<AutoRouteResult> {
  const debug = options.debug ?? (() => {});
  const tokens = await options.countTokens(options.prompt, options.instructions);
  const fits = (model: ModelID) =>
    tokens + options.tiers[model].outputReserve <= options.tiers[model].contextWindow;

  const retrieved: Retrieved = new Set();
  let system: SystemOutcome | undefined;
  if (options.startModel === "system" && !options.multiFile && fits("system")) {
    system = await trySystem(options, retrieved);
    if (system.kind === "answered") return system.result;
  }

  let retrievalFailed = false;
  let blocked: unknown = fits("pcc")
    ? await options.gate.check(options.signal)
    : { kind: "contextOverflow" };
  if (!blocked) {
    debug(`auto route: pcc (${tokens} tokens, system=${system?.kind ?? "skipped"})`);
    await options.onProgress?.("route=pcc");
    try {
      const { rawContent: _raw, ...result } = await attempt(
        options,
        "pcc",
        options.prompt,
        retrieved,
      );
      return result;
    } catch (err) {
      if (options.signal?.aborted) throw err;
      const error: AfmError =
        err instanceof HopBudgetError
          ? { kind: "contextOverflow" }
          : AfmError.reclassifyForBackend(AfmError.classify(err), "fmServe");
      if (!(err instanceof HopLimitError) && !PCC_FALLBACK_KINDS.has(error.kind)) throw err;
      retrievalFailed = err instanceof HopLimitError || err instanceof HopBudgetError;
      await options.gate.recordFailure(error, options.signal);
      blocked = err instanceof HopLimitError ? err : error;
    }
  }

  // PCC could not improve on a malformed tool call, so return it as explicit
  // `system` would.
  if (system?.kind === "invalidTools") return system.result;
  // `system` has less room for the same retrieval, so it would answer without it.
  if (!system && !retrievalFailed && fits("system")) {
    await options.onProgress?.("route=system");
    system = await trySystem(options, retrieved);
    if (system.kind !== "exhausted") return system.result;
  }

  debug(`auto route: system map-reduce (${tokens} tokens)`);
  await options.onProgress?.("route=system-map-reduce");
  try {
    const reduced = await runMapReduce({
      sources: collectMapSources(options.messages, options.store, options.sessionId, retrieved),
      question: options.question,
      questionIsLatest: options.messages.at(-1)?.role === "user",
      instructions: options.answerInstructions,
      ...options.tiers.system,
      countTokens: options.countTokens,
      infer: (prompt, instructions) =>
        options.infer("system", prompt, instructions, options.tiers.system.outputReserve),
      inferNotes: options.inferNotes,
      onChunk: (chunk, total) => options.onProgress?.(`map=${chunk}/${total}`),
    });
    const calls = ToolCallHandler.detectToolCall(reduced.content);
    const { external } = partitionToolCalls(calls);
    // Nothing is left to try, so report the reply instead of an empty success.
    const unusable = calls ? external.length === 0 : unusableReplyReason(reduced.content);
    if (unusable) throw new UnusableReplyError("the model did not answer from the reduced context");
    return {
      model: "system",
      content: sanitizeClientContent(reduced.content),
      finishReason: reduced.finishReason,
      usage: reduced.usage,
      clientCalls: external.length > 0 ? external : null,
    };
  } catch (err) {
    if (!(err instanceof MapReduceLimitError)) throw err;
    debug(`auto route: map-reduce cannot fit: ${err.message}`);
    throw blocked;
  }
}

/** PCC failures that `system` can absorb. Content-policy errors are not among them. */
const PCC_FALLBACK_KINDS = new Set<AfmError["kind"]>([
  "pccQuotaExceeded",
  "pccUnavailable",
  "pccNetworkFailure",
  "rateLimited",
  "concurrentRequest",
  "assetsUnavailable",
  "contextOverflow",
  "decodingFailure",
]);

/** Runs `system`, retrying one malformed tool call before giving up. */
async function trySystem(options: AutoRouteOptions, retrieved: Retrieved): Promise<SystemOutcome> {
  let prompt = options.prompt;
  let invalid: AutoRouteResult | undefined;
  for (let tries = 0; tries < 2; tries += 1) {
    try {
      const { rawContent, ...reply } = await attempt(options, "system", prompt, retrieved);
      const result = invalid ? { ...reply, usage: addUsage(invalid.usage, reply.usage) } : reply;
      const reason = invalidToolCallReason(rawContent, reply.clientCalls, options.tools);
      // The client's cap cut this reply off, and any other model gets the same cap.
      if (!reason || reply.finishReason === "length") return { kind: "answered", result };
      options.debug?.(`auto route: system tool call rejected: ${reason}`);
      invalid = result;
      prompt = `${options.prompt}\n\nYour previous reply was not a valid tool call: ${reason}. Reply again, using the exact tool calling format if you call a function.`;
    } catch (err) {
      if (options.signal?.aborted) throw err;
      const exhausted =
        err instanceof HopLimitError ||
        err instanceof HopBudgetError ||
        ["contextOverflow", "decodingFailure"].includes(AfmError.classify(err).kind);
      if (!exhausted) throw err;
      options.debug?.("auto route: system exhausted its hops or window, or gave no usable reply");
      break;
    }
  }
  return invalid ? { kind: "invalidTools", result: invalid } : { kind: "exhausted" };
}

async function attempt(
  options: AutoRouteOptions,
  model: ModelID,
  prompt: string,
  retrieved: Retrieved,
): Promise<AutoRouteResult & { rawContent: string }> {
  const tier = options.tiers[model];
  const inputBudget = tier.contextWindow - tier.outputReserve;
  const countTokens = (next: string) => options.countTokens(next, options.instructions);
  const infer = (next: string) =>
    options.infer(model, next, options.instructions, tier.outputReserve);
  if ((await countTokens(prompt)) > inputBudget) {
    throw { kind: "contextOverflow" } satisfies AfmError;
  }
  const hopped = await resolveVirtualizeHops({
    initial: await infer(prompt),
    prompt,
    maxInternalHops: options.maxInternalHops,
    enclosure: {
      retrieve: (name, args, limits) => {
        const result = options.enclosure.retrieve(name, args, limits);
        for (const id of result.ids) retrieved.add(id);
        return result;
      },
    },
    infer,
    inputBudget,
    countTokens,
    final: {
      infer: (next) => options.infer(model, next, options.finalInstructions, tier.outputReserve),
      countTokens: (next) => options.countTokens(next, options.finalInstructions),
    },
    // A partial page leaves it to the model to fetch the rest before answering.
    // Another tier or map-reduce can read all of it.
    oversized: "throw",
    onHop: (hop) => options.onProgress?.(`hop=${hop}`),
  });
  return {
    model,
    content: hopped.content,
    rawContent: hopped.rawContent,
    finishReason: hopped.finishReason,
    usage: hopped.usage,
    clientCalls: hopped.clientCalls,
  };
}
