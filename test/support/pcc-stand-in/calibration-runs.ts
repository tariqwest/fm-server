// ============================================================================
// calibration-runs.ts — Sends the frozen prompts and remembers what was sent.
//
// Each of the 40 PCC slots is sent at most once, ever. The log line that claims a
// slot is written before the prompt goes out, so a crash cannot send it twice.
// A transient 429 rate limit is the one exception to "nothing is retried": the
// same slot is re-sent after the project-wide escalating backoff (15/30/60/90 s,
// four retries), paced to the shared 15-second floor. Any other failure stops
// the run with the slot left without a reply.
// ============================================================================

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  PCC_MAX_RATE_LIMIT_RETRIES,
  PCC_PACE_MIN_MS,
  isRateLimitError,
  pccBackoffMs,
  pccPaceMs,
  pccPacePath,
  readPccPace,
  writePccPace,
} from "../agent-eval/request-budget.js";
import {
  CALIBRATION_PROMPTS,
  CALIBRATION_SLOTS,
  type CalibrationPrompt,
  type CalibrationSlot,
  promptById,
  tokenRange,
} from "./calibration-prompts.js";
import type { CalibrationReply } from "./calibration-report.js";
import { type SpendGuard, type TokenCounter, promptSize } from "./limits.js";
import type { Provider } from "./provider.js";
import { pccUsagePath, recordPccUsage } from "./pcc-usage.js";
import { APPROVED_PCC_PROMPTS, type PccCall, PccLedger, RecordingStore, lockPcc } from "./recordings.js";
import { type RequestRecord, startPccStandIn } from "./server.js";

// MARK: - Log

type Entry = { at: string; promptId: string; run: number; slot?: number } & (
  | { event: "sending" }
  | {
      event: "done";
      result: "reply" | "failed" | "not sent";
      reply?: CalibrationReply;
      detail?: string;
      firstTextMs?: number;
      /** Exact body, kept for failures too. */
      body?: string;
      system?: { macosBuild: string; fmVersion: string };
      quota?: { before?: PccQuota; after?: PccQuota };
      request?: RequestRecord;
    }
);

export class CalibrationLog {
  constructor(readonly path: string) {}

  add(entry: Entry): void {
    if (!existsSync(this.path)) {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      writeFileSync(this.path, "", { mode: 0o600 });
    }
    appendFileSync(this.path, `${JSON.stringify(entry)}\n`);
  }

  entries(): Entry[] {
    if (!existsSync(this.path)) return [];
    const lines = readFileSync(this.path, "utf8").split("\n").filter(Boolean);
    return lines.map((line) => JSON.parse(line) as Entry);
  }

  replies(): CalibrationReply[] {
    return this.entries().flatMap((entry) =>
      entry.event === "done" && entry.result === "reply" && entry.reply ? [entry.reply] : [],
    );
  }

  /** Slots that went out, or may have when a run was cut off. */
  usedSlots(): Set<number> {
    const used = new Set<number>();
    for (const { slot, ...entry } of this.entries()) {
      if (slot === undefined) continue;
      if (entry.event === "sending") used.add(slot);
      else if (entry.result === "not sent") used.delete(slot);
    }
    return used;
  }
}

export const pccLog = (dir: string) => new CalibrationLog(join(dir, "pcc.jsonl"));

/** What the next PCC run would send: the rest of the earliest unfinished batch. */
export function nextSlots(log: CalibrationLog, allowed: number): CalibrationSlot[] {
  const used = log.usedSlots();
  const open = CALIBRATION_SLOTS.filter(({ slot }) => !used.has(slot));
  return open.filter(({ batch }) => batch === open[0]?.batch).slice(0, allowed);
}

// MARK: - One prompt

const callFor = (prompt: CalibrationPrompt): PccCall => ({
  model: "pcc",
  messages: prompt.messages,
  // Streamed, because the time to the first words is one of the unknowns.
  stream: true,
});

async function send(socket: string, prompt: CalibrationPrompt): Promise<string> {
  const response = await fetch("http://localhost/v1/chat/completions", {
    unix: socket,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(callFor(prompt)),
    keepalive: false,
    signal: AbortSignal.timeout(900_000),
  });
  return response.text();
}

/** Text and error of a streamed or whole reply. */
export function readBody(body: string): { text: string; error?: string } {
  let text = "";
  let error: string | undefined;
  const events = body.startsWith("data:")
    ? body.split("\n").flatMap((line) => (line.startsWith("data:") ? [line.slice(5).trim()] : []))
    : [body];
  for (const event of events) {
    if (!event || event === "[DONE]") continue;
    const part = JSON.parse(event) as {
      error?: { message?: string };
      choices?: Array<{
        delta?: { content?: string; refusal?: string };
        message?: { content?: string; refusal?: string };
      }>;
    };
    if (part.error) error = part.error.message ?? "error without a message";
    const piece = part.choices?.[0]?.delta ?? part.choices?.[0]?.message;
    text += piece?.content ?? piece?.refusal ?? "";
  }
  return { text, error };
}

/** Apple's quota wording, for the usage log's refused/failed split. */
function isQuotaText(text: string): boolean {
  return /quota|usage limit|limit reached|limit_reached/i.test(text);
}

// MARK: - Real PCC

export interface PccQuota {
  limit_reached?: boolean;
  approaching_limit?: boolean;
  resets_at?: string;
}

/** PCC's quota as `fm serve` reports it, and why sending must stop, if it must. */
export async function checkQuota(socket: string): Promise<{ quota?: PccQuota; stop?: string }> {
  try {
    const response = await fetch("http://localhost/health", {
      unix: socket,
      signal: AbortSignal.timeout(5_000),
    });
    const { models } = (await response.json()) as {
      models?: Array<{ name: string; available?: boolean; quota?: PccQuota }>;
    };
    const pcc = models?.find((model) => model.name === "pcc");
    const quota = pcc?.quota;
    if (!pcc?.available) return { quota, stop: "fm serve says PCC is not available" };
    if (!quota) return { stop: "fm serve did not report PCC's quota" };
    if (quota.limit_reached) return { quota, stop: "PCC's quota is used up" };
    // approaching_limit is recorded as passive-experiment evidence (see
    // pcc-usage.ts and docs/pcc-quota-experiment.md) but does not stop sends.
    return { quota };
  } catch {
    return { stop: "fm serve did not answer; it must be running in Terminal" };
  }
}

export interface PccRunOptions {
  /** Folder with the ledger and recordings. */
  home: string;
  /** Results folder of the current freeze. */
  dir: string;
  upstreamSocket: string;
  maxPrompts: number;
  system: { macosBuild: string; fmVersion: string };
  guard: SpendGuard;
  countTokens?: TokenCounter;
  /** Asked between prompts; a prompt already sent is always waited for. */
  interrupted?: () => boolean;
  print: (line: string) => void;
  /** Test seams: the shared pace marker, how waits happen, and the random pace. */
  pacePath?: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
  /** Usage log for the passive experiment; null disables (fake PCC). */
  usagePath?: string | null;
}

export async function runPcc(options: PccRunOptions): Promise<{ sent: number; stopped?: string }> {
  const { home, dir, upstreamSocket, system, print } = options;
  const unlock = lockPcc(home);
  const ledger = new PccLedger(join(home, "pcc-ledger.txt"));
  const store = new RecordingStore(join(home, "recordings"));
  const log = pccLog(dir);
  let sent = 0;
  let server: ReturnType<typeof startPccStandIn> | undefined;
  try {
    let check = await checkQuota(upstreamSocket);
    if (check.stop) return { sent, stopped: check.stop };

    const slots = nextSlots(log, Math.min(options.maxPrompts, ledger.remaining()));
    // Later batches are checked too: a wrong size found in batch-2 could not be fixed.
    const used = log.usedSlots();
    const unsent = CALIBRATION_SLOTS.filter(({ slot }) => !used.has(slot));
    const sizes = new Map<string, number>();
    for (const promptId of new Set(unsent.map((slot) => slot.promptId))) {
      const prompt = promptById(promptId);
      const size = await promptSize(prompt.messages, options.countTokens);
      const range = tokenRange(prompt);
      if (range && (size < range[0] || size > range[1])) {
        return {
          sent,
          stopped: `${promptId} is ${size} tokens, outside ${range.join(" to ")}; nothing was sent`,
        };
      }
      sizes.set(promptId, size);
    }

    server = startPccStandIn({
      backend: {
        mode: "record",
        store,
        guard: options.guard,
        ledger,
        macosBuild: system.macosBuild,
      },
      label: "REAL PCC, calibration",
      upstreamSocket,
    });
    for (const { slot, promptId, repeat } of slots) {
      if (options.interrupted?.()) return { sent, stopped: "interrupted; run it again to go on" };
      check = await checkQuota(upstreamSocket);
      if (check.stop) return { sent, stopped: check.stop };

      const prompt = promptById(promptId);
      const claim = { promptId, run: repeat ? 2 : 1, slot };
      const now = () => new Date().toISOString();
      const pacePath = options.pacePath ?? pccPacePath(home);
      const usagePath =
        options.usagePath === null ? null : (options.usagePath ?? pccUsagePath(home));
      const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
      const clock = options.now ?? Date.now;
      let rateLimitStreak = 0;
      let outcome: { kept: boolean; wasSent: boolean; text: string; error?: string; ms: number; body: string; request?: RequestRecord; recording?: ReturnType<RecordingStore["latest"]>; quotaBefore?: PccQuota; quotaAfter?: PccQuota } | undefined;
      for (;;) {
        // Random 5–30 s pace across agents; a 429 retry waits its backoff.
        const lastSent = Math.max(readPccPace(pacePath), 0);
        const interval = rateLimitStreak
          ? Math.max(PCC_PACE_MIN_MS, pccBackoffMs(rateLimitStreak))
          : lastSent
            ? pccPaceMs(options.random)
            : 0;
        const wait = lastSent + interval - clock();
        if (wait > 0) await sleep(wait);
        const usedBefore = ledger.used;
        log.add({ event: "sending", at: now(), ...claim });
        const started = performance.now();
        writePccPace(clock(), pacePath);
        const body = await send(server.socket, prompt).catch(() => "");
        const ms = Math.round(performance.now() - started);
        const wasSent = ledger.used > usedBefore;
        if (wasSent) sent += 1;
        const request = server.requests.at(-1);
        const kept = request?.outcome === "answered";
        const recording = kept ? store.latest(callFor(prompt)) : undefined;
        let text = "";
        let error: string | undefined;
        if (kept) {
          ({ text, error } = readBody(body));
        } else {
          // Failure bodies are usually JSON, but a proxy fault may not be;
          // classification must not crash on unparseable text.
          try {
            ({ text, error } = readBody(body));
          } catch {
            error = body.slice(0, 500);
          }
        }
        const after = await checkQuota(upstreamSocket);
        // Throttling shows up as the wire error even when the reply was not
        // kept; the detail alone says only "not kept (status 429)". Quota
        // wording is never throttling, whatever status carried it.
        const failureText = `${error ?? ""} ${request?.detail ?? ""}`;
        const rateLimited =
          !kept &&
          !isQuotaText(failureText) &&
          (isRateLimitError(error ?? "") ||
            isRateLimitError(request?.detail ?? "") ||
            /\b429\b/.test(request?.detail ?? ""));
        log.add({
          event: "done",
          at: now(),
          ...claim,
          result: kept ? "reply" : wasSent ? "failed" : "not sent",
          reply: kept
            ? {
                promptId,
                run: claim.run,
                text,
                error,
                ms: recording?.chunks.at(-1)?.ms ?? ms,
                promptTokens: sizes.get(promptId) ?? 0,
                // `fm serve` streams no usage, so this is four characters per token.
                completionTokens: Math.ceil(text.length / 4),
              }
            : undefined,
          firstTextMs: recording?.chunks.find((chunk) => /"content":\s*"[^"]/.test(chunk.data))?.ms,
          detail: request?.detail,
          body,
          system,
          quota: { before: check.quota, after: after.quota },
        });
        if (usagePath) {
          recordPccUsage(
            {
              source: "calibration",
              windowCount: ledger.usedToday(),
              stretch: usedBefore >= APPROVED_PCC_PROMPTS.perDay,
              promptTokens: sizes.get(promptId),
              completionTokens: kept ? Math.ceil(text.length / 4) : undefined,
              outcome: kept ? "reply" : isQuotaText(error ?? request?.detail ?? "") ? "refused" : "failed",
              quota: after.quota,
              error: kept ? error : (request?.detail ?? error),
            },
            usagePath,
            clock,
          );
        }
        if (kept || !rateLimited || rateLimitStreak >= PCC_MAX_RATE_LIMIT_RETRIES) {
          outcome = { kept, wasSent, text, error, ms, body, request, recording, quotaBefore: check.quota, quotaAfter: after.quota };
          break;
        }
        rateLimitStreak += 1;
        print(
          `slot ${slot}: rate limited; retry ${rateLimitStreak} of ${PCC_MAX_RATE_LIMIT_RETRIES} after ${pccBackoffMs(rateLimitStreak) / 1000}s`,
        );
        if (options.interrupted?.()) return { sent, stopped: "interrupted; run it again to go on" };
        check = await checkQuota(upstreamSocket);
        if (check.stop) return { sent, stopped: check.stop };
      }
      const { kept, text, error, ms, request, recording } = outcome;
      print(
        `slot ${slot} of 40, ${promptId}${repeat ? " (repeat)" : ""}: ${kept ? `${error ?? "reply saved"}, ${(ms / 1000).toFixed(1)} s` : (request?.detail ?? "no reply")}`,
      );
      if (!kept) {
        return {
          sent,
          stopped: rateLimitStreak >= PCC_MAX_RATE_LIMIT_RETRIES
            ? `rate limited through ${PCC_MAX_RATE_LIMIT_RETRIES} backoff retries`
            : "a prompt got no usable reply, and nothing is retried",
        };
      }
    }
    return { sent };
  } finally {
    await server?.stop();
    unlock();
  }
}

// MARK: - Stand-in

/** Every prompt but the one over the window, which a stand-in never sends on. */
export const STAND_IN_PROMPTS = CALIBRATION_PROMPTS.filter(({ group }) => group !== "overflow");

export function openStandInSends(log: CalibrationLog, runs: number) {
  const done = new Set(log.replies().map(({ promptId, run }) => `${run} ${promptId}`));
  return Array.from({ length: runs }, (_, index) => index + 1).flatMap((run) =>
    STAND_IN_PROMPTS.filter(({ id }) => !done.has(`${run} ${id}`)).map((prompt) => ({
      run,
      prompt,
    })),
  );
}

export interface StandInRunOptions {
  log: CalibrationLog;
  label: string;
  provider: Provider;
  guard: SpendGuard;
  runs: number;
  countTokens?: TokenCounter;
  fmBinary?: string;
  interrupted?: () => boolean;
  print: (line: string) => void;
}

/** Failed prompts are left open, so running it again fills the gaps. */
export async function runStandIn(
  options: StandInRunOptions,
): Promise<{ requests: RequestRecord[]; stopped?: string }> {
  const { log, provider, guard, label, print } = options;
  const server = startPccStandIn({
    backend: { mode: "live", provider, guard },
    label,
    countTokens: options.countTokens,
    fmBinary: options.fmBinary,
  });
  try {
    for (const { run, prompt } of openStandInSends(log, options.runs)) {
      if (options.interrupted?.()) {
        return { requests: server.requests, stopped: "interrupted; run it again to go on" };
      }
      const body = await send(server.socket, prompt).catch(() => "");
      const request = server.requests.at(-1);
      const kept = request?.outcome === "answered";
      log.add({
        event: "done",
        at: new Date().toISOString(),
        promptId: prompt.id,
        run,
        result: kept ? "reply" : "failed",
        reply: kept
          ? {
              promptId: prompt.id,
              run,
              ...readBody(body),
              ms: request.ms,
              promptTokens: request.promptTokens,
              completionTokens: request.completionTokens,
            }
          : undefined,
        detail: request?.detail,
        request,
      });
      print(`run ${run}, ${prompt.id}: ${kept ? "reply saved" : (request?.detail ?? "no reply")}`);
      if (guard.stopReason) return { requests: server.requests, stopped: guard.stopReason };
    }
    return { requests: server.requests };
  } finally {
    await server.stop();
  }
}
