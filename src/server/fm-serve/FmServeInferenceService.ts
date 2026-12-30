// ============================================================================
// FmServeInferenceService.ts — Adapter for the fm-serve inference route via
// fm-serve-anywhere. Wraps fm-serve-anywhere's respond() and streaming respond() into the same
// InferenceRespondResult / InferenceStreamEvent shapes used by the on-device
// InferenceService so that Session and app.ts can treat both backends uniformly.
// ============================================================================

import * as fmServeAnywhere from "fm-serve-anywhere";
import type {
  FmModel,
  countTokens as fmCountTokens,
  respond as fmRespond,
} from "fm-serve-anywhere";
import { FinishReason, FinishReasonResolver } from "../chat/FinishReasonResolver.js";
import type { InferenceRespondResult, InferenceStreamEvent } from "../sdk/InferenceService.js";

export interface FmServeRespondOptions {
  temperature?: number;
  maxTokens?: number;
  seed?: number;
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

export function createFmServeInferenceService(client: FmServeInferenceClient = liveClient) {
  async function countTokens(text: string, instructions?: string): Promise<number> {
    const result = await client.countTokens(text, instructions ? { instructions } : undefined);
    return result.count;
  }

  return {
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
        ...(signal ? { signal } : {}),
      });

      const [promptTokens, completionTokens] = await Promise.all([
        countTokens(prompt, instructions),
        countTokens(result.text),
      ]);
      const finishReason = FinishReason.openAIValue(
        FinishReasonResolver.resolve({
          hasToolCalls: false,
          completionTokens,
          maxTokens: options?.maxTokens,
        }),
      );

      return {
        content: result.text,
        finishReason,
        usage: {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
        },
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
        ...(signal ? { signal } : {}),
      });

      let fullContent = "";

      for await (const chunk of chunks) {
        if (signal?.aborted) {
          throw new Error("Request aborted");
        }
        fullContent += chunk.text;
        yield { kind: "delta", text: chunk.text };
      }

      const [promptTokens, completionTokens] = await Promise.all([
        countTokens(prompt, instructions),
        countTokens(fullContent),
      ]);
      const finishReason = FinishReason.openAIValue(
        FinishReasonResolver.resolve({
          hasToolCalls: false,
          completionTokens,
          maxTokens: options?.maxTokens,
        }),
      );

      yield {
        kind: "done",
        finishReason,
        usage: {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
        },
      };
    },
  };
}

export const FmServeInferenceService = createFmServeInferenceService();
