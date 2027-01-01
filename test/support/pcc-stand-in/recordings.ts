// ============================================================================
// recordings.ts — Real PCC replies saved on this Mac, and the PCC send ledger.
//
// Recordings are for testing fm-server only. They stay in the git-ignored
// `.stand-in/` folder and must not be published or used to train, fine-tune, or
// otherwise improve a model.
// ============================================================================

import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { ChatMessage } from "./limits.js";

export interface PccCall {
  model: string;
  messages: ChatMessage[];
  stream: boolean;
}

export interface RecordedReply {
  recordedAt: string;
  macosBuild: string;
  status: number;
  contentType: string;
  /** Raw body pieces with the milliseconds since the request at which they came. */
  chunks: Array<{ ms: number; data: string }>;
}

interface Recording {
  version: 1;
  request: PccCall;
  replies: RecordedReply[];
}

/** The same model, messages, and stream setting always give the same key. */
export function recordingKey(call: PccCall): string {
  const canonical = JSON.stringify([
    call.model,
    call.messages.map(({ role, content }) => [role, content]),
    call.stream,
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * Whether a reply says something lasting about PCC. Spent quota, an unreachable
 * service, and a broken stream describe one moment, so replaying them would lie.
 */
export function worthRecording(status: number, body: string): boolean {
  const lasting = /guardrail|refused|context size/i;
  if (status !== 200) return status === 500 && lasting.test(body);
  if (!body.startsWith("data:")) return true;
  const streamedError = /^data:\s*(\{\s*"error".*)$/m.exec(body)?.[1];
  if (streamedError) return lasting.test(streamedError);
  return /^data:\s*\[DONE\]/m.test(body);
}

export class RecordingStore {
  private readonly served = new Map<string, number>();

  constructor(private readonly dir: string) {}

  add(call: PccCall, reply: RecordedReply): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const path = this.path(call);
    const recording = this.read(path) ?? { version: 1, request: call, replies: [] };
    recording.replies.push(reply);
    // Replace in one step, so an interrupted write cannot lose earlier replies.
    writeFileSync(`${path}.tmp`, `${JSON.stringify(recording, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }

  /** Repeats of one prompt replay in the order they were recorded; the last one then stays. */
  next(call: PccCall): RecordedReply | undefined {
    const replies = this.read(this.path(call))?.replies;
    if (!replies || replies.length === 0) return undefined;
    const key = recordingKey(call);
    const index = this.served.get(key) ?? 0;
    this.served.set(key, index + 1);
    return replies[Math.min(index, replies.length - 1)];
  }

  /** The newest reply to a prompt, without affecting what replays next. */
  latest(call: PccCall): RecordedReply | undefined {
    return this.read(this.path(call))?.replies.at(-1);
  }

  /** Prompts on file and the macOS builds they came from. */
  summary(): { prompts: number; builds: string[] } {
    const files = existsSync(this.dir)
      ? readdirSync(this.dir).filter((name) => name.endsWith(".json"))
      : [];
    const builds = new Set<string>();
    for (const name of files) {
      for (const reply of this.read(join(this.dir, name))?.replies ?? []) {
        builds.add(reply.macosBuild);
      }
    }
    return { prompts: files.length, builds: [...builds].sort() };
  }

  private path(call: PccCall): string {
    return join(this.dir, `${recordingKey(call)}.json`);
  }

  private read(path: string): Recording | undefined {
    if (!existsSync(path)) return undefined;
    return JSON.parse(readFileSync(path, "utf8")) as Recording;
  }
}

// MARK: - PCC ledger

/** What Tariq approved on 2026-12-30 for calibration/record: 40 prompts in total, 20 per quota day. */
export const APPROVED_PCC_PROMPTS = { perDay: 20, total: 40 };

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * A quota period follows Apple's reported `resets_at` when the usage log has
 * a report that is at most this old. Older (or missing) reports fall back to
 * a midnight EST (UTC−5, no DST) calendar day.
 */
export const APPLE_RESET_MAX_AGE_MS = DAY_MS;
export const QUOTA_RESET_OFFSET_MS = -5 * 60 * 60 * 1000;

/** Start of the fallback quota day (midnight EST) containing `now`, in epoch ms. */
export function quotaDayStart(now: number = Date.now()): number {
  return Math.floor((now + QUOTA_RESET_OFFSET_MS) / DAY_MS) * DAY_MS - QUOTA_RESET_OFFSET_MS;
}

/** Next midnight EST after `now`, in epoch ms. */
export function quotaNextReset(now: number = Date.now()): number {
  return quotaDayStart(now) + DAY_MS;
}

/** The quota period containing `now`, and where its reset clock came from. */
export interface QuotaDay {
  /** Period start (inclusive), epoch ms. */
  start: number;
  /** Next reset (exclusive), epoch ms. */
  end: number;
  source: "apple" | "est";
  /** Entry time of the fresh Apple report used as the anchor, epoch ms. */
  reportedAt?: number;
}

function freshAppleReset(
  usagePath: string | undefined,
  now: number,
): { at: number; resetsAt: number } | undefined {
  if (!usagePath || !existsSync(usagePath)) return undefined;
  let lines: string[];
  try {
    lines = readFileSync(usagePath, "utf8").split("\n").filter(Boolean);
  } catch {
    return undefined;
  }
  let best: { at: number; resetsAt: number } | undefined;
  for (const line of lines) {
    let entry: { at?: string; quota?: { resets_at?: string } };
    try {
      entry = JSON.parse(line) as { at?: string; quota?: { resets_at?: string } };
    } catch {
      continue;
    }
    const at = Date.parse(entry.at ?? "");
    const resetsAt = Date.parse(entry.quota?.resets_at ?? "");
    if (!Number.isFinite(at) || !Number.isFinite(resetsAt)) continue;
    const age = now - at;
    if (age < 0 || age > APPLE_RESET_MAX_AGE_MS) continue;
    if (!best || at >= best.at) best = { at, resetsAt };
  }
  return best;
}

/**
 * The quota period containing `now`: Apple's reported reset clock when the
 * usage log has a `resets_at` report from the past 24 hours, otherwise the
 * midnight EST calendar day. Apple's daily clock advances by 24 h if the
 * reported instant has already passed.
 */
export function quotaDayBounds(
  now: number = Date.now(),
  usagePath?: string,
): QuotaDay {
  const report = freshAppleReset(usagePath, now);
  if (report) {
    let end = report.resetsAt;
    if (end <= now) end += Math.ceil((now - end + 1) / DAY_MS) * DAY_MS;
    return { start: end - DAY_MS, end, source: "apple", reportedAt: report.at };
  }
  return { start: quotaDayStart(now), end: quotaNextReset(now), source: "est" };
}

/** Human wording for a quota reset: Apple's clock when fresh, else midnight EST. */
export function describeQuotaReset(day: QuotaDay): string {
  if (day.source === "apple") {
    return `${new Date(day.end).toISOString().replace(/\.000Z$/, "Z")} (Apple-reported)`;
  }
  return "midnight EST";
}

/** End of the quota period containing `at` (fresh Apple reset, else midnight EST). */
export function quotaResetAfter(at: number, usagePath?: string): number {
  return quotaDayBounds(at, usagePath).end;
}

export interface LedgerLimits {
  perDay: number;
  /** No lifetime cap when absent. */
  total?: number;
}

/**
 * Remembers every real PCC prompt across runs, so repeating a command cannot
 * pass the approved amount. A quota day follows Apple's reported `resets_at`
 * when the usage log beside it has a report from the past 24 hours; otherwise
 * it falls back to the EST calendar day (reset at midnight EST, 05:00 UTC).
 * Defaults to the calibration/record approval; the eval ledger passes its own
 * limits and keeps its own file, so the two budgets never mix.
 */
export class PccLedger {
  private readonly usagePath: string;

  constructor(
    private readonly path: string,
    private readonly now: () => number = Date.now,
    private readonly limits: LedgerLimits = APPROVED_PCC_PROMPTS,
    usagePath?: string,
  ) {
    this.usagePath = usagePath ?? join(dirname(path), "pcc-usage.jsonl");
  }

  /** The current quota period and where its reset clock came from. */
  quotaDay(): QuotaDay {
    return quotaDayBounds(this.now(), this.usagePath);
  }

  remaining(): number {
    const sent = this.sent();
    const today = this.sentToday(sent).length;
    const total = this.limits.total ?? Number.POSITIVE_INFINITY;
    return Math.max(0, Math.min(this.limits.perDay - today, total - sent.length));
  }

  /** Prompts sent so far, over all time. */
  get used(): number {
    return this.sent().length;
  }

  /** When the day's full allowance of prompts is free again: the next quota reset. */
  fullDayAt(): Date {
    return new Date(this.quotaDay().end);
  }

  /** Requests sent in the current quota period, approved and stretch alike. */
  usedToday(): number {
    return this.sentToday(this.sent()).length;
  }

  /**
   * A stretch send: past the approved budget, still on the same ledger so the
   * day's count stays honest for every agent. Returns the new count for today.
   */
  recordStretch(): number {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    appendFileSync(this.path, `${new Date(this.now()).toISOString()}\n`, { mode: 0o600 });
    return this.usedToday();
  }

  /** Written before the prompt is sent: a crash must not make it free. */
  spend(): boolean {
    if (this.remaining() === 0) return false;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    appendFileSync(this.path, `${new Date(this.now()).toISOString()}\n`, { mode: 0o600 });
    return true;
  }

  private sent(): number[] {
    if (!existsSync(this.path)) return [];
    const lines = readFileSync(this.path, "utf8").split("\n").filter(Boolean);
    return lines.map((line) => {
      const time = Date.parse(line);
      if (Number.isNaN(time)) throw new Error(`Unreadable PCC ledger: ${this.path}`);
      return time;
    });
  }

  private sentToday(sent: number[]): number[] {
    const { start, end } = this.quotaDay();
    return sent.filter((time) => time >= start && time < end);
  }
}

/**
 * Let one process at a time send to real PCC, because two could both read the
 * ledger before either writes to it. Returns how to let go.
 */
export function lockPcc(home: string): () => void {
  const path = join(home, "pcc.lock");
  if (existsSync(path)) {
    const owner = Number(readFileSync(path, "utf8"));
    if (isRunning(owner)) {
      throw new Error(`Another run is sending to PCC (process ${owner})`);
    }
    rmSync(path, { force: true });
  }
  const file = openSync(path, "wx", 0o600);
  writeFileSync(file, String(process.pid));
  closeSync(file);
  return () => rmSync(path, { force: true });
}

function isRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
