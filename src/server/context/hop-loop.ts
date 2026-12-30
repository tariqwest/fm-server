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
import type { BoundaryEnclosure } from "./enclosure.js";
import { isInternalToolName } from "./enclosure.js";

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

export interface ExecutedInternalCall {
  name: string;
  args: string;
  result: string;
}

export class HopLimitError extends Error {
  readonly hops: number;

  constructor(hops: number) {
    super(`Internal retrieval exceeded the hop limit (${hops}).`);
    this.name = "HopLimitError";
    this.hops = hops;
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

export function executeInternalCalls(
  enclosure: Pick<BoundaryEnclosure, "execute">,
  calls: ParsedToolCall[],
): ExecutedInternalCall[] {
  return calls.map((call) => ({
    name: call.name,
    args: call.argumentsString,
    result: enclosure.execute(call.name, call.argumentsString),
  }));
}

export function buildHopFollowupPrompt(
  userPrompt: string,
  executed: ExecutedInternalCall[],
): string {
  const formatted = executed.map((entry) => `${entry.name}: ${entry.result}`).join("\n");
  return [
    `The user asked: ${userPrompt}`,
    "",
    "Internal retrieval results:",
    formatted,
    "",
    "Answer the user's question using these results. If spilled context is still required, call ccr_inspect or memory_search again. Do not mention internal retrieval tools in the final answer.",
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

function truncationNotice(executed: ExecutedInternalCall[], kept: string): string {
  const id =
    executed
      .map((entry) => {
        try {
          const parsed = JSON.parse(entry.args) as { id?: unknown };
          return typeof parsed.id === "string" ? parsed.id : undefined;
        } catch {
          return undefined;
        }
      })
      .find((value) => value != null) ?? undefined;
  const lastNumber = Number(kept.match(/(?:^|\n)(\d+): [^\n]*$/)?.[1]);
  const startHint = Number.isInteger(lastNumber)
    ? ` start=${lastNumber + 1}`
    : " using a later start line";
  const idHint = id ? ` id=${id}` : "";
  return `[Result truncated to fit the context window. Fetch the rest with ccr_inspect${idHint}${startHint}.]`;
}

export async function fitHopFollowupPrompt(options: {
  userPrompt: string;
  executed: ExecutedInternalCall[];
  inputBudget?: number;
  countTokens?: (prompt: string) => Promise<number>;
  oversized?: "trim" | "throw";
}): Promise<string> {
  const full = buildHopFollowupPrompt(options.userPrompt, options.executed);
  if (options.inputBudget == null || !options.countTokens) return full;
  const budget = options.inputBudget;
  const fullTokens = await options.countTokens(full);
  if (fullTokens <= budget) return full;
  if (options.oversized === "throw") throw new HopBudgetError(fullTokens, budget);

  const raw = options.executed.map((entry) => `${entry.name}: ${entry.result}`).join("\n");
  let low = 0;
  let high = raw.length;
  let best: string | null = null;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const kept = raw.slice(0, mid).replace(/\n[^\n]*$/, "");
    const notice = truncationNotice(options.executed, kept);
    const candidate = buildHopFollowupPrompt(options.userPrompt, [
      { name: "retrieval", args: "{}", result: `${kept}\n${notice}` },
    ]);
    const tokens = await options.countTokens(candidate);
    if (tokens <= budget) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (best) return best;

  const empty = buildHopFollowupPrompt(options.userPrompt, [
    {
      name: "retrieval",
      args: "{}",
      result: truncationNotice(options.executed, ""),
    },
  ]);
  const emptyTokens = await options.countTokens(empty);
  if (emptyTokens <= budget) return empty;
  throw new HopBudgetError(emptyTokens, budget);
}

export async function resolveVirtualizeHops(options: {
  initial: HopInferenceResult;
  prompt: string;
  maxInternalHops: number;
  enclosure: Pick<BoundaryEnclosure, "execute">;
  infer: (prompt: string) => Promise<HopInferenceResult>;
  onHop?: (hop: number) => Promise<void> | void;
  inputBudget?: number;
  countTokens?: (prompt: string) => Promise<number>;
  /** `throw` lets a caller with another route avoid answering from trimmed results. */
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
  const executed: ExecutedInternalCall[] = [];

  while (true) {
    const calls = ToolCallHandler.detectToolCall(content);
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

    executed.push(...executeInternalCalls(options.enclosure, internal));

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

    if (hops >= options.maxInternalHops) {
      throw new HopLimitError(options.maxInternalHops);
    }

    hops += 1;
    await options.onHop?.(hops);
    const followupPrompt = await fitHopFollowupPrompt({
      userPrompt: options.prompt,
      executed,
      inputBudget: options.inputBudget,
      countTokens: options.countTokens,
      oversized: options.oversized,
    });
    const followup = await options.infer(followupPrompt);
    content = followup.content;
    finishReason = followup.finishReason;
    usage = addUsage(usage, followup.usage);
  }
}
