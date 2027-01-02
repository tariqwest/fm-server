// ============================================================================
// diagnostics.ts — Quota context for the live evaluation harness.
//
// When fm-serve reports a model as unavailable the eval prints why. Two
// in-process sources cover it: `GET /v1/quota-usage` reports each model's
// status plus the CLI's explanation (the route reads the `fm quota-usage`
// output directly when the library rejects on a non-zero exit), and the
// `fm serve` health payload carries the quota reset time. Every probe is
// best-effort — these helpers never throw — so they are safe to await from a
// test file that uses top-level await.
//
// `resolveLiveTarget` and `quotaStopReason` gate both live scorecards, so the
// `system` and `pcc` runs share one availability and quota policy.
// ============================================================================

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fmServe from "fm-serve-anywhere";
import type { FmModel } from "fm-serve-anywhere";
import { closeAppContext, createApp } from "../../../src/server/app.js";
import {
  defaultOutputReserveForWindow,
  resolveModelWindow,
} from "../../../src/server/context/config.js";
import type { InferenceService } from "../../../src/server/sdk/InferenceService.js";
import { describeUsageByDevice, readPccUsage } from "../pcc-stand-in/pcc-usage.js";
import {
  type EvalSelection,
  type RequestBudget,
  budgetStopReason,
  dailyRefusalReason,
  describePlan,
  effectiveCap,
  evalLedger,
  planRequests,
  requestCap,
  selectEvals,
  sharedBudget,
} from "./request-budget.js";

// Bun's `mock.module` is process-wide and other unit tests replace
// `fm-serve-anywhere` with a partial module, so resolve health lazily through a
// namespace import instead of a named binding that would fail to link.
type HealthProbe = () => Promise<{ models?: unknown[] } | null>;
const fmServeHealth = (fmServe as { fmServeHealth?: HealthProbe }).fmServeHealth;
type AvailabilityProbe = () => Promise<Array<{
  model: FmModel;
  available: boolean;
  reason?: string;
}> | null>;
const fmServeAvailable = (fmServe as { fmServeAvailable?: AvailabilityProbe }).fmServeAvailable;

interface QuotaRow {
  model: string;
  status: string;
  usage: string;
}

/** `quota` is present at runtime but absent from the published health type. */
type HealthQuota = {
  limit_reached?: boolean;
  approaching_limit?: boolean;
  resets_at?: string;
};

type HealthModel = {
  name: string;
  available: boolean;
  reason?: string;
  quota?: HealthQuota;
};

function stubInference(): InferenceService {
  return {
    contextSize: 4096,
    tokenCountForPrompt: async (text: string) => Math.ceil(text.length / 4),
    tokenCountForResponse: async (text: string) => Math.ceil(text.length / 4),
    openSession: () => {
      throw new Error("quota diagnostics never open a session");
    },
  } as unknown as InferenceService;
}

/** Collapse whitespace so the report stays one line per probe. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Query the quota route exactly as an HTTP client would. */
async function quotaFromEndpoint(model: FmModel): Promise<{ rows: QuotaRow[]; error?: string }> {
  const cacheDir = await mkdtemp(join(tmpdir(), `fm-agent-quota-${model}-`));
  let app: ReturnType<typeof createApp> | undefined;
  try {
    app = createApp({ inference: stubInference(), contextCacheDir: cacheDir });
    const response = await app.request(`/v1/quota-usage?model=${model}`);
    const body = (await response.json().catch(() => null)) as {
      data?: QuotaRow[];
      error?: { message?: string };
    } | null;
    if (!response.ok || body?.error) {
      return {
        rows: [],
        error: body?.error?.message ? oneLine(body.error.message) : `HTTP ${response.status}`,
      };
    }
    return { rows: body?.data ?? [] };
  } catch (err) {
    return { rows: [], error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (app) closeAppContext(app);
    await rm(cacheDir, { recursive: true, force: true });
  }
}

async function healthEntry(model: FmModel): Promise<HealthModel | undefined> {
  if (typeof fmServeHealth !== "function") return undefined;
  try {
    const health = await fmServeHealth();
    return ((health?.models ?? []) as HealthModel[]).find((item) => item.name === model);
  } catch {
    return undefined;
  }
}

/** Surface the quota block (`limit_reached`, `resets_at`) from `fm serve`. */
async function healthQuota(model: FmModel): Promise<string | undefined> {
  const entry = await healthEntry(model);
  if (!entry) return undefined;
  const parts = [`available=${entry.available}`];
  if (entry.quota?.limit_reached !== undefined) {
    parts.push(`limit_reached=${entry.quota.limit_reached}`);
  }
  if (entry.quota?.approaching_limit !== undefined) {
    parts.push(`approaching_limit=${entry.quota.approaching_limit}`);
  }
  if (entry.quota?.resets_at) parts.push(`resets_at=${entry.quota.resets_at}`);
  const reason = entry.reason ? ` — ${oneLine(entry.reason)}` : "";
  return `fm serve health (${model}): ${parts.join(" ")}${reason}`;
}

/**
 * Why a live run must not send another request, or undefined to continue.
 * PCC spends the signed-in Apple ID's quota, so a run stops when the limit is
 * close, not only once it is reached.
 */
export async function quotaStopReason(model: FmModel): Promise<string | undefined> {
  const quota = (await healthEntry(model))?.quota;
  // The passive experiment records `approaching_limit` as evidence but never
  // stops on it — only an exhausted or refused quota ends sends.
  const state = quota?.limit_reached ? "reached" : undefined;
  if (!state) return undefined;
  return `${model} quota is ${state}${quota?.resets_at ? `; it resets at ${quota.resets_at}` : ""}`;
}

export interface LiveTarget {
  model: FmModel;
  contextWindow: number;
  outputReserve: number;
  available: boolean;
  selection: EvalSelection;
  budget: RequestBudget;
}

/** Why the row that just errored was cut short, if the cap or quota did it. */
export async function interruptionReason(target: LiveTarget): Promise<string | undefined> {
  if (target.budget.refused) return budgetStopReason(target.budget);
  return quotaStopReason(target.model);
}

/** Why the run must stop before the next row: request cap first, then quota. */
export async function liveStopReason(target: LiveTarget): Promise<string | undefined> {
  return budgetStopReason(target.budget) ?? (await quotaStopReason(target.model));
}

/** Whether a requested live run can start now. Prints the reason when it cannot. */
export async function liveModelReady(label: string, model: FmModel): Promise<boolean> {
  const status = (await fmServeAvailable?.())?.find((entry) => entry.model === model);
  const blocked =
    status?.available === true
      ? await quotaStopReason(model)
      : (status?.reason ?? "fm-serve did not report the model as available");
  if (!blocked) return true;
  const reason = blocked.trim().replace(/\.+$/, "");
  console.log(`Skipping live ${label} (${model}): ${reason}.\n${await describeModelQuota(model)}`);
  return false;
}

/**
 * Resolve the model a live scorecard runs on (FM_SERVER_EVAL_MODEL) and whether
 * it can run now. A requested run first prints how many model requests it plans
 * to make, then the reason if it has to be skipped.
 */
export async function resolveLiveTarget(label: string, defaultModel: FmModel): Promise<LiveTarget> {
  const requested = process.env.FM_SERVER_EVAL === "1";
  const name = process.env.FM_SERVER_EVAL_MODEL ?? defaultModel;
  if (name !== "system" && name !== "pcc") {
    throw new Error(`FM_SERVER_EVAL_MODEL must be 'system' or 'pcc', got '${name}'`);
  }
  const contextWindow = resolveModelWindow(name, "fmServe");
  const selection = selectEvals(name);
  const requestedCap = requestCap(name);
  const target: LiveTarget = {
    model: name,
    contextWindow,
    outputReserve: defaultOutputReserveForWindow(contextWindow),
    available: false,
    selection,
    budget: { model: name, cap: requestedCap, sent: 0, refused: false, calls: [] },
  };
  if (!requested) return target;
  const ledger = name === "pcc" ? evalLedger() : undefined;
  // The per-run override can never exceed what the daily (Apple-reported reset or midnight EST) ledger has left.
  const cap = effectiveCap(name, ledger);
  const plan = planRequests(name, selection);
  console.log(`\n${describePlan(name, selection, plan, requestedCap, ledger)}`);
  if (ledger) {
    console.log(describeUsageByDevice(readPccUsage()));
  }
  if (ledger) {
    const refusal = dailyRefusalReason(plan, cap, ledger);
    if (refusal) {
      console.log(`Skipping live ${label} (${name}): ${refusal}. Nothing was sent.`);
      return target;
    }
  }

  if (!(await liveModelReady(label, name))) return target;
  return { ...target, available: true, budget: sharedBudget(name, cap, ledger) };
}

/** Best-effort multi-line quota report for one model. Never throws. */
export async function describeModelQuota(model: FmModel): Promise<string> {
  const lines: string[] = [];
  const endpoint = await quotaFromEndpoint(model);

  if (endpoint.error) {
    lines.push(`GET /v1/quota-usage?model=${model} failed: ${endpoint.error}`);
  } else if (endpoint.rows.length === 0) {
    lines.push(`GET /v1/quota-usage?model=${model} returned no rows`);
  } else {
    for (const row of endpoint.rows) {
      const usage = row.usage ? ` — ${oneLine(row.usage)}` : "";
      lines.push(`GET /v1/quota-usage (${row.model}): ${row.status}${usage}`);
    }
  }

  const health = await healthQuota(model);
  if (health) lines.push(health);

  return lines.join("\n");
}
