// ============================================================================
// pcc-usage.ts — The observed-usage log behind the passive quota experiment.
//
// Every real-PCC send is appended here with what fm serve's health reported
// around it (quota flags, resets_at) and the token usage the reply carried.
// Requests past the approved budget are marked stretch; an Apple refusal is
// recorded as an observed ceiling. `summarizeUsage` derives, from these
// timestamps alone, usage in the quota period (anchored on resets_at), in the
// trailing hour and minute, plus the proven reach and observed ceiling that
// bracket the real limit. See
// afm-context-virtualization/docs/pcc-quota-experiment.md for the method.
// ============================================================================

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { standInHome } from "./config.js";
import { quotaDayStart, quotaNextReset } from "./recordings.js";

export interface PccQuotaReport {
  limit_reached?: boolean;
  approaching_limit?: boolean;
  resets_at?: string;
}

export interface PccUsageEntry {
  at: string;
  /** Which runner sent it: eval, calibration, or a named agent. */
  source: string;
  /** Device label (PCC_DEVICE) when the send went to another device's pool. */
  device?: string;
  /** Ledger count for the quota day (Apple-reported reset when fresh, else midnight EST) at send time (this send included). */
  windowCount: number;
  /** True when the send went past the approved daily budget. */
  stretch: boolean;
  promptTokens?: number;
  completionTokens?: number;
  outcome: "reply" | "failed" | "refused";
  /** Apple's own quota report just before the send, when reachable. */
  quota?: PccQuotaReport;
  error?: string;
}

export function pccUsagePath(home: string = standInHome()): string {
  return join(home, "pcc-usage.jsonl");
}

export function recordPccUsage(
  entry: Omit<PccUsageEntry, "at">,
  path: string = pccUsagePath(),
  now: () => number = Date.now,
): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const device = entry.device ?? (process.env.PCC_DEVICE?.trim() || undefined);
    const row = { at: new Date(now()).toISOString(), ...entry, ...(device ? { device } : {}) };
    appendFileSync(path, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  } catch {
    // The usage log is evidence, not a gate; never fail a run over it.
  }
}

export function readPccUsage(path: string = pccUsagePath()): PccUsageEntry[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as PccUsageEntry);
}

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

/** Counts and token sums for one span of the usage log. */
export interface WindowUsage {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

/** What the log showed at one refusal: the bracketing evidence for the limit. */
export interface RefusalObservation {
  at: string;
  source: string;
  error?: string;
  quota?: PccQuotaReport;
  /** Usage inside the quota period containing the refusal (reset-anchored, else the EST day). */
  quotaPeriod: WindowUsage;
  trailingHour: WindowUsage;
  trailingMinute: WindowUsage;
  /** Reset anchor used, when Apple reported one. */
  periodResetsAt?: string;
}

export interface UsageSummary {
  windowHours: number;
  requests: number;
  stretchRequests: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  refusals: number;
  lastHour: WindowUsage;
  lastMinute: WindowUsage;
  /** Usage in the current quota period, anchored on the latest resets_at when known. */
  quotaPeriod?: WindowUsage & { resetsAt?: string; start?: string };
  /** Highest quota-period usage that still got a reply: at least this much is allowed. */
  provenReach: { requests: number; totalTokens: number };
  /** Lowest quota-period usage at which Apple refused: at most this much is allowed. */
  observedCeiling?: { requests: number; totalTokens: number };
  refusalObservations: RefusalObservation[];
  latestQuota?: PccQuotaReport;
}

function emptyUsage(): WindowUsage {
  return { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 };
}

function usageBetween(
  entries: PccUsageEntry[],
  fromMs: number,
  toMs: number,
): WindowUsage {
  const usage = emptyUsage();
  for (const entry of entries) {
    const at = Date.parse(entry.at);
    if (at < fromMs || at > toMs) continue;
    usage.requests += 1;
    usage.promptTokens += entry.promptTokens ?? 0;
    usage.completionTokens += entry.completionTokens ?? 0;
  }
  usage.totalTokens = usage.promptTokens + usage.completionTokens;
  return usage;
}

/**
 * The quota period containing `at`: Apple's reset clock is reported as
 * `resets_at`, so the period is the 24h ending there. Prefer the entry's own
 * report; fall back to the nearest known reset anchor that contains `at`.
 */
function periodFor(
  entry: PccUsageEntry,
  entries: PccUsageEntry[],
): { start: number; end: number; resetsAt?: string } {
  const at = Date.parse(entry.at);
  const own = entry.quota?.resets_at ? Date.parse(entry.quota.resets_at) : NaN;
  if (Number.isFinite(own) && own >= at && own - at <= DAY_MS) {
    return { start: own - DAY_MS, end: own, resetsAt: entry.quota?.resets_at };
  }
  for (const other of entries) {
    const reset = other.quota?.resets_at ? Date.parse(other.quota.resets_at) : NaN;
    if (Number.isFinite(reset) && at > reset - DAY_MS && at <= reset) {
      return { start: reset - DAY_MS, end: reset, resetsAt: other.quota?.resets_at };
    }
  }
  // No reset reported anywhere: assume the quota day resets at midnight EST.
  return { start: quotaDayStart(at), end: quotaNextReset(at) };
}

/**
 * Passive-experiment summary. Everything is derived from the log's own
 * timestamps and token fields, so it works across agents and processes.
 */
export function summarizeUsage(
  entries: PccUsageEntry[],
  windowHours = 24,
  now: () => number = Date.now,
): UsageSummary {
  const t = now();
  const sorted = [...entries].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const recent = usageBetween(sorted, t - windowHours * HOUR_MS, t);
  const refusals = sorted.filter((entry) => entry.outcome === "refused");
  const refusalObservations: RefusalObservation[] = refusals.map((entry) => {
    const at = Date.parse(entry.at);
    const period = periodFor(entry, sorted);
    return {
      at: entry.at,
      source: entry.source,
      ...(entry.error ? { error: entry.error } : {}),
      ...(entry.quota ? { quota: entry.quota } : {}),
      quotaPeriod: usageBetween(sorted, period.start, at),
      trailingHour: usageBetween(sorted, at - HOUR_MS, at),
      trailingMinute: usageBetween(sorted, at - MINUTE_MS, at),
      ...(period.resetsAt ? { periodResetsAt: period.resetsAt } : {}),
    };
  });

  // Proven reach: usage in each period at a reply still granted by Apple.
  let provenReach = { requests: 0, totalTokens: 0 };
  for (const entry of sorted) {
    if (entry.outcome !== "reply") continue;
    const period = periodFor(entry, sorted);
    const used = usageBetween(sorted, period.start, Date.parse(entry.at));
    provenReach = {
      requests: Math.max(provenReach.requests, used.requests),
      totalTokens: Math.max(provenReach.totalTokens, used.totalTokens),
    };
  }

  // Observed ceiling: the least usage in a period that drew a refusal.
  let observedCeiling: { requests: number; totalTokens: number } | undefined;
  for (const observation of refusalObservations) {
    const candidate = {
      requests: observation.quotaPeriod.requests,
      totalTokens: observation.quotaPeriod.totalTokens,
    };
    observedCeiling = observedCeiling
      ? {
          requests: Math.min(observedCeiling.requests, candidate.requests),
          totalTokens: Math.min(observedCeiling.totalTokens, candidate.totalTokens),
        }
      : candidate;
  }

  // Current quota period: anchored on the most recent reported resets_at.
  let quotaPeriod: UsageSummary["quotaPeriod"] | undefined;
  const anchored = [...sorted].reverse().find((entry) => entry.quota?.resets_at);
  if (anchored?.quota?.resets_at) {
    const reset = Date.parse(anchored.quota.resets_at);
    if (Number.isFinite(reset)) {
      quotaPeriod = {
        ...usageBetween(sorted, reset - DAY_MS, t),
        resetsAt: anchored.quota.resets_at,
        start: new Date(reset - DAY_MS).toISOString(),
      };
    }
  }

  const latestQuota = [...sorted].reverse().find((entry) => entry.quota)?.quota;
  return {
    windowHours,
    requests: recent.requests,
    stretchRequests: sorted.filter(
      (entry) => entry.stretch && Date.parse(entry.at) >= t - windowHours * HOUR_MS,
    ).length,
    promptTokens: recent.promptTokens,
    completionTokens: recent.completionTokens,
    totalTokens: recent.totalTokens,
    refusals: refusalObservations.length,
    lastHour: usageBetween(sorted, t - HOUR_MS, t),
    lastMinute: usageBetween(sorted, t - MINUTE_MS, t),
    ...(quotaPeriod ? { quotaPeriod } : {}),
    provenReach,
    ...(observedCeiling ? { observedCeiling } : {}),
    refusalObservations,
    ...(latestQuota ? { latestQuota } : {}),
  };
}

const fmtUsage = (usage: WindowUsage) =>
  `${usage.requests} req / ${usage.totalTokens} tok`;

/** One printable block for run plans, reports and the experiment tracker. */
export function describeUsage(summary: UsageSummary): string {
  const lines = [
    `Observed PCC usage (last ${summary.windowHours}h): ${fmtUsage({ requests: summary.requests, promptTokens: summary.promptTokens, completionTokens: summary.completionTokens, totalTokens: summary.totalTokens })}, ${summary.stretchRequests} past the approved budget`,
    `  Trailing    1h: ${fmtUsage(summary.lastHour)} | 1m: ${fmtUsage(summary.lastMinute)}`,
  ];
  if (summary.quotaPeriod) {
    lines.push(
      `  Quota period since ${summary.quotaPeriod.start ?? "?"} (resets ${summary.quotaPeriod.resetsAt ?? "?"}): ${fmtUsage(summary.quotaPeriod)}`,
    );
  }
  lines.push(
    `  Proven reach   up to ${summary.provenReach.requests} req / ${summary.provenReach.totalTokens} tok in a quota period (a reply was still granted)`,
  );
  if (summary.observedCeiling) {
    lines.push(
      `  Observed ceiling  Apple refused at ${summary.observedCeiling.requests} req / ${summary.observedCeiling.totalTokens} tok in a quota period`,
    );
  } else {
    lines.push("  Observed ceiling  no refusal observed yet");
  }
  for (const refusal of summary.refusalObservations.slice(-5)) {
    lines.push(
      `  Refusal ${refusal.at} (${refusal.source}): period ${fmtUsage(refusal.quotaPeriod)}; trailing 1h ${fmtUsage(refusal.trailingHour)}; 1m ${fmtUsage(refusal.trailingMinute)}${refusal.error ? `; ${refusal.error}` : ""}`,
    );
  }
  if (summary.latestQuota) {
    lines.push(`  Latest quota report: ${JSON.stringify(summary.latestQuota)}`);
  }
  return lines.join("\n");
}

/** Per-device summaries: quota pools are per device, so brackets are too. */
export function summarizeByDevice(
  entries: PccUsageEntry[],
  windowHours = 24,
  now: () => number = Date.now,
): Array<{ device: string; summary: UsageSummary }> {
  const groups = new Map<string, PccUsageEntry[]>();
  for (const entry of entries) {
    const label = entry.device?.trim() || "local";
    const list = groups.get(label) ?? [];
    list.push(entry);
    groups.set(label, list);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([device, list]) => ({ device, summary: summarizeUsage(list, windowHours, now) }));
}

/** Read-out split by device pool (for plans and the tracker). */
export function describeUsageByDevice(
  entries: PccUsageEntry[],
  windowHours = 24,
  now: () => number = Date.now,
): string {
  return summarizeByDevice(entries, windowHours, now)
    .map(
      ({ device, summary }) =>
        `Device ${device}:\n${describeUsage(summary)
          .split("\n")
          .map((line) => `  ${line}`)
          .join("\n")}`,
    )
    .join("\n");
}

/** Read fm serve's health and pull the pcc quota fields; never throws. */
export async function readPccQuota(socket?: string): Promise<PccQuotaReport | undefined> {
  try {
    const { defaultFmServeSocket } = await import("fm-serve-anywhere");
    const response = await fetch("http://localhost/health", {
      unix: socket ?? defaultFmServeSocket(),
      signal: AbortSignal.timeout(5_000),
    });
    const { models } = (await response.json()) as {
      models?: Array<{ name: string; quota?: PccQuotaReport }>;
    };
    return models?.find((model) => model.name === "pcc")?.quota;
  } catch {
    return undefined;
  }
}