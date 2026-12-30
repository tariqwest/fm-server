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
  enclosure: BoundaryEnclosure,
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

export async function resolveVirtualizeHops(options: {
  initial: HopInferenceResult;
  prompt: string;
  maxInternalHops: number;
  enclosure: BoundaryEnclosure;
  infer: (prompt: string) => Promise<HopInferenceResult>;
  onHop?: (hop: number) => Promise<void> | void;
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
    const followup = await options.infer(buildHopFollowupPrompt(options.prompt, executed));
    content = followup.content;
    finishReason = followup.finishReason;
    usage = addUsage(usage, followup.usage);
  }
}
