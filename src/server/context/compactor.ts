import type { OpenAIMessage } from "../openai/index.js";
import { messageText } from "../openai/index.js";
import { DEFAULT_CONTEXT_SESSION_ID } from "./session-id.js";
import type { ContextStore } from "./store.js";

export class ContextCompactor {
  constructor(private readonly store: ContextStore) {}

  compact(
    messages: OpenAIMessage[],
    maxRecentTurns: number,
    sessionId = DEFAULT_CONTEXT_SESSION_ID,
  ): { messages: OpenAIMessage[]; compactedMessages: number } {
    const conversation = messages.filter((message) => message.role !== "system");
    if (conversation.length <= maxRecentTurns * 2 + 1) return { messages, compactedMessages: 0 };
    const trailing = conversation.at(-1);
    if (!trailing) return { messages, compactedMessages: 0 };
    const history = conversation.slice(0, -1);
    const keep = maxRecentTurns * 2;
    const dropped = history.slice(0, -keep);
    const retained = history.slice(-keep);
    const text = dropped
      .map((message) => `${message.role}: ${messageText(message) ?? ""}`)
      .join("\n");
    const id = this.store.put(text, "turn", sessionId);
    this.store.indexTurn(id, text, sessionId);
    const summary: OpenAIMessage = {
      role: "system",
      content: `Earlier context is stored as artifact ${id}. Relevant excerpts are added to the current prompt when a later request matches this context.`,
    };
    const retainedSystems = messages.filter((message) => message.role === "system");
    return {
      messages: [...retainedSystems, summary, ...retained, trailing],
      compactedMessages: dropped.length,
    };
  }
}
