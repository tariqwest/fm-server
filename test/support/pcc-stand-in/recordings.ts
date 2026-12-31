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

/** What Tariq approved on 2026-12-30 for calibration/record: 40 prompts in total, 20 in any rolling 24 hours. */
export const APPROVED_PCC_PROMPTS = { perDay: 20, total: 40 };

const DAY_MS = 24 * 60 * 60 * 1000;

export interface LedgerLimits {
  perDay: number;
  /** No lifetime cap when absent. */
  total?: number;
}

/**
 * Remembers every real PCC prompt across runs, so repeating a command cannot
 * pass the approved amount. The perDay limit is a rolling quota: at most
 * perDay prompts in the last 24 hours. PCC's own reset time is not documented,
 * so this accounting is not tied to a calendar day. Defaults to the
 * calibration/record approval; the eval ledger passes its own limits and keeps
 * its own file, so the two budgets never mix.
 */
export class PccLedger {
  constructor(
    private readonly path: string,
    private readonly now: () => number = Date.now,
    private readonly limits: LedgerLimits = APPROVED_PCC_PROMPTS,
  ) {}

  remaining(): number {
    const sent = this.sent();
    const today = sent.filter((time) => this.now() - time < DAY_MS).length;
    const total = this.limits.total ?? Number.POSITIVE_INFINITY;
    return Math.max(0, Math.min(this.limits.perDay - today, total - sent.length));
  }

  /** Prompts sent so far, over all time. */
  get used(): number {
    return this.sent().length;
  }

  /** When the full rolling 24-hour allowance of prompts is free again. */
  fullDayAt(): Date {
    const last = this.sent().at(-1);
    return new Date(last === undefined ? this.now() : Math.max(this.now(), last + DAY_MS));
  }

  /** Requests in the rolling 24h window, approved and stretch alike. */
  usedInWindow(): number {
    return this.sent().filter((time) => this.now() - time < DAY_MS).length;
  }

  /**
   * A stretch send: past the approved budget, still on the same ledger so the
   * window count stays honest for every agent. Returns the new window count.
   */
  recordStretch(): number {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    appendFileSync(this.path, `${new Date(this.now()).toISOString()}\n`, { mode: 0o600 });
    return this.usedInWindow();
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
