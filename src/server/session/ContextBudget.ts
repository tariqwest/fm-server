import { countTokens as fmCountTokens } from "fm-serve-anywhere";
import type { OpenAIMessage, OpenAITool, ResponseFormat } from "../openai/index.js";
import { messageText } from "../openai/index.js";
import { type PreparedSession, makeContext } from "./ContextManager.js";

export type ContextStrategy = "none" | "compact";

export interface ContextBudgetOptions {
  messages: OpenAIMessage[];
  tools?: OpenAITool[];
  injectToolInstructions?: boolean;
  responseFormat?: ResponseFormat;
  contextWindow: number;
  outputReserve: number;
  maxRecentTurns?: number;
  strategy: ContextStrategy;
  countTokens?: (prompt: string, instructions?: string) => Promise<number>;
}

export interface BudgetedContext extends PreparedSession {
  promptTokens: number;
  outputReserve: number;
  compactedMessages: number;
}

const SUMMARY_MAX_CHARS = 1200;

export async function countFmServeTokens(prompt: string, instructions?: string): Promise<number> {
  const result = await fmCountTokens(prompt, instructions ? { instructions } : undefined);
  return result.count;
}

/**
 * Prepare bounded context using the selected backend's native token counter.
 * Callers must pass the per-model window from `resolveModelWindow`; `system`
 * is 4k/8k and `pcc` is 32k unless a global override is configured.
 */
export async function prepareBudgetedContext(
  options: ContextBudgetOptions,
): Promise<BudgetedContext> {
  const count = options.countTokens ?? countFmServeTokens;
  if (!Number.isInteger(options.contextWindow) || options.contextWindow <= 0) {
    throw new Error("Context window must be a positive integer");
  }
  if (!Number.isInteger(options.outputReserve) || options.outputReserve <= 0) {
    throw new Error("Output reserve must be a positive integer");
  }
  if (
    options.maxRecentTurns != null &&
    (!Number.isInteger(options.maxRecentTurns) || options.maxRecentTurns <= 0)
  ) {
    throw new Error("Maximum recent turns must be a positive integer");
  }
  const capacity = options.contextWindow - options.outputReserve;
  if (capacity < 1) throw new Error("Output reserve leaves no room for input tokens");

  let messages = options.messages;
  const all = (summary?: string) =>
    makeContext({
      messages,
      historySummary: summary,
      tools: options.tools,
      injectToolInstructions: options.injectToolInstructions,
      responseFormat: options.responseFormat,
    });
  let prepared = all();
  let tokens = await count(prepared.finalPrompt, prepared.instructions);
  if (tokens <= capacity || options.strategy === "none") {
    if (tokens > capacity) throw budgetError(tokens, capacity);
    return {
      ...prepared,
      promptTokens: tokens,
      outputReserve: options.outputReserve,
      compactedMessages: 0,
    };
  }

  const conversation = messages.filter((m) => m.role !== "system");
  const trailing = conversation.at(-1);
  if (!trailing) throw new Error("ContextManager: no non-system messages provided");
  const history = conversation.slice(0, -1);
  const keepCount = Math.min(history.length, (options.maxRecentTurns ?? 4) * 2);
  const dropped = history.slice(0, history.length - keepCount);
  const retained = history.slice(history.length - keepCount);
  const system = messages.filter((m) => m.role === "system");
  messages = [...system, ...retained, trailing];

  let summary = dropped.length ? compactHistory(dropped) : undefined;
  // Keep the most recent turns first; only summarize older turns if those fit.
  prepared = all();
  tokens = await count(prepared.finalPrompt, prepared.instructions);
  while (tokens > capacity && retained.length > 0) {
    retained.shift();
    messages = [...system, ...retained, trailing];
    prepared = all();
    tokens = await count(prepared.finalPrompt, prepared.instructions);
  }
  if (tokens <= capacity && summary) {
    prepared = all(summary);
    tokens = await count(prepared.finalPrompt, prepared.instructions);
    while (tokens > capacity && summary.length > 0) {
      summary = summary.slice(0, Math.floor(summary.length / 2));
      prepared = all(summary || undefined);
      tokens = await count(prepared.finalPrompt, prepared.instructions);
    }
  }
  if (tokens > capacity) throw budgetError(tokens, capacity);

  return {
    ...prepared,
    promptTokens: tokens,
    outputReserve: options.outputReserve,
    compactedMessages: history.length - retained.length,
  };
}

function compactHistory(messages: OpenAIMessage[]): string {
  const lines = messages.flatMap((message) => {
    const text = messageText(message);
    if (text) return [`${message.role}: ${text}`];
    if (message.role === "assistant" && message.tool_calls?.length) {
      return [
        `assistant called: ${message.tool_calls.map((call) => call.function.name).join(", ")}`,
      ];
    }
    return [];
  });
  let summary = lines.join("\n").replace(/\s+/g, " ").trim();
  if (summary.length > SUMMARY_MAX_CHARS) summary = `${summary.slice(0, SUMMARY_MAX_CHARS - 1)}…`;
  return summary;
}

function budgetError(tokens: number, capacity: number): Error {
  return new Error(
    `Request context exceeds the input budget (${tokens} estimated tokens; ${capacity} available after output reserve). Reduce the prompt or increase the configured context window.`,
  );
}
