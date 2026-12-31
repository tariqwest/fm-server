// ============================================================================
// hop-loop.ts — Server-private CCR retrieval hops for the virtualize route.
//
// Internal tools (`ccr_inspect`, `memory_search`) are injected into the model
// prompt only. When the model calls them, the server executes the calls,
// appends the results, and asks the model again. Client responses never
// include those tool names.
// ============================================================================

import type { ParsedToolCall } from "../tools/ToolCallHandler.js";
import { ToolCallHandler } from "../tools/ToolCallHandler.js";
import type { BoundaryEnclosure, Retrieval } from "./enclosure.js";
import { INTERNAL_TOOLS, isInternalToolName } from "./enclosure.js";

export interface HopUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface HopInferenceResult {
  content: string;
  finishReason: string;
  usage: HopUsage;
}

type Retriever = Pick<BoundaryEnclosure, "retrieve">;

interface ExecutedInternalCall {
  name: string;
  result: Retrieval;
}

export class HopLimitError extends Error {
  readonly hops: number;

  constructor(hops: number) {
    super(`Internal retrieval exceeded the hop limit (${hops}).`);
    this.name = "HopLimitError";
    this.hops = hops;
  }
}

/** The model asked for the same stored text again after being told to answer. */
export class RepeatedRetrievalError extends HopLimitError {
  constructor(hops: number) {
    super(hops);
    this.message = "The model kept repeating an internal retrieval instead of answering.";
    this.name = "RepeatedRetrievalError";
  }
}

export class HopBudgetError extends Error {
  readonly tokens: number;
  readonly budget: number;

  constructor(tokens: number, budget: number) {
    super(`Hop follow-up exceeds the virtualized input budget (${tokens} tokens).`);
    this.name = "HopBudgetError";
    this.tokens = tokens;
    this.budget = budget;
  }
}

/** The model produced no answer and no call that could be run. */
export class UnusableReplyError extends Error {
  /** Lets `AfmError.classify` report it like any other undecodable output. */
  readonly kind = "decodingFailure";

  constructor(reason: string) {
    super(reason);
    this.name = "UnusableReplyError";
  }
}

const INTERNAL_CALL_SYNTAX = new RegExp(
  `(?:${INTERNAL_TOOLS.join("|")})(?:"\\s*,\\s*"arguments"|"?\\s*\\(\\s*(?:[{"]|\\w+\\s*[=:])|\\s*\\{)`,
);

/** Explains why a reply that parsed as no call is not an answer either. */
export function unusableReplyReason(content: string): string | null {
  if (/\{\s*"tool_calls"\s*:/.test(content)) {
    // A broken call that names only client tools is left to the caller.
    const names = [...content.matchAll(/"name"\s*:\s*"([^"]+)"/g)].map((match) => match[1] ?? "");
    if (names.length === 0 || names.some(isInternalToolName)) {
      return "the function call was incomplete or malformed";
    }
  }
  if (INTERNAL_CALL_SYNTAX.test(content)) return "the function call was incomplete or malformed";
  return sanitizeClientContent(content).trim() ? null : "the reply was empty";
}

/** Room for one hidden retrieval call, whose JSON carries a 64-character artifact id. */
const HIDDEN_CALL_TOKENS = 256;

/**
 * Run one hop under the client's output cap. The cap is for text the client
 * sees, so a hidden call that it cut off is asked for again with enough room.
 */
export async function inferWithinCap<T extends HopInferenceResult>(
  run: (maxTokens: number | undefined) => Promise<T>,
  maxTokens: number | undefined,
): Promise<T> {
  const reply = await run(maxTokens);
  const cutCall =
    maxTokens != null &&
    maxTokens < HIDDEN_CALL_TOKENS &&
    reply.finishReason === "length" &&
    !hiddenCalls(reply.content) &&
    reply.content.trim() !== "" &&
    unusableReplyReason(reply.content) !== null;
  if (!cutCall) return reply;
  const retry = await run(HIDDEN_CALL_TOKENS);
  // Anything but a hidden call would reach the client, so it may not exceed the cap.
  const kept = hiddenCalls(retry.content) ? retry : reply;
  return { ...kept, usage: addUsage(reply.usage, retry.usage) };
}

/** A hidden call that is incomplete, so it can be neither run nor shown to the client. */
export function isCutHiddenCall(content: string): boolean {
  return (
    containsInternalToolLeak(content) &&
    !hiddenCalls(content) &&
    unusableReplyReason(content) !== null
  );
}

function hiddenCalls(content: string): boolean {
  const calls =
    ToolCallHandler.detectToolCall(content) ??
    ToolCallHandler.recoverToolCalls(content, INTERNAL_TOOLS);
  return calls?.every((call) => isInternalToolName(call.name)) ?? false;
}

export function partitionToolCalls(calls: ParsedToolCall[] | null): {
  internal: ParsedToolCall[];
  external: ParsedToolCall[];
} {
  const internal: ParsedToolCall[] = [];
  const external: ParsedToolCall[] = [];
  for (const call of calls ?? []) {
    if (isInternalToolName(call.name)) internal.push(call);
    else external.push(call);
  }
  return { internal, external };
}

const FOLLOWUP_CLOSING =
  "Answer the user's question using the conversation and these results. A result from an earlier turn may be out of date; where it disagrees with the conversation, the conversation is right. If spilled context is still required, call ccr_inspect or memory_search again. Do not mention internal retrieval tools in the final answer.";
const FINAL_CLOSING =
  "Everything these calls can return is already above. Answer the user's question now, using the conversation and the results. A result from an earlier turn may be out of date; where it disagrees with the conversation, the conversation is right. Do not call ccr_inspect or memory_search, and do not mention them in the answer.";

function buildHopFollowupPrompt(
  userPrompt: string,
  results: string[],
  closing = FOLLOWUP_CLOSING,
): string {
  return [
    `The user asked: ${userPrompt}`,
    "",
    "Internal retrieval results:",
    ...results,
    "",
    closing,
  ].join("\n");
}

export function addUsage(left: HopUsage, right: HopUsage): HopUsage {
  return {
    promptTokens: left.promptTokens + right.promptTokens,
    completionTokens: left.completionTokens + right.completionTokens,
    totalTokens: left.totalTokens + right.totalTokens,
  };
}

export function containsInternalToolLeak(text: string): boolean {
  return text.includes("ccr_inspect") || text.includes("memory_search");
}

export function sanitizeClientContent(text: string): string {
  if (!containsInternalToolLeak(text)) return text;
  const stripped = ToolCallHandler.stripToolCallJSON(text);
  if (!containsInternalToolLeak(stripped)) return stripped;
  return stripped
    .replaceAll("ccr_inspect", "internal_retrieval")
    .replaceAll("memory_search", "internal_retrieval");
}

/** Below this, a retrieval result is too short to be worth a hop. */
const MIN_RESULT_CHARS = 200;
/** Each token count starts an `fm` process, so the search stops at this precision. */
const RESULT_CHARS_STEP = 200;

const renderNewest = ({ name, result }: ExecutedInternalCall) =>
  `${name}: ${result.text}${result.notice ? `\n${result.notice}` : ""}`;
// An older notice would point at a page that was already fetched.
const renderOlder = ({ name, result }: ExecutedInternalCall) =>
  `${name}: ${result.text}${result.notice ? `\n[Partial: ${result.source}]` : ""}`;
const renderStub = ({ name, result }: ExecutedInternalCall) =>
  `${name}: [Removed to make room: ${result.source}. Call again to re-read it.]`;
const renderRepeat = ({ name, result }: ExecutedInternalCall) =>
  `${name}: [Repeated call. Its result (${result.source}) is already above.]`;

/** How one retrieval appears in the latest follow-up. */
interface ShownResult {
  call: ExecutedInternalCall;
  /** Differs from `call` when the text was shortened to fit. */
  rendered: ExecutedInternalCall;
  stub: boolean;
}

/** Compares what came back, so cosmetic argument changes still count as a repeat. */
function sameResult(left: ExecutedInternalCall, right: ExecutedInternalCall): boolean {
  const [a, b] = [left.result, right.result];
  if (left.name !== right.name || a.text !== b.text) return false;
  return a.source === b.source || (a.ids.length > 0 && a.ids.join() === b.ids.join());
}

/**
 * Fit retrieval results into the input budget, newest first: older results
 * become stubs, oldest first, and only then is the newest one shortened. A
 * shortened result is rendered again, so its notice continues at the real cut.
 */
async function fitHopFollowupPrompt(options: {
  userPrompt: string;
  older: ExecutedInternalCall[];
  newest: ExecutedInternalCall[];
  /** Entries of `older` that were asked for again. */
  repeated: ExecutedInternalCall[];
  shorten: (maxChars: number) => ExecutedInternalCall[];
  inputBudget?: number;
  countTokens?: (prompt: string) => Promise<number>;
  oversized?: "trim" | "throw";
}): Promise<{ prompt: string; shown: ShownResult[] }> {
  const { userPrompt, older, newest, repeated, shorten, countTokens } = options;
  const build = (stubs: number, rendered: ExecutedInternalCall[]) => ({
    prompt: buildHopFollowupPrompt(userPrompt, [
      ...older.slice(0, stubs).map(renderStub),
      ...older.slice(stubs).map(renderOlder),
      ...rendered.map(renderNewest),
      // Only while the result is really there; a stub says how to get it back.
      ...older
        .slice(stubs)
        .filter((call) => repeated.includes(call))
        .map(renderRepeat),
    ]),
    shown: [
      ...older.map((call, index) => ({ call, rendered: call, stub: index < stubs })),
      ...newest.map((call, index) => ({ call, rendered: rendered[index] ?? call, stub: false })),
    ],
  });
  const full = build(0, newest);
  if (options.inputBudget == null || !countTokens) return full;
  const budget = options.inputBudget;
  const fullTokens = await countTokens(full.prompt);
  if (fullTokens <= budget) return full;
  if (options.oversized === "throw") throw new HopBudgetError(fullTokens, budget);

  for (let stubs = 1; stubs <= older.length; stubs += 1) {
    const candidate = build(stubs, newest);
    if ((await countTokens(candidate.prompt)) <= budget) return candidate;
  }

  const shortened = (maxChars: number) => build(older.length, shorten(maxChars));
  let best = shortened(MIN_RESULT_CHARS);
  const minimumTokens = await countTokens(best.prompt);
  if (minimumTokens > budget) throw new HopBudgetError(minimumTokens, budget);
  let low = MIN_RESULT_CHARS;
  let high = Math.max(...newest.map(({ result }) => result.text.length));
  while (high - low > RESULT_CHARS_STEP) {
    const middle = Math.floor((low + high) / 2);
    const candidate = shortened(middle);
    if ((await countTokens(candidate.prompt)) <= budget) {
      best = candidate;
      low = middle;
    } else {
      high = middle;
    }
  }
  return best;
}

export async function resolveVirtualizeHops(options: {
  initial: HopInferenceResult;
  prompt: string;
  maxInternalHops: number;
  enclosure: Retriever;
  infer: (prompt: string) => Promise<HopInferenceResult>;
  onHop?: (hop: number) => Promise<void> | void;
  inputBudget?: number;
  countTokens?: (prompt: string) => Promise<number>;
  /**
   * Used once the model only repeats itself: the same conversation without the
   * retrieval tools, so that answering is the only thing left to do.
   */
  final?: {
    infer: (prompt: string) => Promise<HopInferenceResult>;
    countTokens?: (prompt: string) => Promise<number>;
  };
  /** `throw` lets a caller with another route avoid answering from partial results. */
  oversized?: "trim" | "throw";
}): Promise<{
  content: string;
  /** Last model reply before sanitizing; server-side checks only. */
  rawContent: string;
  finishReason: string;
  usage: HopUsage;
  clientCalls: ParsedToolCall[] | null;
  hops: number;
}> {
  let content = options.initial.content;
  let finishReason = options.initial.finishReason;
  let usage = options.initial.usage;
  let hops = 0;
  let executed: ExecutedInternalCall[] = [];
  let shown: ShownResult[] = [];
  let prompt = options.prompt;
  let retried = false;
  let answering = false;
  let { infer, countTokens } = options;

  while (true) {
    const calls =
      ToolCallHandler.detectToolCall(content) ??
      ToolCallHandler.recoverToolCalls(content, INTERNAL_TOOLS);
    // A reply cut off at a limit is the client's to handle, unless it was a hidden call.
    const cutOff = finishReason === "length" && content.trim() !== "" && !isCutHiddenCall(content);
    const unusable = calls || cutOff ? null : unusableReplyReason(content);
    if (unusable) {
      const correction = `${prompt}\n\nYour previous reply was not usable: ${unusable}. Reply again. To call a function, send only the complete tool_calls JSON with every bracket closed. Otherwise answer in plain text.`;
      const fits =
        options.inputBudget == null ||
        !countTokens ||
        (await countTokens(correction)) <= options.inputBudget;
      if (retried || !fits) {
        throw new UnusableReplyError(`${unusable}${retried ? ", also after one retry" : ""}`);
      }
      retried = true;
      const retry = await infer(correction);
      content = retry.content;
      finishReason = retry.finishReason;
      usage = addUsage(usage, retry.usage);
      continue;
    }
    const { internal, external } = partitionToolCalls(calls);

    if (internal.length === 0) {
      return {
        content: sanitizeClientContent(content),
        rawContent: content,
        finishReason,
        usage,
        clientCalls: external.length > 0 ? external : null,
        hops,
      };
    }

    if (external.length > 0) {
      return {
        content: sanitizeClientContent(content),
        rawContent: content,
        finishReason,
        usage,
        clientCalls: external,
        hops,
      };
    }

    if (answering) throw new RepeatedRetrievalError(hops);

    const callsLeft = Math.max(0, options.maxInternalHops - hops - 1);
    const retrieve = ({ name, argumentsString: args }: ParsedToolCall, maxChars?: number) => ({
      name,
      result: options.enclosure.retrieve(name, args, { maxChars, callsLeft }),
    });
    // Runs before the cap check so a caller watching the enclosure also learns
    // which artifacts the refused call asked for.
    const requested = internal.map((call) => ({ call, retrieved: retrieve(call) }));
    // A stub invites the model to ask again, so only results still shown count.
    const visible = shown.filter((entry) => !entry.stub).map((entry) => entry.call);
    const fresh = requested.filter(
      ({ retrieved }, index) =>
        !visible.some((call) => sameResult(call, retrieved)) &&
        !requested.slice(0, index).some((earlier) => sameResult(earlier.retrieved, retrieved)),
    );
    const repeated = visible.filter((call) =>
      requested.some(({ retrieved }) => sameResult(call, retrieved)),
    );

    if (hops >= options.maxInternalHops) {
      throw new HopLimitError(options.maxInternalHops);
    }

    hops += 1;
    await options.onHop?.(hops);
    if (fresh.length === 0) {
      answering = true;
      if (options.final) ({ infer, countTokens } = options.final);
      const results = shown.map(({ rendered, stub }) =>
        stub ? `${rendered.name}: [Not shown: ${rendered.result.source}]` : renderOlder(rendered),
      );
      prompt = buildHopFollowupPrompt(
        options.prompt,
        [...results, ...repeated.map(renderRepeat)],
        FINAL_CLOSING,
      );
      const tokens = options.inputBudget == null ? 0 : ((await countTokens?.(prompt)) ?? 0);
      if (options.inputBudget != null && tokens > options.inputBudget) {
        throw new HopBudgetError(tokens, options.inputBudget);
      }
    } else {
      const newest = fresh.map(({ retrieved }) => retrieved);
      executed = executed.filter((older) => !newest.some((call) => sameResult(call, older)));
      ({ prompt, shown } = await fitHopFollowupPrompt({
        userPrompt: options.prompt,
        older: executed,
        newest,
        repeated,
        shorten: (maxChars) => fresh.map(({ call }) => retrieve(call, maxChars)),
        inputBudget: options.inputBudget,
        countTokens,
        oversized: options.oversized,
      }));
      executed.push(...newest);
    }
    const followup = await infer(prompt);
    content = followup.content;
    finishReason = followup.finishReason;
    usage = addUsage(usage, followup.usage);
  }
}
