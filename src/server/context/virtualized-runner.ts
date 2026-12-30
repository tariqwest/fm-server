import type { OpenAIMessage } from "../openai/index.js";
import { messageText } from "../openai/index.js";
import type { OpenAITool } from "../openai/index.js";
import { ContextCompactor } from "./compactor.js";
import { PayloadPreprocessor, excerptForQuery } from "./preprocessors.js";
import type { ContextStore } from "./store.js";
import { ToolSchemaThinner } from "./tool-thinner.js";
import type { ContextEngineConfig } from "./types.js";

export class VirtualizedRunner {
  private readonly compactor: ContextCompactor;
  private readonly preprocessor = new PayloadPreprocessor();
  private readonly thinner = new ToolSchemaThinner();

  constructor(
    private readonly store: ContextStore,
    private readonly config: ContextEngineConfig,
  ) {
    this.compactor = new ContextCompactor(store);
  }

  prepare(
    messages: OpenAIMessage[],
    tools: OpenAITool[] = [],
  ): { messages: OpenAIMessage[]; tools: OpenAITool[]; compactedMessages: number } {
    const spilled = new Map<OpenAIMessage, string>();
    for (const message of messages) {
      if (message.role !== "tool" || typeof message.content !== "string" || !message.content) {
        continue;
      }
      const id = this.store.put(message.content, "tool-output");
      this.store.indexTurn(id, message.content);
      spilled.set(message, id);
    }
    let processed = this.preprocessor.process(messages);
    processed = processed.map((message, index) => {
      const original = messages[index];
      const artifactId = original ? spilled.get(original) : undefined;
      if (
        !artifactId ||
        message.role !== "tool" ||
        typeof message.content !== "string" ||
        typeof original?.content !== "string" ||
        message.content === original.content
      ) {
        return message;
      }
      return {
        ...message,
        content: `${message.content}\n[full output stored as artifact ${artifactId}]`,
      };
    });
    const latestUser = [...processed].reverse().find((message) => message.role === "user");
    const referenced = processed.flatMap((message) => {
      const content = typeof message.content === "string" ? message.content : "";
      return [...content.matchAll(/artifact ([a-f0-9]{64})/g)]
        .map((match) => match[1])
        .filter((id): id is string => Boolean(id));
    });
    for (const message of processed) {
      if (
        message !== latestUser &&
        message.role !== "system" &&
        typeof message.content === "string"
      ) {
        this.store.put(`${message.role}: ${message.content}`, "turn");
      }
    }
    const query = messageText(latestUser ?? { role: "user", content: "" }) ?? "";
    const memories = this.store.search(query, 3);
    const artifactIds = this.store.listArtifactIds();
    const explicit = [...new Set([...referenced, ...artifactIds])]
      .map((id) => ({ id, body: this.store.get(id) }))
      .filter((item): item is { id: string; body: string } => Boolean(item.body));
    const relevantMemories =
      memories.length > 0
        ? memories.map(({ id, body }) => ({ id, body }))
        : explicit.filter((item) => !referenced.includes(item.id)).slice(0, 3);
    if (relevantMemories.length > 0 && latestUser) {
      const proactive = relevantMemories
        .map(({ id, body }) => `[${id}] ${excerptForQuery(body, query, 1200)}`)
        .join("\n");
      const expansion: OpenAIMessage = {
        role: "system",
        content: `<proactive_memory>\n${proactive}\n</proactive_memory>`,
      };
      const insertion = processed.indexOf(latestUser);
      processed = [...processed.slice(0, insertion), expansion, ...processed.slice(insertion)];
    }
    const compacted = this.compactor.compact(processed, this.config.maxRecentTurns);
    const active = new Set(
      compacted.messages.flatMap(
        (message) => message.tool_calls?.map((call) => call.function.name) ?? [],
      ),
    );
    return {
      messages: compacted.messages,
      tools: this.thinner.thin(tools, active),
      compactedMessages: compacted.compactedMessages,
    };
  }

  close(): void {
    this.store.close();
  }
}
