import { type OpenAIMessage, messageText } from "../openai/index.js";

export function translateMessagesForFm(messages: OpenAIMessage[]): {
  instructions?: string;
  prompt: string;
} {
  const system = messages
    .filter((message) => message.role === "system")
    .map((message) => renderMessageBody(message))
    .filter(Boolean);
  const conversation = messages.filter((message) => message.role !== "system");
  const last = conversation.at(-1);
  if (!last) throw new Error("Virtualized context requires at least one conversation message");
  const history = conversation
    .slice(0, -1)
    .map((message) => {
      const body = renderMessageBody(message);
      if (message.role === "tool") return `Tool result: ${body}`;
      return `${message.role}: ${body}`;
    })
    .join("\n");
  const final = renderMessageBody(last);
  return {
    instructions:
      [...system, history ? `Conversation so far:\n${history}` : ""].filter(Boolean).join("\n\n") ||
      undefined,
    prompt: final,
  };
}

/** Message text plus any tool calls; clients may send both in one message. */
export function renderMessageBody(message: OpenAIMessage): string {
  const calls = message.tool_calls?.length
    ? `Assistant called tool(s): ${message.tool_calls.map((call) => `${call.function.name}(${call.function.arguments})`).join(", ")}`
    : "";
  return [messageText(message), calls].filter(Boolean).join("\n");
}

/**
 * fm-serve-anywhere does not forward temperature, max_tokens, or seed.
 * Keep those controls as instruction text instead of pretending they are native.
 */
export function withGenerationControlInstructions(
  instructions: string | undefined,
  options?: { temperature?: number; maxTokens?: number; seed?: number },
): string | undefined {
  if (options?.temperature == null && options?.maxTokens == null && options?.seed == null) {
    return instructions;
  }
  return `${instructions ?? ""}\n\nGeneration controls: temperature=${options?.temperature ?? "default"}, max_tokens=${options?.maxTokens ?? "default"}, seed=${options?.seed ?? "default"}.`;
}
