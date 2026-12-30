import type { OpenAIMessage } from "../openai/index.js";
import { messageText } from "../openai/index.js";
import type { ContextStore } from "./store.js";

export class ContextCompactor {
  constructor(private readonly store: ContextStore) {}

  compact(
    messages: OpenAIMessage[],
    maxRecentTurns: number,
  ): { messages: OpenAIMessage[]; compactedMessages: number } {
    const conversation = messages.filter((message) => message.role !== "system");
    if (conversation.length <= maxRecentTurns * 2 + 1) return { messages, compactedMessages: 0 };
    const trailing = conversation.at(-1);
    if (!trailing) return { messages, compactedMessages: 0 };
    const history = conversation.slice(0, -1);
    const keep = maxRecentTurns * 2;
    const dropped = history.slice(0, -keep);
    const retained = history.slice(-keep);
    const artifactIds = dropped.map((message) => {
      const text = `${message.role}: ${messageText(message) ?? ""}`;
      const id = this.store.put(text, "turn");
      this.store.indexTurn(id, text);
      return id;
    });
    const catalog = artifactIds.map((id, index) => `${index + 1}. artifact ${id}`).join("\n");
    const catalogId = this.store.put(catalog, "pointer");
    this.store.indexTurn(catalogId, catalog);
    const summary: OpenAIMessage = {
      role: "system",
      content: `Earlier context is stored as artifact ${catalogId}. Per-turn artifacts:\n${catalog}\nRelevant excerpts are added to the current prompt when a later request matches this context.`,
    };
    const retainedSystems = messages.filter((message) => message.role === "system");
    return {
      messages: [...retainedSystems, summary, ...retained, trailing],
      compactedMessages: dropped.length,
    };
  }
}
