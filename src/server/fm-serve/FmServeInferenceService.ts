// ============================================================================
// FmServeInferenceService.ts — Adapter for the fm-serve inference route via
// fm-serve-anywhere. Wraps fm-serve-anywhere's respond() and streaming respond() into the same
// InferenceRespondResult / InferenceStreamEvent shapes used by the on-device
// InferenceService so that Session and app.ts can treat both backends uniformly.
// ============================================================================

import * as fmServeAnywhere from "fm-serve-anywhere";
import type {
  FmModel,
  TokenUsage,
  countTokens as fmCountTokens,
  respond as fmRespond,
} from "fm-serve-anywhere";
import { FinishReason, FinishReasonResolver } from "../chat/FinishReasonResolver.js";
import type { ResponseFormat } from "../openai/index.js";
import type {
  InferenceRespondResult,
  InferenceStreamEvent,
  InferenceUsage,
} from "../sdk/InferenceService.js";
import { type FmServeResponseFormat, normalizeResponseFormat } from "./response-format.js";

export interface FmServeRespondOptions {
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  seed?: number;
  reasoningEffort?: "low" | "medium" | "high";
  responseFormat?: ResponseFormat;
  image?: string;
}

export interface FmServeInferenceClient {
  respond: typeof fmRespond;
  countTokens: typeof fmCountTokens;
}

const liveClient: FmServeInferenceClient = {
  // Look up the current module export on every call so Bun `mock.module`
  // replacements stay visible after this singleton is first imported.
  respond: ((...args: Parameters<typeof fmRespond>) =>
    fmServeAnywhere.respond(...args)) as typeof fmRespond,
  countTokens: ((...args: Parameters<typeof fmCountTokens>) =>
    fmServeAnywhere.countTokens(...args)) as typeof fmCountTokens,
};

type FmServeGenerationOptions = {
  maxCompletionTokens?: number;
  temperature?: number;
  topP?: number;
  seed?: number;
  reasoningEffort?: "low" | "medium" | "high";
  responseFormat?: FmServeResponseFormat;
  image?: string;
};

/**
 * Build the options passed to fm-serve-anywhere. Unset options are omitted entirely so
 * undefined keys never leak into mocks or SDK calls.
 */
function generationOptions(
  options: FmServeRespondOptions | undefined,
  model: FmModel,
): FmServeGenerationOptions {
  const result: FmServeGenerationOptions = {};
  if (options?.maxTokens !== undefined) result.maxCompletionTokens = options.maxTokens;
  if (options?.temperature !== undefined) result.temperature = options.temperature;
  if (options?.topP !== undefined) result.topP = options.topP;
  if (options?.seed !== undefined) result.seed = options.seed;
  // PCC-only: fm-serve-anywhere also omits reasoning_effort for system, and we mirror it here.
  if (model === "pcc" && options?.reasoningEffort !== undefined) {
    result.reasoningEffort = options.reasoningEffort;
  }
  const responseFormat = normalizeResponseFormat(options?.responseFormat);
  if (responseFormat) result.responseFormat = responseFormat;
  if (options?.image !== undefined) result.image = options.image;
  return result;
}

export function createFmServeInferenceService(client: FmServeInferenceClient = liveClient) {
  async function countTokens(text: string, instructions?: string): Promise<number> {
    const result = await client.countTokens(text, instructions ? { instructions } : undefined);
    return result.count;
  }

  /** Token counts for text that `fm serve` reported no usage for. */
  async function countUsage(
    prompt: string,
    instructions: string | undefined,
    text: string,
  ): Promise<InferenceUsage> {
    const [promptTokens, completionTokens] = await Promise.all([
      countTokens(prompt, instructions),
      countTokens(text),
    ]);
    return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
  }

  /** `fm serve` reports `stop` even when it cut the reply at the cap, so check the count too. */
  function resolveFinishReason(
    reported: string | undefined,
    usage: TokenUsage,
    maxTokens: number | undefined,
  ): string {
    if (reported === "length") return FinishReason.openAIValue("length");
    return FinishReason.openAIValue(
      FinishReasonResolver.resolve({
        hasToolCalls: false,
        completionTokens: usage.completionTokens,
        maxTokens,
      }),
    );
  }

  return {
    countUsage,

    async respond(
      prompt: string,
      instructions: string | undefined,
      model: FmModel,
      options?: FmServeRespondOptions,
      signal?: AbortSignal,
    ): Promise<InferenceRespondResult> {
      if (signal?.aborted) {
        throw new Error("Request aborted");
      }
      const result = await client.respond(prompt, {
        model,
        instructions,
        stream: false,
        ...generationOptions(options, model),
        ...(signal ? { signal } : {}),
      });

      const usage = result.usage ?? (await countUsage(prompt, instructions, result.text));
      return {
        content: result.text,
        finishReason: resolveFinishReason(result.finishReason, usage, options?.maxTokens),
        usage,
      };
    },

    async *stream(
      prompt: string,
      instructions: string | undefined,
      model: FmModel,
      options?: FmServeRespondOptions,
      signal?: AbortSignal,
    ): AsyncGenerator<InferenceStreamEvent, void, void> {
      const chunks = client.respond(prompt, {
        model,
        instructions,
        stream: true,
        includeUsage: true,
        ...generationOptions(options, model),
        ...(signal ? { signal } : {}),
      });

      let fullContent = "";
      let reportedUsage: TokenUsage | undefined;
      let reportedFinish: string | undefined;

      for await (const chunk of chunks) {
        if (signal?.aborted) {
          throw new Error("Request aborted");
        }
        reportedUsage = chunk.usage ?? reportedUsage;
        reportedFinish = chunk.finishReason ?? reportedFinish;
        if (!chunk.text) continue;
        fullContent += chunk.text;
        yield { kind: "delta", text: chunk.text };
      }

      const usage = reportedUsage ?? (await countUsage(prompt, instructions, fullContent));
      yield {
        kind: "done",
        finishReason: resolveFinishReason(reportedFinish, usage, options?.maxTokens),
        usage,
      };
    },
  };
}

export const FmServeInferenceService = createFmServeInferenceService();
