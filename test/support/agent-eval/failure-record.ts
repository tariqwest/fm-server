// ============================================================================
// failure-record.ts — Why a virtualize row failed, from what the model said.
//
// The HTTP response hides hidden hops and replaces an unparsed internal call
// with an empty message, so a score alone cannot separate an overflow, a
// cut-off tool call, and a wrong answer. These records come from the fm-serve
// adapter, before the server interprets the reply.
// ============================================================================

import { ToolCallHandler } from "../../../src/server/tools/ToolCallHandler.js";
import { isContextOverflow } from "./chat-client.js";

/** One model request, as the adapter saw it. */
export interface ModelCall {
  promptTokens?: number;
  /** Four characters per token, the estimate the offline replay relies on. */
  estimatedTokens?: number;
  /** Unmodified model output; partial when a stream failed midway. */
  reply: string;
  error?: string;
}

export type FailureKind =
  | "overflow before any model call"
  | "overflow in a model call"
  | "overflow after a reply"
  | "cut-off tool call"
  | "malformed tool call"
  | "no final answer"
  | "empty reply"
  | "wrong answer"
  | "interrupted"
  | "other error";

/** Only the last call decides the kind: earlier ones led to another request. */
export function classifyFailure(calls: ModelCall[], error?: string): FailureKind {
  if (/request cap of \d+ reached/.test(error ?? "")) return "interrupted";
  const last = calls.at(-1);
  if (isContextOverflow(last?.error)) return "overflow in a model call";
  if (isContextOverflow(error)) {
    return last ? "overflow after a reply" : "overflow before any model call";
  }
  const reply = last?.reply.trim() ?? "";
  const toolCall = ToolCallHandler.detectToolCall(reply);
  if (reply.includes('"tool_calls"') && !toolCall) {
    return reply.endsWith("}") ? "malformed tool call" : "cut-off tool call";
  }
  if (error || last?.error || !last) return "other error";
  if (toolCall) return "no final answer";
  return reply === "" ? "empty reply" : "wrong answer";
}

export function describeFailure(label: string, calls: ModelCall[], error?: string): string {
  const lines = [`${label}: ${classifyFailure(calls, error)}`];
  if (error) lines.push(`  error: ${error}`);
  for (const [index, call] of calls.entries()) {
    const outcome = call.error ? ` error=${JSON.stringify(call.error)}` : "";
    lines.push(
      `  call ${index + 1}: prompt=${call.promptTokens ?? "?"} tokens (chars/4: ${call.estimatedTokens ?? "?"})${outcome} reply=${JSON.stringify(call.reply)}`,
    );
  }
  return lines.join("\n");
}
