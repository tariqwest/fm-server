// ============================================================================
// turns.ts — Conversation turns as the unit that virtualize keeps or evicts.
//
// An assistant message with tool calls and the results that answer it form one
// turn, so a call is never separated from its result: they are kept, shortened,
// evicted, and stored as a single artifact.
// ============================================================================

import { type OpenAIMessage, messageText } from "../openai/index.js";
import { renderMessageBody } from "./backend-adapter.js";
import { excerptForQuery } from "./preprocessors.js";
import { artifactIdFor } from "./store.js";

/** Role label and newline that the adapter adds around each history message. */
const RENDER_OVERHEAD_CHARS = 14;
const MIN_EXCERPT_CHARS = 120;
const REDUCED_POINTER = /\n\[full output stored as artifact [a-f0-9]{64}\]$/;

export interface Turn {
  messages: OpenAIMessage[];
  /** Full original text of the turn, including tool-call arguments. */
  body: string;
  /** Artifact id of `body`; empty turns have nothing to store. */
  id: string | undefined;
  hasTools: boolean;
  /** False once `messages` hold less than the original text. */
  complete: boolean;
}

export function spillPointer(id: string): string {
  return `\n[full output stored as artifact ${id}]`;
}

/** Group conversation messages (no system messages) into turns. */
export function groupTurns(conversation: OpenAIMessage[]): Turn[] {
  const groups: OpenAIMessage[][] = [];
  const groupByCallId = new Map<string, OpenAIMessage[]>();
  for (const message of conversation) {
    if (message.role === "tool") {
      const last = groups.at(-1);
      const owner =
        (message.tool_call_id ? groupByCallId.get(message.tool_call_id) : undefined) ??
        (last?.[0]?.tool_calls?.length ? last : undefined);
      if (owner) {
        owner.push(message);
        continue;
      }
    }
    const group = [message];
    groups.push(group);
    for (const call of message.tool_calls ?? []) groupByCallId.set(call.id, group);
  }
  return groups.map((messages) => {
    const body = messages
      .map((message) =>
        message.role === "assistant"
          ? `assistant: ${renderMessageBody(message)}`
          : `${message.role}: ${messageText(message) ?? ""}`,
      )
      .join("\n");
    const empty = messages.every((message) => !renderMessageBody(message));
    return {
      messages,
      body,
      id: empty ? undefined : artifactIdFor(body),
      hasTools: messages.some((message) => message.role === "tool" || message.tool_calls?.length),
      complete: true,
    };
  });
}

/** Approximate characters these messages add to the rendered prompt. */
export function renderedChars(messages: OpenAIMessage[]): number {
  return messages.reduce(
    (sum, message) => sum + renderMessageBody(message).length + RENDER_OVERHEAD_CHARS,
    0,
  );
}

/** Shorten a turn to about `room` characters and point at its full artifact. */
export function shortenTurn(turn: Turn, room: number, query: string): OpenAIMessage[] {
  if (!turn.id) return turn.messages;
  const pointer = spillPointer(turn.id);
  const available = Math.max(0, room - pointer.length);
  const callCount = turn.messages.reduce((sum, m) => sum + (m.tool_calls?.length ?? 0), 0);
  const argumentLimit = Math.max(
    MIN_EXCERPT_CHARS,
    Math.floor((available * 0.3) / (callCount || 1)),
  );
  const clipped = turn.messages.map((message) =>
    message.tool_calls
      ? {
          ...message,
          tool_calls: message.tool_calls.map((call) => ({
            ...call,
            function: {
              ...call.function,
              arguments:
                call.function.arguments.length > argumentLimit
                  ? `${call.function.arguments.slice(0, argumentLimit)}…`
                  : call.function.arguments,
            },
          })),
        }
      : message,
  );

  const texts = clipped.map((message) => (messageText(message) ?? "").replace(REDUCED_POINTER, ""));
  const withText = texts.filter(Boolean).length;
  const spent = renderedChars(clipped.map((message) => ({ ...message, content: null })));
  const textLimit = Math.max(
    MIN_EXCERPT_CHARS,
    Math.floor((available - spent) / Math.max(1, withText)),
  );
  return clipped.map((message, index) => {
    const text = texts[index] ? excerptForQuery(texts[index], query, textLimit) : "";
    const content = index === clipped.length - 1 ? `${text}${pointer}` : text;
    return content ? { ...message, content } : message;
  });
}
