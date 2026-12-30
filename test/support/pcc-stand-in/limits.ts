// ============================================================================
// limits.ts — What PCC enforces, what a run may spend, and what may be sent.
//
// The window, framing, and speed are facts about the service, so they are
// applied in code instead of being asked of the substitute model.
// ============================================================================

import { homedir } from "node:os";
import { countTokens } from "fm-serve-anywhere";
import type { StandInModel } from "./config.js";

export interface ChatMessage {
  role: string;
  content: string;
}

export const PCC_WINDOW = 32_768;
/** Tokens PCC adds around a prompt, per the fm-proxy audit. */
export const PCC_FRAMING_TOKENS = 53;

/** Output speed reported by apple-bench. */
const PCC_OUTPUT_TOKENS_PER_SECOND = 74.9;
/** Fits fm-proxy's readings of 11 to 16 seconds for prompts of 24k to 32k tokens. */
const PCC_PROMPT_TOKENS_PER_SECOND = 2_100;

/**
 * Estimated time PCC takes for a whole reply: about 8 to 9 seconds of reading
 * for a 17k to 18k prompt and 12 for 26k. Not measured on PCC itself.
 */
export function pccDelayMs(promptTokens: number, completionTokens: number): number {
  return (
    1000 *
    (promptTokens / PCC_PROMPT_TOKENS_PER_SECOND + completionTokens / PCC_OUTPUT_TOKENS_PER_SECOND)
  );
}

export type TokenCounter = (prompt: string, instructions?: string) => Promise<number>;

const fmTokenCounter: TokenCounter = async (prompt, instructions) =>
  (await countTokens(prompt, instructions ? { instructions } : undefined)).count;

/**
 * Tokens a prompt takes up on PCC. A token covers at least one byte, so a prompt
 * with fewer bytes than the window must fit. Those skip the tokenizer, which
 * needs about 6 seconds for 30,000 tokens, and return a rough size instead.
 */
export async function promptSize(
  messages: ChatMessage[],
  count: TokenCounter = fmTokenCounter,
): Promise<number> {
  const bytes = messages.reduce((total, item) => total + Buffer.byteLength(item.content), 0);
  if (bytes + PCC_FRAMING_TOKENS <= PCC_WINDOW) return Math.ceil(bytes / 4) + PCC_FRAMING_TOKENS;
  const join = (system: boolean) =>
    messages
      .filter((item) => (item.role === "system") === system)
      .map((item) => item.content)
      .join("\n");
  return (await count(join(false), join(true) || undefined)) + PCC_FRAMING_TOKENS;
}

// MARK: - Spending

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
}

/** Undefined when the config gives no price. */
export function costOf(
  model: Pick<StandInModel, "inputPerMTok" | "outputPerMTok">,
  usage: TokenUsage,
): number | undefined {
  if (model.inputPerMTok === undefined || model.outputPerMTok === undefined) return undefined;
  return (
    (usage.promptTokens * model.inputPerMTok + usage.completionTokens * model.outputPerMTok) / 1e6
  );
}

/**
 * Hard stop on requests and dollars. Money is set aside for the largest reply a
 * request allows before it is sent, so a run cannot pass its limit. With an
 * unknown price only the request cap holds.
 */
export class SpendGuard {
  requests = 0;
  spentUsd = 0;
  /** Why the run stopped, once something was turned away. */
  stopReason: string | undefined;
  private heldUsd = 0;

  constructor(
    readonly maxRequests: number,
    readonly maxUsd: number = Number.POSITIVE_INFINITY,
  ) {}

  /** Reserve one request. Returns how to settle it, or undefined when it may not be sent. */
  reserve(worstUsd = 0): ((actualUsd: number) => void) | undefined {
    if (this.requests >= this.maxRequests) {
      this.stopReason = `the cap of ${this.maxRequests} requests was used up`;
      return undefined;
    }
    if (this.spentUsd + this.heldUsd + worstUsd > this.maxUsd) {
      this.stopReason = `the next request could pass the $${this.maxUsd.toFixed(2)} spending limit`;
      return undefined;
    }
    this.requests += 1;
    this.heldUsd += worstUsd;
    let open = true;
    return (actualUsd) => {
      if (!open) return;
      open = false;
      this.heldUsd -= worstUsd;
      this.spentUsd += actualUsd;
    };
  }
}

// MARK: - Privacy

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

/** Why a prompt must stay on this Mac, or undefined when it may be sent. */
export function privateContent(
  messages: ChatMessage[],
  secrets: string[] = [],
): string | undefined {
  const text = messages.map((item) => item.content).join("\n");
  if (text.includes(homedir())) return "it contains a path in your home folder";
  if (secrets.some((secret) => secret && text.includes(secret))) return "it contains the API key";
  if (SECRET_PATTERNS.some((pattern) => pattern.test(text))) {
    return "it contains something that looks like a key";
  }
  return undefined;
}
