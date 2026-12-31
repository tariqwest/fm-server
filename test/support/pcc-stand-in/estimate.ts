// ============================================================================
// estimate.ts — What a stand-in run should cost, worked out before it starts.
// ============================================================================

import type { RequestPlan } from "../agent-eval/request-budget.js";
import type { StandInModel } from "./config.js";
import { PCC_WINDOW, costOf, pccDelayMs } from "./limits.js";

/**
 * Average prompt per request, set a little high on purpose. Context-suite prompts
 * measured 620 to 1,220 tokens on average with `--fake`. The agent figure is the
 * middle of the `pcc` virtualize replay, where prompts start at 16,697 to 18,014
 * tokens and peak at 26,051; the other strategies send less at the start.
 */
const PROMPT_TOKENS = { context: 1_500, agent: 22_000 };
/** Assumed average reply; most are one tool call or a short answer. */
const REPLY_TOKENS = 500;

export interface CostEstimate {
  requests: { expected: number; worst: number };
  tokens: { input: number; output: number };
  /** Both prices are undefined when the config gives none. */
  expectedUsd?: number;
  /** Every request used, each filling the window with a long reply. */
  worstUsd?: number;
  /** Model time with `--pace`; without it, the provider's own speed decides. */
  pacedMinutes: number;
}

/** For `runs` runs of the same plan. */
export function estimateRun(plan: RequestPlan, model: StandInModel, runs = 1): CostEstimate {
  const usage = (promptTokens: number, completionTokens: number) => ({
    promptTokens,
    completionTokens,
  });
  const contextReply = usage(PROMPT_TOKENS.context, REPLY_TOKENS);
  const agentReply = usage(PROMPT_TOKENS.agent, REPLY_TOKENS);
  const worstReply = usage(PCC_WINDOW - 4_000, 4_000);
  const minutes = (reply: { promptTokens: number; completionTokens: number }) =>
    pccDelayMs(reply.promptTokens, reply.completionTokens) / 60_000;
  const tokens = {
    input:
      runs *
      (plan.context.expected * PROMPT_TOKENS.context + plan.agent.expected * PROMPT_TOKENS.agent),
    output: runs * plan.total.expected * REPLY_TOKENS,
  };
  const worstEach = costOf(model, worstReply);
  return {
    requests: { expected: runs * plan.total.expected, worst: runs * plan.total.worst },
    tokens,
    expectedUsd: costOf(model, usage(tokens.input, tokens.output)),
    worstUsd: worstEach === undefined ? undefined : runs * plan.total.worst * worstEach,
    pacedMinutes:
      runs *
      (plan.context.expected * minutes(contextReply) + plan.agent.expected * minutes(agentReply)),
  };
}

export function formatUsd(value: number | undefined): string {
  return value === undefined ? "price unknown" : `$${value.toFixed(2)}`;
}

export function formatTokens(count: number): string {
  return count.toLocaleString("en-US");
}
