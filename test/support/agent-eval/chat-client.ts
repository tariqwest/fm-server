// ============================================================================
// chat-client.ts — In-process /v1/chat/completions client for the harness.
//
// Buffered and streamed responses are normalized to one completion shape.
// Streaming is also the only client-visible way to count hidden retrieval
// hops, which the server reports as `: hop=N` SSE comments.
// ============================================================================

import type { createApp } from "../../../src/server/app.js";
import { maxRateLimitRetries, pccBackoffMs } from "./request-budget.js";
import type { ToolCall } from "./tools.js";

export type ChatApp = ReturnType<typeof createApp>;

export interface ChatResult {
  status: number;
  /** Set for HTTP errors and for error events inside a 200 event stream. */
  error?: string;
  content: string | null;
  /** Set when the model declined: a 200 that ends with `content_filter`. */
  refusal?: string;
  toolCalls: ToolCall[];
  finishReason: string;
  promptTokens: number;
  completionTokens: number;
  /** Hidden hops seen on the wire; always 0 for buffered responses. */
  hops: number;
  /** Raw response body, for wire-level leak assertions. */
  wire: string;
}

/** The app reports the first form; `fm serve` itself reports the second. */
const OVERFLOW_MESSAGE = /budget|exceeds|exceeded the model's context size/i;

export function isContextOverflow(message: string | undefined): boolean {
  return message !== undefined && OVERFLOW_MESSAGE.test(message);
}

/**
 * A 200 with neither text nor tool calls. Generated tokens mean the model did
 * write something and the server withheld it, such as an unparsed internal call.
 */
export function emptyReplyNote(result: ChatResult): string | undefined {
  if (result.error || result.refusal !== undefined) return undefined;
  if (result.toolCalls.length > 0 || result.content?.trim()) return undefined;
  return `empty reply, ${result.completionTokens} tokens generated`;
}

interface WireToolCall extends ToolCall {
  index?: number;
}

interface WireBody {
  error?: { message?: string };
  choices?: Array<{
    message?: { content?: string | null; refusal?: string | null; tool_calls?: ToolCall[] };
    delta?: { content?: string; refusal?: string; tool_calls?: WireToolCall[] };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

function parseJson(text: string): WireBody | null {
  try {
    return JSON.parse(text) as WireBody;
  } catch {
    return null;
  }
}

function parseBuffered(status: number, wire: string): ChatResult {
  const body = parseJson(wire);
  const choice = body?.choices?.[0];
  const refusal = choice?.message?.refusal;
  const error =
    status !== 200 || body?.error
      ? (body?.error?.message ?? `HTTP ${status}: expected a JSON response`)
      : choice
        ? undefined
        : "response contained no choices";
  return {
    status,
    ...(error ? { error } : {}),
    content: choice?.message?.content ?? null,
    ...(typeof refusal === "string" ? { refusal } : {}),
    toolCalls: choice?.message?.tool_calls ?? [],
    finishReason: choice?.finish_reason ?? "stop",
    promptTokens: body?.usage?.prompt_tokens ?? 0,
    completionTokens: body?.usage?.completion_tokens ?? 0,
    hops: 0,
    wire,
  };
}

export function parseEventStream(status: number, wire: string): ChatResult {
  const result: ChatResult = {
    status,
    content: null,
    toolCalls: [],
    finishReason: "stop",
    promptTokens: 0,
    completionTokens: 0,
    hops: 0,
    wire,
  };
  let done = false;
  for (const line of wire.split("\n")) {
    if (/^: hop=\d+/.test(line)) result.hops += 1;
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "[DONE]") {
      done = true;
      continue;
    }
    const chunk = parseJson(data);
    if (!chunk) {
      result.error = `stream contained invalid JSON: ${data.slice(0, 80)}`;
      continue;
    }
    if (chunk.error) result.error = chunk.error.message ?? "stream reported an error";
    const choice = chunk.choices?.[0];
    if (choice?.delta?.content) result.content = (result.content ?? "") + choice.delta.content;
    if (choice?.delta?.refusal !== undefined) {
      result.refusal = (result.refusal ?? "") + choice.delta.refusal;
    }
    for (const { index: _index, ...call } of choice?.delta?.tool_calls ?? []) {
      result.toolCalls.push(call);
    }
    if (choice?.finish_reason) result.finishReason = choice.finish_reason;
    if (chunk.usage) {
      result.promptTokens = chunk.usage.prompt_tokens ?? 0;
      result.completionTokens = chunk.usage.completion_tokens ?? 0;
    }
  }
  if (!done) result.error ??= "stream ended without [DONE]";
  return result;
}

export async function postChat(
  app: ChatApp,
  body: Record<string, unknown> & { stream?: boolean },
): Promise<ChatResult> {
  const payload = JSON.stringify(
    body.stream ? { ...body, stream_options: { include_usage: true } } : body,
  );
  for (let attempt = 0; ; attempt += 1) {
    const response = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(typeof body.x_session_id === "string" ? { "x-session-id": body.x_session_id } : {}),
      },
      body: payload,
    });
    const wire = await response.text();
    const streamed = response.headers.get("content-type")?.includes("text/event-stream") ?? false;
    const result = streamed
      ? parseEventStream(response.status, wire)
      : parseBuffered(response.status, wire);
    // Retry only transient throttling, not quota exhaustion or other failures.
    if (
      !/is rate limited/i.test(result.error ?? "") ||
      attempt >= maxRateLimitRetries(body.model)
    ) {
      return result;
    }
    // The project-wide escalating schedule (15/30/60/90 s), same as the adapter.
    await Bun.sleep(pccBackoffMs(attempt + 1));
  }
}
