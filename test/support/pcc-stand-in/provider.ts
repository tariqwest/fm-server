// ============================================================================
// provider.ts — Buffered client for any OpenAI-compatible chat endpoint.
//
// Replies are fetched whole. fm-serve-anywhere treats a stream that breaks off
// as a finished answer, so passing a provider's stream through would let a
// network fault be scored as something the model said.
// ============================================================================

import type { StandInConfig, StandInModel } from "./config.js";
import { type ChatMessage, type SpendGuard, costOf } from "./limits.js";
import {
  type WireToken,
  type WireToolCall,
  callsAsText,
  rawText,
  thoughtText,
} from "./native-calls.js";
import { type Upstream, readUpstream } from "./upstream.js";

const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 3;
const TIMEOUT_MS = 280_000;

export interface ProviderReply {
  text: string;
  promptTokens: number;
  completionTokens: number;
  /** Undefined when neither the provider nor the config gives a price. */
  costUsd?: number;
  /** False when the provider reported no usage and the size was estimated. */
  measured: boolean;
  /** The model produced hidden reasoning although it should be off. */
  thinking: boolean;
  /** The host dropped a tool call from the text, and it was put back as JSON. */
  rebuiltCall: boolean;
  /** What came back in place of an answer, kept when there is no text or some thinking. */
  oddReply?: string;
  /** The reply hit the output limit. */
  cutOff: boolean;
  upstream: Upstream;
}

/** A failure of the provider or the run, never of the model's answer. */
export class ProviderError extends Error {}

/** The run used up its request cap or spending limit. */
export class SpendStoppedError extends ProviderError {}

export interface Provider {
  model: StandInModel;
  host: string;
  /** Kept only so prompts can be checked for it. */
  secret?: string;
  complete(
    messages: ChatMessage[],
    options: { promptTokens: number; maxTokens: number; guard: SpendGuard; signal?: AbortSignal },
  ): Promise<ProviderReply>;
}

export interface ProviderOptions {
  config: StandInConfig;
  model: StandInModel;
  /** Left out for a provider that needs none. */
  apiKey?: string;
  /** Wait before the second attempt; doubled for the third. */
  retryDelayMs?: number;
}

export function createProvider(options: ProviderOptions): Provider {
  const { config, model, apiKey } = options;
  const retryDelayMs = options.retryDelayMs ?? 2_000;

  return {
    model,
    host: new URL(config.baseUrl).host,
    secret: apiKey,

    async complete(messages, { promptTokens, maxTokens, guard, signal }) {
      // Tokenizers differ, so allow for the provider counting more than `fm` does.
      const worst = costOf(model, {
        promptTokens: promptTokens * 1.5,
        completionTokens: maxTokens,
      });
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;
      for (let attempt = 1; ; attempt += 1) {
        const settle = guard.reserve(worst);
        if (!settle) throw new SpendStoppedError(guard.stopReason);
        let status: number | undefined;
        try {
          const response = await fetch(`${config.baseUrl}/chat/completions`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              ...model.extraBody,
              model: model.id,
              messages,
              stream: false,
              max_tokens: maxTokens,
            }),
            // Following a redirect could hand the key to another host.
            redirect: "error",
            signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), ...(signal ? [signal] : [])]),
          });
          status = response.status;
          if (response.ok) {
            const reply = readReply(await response.json(), response.headers, model, promptTokens);
            settle(reply.costUsd ?? 0);
            return reply;
          }
          settle(0);
        } catch (err) {
          // The provider may have run a request whose reply was lost.
          settle(costOf(model, { promptTokens, completionTokens: 0 }) ?? 0);
          if (signal?.aborted) throw new ProviderError("the client cancelled the request");
          if (err instanceof ProviderError) throw err;
        }
        const retryable = status === undefined || status === 200 || RETRYABLE.has(status);
        if (!retryable || attempt >= MAX_ATTEMPTS) {
          throw new ProviderError(describeFailure(status, config.apiKeyEnv, attempt));
        }
        await Bun.sleep(retryDelayMs * 2 ** (attempt - 1));
      }
    },
  };
}

/** Provider bodies can echo a request, so only the status is reported. */
function describeFailure(
  status: number | undefined,
  keyEnv: string | undefined,
  attempts: number,
): string {
  const tries = attempts > 1 ? ` after ${attempts} tries` : "";
  if (status === 401 || status === 403) {
    return keyEnv
      ? `the provider rejected the API key (status ${status}); check ${keyEnv}`
      : `the provider wants an API key (status ${status}); name its variable in apiKeyEnv`;
  }
  if (status === 402) return "the provider account has no credit (status 402)";
  if (status === 404) return "the provider does not know this address or model (status 404)";
  if (status === undefined || status === 200) return `the provider gave no usable reply${tries}`;
  return `the provider returned status ${status}${tries}`;
}

interface WireReply {
  model?: string;
  provider?: unknown;
  system_fingerprint?: string | null;
  error?: unknown;
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | null;
      reasoning?: unknown;
      reasoning_content?: unknown;
      tool_calls?: WireToolCall[] | null;
    };
    logprobs?: { content?: WireToken[] | null } | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    cost?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
  };
}

function readReply(
  raw: unknown,
  headers: Headers,
  model: StandInModel,
  promptTokens: number,
): ProviderReply {
  const body = raw as WireReply | null;
  const choice = body?.choices?.[0];
  if (!body || body.error || !choice?.message) throw new Error("no choices");
  const content = choice.message.content ?? "";
  const written = rawText(choice.logprobs?.content);
  const calls = callsAsText(choice.message.tool_calls, written);
  // Some hosts put thinking in the answer and report no reasoning tokens for it.
  const thought = /^\s*<(think|thought|thinking)>\s*(?!<\/\1>)\S/.test(content);
  const { usage } = body;
  const measured =
    typeof usage?.prompt_tokens === "number" && typeof usage.completion_tokens === "number";
  const tokens = {
    promptTokens: usage?.prompt_tokens ?? promptTokens,
    completionTokens: usage?.completion_tokens ?? Math.ceil(content.length / 3),
  };
  const thinking = Boolean(
    thought ||
      choice.message.reasoning ||
      choice.message.reasoning_content ||
      // Hosts also count the two tokens of an empty thought, so look inside if possible.
      (written === undefined
        ? usage?.completion_tokens_details?.reasoning_tokens
        : thoughtText(written)),
  );
  const odd = thinking || content.trim() === "";
  return {
    text: calls ? `${content}\n${calls}`.trim() : content,
    rebuiltCall: calls !== undefined,
    ...tokens,
    costUsd: typeof usage?.cost === "number" ? usage.cost : costOf(model, tokens),
    measured,
    thinking,
    oddReply: odd
      ? JSON.stringify({ choice: { ...choice, logprobs: undefined }, usage, written }).slice(
          0,
          4_000,
        )
      : undefined,
    cutOff: choice.finish_reason === "length",
    upstream: readUpstream(body, headers, model.id),
  };
}
