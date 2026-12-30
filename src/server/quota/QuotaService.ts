// ============================================================================
// QuotaService.ts — Adapter for `fm quota-usage` via fm-serve-anywhere.
// Normalizes the library's per-model report into OpenAI-facing entries with a
// stable status enum. `status` is derived from the raw usage text when the
// installed fm-serve-anywhere release predates the structured field.
//
// `fm quota-usage` exits non-zero whenever a model cannot report a quota, and
// fm-serve-anywhere rejects on that exit code while discarding stdout — the
// only place the reason is printed. A failed library call therefore falls back
// to running the CLI directly, so `/v1/quota-usage` explains *why* a model is
// unavailable instead of reporting a bare `fm exited with code 1`.
// ============================================================================

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as fmServe from "fm-serve-anywhere";
import type { FmModel } from "fm-serve-anywhere";

const execFileAsync = promisify(execFile);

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

export interface FmCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Runs the `fm` CLI without rejecting on a non-zero exit code. */
export type FmCommandRunner = (args: string[]) => Promise<FmCommandResult>;

export interface QuotaUsageServiceOptions {
  /** Injectable CLI runner; defaults to the `fm` binary on PATH. */
  runFm?: FmCommandRunner;
}

export function createQuotaUsageService(
  client?: FmServeQuotaClient,
  options: QuotaUsageServiceOptions = {},
) {
  // Resolve the library export lazily so module mocks that omit quota helpers
  // cannot break unrelated routes at import time.
  const quotaClient: FmServeQuotaClient = client ?? {
    getQuotaUsage: (...args) => fmServe.getQuotaUsage(...args),
  };
  const runFm = options.runFm ?? runFmCli;
  // An injected client without an injected runner means the caller owns CLI
  // access (unit tests); never spawn a real subprocess in that case.
  const canRecover = client === undefined || options.runFm !== undefined;

  return {
    async list(model?: FmModel): Promise<QuotaUsageEntry[]> {
      try {
        const rows = (await quotaClient.getQuotaUsage(model)) as RawQuotaUsage[];
        return toEntries(rows);
      } catch (err) {
        if (!canRecover) throw err;
        // The CLI prints the per-model status on stdout/stderr and still exits
        // non-zero for unavailable models, so parse the output we can reach.
        const failure = await runFm(quotaArgs(model));
        const rows = parseQuotaUsage(`${failure.stdout}\n${failure.stderr}`);
        const selected = model ? rows.filter((row) => row.model === model) : rows;
        if (selected.length > 0) return toEntries(selected);
        throw withCliDetail(err, failure);
      }
    },
  };
}

export type QuotaUsageService = ReturnType<typeof createQuotaUsageService>;

function quotaArgs(model?: FmModel): string[] {
  return model ? ["quota-usage", "--model", model] : ["quota-usage"];
}

async function runFmCli(args: string[]): Promise<FmCommandResult> {
  const bin = process.env.FM_BIN_PATH?.trim() || process.env.FM_BIN?.trim() || "fm";
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout: 20_000,
      maxBuffer: 1024 * 1024,
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (err) {
    const failure = err as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    return {
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? failure.message ?? "",
      exitCode: typeof failure.code === "number" ? failure.code : 1,
    };
  }
}

/** Mirrors fm-serve-anywhere's parsing for the CLI fallback. */
function parseQuotaUsage(output: string): RawQuotaUsage[] {
  const rows: RawQuotaUsage[] = [];
  for (const line of output.split("\n")) {
    const [, rawModel, rawUsage] = line.match(/^\s*(system|pcc):\s*(.+)$/i) ?? [];
    if (!rawModel || !rawUsage) continue;
    rows.push({ model: rawModel.toLowerCase(), usage: rawUsage.trim() });
  }
  return rows;
}

function toEntries(rows: RawQuotaUsage[]): QuotaUsageEntry[] {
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
}

/** Keep the original failure and append the CLI's explanation when it has one. */
function withCliDetail(err: unknown, failure: FmCommandResult): Error {
  const base = err instanceof Error ? err.message : String(err);
  const detail = stripAnsi(`${failure.stderr}\n${failure.stdout}`)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !base.includes(line))
    .join(" | ");
  return new Error(detail ? `${base}: ${detail}` : base);
}

function normalizeStatus(status: string | undefined, usage: string): QuotaUsageStatus {
  const value = stripAnsi(status ?? usage)
    .trim()
    .toLowerCase();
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
const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-?]*[ -/]*[@-~]`, "g");

function stripAnsi(value: string): string {
  return value.replace(ANSI_ESCAPE, "");
}

// MARK: - PCC availability

export interface PccStatus {
  available: boolean;
  limitReached: boolean;
  /** ISO timestamp from fm serve; present even while quota remains. */
  resetsAt?: string;
  reason?: string;
}

/** Reports whether `pcc` can run now. Never runs inference or spends quota. */
export type PccStatusProbe = (signal?: AbortSignal) => Promise<PccStatus>;

export interface PccHealthClient {
  fmServeHealth: typeof fmServe.fmServeHealth;
  getAvailableModels: typeof fmServe.getAvailableModels;
}

/** `quota` is present at runtime but absent from the published health type. */
type HealthModel = {
  name: string;
  available: boolean;
  reason?: string;
  quota?: { limit_reached?: boolean; resets_at?: string };
};

/**
 * Read PCC state from the `fm serve` health payload. `fm quota-usage` is not
 * used here: outside Terminal it reports PCC as unavailable even when the
 * Terminal-hosted socket can run it.
 */
export function createPccStatusProbe(client?: PccHealthClient): PccStatusProbe {
  // Resolved lazily for the same reason as the quota client above.
  const health: PccHealthClient = client ?? {
    fmServeHealth: (...args) => fmServe.fmServeHealth(...args),
    getAvailableModels: (...args) => fmServe.getAvailableModels(...args),
  };
  const readPcc = async (signal?: AbortSignal): Promise<HealthModel | undefined> => {
    const payload = await health.fmServeHealth(undefined, signal);
    return (payload?.models as HealthModel[] | undefined)?.find((entry) => entry.name === "pcc");
  };

  return async (signal) => {
    try {
      let entry = await readPcc(signal);
      if (!entry) {
        // Listing models auto-starts fm serve when it is not running yet.
        const [listed] = await health.getAvailableModels("pcc");
        entry = (await readPcc(signal)) ?? (listed && { name: "pcc", ...listed });
      }
      return {
        available: entry?.available ?? false,
        limitReached: entry?.quota?.limit_reached ?? false,
        resetsAt: entry?.quota?.resets_at,
        reason: entry ? entry.reason : "fm serve did not report the pcc model",
      };
    } catch (err) {
      return {
        available: false,
        limitReached: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  };
}
