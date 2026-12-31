// ============================================================================
// pcc-usage.ts — The observed-usage log behind the stretching heuristic.
//
// Every real-PCC send is appended here with what fm serve's health reported
// around it (quota flags, resets_at) and the token usage the reply carried.
// Requests past the approved 100/24h budget are marked stretch, and an Apple
// refusal is recorded as the observed ceiling. Read it with `summarizeUsage`
// to estimate how far the real allowance goes beyond the approved budget.
// ============================================================================

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { standInHome } from "./config.js";

export interface PccQuotaReport {
  limit_reached?: boolean;
  approaching_limit?: boolean;
  resets_at?: string;
}

export interface PccUsageEntry {
  at: string;
  /** Which runner sent it: eval, calibration, or a named agent. */
  source: string;
  /** Ledger count in the rolling 24h window at send time (this send included). */
  windowCount: number;
  /** True when the send went past the approved 100/24h budget. */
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
    appendFileSync(path, `${JSON.stringify({ at: new Date(now()).toISOString(), ...entry })}\n`, {
      mode: 0o600,
    });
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

export interface UsageSummary {
  windowHours: number;
  requests: number;
  stretchRequests: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  refusals: number;
  /** Lowest rolling-24h count at which Apple refused: the observed ceiling. */
  observedCeiling?: number;
  /** Highest rolling-24h count that still got a reply: proven reachable. */
  provenReached: number;
  latestQuota?: PccQuotaReport;
}

/** Rolling-window totals for the stretching heuristic. */
export function summarizeUsage(
  entries: PccUsageEntry[],
  windowHours = 24,
  now: () => number = Date.now,
): UsageSummary {
  const cutoff = now() - windowHours * 3_600_000;
  const recent = entries.filter((entry) => Date.parse(entry.at) >= cutoff);
  const sum = (pick: (entry: PccUsageEntry) => number | undefined) =>
    recent.reduce((total, entry) => total + (pick(entry) ?? 0), 0);
  const refusals = recent.filter((entry) => entry.outcome === "refused");
  const answered = recent.filter((entry) => entry.outcome === "reply");
  return {
    windowHours,
    requests: recent.length,
    stretchRequests: recent.filter((entry) => entry.stretch).length,
    promptTokens: sum((entry) => entry.promptTokens),
    completionTokens: sum((entry) => entry.completionTokens),
    totalTokens: sum((entry) => entry.promptTokens) + sum((entry) => entry.completionTokens),
    refusals: refusals.length,
    ...(refusals.length
      ? { observedCeiling: Math.min(...refusals.map((entry) => entry.windowCount)) }
      : {}),
    provenReached: answered.reduce((max, entry) => Math.max(max, entry.windowCount), 0),
    ...(recent.at(-1)?.quota ? { latestQuota: recent.at(-1)?.quota } : {}),
  };
}

/** One printable block for run plans and reports. */
export function describeUsage(summary: UsageSummary): string {
  const lines = [
    `Observed PCC usage (last ${summary.windowHours}h): ${summary.requests} requests (${summary.stretchRequests} past the approved budget), ${summary.totalTokens} tokens (${summary.promptTokens} in / ${summary.completionTokens} out)`,
    `  Proven reachable: ${summary.provenReached} requests in a rolling 24h`,
  ];
  if (summary.observedCeiling !== undefined) {
    lines.push(`  Observed ceiling: Apple refused at ${summary.observedCeiling} in a rolling 24h`);
  }
  if (summary.latestQuota) {
    lines.push(`  Latest quota report: ${JSON.stringify(summary.latestQuota)}`);
  }
  return lines.join("\n");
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