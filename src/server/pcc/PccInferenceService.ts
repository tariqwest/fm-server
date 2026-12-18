// ============================================================================
// PccInferenceService.ts — Adapter for Private Cloud Compute inference via
// fm-access-pcc. Wraps fm-access-pcc's respond() and streaming respond() into the same
// InferenceRespondResult / InferenceStreamEvent shapes used by the on-device
// InferenceService so that Session and app.ts can treat both backends uniformly.
// ============================================================================

import { countTokens as fmCountTokens, respond as fmRespond } from "fm-access-pcc";
import { FinishReason, FinishReasonResolver } from "../chat/FinishReasonResolver.js";
import type { InferenceRespondResult, InferenceStreamEvent } from "../sdk/InferenceService.js";

export interface PccRespondOptions {
  temperature?: number;
  maxTokens?: number;
  seed?: number;
}

async function countTokens(text: string, instructions?: string): Promise<number> {
  const result = await fmCountTokens(text, instructions ? { instructions } : undefined);
  return result.count;
}

export const PccInferenceService = {
  async respond(
    prompt: string,
    instructions?: string,
    options?: PccRespondOptions,
  ): Promise<InferenceRespondResult> {
    const result = await fmRespond(prompt, {
      model: "pcc",
      instructions,
      stream: false,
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
    instructions?: string,
    options?: PccRespondOptions,
    signal?: AbortSignal,
  ): AsyncGenerator<InferenceStreamEvent, void, void> {
    const chunks = fmRespond(prompt, {
      model: "pcc",
      instructions,
      stream: true,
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
} as const;
