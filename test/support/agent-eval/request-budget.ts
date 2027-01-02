// ============================================================================
// request-budget.ts — What a live scorecard may send, and a hard stop on it.
//
// `pcc` draws on a small daily allowance shared with everything else the
// signed-in Apple ID does. Every real `pcc` request is written to a daily
// ledger that persists across runs, counted per quota day (Apple's reported
// reset when fresh, else midnight EST), so repeated runs together stay within
// the approved daily budget. A live run prints how many model requests it
// plans to make and how much of the daily budget is left, refuses before
// sending anything when the plan cannot fit, and a counter on the fm-serve
// adapter refuses to go past the cap. Every request passes that adapter,
// including hidden retrieval hops and rate-limit retries, so the count is
// what is really sent. `system` stays uncapped and uncounted.
//
// Real `pcc` requests are paced to a random interval between 5 and 30
// seconds, and a 429 rate limit is retried with an escalating backoff
// (15s → 30s → 60s → 90s, four retries) instead of failing the row. Stand-in
// runs keep their own pace: pacing keys off the serve socket, not the model
// name.
// ============================================================================

import { execSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as fmServe from "fm-serve-anywhere";
import type { FmModel } from "fm-serve-anywhere";
import { resolveContextConfig } from "../../../src/server/context/config.js";
import { FmServeInferenceService } from "../../../src/server/fm-serve/FmServeInferenceService.js";
import { CONTEXT_SUITE, type ContextCase } from "../context-suite.js";
import { standInHome } from "../pcc-stand-in/config.js";
import {
  type PccQuotaReport,
  type PccUsageEntry,
  pccUsagePath,
  readPccQuota,
  readPccUsage,
  recordPccUsage,
} from "../pcc-stand-in/pcc-usage.js";
import { PccLedger, describeQuotaReset, quotaResetAfter } from "../pcc-stand-in/recordings.js";
import type { ModelCall } from "./failure-record.js";
import {
  type AgentScenario,
  type EvalCompression,
  type EvalStrategy,
  LIVE_SCENARIOS,
} from "./scenarios.js";

/**
 * What Tariq approved on 2026-12-30 for eval runs: 100 `pcc` requests per day
 * (Apple's reported reset when fresh, else midnight EST), counted across
 * every eval run together. The ledger only stops the
 * harness from being the limiter; PCC's own allowance is unpublished and may
 * be as low as about 45 prompts a day, so the quota pre-flight still applies.
 */
export const PCC_EVAL_DAILY_CAP = 100;

/**
 * Tariq's 2026-12-31 stretch policy, revised ~09:16 ET: 100/day stays the
 * approved bookkeeping budget, and past 100 the balancer keeps sending —
 * paced, usage-logged, and marked stretch — with NO hard ceiling. The real
 * allowance is unknown (~140 by Tariq's estimate; apple-bench saw ~45 on a
 * 27.3 beta); it is measured passively from normal work: Apple's own quota
 * report is captured before every send, and every reply/refusal with its
 * token counts is logged. A send stops on the quota report's limit_reached or
 * on an observed refusal, which blocks runs until Apple's reset time. See
 * afm-context-virtualization/docs/pcc-quota-experiment.md.
 */

/** Beside the calibration ledger in `.stand-in/`, in its own file so the budgets never mix. */
export function evalLedgerPath(home: string = standInHome()): string {
  return join(home, "pcc-eval-ledger.txt");
}

export function evalLedger(
  path: string = evalLedgerPath(),
  now: () => number = Date.now,
): PccLedger {
  return new PccLedger(path, now, { perDay: PCC_EVAL_DAILY_CAP });
}

/**
 * HTTP-level retries for throttling on `system`. `pcc` returns 0 here: real
 * runs retry inside the adapter with pacing and escalating backoff (see
 * enforceBudget), and stand-in runs keep the no-retry rule — either way the
 * chat client must not retry on top.
 */
export function maxRateLimitRetries(model: unknown): number {
  return model === "pcc" ? 0 : 2;
}

// MARK: - PCC pacing and rate-limit backoff

/**
 * Tariq's 2026-12-31 pacing rule, revised ~13:35 ET: real `pcc` requests go
 * out at random intervals between 5 and 30 seconds, and a 429 rate limit is
 * retried with an escalating backoff instead of failing the row. Retries
 * count against the ledger like any send. The same schedule applies to every
 * agent and runner that sends to real PCC (eval scorecards, overflow reruns,
 * calibration).
 */
export const PCC_PACE_MIN_MS = 5_000;
export const PCC_PACE_MAX_MS = 30_000;

/** A random wait for the next real `pcc` send: 5–30 seconds inclusive. */
export function pccPaceMs(random: () => number = Math.random): number {
  const roll = Math.min(Math.max(random(), 0), 1);
  return Math.round(PCC_PACE_MIN_MS + roll * (PCC_PACE_MAX_MS - PCC_PACE_MIN_MS));
}
/** Backoff schedule after consecutive 429s: 15s, 30s, 60s, 90s. */
export const PCC_BACKOFF_SCHEDULE_MS = [15_000, 30_000, 60_000, 90_000] as const;
export const PCC_MAX_RATE_LIMIT_RETRIES = PCC_BACKOFF_SCHEDULE_MS.length;

/** Escalating delay before retry `attempt` (1-based) after a run of 429s. */
export function pccBackoffMs(attempt: number): number {
  const index = Math.min(Math.max(attempt, 1), PCC_BACKOFF_SCHEDULE_MS.length) - 1;
  return PCC_BACKOFF_SCHEDULE_MS[index] as number;
}

/**
 * Transient throttling only — never quota exhaustion (that waits for the daily
 * reset, not a backoff). Mirrors AfmError's text classification: fm-serve-
 * anywhere drops the HTTP status, so the message text is the signal.
 */
export function isRateLimitError(err: unknown): boolean {
  if ((err as { status?: number } | null)?.status === 429) return true;
  const text = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (/quota|usage limit|limit reached|limit_reached/.test(text)) return false;
  return /rate.?limit|http 429|\b429\b/.test(text);
}

/**
 * Marks a non-default FM_SERVE_ANYWHERE_SERVE_SOCK as REAL PCC (a remote
 * device reached through the Unix-socket bridge, e.g. `ssh -L` + `pcc:bridge`).
 * Without it, any non-default socket is treated as a stand-in or test double.
 */
export const PCC_REMOTE_ENV = "FM_SERVER_PCC_REMOTE";
/** Device label for the passive usage log and per-device refusal block. */
export const PCC_DEVICE_ENV = "PCC_DEVICE";

/**
 * True when this process sends to real PCC. Stand-in scorecard children point
 * FM_SERVE_ANYWHERE_SERVE_SOCK at the private stand-in socket; they must keep
 * their own pace and cost profile, so pacing and backoff stay off there.
 * A remote socket counts as real PCC only with FM_SERVER_PCC_REMOTE=1.
 */
export function pccPacingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env[PCC_REMOTE_ENV]?.trim() === "1") return true;
  const sock = env.FM_SERVE_ANYWHERE_SERVE_SOCK?.trim();
  // defaultFmServeSocket() honors the same override, so compare against the
  // env-free default; any other socket is a stand-in or a test double.
  return !sock || sock === fmServe.defaultFmServeSocket({});
}

/**
 * Env for planning a stand-in run: the scorecard children will point at the
 * private stand-in socket, so the plan must not count real-PCC 429 retries.
 */
export function standInPlanEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, FM_SERVE_ANYWHERE_SERVE_SOCK: "/stand-in", [PCC_REMOTE_ENV]: "" };
}

/**
 * Cross-agent pace marker beside the ledgers: the last real-PCC send time,
 * shared by every eval/runner process on this machine so the 5–30 second
 * pacing holds across agents, not just within one run. The daily (midnight
 * EST) ledger file is already the shared running budget; this file only
 * carries the pace.
 */
export function pccPacePath(home: string = standInHome()): string {
  return join(home, "pcc-pace.txt");
}

export function readPccPace(path: string = pccPacePath()): number {
  try {
    const time = Date.parse(readFileSync(path, "utf8").trim());
    return Number.isNaN(time) ? 0 : time;
  } catch {
    return 0;
  }
}

export function writePccPace(at: number, path: string = pccPacePath()): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, new Date(at).toISOString(), { mode: 0o600 });
  } catch {
    // A missing marker only relaxes pacing to the in-process floor; never
    // fail a run over the marker itself.
  }
}

// MARK: - Run selection

export type EvalSet = "core" | "full";
/** `virtualize` streams; `virtualize-buffered` sends the same request without streaming. */
export type ContextMode = "off" | "lite" | "filler" | "virtualize" | "virtualize-buffered";

export interface AgentMode {
  strategy: EvalStrategy;
  compression: EvalCompression;
}

const CONTEXT_MODES: ContextMode[] = ["off", "lite", "filler", "virtualize", "virtualize-buffered"];

export function isVirtualize(mode: ContextMode): boolean {
  return mode.startsWith("virtualize");
}

/** Baseline, then each progressive pipeline stage on the same scenarios. */
const AGENT_MODES: AgentMode[] = [
  { strategy: "none", compression: "off" },
  { strategy: "compact", compression: "off" },
  { strategy: "compact", compression: "lite" },
  { strategy: "compact", compression: "filler" },
  { strategy: "virtualize", compression: "ccr" },
];

/**
 * The rows worth spending scarce quota on, most informative first, because the
 * cap can stop the run before the last one. Virtualize goes before its
 * comparison row, and the context suite before the agent loop: its worst case
 * leaves the agent loop more requests than it is expected to need.
 */
const CORE = {
  contextCases: ["aggregation-vendors", "multi-hop-red-key", "exact-quote-incident"],
  contextModes: ["virtualize", "off"] as ContextMode[],
  scenarios: ["decisive-diff-hunk"],
  agentModes: [
    { strategy: "virtualize", compression: "ccr" },
    { strategy: "compact", compression: "lite" },
  ] as AgentMode[],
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
  const pick = <T extends { id: string }>(items: T[], core: string[]): T[] => {
    if (only) return items.filter((item) => item.id === only);
    if (set === "full") return items;
    return core.flatMap((id) => items.filter((item) => item.id === id));
  };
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
  /** Every step, hop, unusable-reply retry, and rate-limit retry used. */
  worst: number;
}

export interface RequestPlan {
  context: RequestCount;
  agent: RequestCount;
  total: RequestCount;
}

export function planRequests(
  model: FmModel,
  selection: EvalSelection,
  env: NodeJS.ProcessEnv = process.env,
): RequestPlan {
  // Real-PCC runs retry 429s with backoff; every retry is a ledgered send.
  const attempts =
    1 +
    (model === "pcc" && pccPacingEnabled(env)
      ? PCC_MAX_RATE_LIMIT_RETRIES
      : maxRateLimitRetries(model));
  const maxHops = resolveContextConfig().maxInternalHops;
  const count = (turns: { expected: number; worst: number }, virtualize: boolean) => ({
    expected: turns.expected * (virtualize ? 2 : 1),
    // The server asks once more per turn when a virtualize reply is unusable.
    worst: turns.worst * (virtualize ? 1 + maxHops + 1 : 1) * attempts,
  });
  const sum = (counts: RequestCount[]): RequestCount => ({
    expected: counts.reduce((total, item) => total + item.expected, 0),
    worst: counts.reduce((total, item) => total + item.worst, 0),
  });

  const context = sum(
    selection.contextCases.flatMap(() =>
      selection.contextModes.map((mode) => count({ expected: 1, worst: 1 }, isVirtualize(mode))),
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

/** The FM_SERVER_EVAL_MAX_REQUESTS override, or undefined. `system` is uncapped by default. */
export function requestCapOverride(
  env: Record<string, string | undefined> = process.env,
): number | undefined {
  const raw = env.FM_SERVER_EVAL_MAX_REQUESTS;
  if (raw === undefined || raw === "") return undefined;
  const cap = Number(raw);
  if (!Number.isInteger(cap) || cap < 1) {
    throw new Error(`FM_SERVER_EVAL_MAX_REQUESTS must be a positive integer, got '${raw}'`);
  }
  return cap;
}

/**
 * The per-run cap: FM_SERVER_EVAL_MAX_REQUESTS, else the daily eval budget on
 * `pcc`. The run's effective limit is min(this, the ledger's remaining
 * allowance); `system` without an override is uncapped.
 */
export function requestCap(
  model: FmModel,
  env: Record<string, string | undefined> = process.env,
): number {
  // Real PCC has no policy cap past the approved 100 — the passive limit
  // experiment lets Apple's own quota report stop it. Stand-in runs keep the
  // approved-budget semantics.
  const pccDefault =
    model !== "pcc"
      ? Number.POSITIVE_INFINITY
      : pccPacingEnabled(env)
        ? Number.POSITIVE_INFINITY
        : PCC_EVAL_DAILY_CAP;
  return requestCapOverride(env) ?? pccDefault;
}

/**
 * The balancer's remainder for real PCC: unbounded past the approved budget
 * (no hard ceiling) until Apple refuses inside the current quota window;
 * zero while that refusal is active, and the approved remainder on stand-ins.
 */
export function stretchRemaining(
  ledger: PccLedger,
  usagePath: string = pccUsagePath(),
  now: () => number = Date.now,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (!pccPacingEnabled(env)) return ledger.remaining();
  if (observedRefusalInWindow(ledger, usagePath, now)) return 0;
  return Number.POSITIVE_INFINITY;
}

/** The run's effective limit: the per-run cap can never exceed the daily remainder. */
export function effectiveCap(
  model: FmModel,
  ledger?: PccLedger,
  env: Record<string, string | undefined> = process.env,
): number {
  const cap = requestCap(model, env);
  return ledger ? Math.min(cap, stretchRemaining(ledger, pccUsagePath(), Date.now, env)) : cap;
}

export function describePlan(
  model: FmModel,
  selection: EvalSelection,
  plan: RequestPlan,
  cap: number,
  ledger?: PccLedger,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const line = (name: string, count: RequestCount) =>
    `  ${name.padEnd(14)} ${String(count.expected).padStart(5)} expected ${String(count.worst).padStart(5)} worst case`;
  const lines = [
    `Planned ${model} requests (${selection.set} set), hidden hops and retries included:`,
    line("context suite", plan.context),
    line("agent loop", plan.agent),
    line("both", plan.total),
  ];
  if (ledger) {
    const stretching = pccPacingEnabled(env);
    const remaining = stretchRemaining(ledger, pccUsagePath(), Date.now, env);
    const approved = ledger.remaining();
    const effective = Math.min(cap, remaining);
    const refusal = stretching ? activeRefusal(pccUsagePath()) : undefined;
    lines.push(
      `  Per-run cap     ${Number.isFinite(cap) ? `${cap} requests${requestCapOverride() ? " (FM_SERVER_EVAL_MAX_REQUESTS)" : ""}` : "none (no hard ceiling; FM_SERVER_EVAL_MAX_REQUESTS can add one)"}`,
      stretching
        ? `  Left today      ${approved} of ${PCC_EVAL_DAILY_CAP} approved per day (resets ${describeQuotaReset(ledger.quotaDay())}), across all eval runs (ledger)`
        : `  Left today      ${approved} of ${PCC_EVAL_DAILY_CAP} per day (resets ${describeQuotaReset(ledger.quotaDay())}), across all eval runs (ledger)`,
    );
    if (stretching) {
      lines.push(
        refusal
          ? `  Stretch         blocked since ${refusal.at}: Apple refused a request${refusal.quota?.resets_at ? `; quota resets ${refusal.quota.resets_at}` : " in this quota day"}`
          : `  Stretch         past ${PCC_EVAL_DAILY_CAP}: no ceiling — paced and usage-logged until Apple's quota report says limit_reached`,
      );
    }
    lines.push(
      `  Effective limit ${Number.isFinite(effective) ? `${effective} requests = min(per-run cap, left today${stretching ? " + stretch room" : ""})` : "none beyond the pace — Apple's quota report and an observed refusal stop the run"}`,
    );
    if (effective === 0) {
      lines.push(
        refusal
          ? `  Nothing will be sent. Apple refused a request${refusal.quota?.resets_at ? ` and the quota resets at ${refusal.quota.resets_at}` : " in this quota day"}.`
          : `  Nothing will be sent. The daily eval budget is used up; it is full again by ${ledger.fullDayAt().toISOString()}.`,
      );
    } else if (plan.total.expected > effective) {
      lines.push(
        `  REFUSED before sending: the plan needs about ${plan.total.expected} requests, more than the ${effective} allowed. Full allowance again by ${ledger.fullDayAt().toISOString()}.`,
      );
    } else if (plan.total.worst > effective) {
      lines.push("  The last rows may not run if the worst case is reached.");
    }
  } else {
    lines.push(
      Number.isFinite(cap)
        ? `  The run stops after ${cap} requests (FM_SERVER_EVAL_MAX_REQUESTS).${
            plan.total.worst > cap ? " The last rows may not run." : ""
          }`
        : "  No request cap (set FM_SERVER_EVAL_MAX_REQUESTS to add one).",
    );
  }
  return lines.join("\n");
}

/**
 * The plan-before-send gate: refuse the whole run before anything goes out
 * when the expected plan cannot fit the remaining daily allowance. Returns
 * the reason, or undefined when the run may start.
 */
export function dailyRefusalReason(
  plan: RequestPlan,
  effective: number,
  ledger: PccLedger,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const stretching = pccPacingEnabled(env);
  if (effective === 0) {
    if (!stretching) {
      return `the daily eval budget of ${PCC_EVAL_DAILY_CAP} requests per day (resets ${describeQuotaReset(ledger.quotaDay())}) is used up; it is full again by ${ledger.fullDayAt().toISOString()}`;
    }
    const refusal = activeRefusal(pccUsagePath());
    return refusal?.quota?.resets_at
      ? `Apple refused a request and reported the quota resets at ${refusal.quota.resets_at}; nothing is sent until then`
      : "Apple refused a request in this quota day; nothing is sent while that refusal stands";
  }
  if (plan.total.expected > effective) {
    return stretching
      ? `the plan needs about ${plan.total.expected} requests but the per-run cap allows ${effective}`
      : `the plan needs about ${plan.total.expected} requests but only ${effective} of the daily eval budget are left; the full ${PCC_EVAL_DAILY_CAP} are free again at ${ledger.fullDayAt().toISOString()} (${describeQuotaReset(ledger.quotaDay())})`;
  }
  return undefined;
}

/**
 * The active observed refusal, if any: an Apple refusal whose reported
 * resets_at is still in the future blocks every run on this machine until
 * that reset. A refusal without a reported reset falls back to the next quota
 * reset: Apple's reported reset when fresh, else midnight EST (05:00 UTC).
 * Once the reset passes, runs are allowed again (the next send re-checks
 * Apple's quota report before going out).
 */
export function activeRefusal(
  usagePath: string = pccUsagePath(),
  now: () => number = Date.now,
  device?: string,
): PccUsageEntry | undefined {
  const t = now();
  const wanted =
    (device ?? process.env[PCC_DEVICE_ENV]?.trim()) || undefined;
  const latest = [...readPccUsage(usagePath)]
    .filter(
      (entry) =>
        entry.outcome === "refused" && (entry.device || undefined) === wanted,
    )
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  for (const entry of latest) {
    const resetAt = entry.quota?.resets_at ? Date.parse(entry.quota.resets_at) : NaN;
    if (Number.isFinite(resetAt)) {
      if (t < resetAt) return entry;
    } else if (t < quotaResetAfter(Date.parse(entry.at), usagePath)) {
      return entry;
    }
  }
  return undefined;
}

/**
 * True when an observed refusal still blocks sends (see activeRefusal).
 */
export function observedRefusalInWindow(
  _ledger: PccLedger,
  usagePath: string = pccUsagePath(),
  now: () => number = Date.now,
  device?: string,
): boolean {
  return activeRefusal(usagePath, now, device) !== undefined;
}

/** Apple's own quota exhaustion, as opposed to transient throttling. */
export function isQuotaExhaustedError(err: unknown): boolean {
  const text = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return /quota|usage limit|limit reached|limit_reached/.test(text);
}

// MARK: - Enforcement

export interface RequestBudget {
  /** The only model this run may reach; `auto` or a bug must not spend PCC quota. */
  model: FmModel;
  cap: number;
  sent: number;
  /** True once a request was refused, which cuts the current row short. */
  refused: boolean;
  /** Every request sent, in order, with the model's unmodified reply. */
  calls: ModelCall[];
  /** Daily (Apple-reported reset or midnight EST) eval ledger; every real `pcc` request is written to it before sending. */
  ledger?: PccLedger;
  /** Why the ledger refused a request, when it did. */
  ledgerRefusal?: string;
  /** When the last real request went out; pacing waits from here. */
  lastSentAt?: number;
  /** Consecutive 429s; resets on any success. */
  rateLimitStreak?: number;
  /** Set when Apple itself refused a stretch send; stops every later run. */
  quotaObserved?: boolean;
  /** Which runner this is, for the usage log. */
  source?: string;
}

type Adapter = Pick<typeof FmServeInferenceService, "respond" | "stream">;

/** macOS memory-pressure level: 1 normal, 2 warning, 4 critical. */
function memoryPressure(): number {
  try {
    return Number(execSync("sysctl -n kern.memorystatus_vm_pressure_level").toString());
  } catch {
    return 1;
  }
}

export let calmPauses = 0;

/**
 * Wait out warning-level memory pressure before each live request, the same
 * pattern the E1 runner used: 10-second polls, up to two hours, then fail
 * loudly rather than pile requests onto a pressured machine.
 */
export async function calm(): Promise<void> {
  let polls = 0;
  while (memoryPressure() >= 2) {
    calmPauses += 1;
    if (polls++ > 720) throw new Error("memory pressure stayed at warning");
    await Bun.sleep(10_000);
  }
}

/**
 * Count and record every call on the adapter, and refuse the ones past the cap.
 * The refusal happens before anything is sent. Returns a function that restores the adapter.
 */
export function enforceBudget(
  budget: RequestBudget,
  adapter: Adapter = FmServeInferenceService,
  options: {
    pacing?: boolean;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    /** Memory-pressure wait; defaults to calm() for the live adapter and no-op for test doubles. */
    calm?: () => Promise<void>;
    /** Cross-agent pace marker; defaults to .stand-in/pcc-pace.txt. */
    pacePath?: string;
    /** Usage-log path; defaults to .stand-in/pcc-usage.jsonl. */
    usagePath?: string;
    /** Quota probe before stretch sends; defaults to fm serve health. */
    quotaProbe?: () => Promise<PccQuotaReport | undefined>;
    /** Stretch past the approved budget; defaults to real-PCC runs only. */
    stretch?: boolean;
    /** Random source for the 5–30 s pacing interval; defaults to Math.random. */
    random?: () => number;
  } = {},
): () => void {
  const { respond, stream } = adapter;
  // Pacing is for live runs; an injected adapter is a unit-test double and
  // keeps its deterministic timing unless the test opts in explicitly.
  const pacing = options.pacing ?? (adapter === FmServeInferenceService && pccPacingEnabled());
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const now = options.now ?? Date.now;
  const pacePath = options.pacePath ?? pccPacePath();
  const usagePath = options.usagePath ?? pccUsagePath();
  const random = options.random ?? Math.random;
  const quotaProbe = options.quotaProbe ?? (() => readPccQuota());
  // Real-PCC policy (stretch, quota probes, usage log) applies only to the
  // live adapter: an injected adapter is a unit-test double and must never
  // write the real usage log or honor ambient remote env flags.
  const stretchEnabled =
    options.stretch ?? (adapter === FmServeInferenceService && pccPacingEnabled());
  const calmGate =
    options.calm ?? (adapter === FmServeInferenceService ? calm : async () => {});
  const source = budget.source ?? "eval";
  /** Wait out the random 5–30 s pace (or a 429 backoff) before a send. */
  const paceGate = async () => {
    if (!pacing || budget.model !== "pcc") return;
    // The pace spans agents: whichever sent last, this process or another.
    const lastSent = Math.max(budget.lastSentAt ?? 0, readPccPace(pacePath));
    if (lastSent === 0) return;
    const backoff = budget.rateLimitStreak
      ? Math.max(PCC_PACE_MIN_MS, pccBackoffMs(budget.rateLimitStreak))
      : 0;
    const interval = backoff || pccPaceMs(random);
    const wait = lastSent + interval - now();
    if (wait > 0) await sleep(wait);
  };
  const sent = () => {
    budget.lastSentAt = now();
    // Only real paced runs share the cross-agent marker; unit doubles and
    // stand-ins must never touch it.
    if (pacing && budget.model === "pcc") writePccPace(budget.lastSentAt, pacePath);
  };
  const throttled = async (err: unknown) => {
    if (!pacing || budget.model !== "pcc" || !isRateLimitError(err)) throw err;
    budget.rateLimitStreak = (budget.rateLimitStreak ?? 0) + 1;
    if (budget.rateLimitStreak > PCC_MAX_RATE_LIMIT_RETRIES) throw err;
  };
  const answered = () => {
    budget.rateLimitStreak = 0;
  };
  const spend = (prompt: string, system: string | undefined, model: FmModel) => {
    if (model !== budget.model) {
      throw new Error(`Evaluation on ${budget.model} tried to reach ${model}; request not sent`);
    }
    if (budget.sent >= budget.cap) {
      budget.refused = true;
      throw new Error(`Evaluation request cap of ${budget.cap} reached; request not sent`);
    }
    // Failed and refused requests count too: PCC's own counting of them is unknown.
    let stretch = false;
    if (budget.ledger && model === "pcc" && stretchEnabled) {
      if (observedRefusalInWindow(budget.ledger, usagePath, now)) {
        budget.refused = true;
        budget.quotaObserved = true;
        budget.ledgerRefusal =
          "Apple already refused a stretch request in this quota period; waiting for its reset";
        throw new Error(`${budget.ledgerRefusal}; request not sent`);
      }
      if (!budget.ledger.spend()) {
        // Past the approved budget: keep going — no hard ceiling. Apple's own
        // quota report (probed before the send) and an observed refusal stop it.
        if (budget.quotaObserved) {
          budget.refused = true;
          budget.ledgerRefusal = "Apple reported the quota used up; stretch stops here";
          throw new Error(`${budget.ledgerRefusal}; request not sent`);
        }
        budget.ledger.recordStretch();
        stretch = true;
      }
    } else if (budget.ledger && model === "pcc" && !budget.ledger.spend()) {
      budget.refused = true;
      budget.ledgerRefusal = `the daily eval ledger of ${PCC_EVAL_DAILY_CAP} requests per day (resets ${describeQuotaReset(budget.ledger.quotaDay())}) is used up`;
      throw new Error(
        `Evaluation daily ledger of ${PCC_EVAL_DAILY_CAP} requests per day (resets ${describeQuotaReset(budget.ledger.quotaDay())}) is used up; request not sent`,
      );
    }
    budget.sent += 1;
    const call: ModelCall = {
      model,
      prompt,
      ...(system ? { instructions: system } : {}),
      reply: "",
      estimatedTokens: Math.ceil((prompt.length + (system?.length ?? 0)) / 4),
    };
    budget.calls.push(call);
    const windowCount = budget.ledger && model === "pcc" ? budget.ledger.usedToday() : 0;
    return { call, stretch, windowCount };
  };
  const recordFailure = async (call: ModelCall, err: unknown, prompt: string, system?: string) => {
    call.error = err instanceof Error ? err.message : String(err);
    // A refused request reports no usage, so size its prompt with the tokenizer.
    const counted = await fmServe
      .countTokens(prompt, system ? { instructions: system } : undefined)
      .catch(() => undefined);
    if (counted) call.promptTokens = counted.count;
  };
  /** The usage log is the passive experiment's evidence: real PCC sends only. */
  const logUsage = (entry: {
    stretch: boolean;
    windowCount: number;
    outcome: "reply" | "failed" | "refused";
    promptTokens?: number;
    completionTokens?: number;
    quota?: PccQuotaReport;
    error?: string;
  }) => {
    if (budget.model !== "pcc" || !budget.ledger || !stretchEnabled) return;
    recordPccUsage({ source, ...entry }, usagePath, now);
  };
  /**
   * Apple's own quota report is captured before every real send (cheap local
   * health read). limit_reached stops the send and is logged as the observed
   * ceiling; approaching_limit is recorded but does not stop anything.
   */
  const beforeSend = async (
    stretch: boolean,
    windowCount: number,
  ): Promise<PccQuotaReport | undefined> => {
    if (!stretchEnabled || budget.model !== "pcc") return undefined;
    const quota = await quotaProbe();
    if (quota?.limit_reached) {
      budget.quotaObserved = true;
      budget.refused = true;
      budget.ledgerRefusal = "Apple reported the quota used up";
      logUsage({
        stretch,
        windowCount,
        outcome: "refused",
        quota,
        error: budget.ledgerRefusal,
      });
      throw new Error(`${budget.ledgerRefusal}; request not sent`);
    }
    return quota;
  };
  adapter.respond = async (...args) => {
    await calmGate();
    for (;;) {
      await paceGate();
      const { call, stretch, windowCount } = spend(args[0], args[1], args[2]);
      const quota = await beforeSend(stretch, windowCount);
      sent();
      try {
        const result = await respond(...args);
        call.reply = result.content;
        call.promptTokens = result.usage.promptTokens;
        answered();
        logUsage({
          stretch,
          windowCount,
          outcome: "reply",
          promptTokens: result.usage.promptTokens,
          completionTokens: result.usage.completionTokens,
          quota,
        });
        return result;
      } catch (err) {
        await recordFailure(call, err, args[0], args[1]);
        const exhausted = isQuotaExhaustedError(err);
        if (exhausted) {
          budget.quotaObserved = true;
          budget.refused = true;
          budget.ledgerRefusal = "Apple refused the request: quota used up";
        }
        logUsage({
          stretch,
          windowCount,
          outcome: exhausted ? "refused" : "failed",
          promptTokens: call.promptTokens,
          quota,
          error: call.error,
        });
        if (exhausted) throw err;
        await throttled(err);
      }
    }
  };
  adapter.stream = async function* (...args) {
    await calmGate();
    for (;;) {
      await paceGate();
      const { call, stretch, windowCount } = spend(args[0], args[1], args[2]);
      const quota = await beforeSend(stretch, windowCount);
      sent();
      // Deltas already yielded cannot be un-sent; only retry before any text.
      let emitted = false;
      let completionTokens: number | undefined;
      try {
        for await (const event of stream(...args)) {
          if (event.kind === "delta") {
            call.reply += event.text;
            emitted = true;
          } else {
            call.promptTokens = event.usage.promptTokens;
            completionTokens = event.usage.completionTokens;
          }
          yield event;
        }
        answered();
        logUsage({
          stretch,
          windowCount,
          outcome: "reply",
          promptTokens: call.promptTokens,
          completionTokens,
          quota,
        });
        return;
      } catch (err) {
        await recordFailure(call, err, args[0], args[1]);
        const exhausted = isQuotaExhaustedError(err);
        if (exhausted) {
          budget.quotaObserved = true;
          budget.refused = true;
          budget.ledgerRefusal = "Apple refused the request: quota used up";
        }
        logUsage({
          stretch,
          windowCount,
          outcome: exhausted ? "refused" : "failed",
          promptTokens: call.promptTokens,
          quota,
          error: call.error,
        });
        if (emitted || exhausted) throw err;
        await throttled(err);
      }
    }
  };
  return () => {
    adapter.respond = respond;
    adapter.stream = stream;
  };
}

export function budgetStopReason(budget: RequestBudget): string | undefined {
  if (budget.ledgerRefusal) return budget.ledgerRefusal;
  return budget.sent >= budget.cap ? `the ${budget.cap}-request cap was used up` : undefined;
}

/**
 * State plainly which rows a stopped run covers. An interrupted row used some
 * requests but was not scored, so it must not be read as a failure.
 */
export function describePartialRun(
  reason: string,
  rows: string[],
  finished: string[],
  interrupted?: string,
): string {
  const notRun = rows.filter((row) => row !== interrupted && !finished.includes(row));
  return [
    `PARTIAL RESULTS: ${reason}. Scores cover only the finished rows.`,
    `  finished (${finished.length} of ${rows.length}): ${finished.join(", ") || "none"}`,
    `  interrupted, not scored: ${interrupted ?? "none"}`,
    `  not run: ${notRun.join(", ") || "none"}`,
  ].join("\n");
}

let shared: RequestBudget | undefined;

/** One budget per process, so both scorecards in a run share the cap. */
export function sharedBudget(model: FmModel, cap: number, ledger?: PccLedger): RequestBudget {
  if (!shared) {
    shared = { model, cap, sent: 0, refused: false, calls: [], ...(ledger ? { ledger } : {}) };
    enforceBudget(shared);
  }
  return shared;
}
