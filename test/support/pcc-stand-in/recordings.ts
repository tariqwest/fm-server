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

/** What Tariq approved on 2026-12-30 for calibration/record: 40 prompts in total, 20 per EST calendar day (resets midnight EST). */
export const APPROVED_PCC_PROMPTS = { perDay: 20, total: 40 };

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Quota days are assumed to reset at midnight EST (UTC−5, no DST). Every
 * daily budget (calibration 20/day, eval 100/day) counts the sends inside the
 * current EST calendar day, so a full allowance is free again at 05:00 UTC.
 */
export const QUOTA_RESET_OFFSET_MS = -5 * 60 * 60 * 1000;

/** Start of the quota day (midnight EST) containing `now`, in epoch ms. */
export function quotaDayStart(now: number = Date.now()): number {
  return Math.floor((now + QUOTA_RESET_OFFSET_MS) / DAY_MS) * DAY_MS - QUOTA_RESET_OFFSET_MS;
}

/** Next midnight EST after `now`, in epoch ms. */
export function quotaNextReset(now: number = Date.now()): number {
  return quotaDayStart(now) + DAY_MS;
}

export interface LedgerLimits {
  perDay: number;
  /** No lifetime cap when absent. */
  total?: number;
}

/**
 * Remembers every real PCC prompt across runs, so repeating a command cannot
 * pass the approved amount. A day is the EST calendar day: the quota is
 * assumed to reset at midnight EST (05:00 UTC). Defaults to the
 * calibration/record approval; the eval ledger passes its own limits and
 * keeps its own file, so the two budgets never mix.
 */
export class PccLedger {
  constructor(
    private readonly path: string,
    private readonly now: () => number = Date.now,
    private readonly limits: LedgerLimits = APPROVED_PCC_PROMPTS,
  ) {}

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

  /** When the day's full allowance of prompts is free again: the next midnight EST. */
  fullDayAt(): Date {
    return new Date(quotaNextReset(this.now()));
  }

  /** Requests sent today (since midnight EST), approved and stretch alike. */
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
    const start = quotaDayStart(this.now());
    return sent.filter((time) => time >= start);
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
