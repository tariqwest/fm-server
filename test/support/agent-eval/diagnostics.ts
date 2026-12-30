// ============================================================================
// diagnostics.ts — Quota context for the live evaluation harness.
//
// When fm-serve reports a model as unavailable the eval prints why. Two
// in-process sources cover it: `GET /v1/quota-usage` reports each model's
// status plus the CLI's explanation (the route reads the `fm quota-usage`
// output directly when the library rejects on a non-zero exit), and the
// `fm serve` health payload carries the quota reset time. Every probe is
// best-effort — this helper never throws — so it is safe to await from a test
// file that uses top-level await.
// ============================================================================

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fmServe from "fm-serve-anywhere";
import type { FmModel } from "fm-serve-anywhere";
import { closeAppContext, createApp } from "../../../src/server/app.js";
import type { InferenceService } from "../../../src/server/sdk/InferenceService.js";

// Bun's `mock.module` is process-wide and other unit tests replace
// `fm-serve-anywhere` with a partial module, so resolve health lazily through a
// namespace import instead of a named binding that would fail to link.
type HealthProbe = () => Promise<{ models?: unknown[] } | null>;
const fmServeHealth = (fmServe as { fmServeHealth?: HealthProbe }).fmServeHealth;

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

/** Surface the quota block (`limit_reached`, `resets_at`) from `fm serve`. */
async function healthQuota(model: FmModel): Promise<string | undefined> {
  if (typeof fmServeHealth !== "function") return undefined;
  try {
    const health = await fmServeHealth();
    const models = (health?.models ?? []) as HealthModel[];
    const entry = models.find((item) => item.name === model);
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
  } catch {
    return undefined;
  }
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
