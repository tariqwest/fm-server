import { type FmModel, respond } from "fm-serve-anywhere";
import type { OpenAIMessage } from "../openai/index.js";
import { ToolCallHandler } from "../tools/ToolCallHandler.js";

export function translateMessagesForFm(messages: OpenAIMessage[]): {
  instructions?: string;
  prompt: string;
} {
  const system = messages
    .filter((message) => message.role === "system")
    .map((message) => text(message))
    .filter(Boolean);
  const conversation = messages.filter((message) => message.role !== "system");
  const last = conversation.at(-1);
  if (!last) throw new Error("Virtualized context requires at least one conversation message");
  const history = conversation
    .slice(0, -1)
    .map((message) => {
      const body = text(message);
      if (message.role === "tool") return `Tool result: ${body}`;
      return `${message.role}: ${body}`;
    })
    .join("\n");
  const final = text(last);
  return {
    instructions:
      [...system, history ? `Conversation so far:\n${history}` : ""].filter(Boolean).join("\n\n") ||
      undefined,
    prompt: final,
  };
}

function text(message: OpenAIMessage): string {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content))
    return message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("");
  if (message.tool_calls?.length)
    return `Assistant called tool(s): ${message.tool_calls.map((call) => `${call.function.name}(${call.function.arguments})`).join(", ")}`;
  return "";
}

export async function runVirtualizedFmServe(
  messages: OpenAIMessage[],
  model: FmModel,
  signal?: AbortSignal,
  options?: { temperature?: number; maxTokens?: number; seed?: number },
): Promise<string> {
  const translated = translateMessagesForFm(messages);
  const generationInstructions =
    options?.temperature != null || options?.maxTokens != null || options?.seed != null
      ? `${translated.instructions ?? ""}\n\nGeneration controls: temperature=${options?.temperature ?? "default"}, max_tokens=${options?.maxTokens ?? "default"}, seed=${options?.seed ?? "default"}.`
      : translated.instructions;
  const result = await respond(translated.prompt, {
    model,
    instructions: generationInstructions,
    signal,
  });
  return ToolCallHandler.stripToolCallJSON(result.text);
}
