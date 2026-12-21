// ============================================================================
// QuotaService.ts — Adapter for `fm quota-usage` via fm-serve-anywhere.
// Normalizes the library's per-model report into OpenAI-facing entries with a
// stable status enum. `status` is derived from the raw usage text when the
// installed fm-serve-anywhere release predates the structured field.
// ============================================================================

import * as fmServe from "fm-serve-anywhere";
import type { FmModel } from "fm-serve-anywhere";

export type QuotaUsageStatus = "available" | "not_applicable" | "unavailable";

export interface QuotaUsageEntry {
  model: FmModel;
  status: QuotaUsageStatus;
  usage: string;
}

export interface FmServeQuotaClient {
  getQuotaUsage: typeof fmServe.getQuotaUsage;
}

/** Raw row from fm-serve-anywhere; `status` is absent before v2.1. */
type RawQuotaUsage = {
  model?: string;
  usage: string;
  status?: string;
};

export function createQuotaUsageService(client?: FmServeQuotaClient) {
  // Resolve the library export lazily so module mocks that omit quota helpers
  // cannot break unrelated routes at import time.
  const quotaClient: FmServeQuotaClient = client ?? {
    getQuotaUsage: (...args) => fmServe.getQuotaUsage(...args),
  };

  return {
    async list(model?: FmModel): Promise<QuotaUsageEntry[]> {
      const rows = (await quotaClient.getQuotaUsage(model)) as RawQuotaUsage[];
      return rows
        .filter(
          (row): row is RawQuotaUsage & { model: FmModel } =>
            row.model === "system" || row.model === "pcc",
        )
        .map((row) => {
          const usage = stripAnsi(row.usage).trim();
          return {
            model: row.model,
            usage,
            status: normalizeStatus(row.status, usage),
          };
        });
    },
  };
}

export type QuotaUsageService = ReturnType<typeof createQuotaUsageService>;

function normalizeStatus(status: string | undefined, usage: string): QuotaUsageStatus {
  const value = stripAnsi(status ?? usage).trim().toLowerCase();
  if (value.startsWith("unavailable")) return "unavailable";
  if (
    value.startsWith("not-applicable") ||
    value.startsWith("not_applicable") ||
    value.startsWith("not applicable")
  ) {
    return "not_applicable";
  }
  return "available";
}

/** Older library releases can pass through `fm`'s TTY color escapes. */
function stripAnsi(value: string): string {
  return value.replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "");
}
