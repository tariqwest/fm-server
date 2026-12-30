// ============================================================================
// request-budget.ts — What a live scorecard may send, and a hard stop on it.
//
// `pcc` draws on a small daily allowance shared with everything else the
// signed-in Apple ID does. A live run therefore prints how many model requests
// it plans to make, and a counter on the fm-serve adapter refuses to go past
// the cap. Every request passes that adapter, including hidden retrieval hops
// and rate-limit retries, so the count is what is really sent.
// ============================================================================

import * as fmServe from "fm-serve-anywhere";
import type { FmModel } from "fm-serve-anywhere";
import { resolveContextConfig } from "../../../src/server/context/config.js";
import { FmServeInferenceService } from "../../../src/server/fm-serve/FmServeInferenceService.js";
import { CONTEXT_SUITE, type ContextCase } from "../context-suite.js";
import type { ModelCall } from "./failure-record.js";
import {
  type AgentScenario,
  type EvalCompression,
  type EvalStrategy,
  LIVE_SCENARIOS,
} from "./scenarios.js";

/** Default cap for `pcc`: half of the roughly 140 prompts a day it allows. */
export const PCC_REQUEST_CAP = 70;

/** Rate-limited requests are not retried on `pcc`: each retry spends quota. */
export function maxRateLimitRetries(model: unknown): number {
  return model === "pcc" ? 0 : 2;
}

// MARK: - Run selection

export type EvalSet = "core" | "full";
export type ContextMode = "off" | "lite" | "filler" | "virtualize";

export interface AgentMode {
  strategy: EvalStrategy;
  compression: EvalCompression;
}

const CONTEXT_MODES: ContextMode[] = ["off", "lite", "filler", "virtualize"];

/** Baseline, then each progressive pipeline stage on the same scenarios. */
const AGENT_MODES: AgentMode[] = [
  { strategy: "none", compression: "off" },
  { strategy: "compact", compression: "off" },
  { strategy: "compact", compression: "lite" },
  { strategy: "compact", compression: "filler" },
  { strategy: "virtualize", compression: "ccr" },
];

/** Small enough that its worst case stays under PCC_REQUEST_CAP. */
const CORE = {
  contextCases: ["multi-hop-red-key", "aggregation-vendors", "exact-quote-incident"],
  contextModes: ["off", "virtualize"] as ContextMode[],
  scenarios: ["decisive-diff-hunk"],
  agentModes: AGENT_MODES.filter(
    (mode) => mode.compression === "lite" || mode.strategy === "virtualize",
  ),
};

export interface EvalSelection {
  set: EvalSet;
  contextCases: ContextCase[];
  contextModes: ContextMode[];
  scenarios: AgentScenario[];
  agentModes: AgentMode[];
}

/**
 * Cases and modes for a run. `system` defaults to everything and `pcc` to the
 * core set. FM_SERVER_EVAL_CASE picks one case or scenario from either suite.
 */
export function selectEvals(
  model: FmModel,
  env: Record<string, string | undefined> = process.env,
): EvalSelection {
  const set = env.FM_SERVER_EVAL_SET ?? (model === "pcc" ? "core" : "full");
  if (set !== "core" && set !== "full") {
    throw new Error(`FM_SERVER_EVAL_SET must be 'core' or 'full', got '${set}'`);
  }
  const only = env.FM_SERVER_EVAL_CASE;
  const pick = <T extends { id: string }>(items: T[], core: string[]): T[] =>
    items.filter((item) => (only ? item.id === only : set === "full" || core.includes(item.id)));
  const selection: EvalSelection = {
    set,
    contextCases: pick(CONTEXT_SUITE, CORE.contextCases),
    contextModes: set === "full" ? CONTEXT_MODES : CORE.contextModes,
    scenarios: pick(LIVE_SCENARIOS, CORE.scenarios),
    agentModes: set === "full" ? AGENT_MODES : CORE.agentModes,
  };
  if (selection.contextCases.length + selection.scenarios.length === 0) {
    throw new Error(`Unknown FM_SERVER_EVAL_CASE '${only}'`);
  }
  return selection;
}

// MARK: - Request counts

export interface RequestCount {
  /** Efficient tool use, one hidden hop per virtualize turn, no retries. */
  expected: number;
  /** Every step, hop, and retry used. */
  worst: number;
}

export interface RequestPlan {
  context: RequestCount;
  agent: RequestCount;
  total: RequestCount;
}

export function planRequests(model: FmModel, selection: EvalSelection): RequestPlan {
  const attempts = 1 + maxRateLimitRetries(model);
  const maxHops = resolveContextConfig().maxInternalHops;
  const count = (turns: { expected: number; worst: number }, virtualize: boolean) => ({
    expected: turns.expected * (virtualize ? 2 : 1),
    worst: turns.worst * (virtualize ? 1 + maxHops : 1) * attempts,
  });
  const sum = (counts: RequestCount[]): RequestCount => ({
    expected: counts.reduce((total, item) => total + item.expected, 0),
    worst: counts.reduce((total, item) => total + item.worst, 0),
  });

  const context = sum(
    selection.contextCases.flatMap(() =>
      selection.contextModes.map((mode) => count({ expected: 1, worst: 1 }, mode === "virtualize")),
    ),
  );
  const agent = sum(
    selection.scenarios.flatMap((scenario) => {
      const phases = scenario.followUp === undefined ? 1 : 2;
      const turns = { expected: scenario.expectedSteps, worst: scenario.maxSteps * phases };
      return selection.agentModes.map((mode) => count(turns, mode.strategy === "virtualize"));
    }),
  );
  return { context, agent, total: sum([context, agent]) };
}

/** FM_SERVER_EVAL_MAX_REQUESTS, else the `pcc` default. `system` is uncapped. */
export function requestCap(
  model: FmModel,
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.FM_SERVER_EVAL_MAX_REQUESTS;
  if (raw === undefined || raw === "") {
    return model === "pcc" ? PCC_REQUEST_CAP : Number.POSITIVE_INFINITY;
  }
  const cap = Number(raw);
  if (!Number.isInteger(cap) || cap < 1) {
    throw new Error(`FM_SERVER_EVAL_MAX_REQUESTS must be a positive integer, got '${raw}'`);
  }
  return cap;
}

export function describePlan(
  model: FmModel,
  selection: EvalSelection,
  plan: RequestPlan,
  cap: number,
): string {
  const line = (name: string, count: RequestCount) =>
    `  ${name.padEnd(14)} ${String(count.expected).padStart(5)} expected ${String(count.worst).padStart(5)} worst case`;
  return [
    `Planned ${model} requests (${selection.set} set), hidden hops and retries included:`,
    line("context suite", plan.context),
    line("agent loop", plan.agent),
    line("both", plan.total),
    Number.isFinite(cap)
      ? `  The run stops after ${cap} requests (FM_SERVER_EVAL_MAX_REQUESTS).`
      : "  No request cap (set FM_SERVER_EVAL_MAX_REQUESTS to add one).",
  ].join("\n");
}

// MARK: - Enforcement

export interface RequestBudget {
  cap: number;
  sent: number;
  /** Every request sent, in order, with the model's unmodified reply. */
  calls: ModelCall[];
}

type Adapter = Pick<typeof FmServeInferenceService, "respond" | "stream">;

/**
 * Count and record every call on the adapter, and refuse the ones past the cap.
 * The refusal happens before anything is sent. Returns a function that restores the adapter.
 */
export function enforceBudget(
  budget: RequestBudget,
  adapter: Adapter = FmServeInferenceService,
): () => void {
  const { respond, stream } = adapter;
  const spend = () => {
    if (budget.sent >= budget.cap) {
      throw new Error(`Evaluation request cap of ${budget.cap} reached; request not sent`);
    }
    budget.sent += 1;
    const call: ModelCall = { reply: "" };
    budget.calls.push(call);
    return call;
  };
  const recordFailure = async (call: ModelCall, err: unknown, prompt: string, system?: string) => {
    call.error = err instanceof Error ? err.message : String(err);
    // A refused request reports no usage, so size its prompt with the tokenizer.
    const counted = await fmServe
      .countTokens(prompt, system ? { instructions: system } : undefined)
      .catch(() => undefined);
    if (counted) call.promptTokens = counted.count;
  };
  adapter.respond = async (...args) => {
    const call = spend();
    try {
      const result = await respond(...args);
      call.reply = result.content;
      call.promptTokens = result.usage.promptTokens;
      return result;
    } catch (err) {
      await recordFailure(call, err, args[0], args[1]);
      throw err;
    }
  };
  adapter.stream = async function* (...args) {
    const call = spend();
    try {
      for await (const event of stream(...args)) {
        if (event.kind === "delta") call.reply += event.text;
        else call.promptTokens = event.usage.promptTokens;
        yield event;
      }
    } catch (err) {
      await recordFailure(call, err, args[0], args[1]);
      throw err;
    }
  };
  return () => {
    adapter.respond = respond;
    adapter.stream = stream;
  };
}

export function budgetStopReason(budget: RequestBudget): string | undefined {
  return budget.sent >= budget.cap ? `the ${budget.cap}-request cap was used up` : undefined;
}

let shared: RequestBudget | undefined;

/** One budget per process, so both scorecards in a run share the cap. */
export function sharedBudget(cap: number): RequestBudget {
  if (!shared) {
    shared = { cap, sent: 0, calls: [] };
    enforceBudget(shared);
  }
  return shared;
}
