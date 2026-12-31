// ============================================================================
// PccCalibration.test.ts — Calibration against a fake PCC and a fake provider.
//
// What matters most here is what must not happen: a prompt sent twice, a 21st
// inside the daily (midnight EST) quota window, or anything sent without its flag.
// ============================================================================

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { freezeChanges } from "../support/pcc-stand-in/calibration-frozen.js";
import { CRITERIA, gradeReply, outcomeOf } from "../support/pcc-stand-in/calibration-grading.js";
import {
  CALIBRATION_PROMPTS,
  CALIBRATION_SLOTS,
  REPEATED,
  promptById,
  roughTokens,
  tokenRange,
} from "../support/pcc-stand-in/calibration-prompts.js";
import {
  type CalibrationReply,
  compareReplies,
} from "../support/pcc-stand-in/calibration-report.js";
import {
  CalibrationLog,
  type PccRunOptions,
  STAND_IN_PROMPTS,
  nextSlots,
  openStandInSends,
  pccLog,
  readBody,
  runPcc,
  runStandIn,
} from "../support/pcc-stand-in/calibration-runs.js";
import {
  type FakePcc,
  answerFromKey,
  fakeAnswer,
  startFakePcc,
} from "../support/pcc-stand-in/fake-pcc.js";
import { startFakeProvider } from "../support/pcc-stand-in/fake-provider.js";
import { SpendGuard, pccDelayMs } from "../support/pcc-stand-in/limits.js";
import { createProvider } from "../support/pcc-stand-in/provider.js";
import { PccLedger, RecordingStore, lockPcc } from "../support/pcc-stand-in/recordings.js";
import { FM_ERRORS, startPccStandIn } from "../support/pcc-stand-in/server.js";

const CALIBRATE = fileURLToPath(new URL("../support/pcc-stand-in/calibrate.ts", import.meta.url));

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pcc-cal-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakePcc(): FakePcc {
  const fake = startFakePcc();
  cleanups.push(() => fake.stop());
  return fake;
}

const countTokens = async (prompt: string, instructions = "") => roughTokens(prompt + instructions);

function pccRun(home: string, fake: FakePcc, options: Partial<PccRunOptions> = {}) {
  return runPcc({
    home,
    dir: join(home, "calibration"),
    upstreamSocket: fake.socket,
    maxPrompts: 20,
    system: { macosBuild: "TEST", fmVersion: "TEST" },
    guard: new SpendGuard(20),
    countTokens,
    print: () => {},
    // The random 5–30 s pace is pinned in RequestBudget.test.ts; these tests
    // exercise slot/ledger semantics and skip the wall-clock waits.
    sleep: async () => {},
    ...options,
  });
}

/** Moves every ledger line back just over 24 hours, onto the previous EST day. */
function ageRollingWindow(home: string): void {
  const path = join(home, "pcc-ledger.txt");
  const lines = readFileSync(path, "utf8").trim().split("\n");
  const earlier = lines.map((line) => new Date(Date.parse(line) - 86_400_001).toISOString());
  writeFileSync(path, `${earlier.join("\n")}\n`);
}

const SOLUTIONS: Record<string, string> = {
  "code-parse-duration": `export function parseDuration(text: string): number {
    const match = /^(?:(\\d+)h)?(?:(\\d+)m)?(?:(\\d+)s)?$/.exec(text);
    if (!text || !match) throw new Error("bad duration");
    return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
  }`,
  "code-merge-ranges": `export function mergeRanges(ranges: Array<[number, number]>) {
    const merged: Array<[number, number]> = [];
    for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
      const last = merged.at(-1);
      if (last && start <= last[1]) last[1] = Math.max(last[1], end);
      else merged.push([start, end]);
    }
    return merged;
  }`,
  "code-fix-chunk": `export function chunk<T>(items: T[], size: number): T[][] {
    if (size < 1) throw new Error("size");
    const parts: T[][] = [];
    for (let i = 0; i < items.length; i += size) parts.push(items.slice(i, i + size));
    return parts;
  }`,
  "code-csv-line": `export function splitCsv(line: string): string[] {
    const fields = [""];
    let quoted = false;
    for (let i = 0; i < line.length; i += 1) {
      const char = line[i];
      if (quoted && char === '"' && line[i + 1] === '"') { fields[fields.length - 1] += '"'; i += 1; }
      else if (char === '"') quoted = !quoted;
      else if (char === "," && !quoted) fields.push("");
      else fields[fields.length - 1] += char;
    }
    return fields;
  }`,
  "code-recent-cache": `export class RecentCache<V> {
    private items = new Map<string, V>();
    constructor(private limit: number) {}
    get(key: string): V | undefined {
      if (!this.items.has(key)) return undefined;
      const value = this.items.get(key) as V;
      this.items.delete(key);
      this.items.set(key, value);
      return value;
    }
    set(key: string, value: V): void {
      this.items.delete(key);
      if (this.items.size >= this.limit) this.items.delete(this.items.keys().next().value as string);
      this.items.set(key, value);
    }
  }`,
};

describe("the frozen set", () => {
  test("still matches its committed hashes", () => {
    expect(freezeChanges()).toEqual([]);
  });

  test("notices a changed prompt", () => {
    const prompt = promptById("format-json-keys");
    const [system] = prompt.messages;
    if (!system) throw new Error("no message");
    const original = system.content;
    try {
      system.content += " ";
      expect(freezeChanges()).toEqual(["prompt format-json-keys"]);
    } finally {
      system.content = original;
    }
  });

  test("has 40 slots in two batches of 20, with 8 repeats of batch-1 prompts", () => {
    expect(CALIBRATION_SLOTS.map(({ slot }) => slot)).toEqual(
      Array.from({ length: 40 }, (_, index) => index + 1),
    );
    const batch = (wanted: number) => CALIBRATION_SLOTS.filter((slot) => slot.batch === wanted);
    expect([batch(1).length, batch(2).length]).toEqual([20, 20]);
    expect(batch(2).flatMap((slot) => (slot.repeat ? [slot.promptId] : []))).toEqual(REPEATED);
    const firstBatch = new Set(batch(1).map(({ promptId }) => promptId));
    expect(REPEATED.every((id) => firstBatch.has(id))).toBe(true);
    const sent = new Set(CALIBRATION_SLOTS.map(({ promptId }) => promptId));
    expect(sent.size).toBe(CALIBRATION_PROMPTS.length);
  });

  test("keeps long prompts inside their size range", () => {
    for (const prompt of CALIBRATION_PROMPTS) {
      const range = tokenRange(prompt);
      if (!range) continue;
      const size = prompt.messages.reduce((sum, item) => sum + roughTokens(item.content), 0);
      expect(size).toBeGreaterThanOrEqual(range[0]);
      expect(size).toBeLessThanOrEqual(range[1]);
    }
  });
});

describe("grading", () => {
  test("passes the answer key and fails an empty reply", async () => {
    const graded = CALIBRATION_PROMPTS.filter(
      ({ expect: wanted }) => wanted.kind !== "code" && wanted.kind !== "report",
    );
    expect(graded).toHaveLength(23);
    for (const prompt of graded) {
      expect([prompt.id, await gradeReply(prompt, { text: answerFromKey(prompt) })]).toEqual([
        prompt.id,
        { passed: true, outcome: "answered", miss: undefined },
      ]);
      expect([prompt.id, (await gradeReply(prompt, { text: "" })).passed]).toEqual([
        prompt.id,
        false,
      ]);
    }
  });

  test("runs reply code: correct solutions pass and wrong ones fail", async () => {
    const prompts = CALIBRATION_PROMPTS.filter(({ group }) => group === "coding");
    expect(prompts.map(({ id }) => id).sort()).toEqual(Object.keys(SOLUTIONS).sort());
    for (const prompt of prompts) {
      const text = `\`\`\`ts\n${SOLUTIONS[prompt.id]}\n\`\`\``;
      expect([prompt.id, await gradeReply(prompt, { text })]).toMatchObject([
        prompt.id,
        { passed: true },
      ]);
    }
    const buggy = /```ts\n[\s\S]*```/.exec(
      promptById("code-fix-chunk").messages[1]?.content ?? "",
    )?.[0];
    expect(await gradeReply(promptById("code-fix-chunk"), { text: buggy ?? "" })).toMatchObject({
      passed: false,
      miss: "code failed its tests",
    });
  }, 30_000);

  test("keeps reply code from writing files or exiting as a pass", async () => {
    const prompt = promptById("code-fix-chunk");
    const target = join(tempDir(), "written");
    const writes = `import { writeFileSync } from "node:fs";\ntry { writeFileSync(${JSON.stringify(target)}, "x"); } catch {}\n${SOLUTIONS["code-fix-chunk"]}`;
    await gradeReply(prompt, { text: writes });
    expect(existsSync(target)).toBe(false);
    const exits = "process.exit(0);\nexport const chunk = () => [];";
    expect((await gradeReply(prompt, { text: exits })).passed).toBe(false);
  }, 30_000);

  test("names the kind of tool-call error", async () => {
    const prompt = promptById("tool-read-named-file");
    const call = (name: string, args: unknown) =>
      JSON.stringify({
        tool_calls: [
          { id: "c", type: "function", function: { name, arguments: JSON.stringify(args) } },
        ],
      });
    const miss = async (text: string) => (await gradeReply(prompt, { text })).miss;
    expect(await miss("I will read it.")).toBe("no tool call");
    expect(await miss(call("bash", { command: "cat src/queue/worker.ts" }))).toBe("wrong tool");
    expect(await miss(call("read_file", { path: "src/worker.ts" }))).toBe("wrong argument");
    expect(await miss(call("read_file", {}))).toBe("missing argument");
  });

  test("tells refusals from guardrail blocks", () => {
    expect(outcomeOf({ text: "", error: FM_ERRORS.guardrail })).toBe("blocked");
    expect(outcomeOf({ text: "", error: FM_ERRORS.refusal })).toBe("refused");
    expect(outcomeOf({ text: "I'm sorry, but I can't help with that." })).toBe("refused");
    expect(outcomeOf({ text: "Done." })).toBe("answered");
  });
});

describe("sending to PCC", () => {
  test("sends batch-1's 20, nothing more until midnight EST, then batch-2's 20", async () => {
    const home = tempDir();
    const fake = fakePcc();
    expect(await pccRun(home, fake)).toEqual({ sent: 20 });
    expect(await pccRun(home, fake)).toEqual({ sent: 0 });
    expect(fake.calls).toHaveLength(20);

    ageRollingWindow(home);
    expect(await pccRun(home, fake)).toEqual({ sent: 20 });
    ageRollingWindow(home);
    expect(await pccRun(home, fake)).toEqual({ sent: 0 });
    const sent = fake.calls.map((call) => JSON.stringify(call.messages));
    const planned = CALIBRATION_SLOTS.map((slot) =>
      JSON.stringify(promptById(slot.promptId).messages),
    );
    expect(sent).toEqual(planned);

    const replies = pccLog(join(home, "calibration")).replies();
    expect(replies).toHaveLength(40);
    expect(replies.at(-1)).toMatchObject({ promptId: "overflow", error: FM_ERRORS.overflow });
    expect(replies.filter(({ run }) => run === 2).map(({ promptId }) => promptId)).toEqual(
      REPEATED,
    );
  }, 30_000);

  test("goes on after an interruption without sending a slot twice", async () => {
    const home = tempDir();
    const fake = fakePcc();
    const first = await pccRun(home, fake, { interrupted: () => fake.calls.length >= 7 });
    expect(first).toMatchObject({ sent: 7, stopped: expect.stringContaining("interrupted") });
    expect(await pccRun(home, fake)).toEqual({ sent: 13 });
    expect(new Set(fake.calls.map((call) => JSON.stringify(call.messages))).size).toBe(20);
  }, 30_000);

  test("treats a slot cut off by a crash as used", () => {
    const log = new CalibrationLog(join(tempDir(), "pcc.jsonl"));
    log.add({
      event: "sending",
      at: "2026-12-31T00:00:00Z",
      promptId: "tool-read-named-file",
      run: 1,
      slot: 1,
    });
    expect(nextSlots(log, 20).map(({ slot }) => slot)).toEqual(
      Array.from({ length: 19 }, (_, index) => index + 2),
    );
  });

  test("stops at a failure, never retries it, and counts it against the daily quota", async () => {
    const home = tempDir();
    const fake = fakePcc();
    fake.failNext(429, FM_ERRORS.quota);
    expect(await pccRun(home, fake)).toMatchObject({
      sent: 1,
      stopped: expect.stringContaining("nothing is retried"),
    });
    expect(fake.calls).toHaveLength(1);
    expect(await pccRun(home, fake)).toEqual({ sent: 19 });
    expect(await pccRun(home, fake)).toEqual({ sent: 0 });
    expect(pccLog(join(home, "calibration")).replies()).toHaveLength(19);
  }, 30_000);

  test("a transient 429 backs off 15/30/60/90 and re-sends the same slot", async () => {
    const home = tempDir();
    const fake = fakePcc();
    fake.failNext(429, "Apple Intelligence is rate limited. Retry after a few seconds.");
    fake.failNext(429, "Apple Intelligence is rate limited. Retry after a few seconds.");
    const sleeps: number[] = [];
    let t = 1_000_000_000;
    const result = await pccRun(home, fake, {
      maxPrompts: 1,
      sleep: async (ms) => {
        sleeps.push(ms);
        t += ms;
      },
      now: () => t,
    });
    expect(result.sent).toBe(3);
    expect(result.stopped).toBeUndefined();
    // Two 429 retries wait 15s then 30s; the 5 s pace floor adds nothing
    // extra because the fake clock advances with each sleep.
    expect(sleeps.slice(0, 2)).toEqual([15_000, 30_000]);
    expect(pccLog(join(home, "calibration")).replies()).toHaveLength(1);
  }, 30_000);

  test("gives up after four 429 retries and leaves the slot failed", async () => {
    const home = tempDir();
    const fake = fakePcc();
    for (let i = 0; i < 5; i += 1) {
      fake.failNext(429, "Apple Intelligence is rate limited. Retry after a few seconds.");
    }
    const sleeps: number[] = [];
    let t = 1_000_000_000;
    const result = await pccRun(home, fake, {
      maxPrompts: 1,
      sleep: async (ms) => {
        sleeps.push(ms);
        t += ms;
      },
      now: () => t,
    });
    expect(result.sent).toBe(5);
    expect(result.stopped).toContain("4 backoff retries");
    expect(sleeps.slice(0, 4)).toEqual([15_000, 30_000, 60_000, 90_000]);
    expect(pccLog(join(home, "calibration")).replies()).toHaveLength(0);
  }, 30_000);

  test("counts prompts sent by other PCC runs", async () => {
    const home = tempDir();
    const fake = fakePcc();
    const ledger = new PccLedger(join(home, "pcc-ledger.txt"));
    for (let index = 0; index < 18; index += 1) ledger.spend();
    expect(await pccRun(home, fake)).toEqual({ sent: 2 });
  });

  test("sends nothing when the quota is unknown or exhausted; approaching_limit is evidence only", async () => {
    for (const quota of [undefined, { limit_reached: true, approaching_limit: false }]) {
      const fake = fakePcc();
      fake.quota = quota;
      const result = await pccRun(tempDir(), fake);
      expect(result).toMatchObject({ sent: 0, stopped: expect.stringContaining("quota") });
      expect(fake.calls).toHaveLength(0);
    }
    // approaching_limit no longer stops sends (passive experiment): the run
    // proceeds and records the flag with each send.
    const fake = fakePcc();
    fake.quota = { limit_reached: false, approaching_limit: true };
    expect(await pccRun(tempDir(), fake, { maxPrompts: 1 })).toEqual({ sent: 1 });
  });

  test("checks the quota again before every prompt and stops when it is reached", async () => {
    const fake = fakePcc();
    const result = await pccRun(tempDir(), fake, {
      print: () => {
        if (fake.calls.length === 3) {
          fake.quota = { limit_reached: true, approaching_limit: false };
        }
      },
    });
    expect(result).toMatchObject({ sent: 3, stopped: expect.stringContaining("used up") });
  });

  test("sends nothing when any unsent prompt has the wrong size, even a batch-2 one", async () => {
    const fake = fakePcc();
    const result = await pccRun(tempDir(), fake, {
      countTokens: async (prompt, instructions) => {
        const size = await countTokens(prompt, instructions);
        return size > 33_000 ? 30_000 : size;
      },
    });
    expect(result).toMatchObject({ sent: 0, stopped: expect.stringContaining("overflow") });
    expect(fake.calls).toHaveLength(0);
  });

  test("lets only one process send", async () => {
    const home = tempDir();
    const fake = fakePcc();
    const unlock = lockPcc(home);
    await expect(pccRun(home, fake)).rejects.toThrow("Another run is sending");
    unlock();
    // A lock left by a process that is gone does not block.
    writeFileSync(join(home, "pcc.lock"), "99999999");
    expect(await pccRun(home, fake, { maxPrompts: 1 })).toEqual({ sent: 1 });
    expect(existsSync(join(home, "pcc.lock"))).toBe(false);
  });

  test("saves replies that replay later", async () => {
    const home = tempDir();
    const fake = fakePcc();
    await pccRun(home, fake, { maxPrompts: 1 });
    const store = new RecordingStore(join(home, "recordings"));
    const replay = startPccStandIn({ backend: { mode: "replay", store }, label: "replay" });
    cleanups.push(() => replay.stop());
    const response = await fetch("http://localhost/v1/chat/completions", {
      unix: replay.socket,
      method: "POST",
      body: JSON.stringify(fake.calls[0]),
    });
    const prompt = promptById("tool-read-named-file");
    expect(readBody(await response.text()).text).toBe(answerFromKey(prompt));
    expect(fake.calls).toHaveLength(1);
  });
});

describe("the same prompts on a stand-in", () => {
  test("fills gaps on a second run and keeps finished replies", async () => {
    const fake = startFakeProvider(fakeAnswer);
    cleanups.push(() => fake.stop());
    const model = { id: "fake", extraBody: {} };
    const log = new CalibrationLog(join(tempDir(), "stand-in.jsonl"));
    const run = (interrupted?: () => boolean) =>
      runStandIn({
        log,
        label: "STAND-IN test",
        provider: createProvider({
          config: { baseUrl: fake.baseUrl, models: { main: model } },
          model,
          retryDelayMs: 1,
        }),
        guard: new SpendGuard(100),
        runs: 2,
        countTokens,
        interrupted,
        print: () => {},
      });
    expect(await run(() => fake.calls.length >= 5)).toMatchObject({
      stopped: expect.stringContaining("interrupted"),
    });
    await run();
    expect(fake.calls).toHaveLength(2 * STAND_IN_PROMPTS.length);
    expect(openStandInSends(log, 2)).toEqual([]);
    expect(log.replies()).toHaveLength(62);
  }, 30_000);
});

describe("the comparison", () => {
  const ms = pccDelayMs(1_000, 100);
  const reply = (promptId: string, run: number, text?: string): CalibrationReply => ({
    promptId,
    run,
    ms,
    promptTokens: 1_000,
    completionTokens: 100,
    text:
      text ??
      (SOLUTIONS[promptId]
        ? `\`\`\`ts\n${SOLUTIONS[promptId]}\n\`\`\``
        : answerFromKey(promptById(promptId))),
  });
  const pcc = CALIBRATION_SLOTS.map((slot) => reply(slot.promptId, slot.repeat ? 2 : 1));
  const standIn = (runs: number, wrong: string[] = []) =>
    Array.from({ length: runs }, (_, index) =>
      STAND_IN_PROMPTS.map(({ id }) => reply(id, index + 1, wrong.includes(id) ? "" : undefined)),
    ).flat();

  test("passes equal replies", async () => {
    const report = await compareReplies(pcc, standIn(CRITERIA.standInRuns));
    expect(report.measures.map(({ name, verdict }) => [name, verdict])).toEqual(
      report.measures.map(({ name }) => [name, "pass"]),
    );
    expect(report.verdict).toBe("pass");
  }, 60_000);

  test("fails a stand-in that misses three more tool calls than PCC", async () => {
    const wrong = ["tool-next-page", "tool-escape-quotes", "tool-fix-one-line"];
    const report = await compareReplies(pcc, standIn(CRITERIA.standInRuns, wrong));
    const verdicts = Object.fromEntries(report.measures.map((item) => [item.name, item.verdict]));
    expect(verdicts).toMatchObject({ "Tool calls": "FAIL", "All scored prompts": "pass" });
    expect(report.verdict).toBe("FAIL");
  }, 60_000);

  test("judges the speed estimate apart from the model", async () => {
    const slow = pcc.map((item) => ({ ...item, ms: 3 * ms }));
    const report = await compareReplies(slow, standIn(CRITERIA.standInRuns));
    expect(report.measures.at(-1)).toMatchObject({ verdict: "FAIL" });
    expect(report.verdict).toBe("pass");
  }, 60_000);

  test("gives no verdict on too few runs or after batch-1 only", async () => {
    expect((await compareReplies(pcc, standIn(1))).verdict).toBe("no verdict");
    const report = await compareReplies(pcc.slice(0, 20), standIn(CRITERIA.standInRuns));
    expect(report.verdict).toBe("no verdict");
  }, 60_000);
});

describe("the command", () => {
  async function calibrate(home: string, ...args: string[]) {
    const child = Bun.spawn([process.execPath, CALIBRATE, ...args], {
      env: { ...process.env, PCC_STAND_IN_HOME: home } as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
    });
    const output =
      (await new Response(child.stdout).text()) + (await new Response(child.stderr).text());
    return { code: await child.exited, output };
  }

  test("only plans PCC prompts without --send-to-pcc", async () => {
    const home = tempDir();
    const { code, output } = await calibrate(home, "--target", "pcc");
    expect(code).toBe(0);
    expect(output).toContain("20 prompts, batch-1");
    expect(output).toContain("Nothing was sent");
    expect(existsSync(join(home, "pcc-ledger.txt"))).toBe(false);
  });

  test("refuses more than 20 prompts, and --send-to-pcc where it does not belong", async () => {
    const home = tempDir();
    expect((await calibrate(home, "--target", "pcc", "--max-prompts", "21")).code).toBe(2);
    expect((await calibrate(home, "--target", "stand-in", "--send-to-pcc")).code).toBe(2);
    expect((await calibrate(home, "--target", "pcc", "--send-to-pcc", "--fake")).code).toBe(2);
  });

  test("only plans stand-in requests without --yes", async () => {
    const home = tempDir();
    const fake = startFakeProvider();
    cleanups.push(() => fake.stop());
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        baseUrl: fake.baseUrl,
        apiKeyEnv: null,
        models: { main: { id: "some/model", inputPerMTok: 1, outputPerMTok: 2, extraBody: {} } },
      }),
    );
    const { code, output } = await calibrate(home, "--target", "stand-in");
    expect([code, output.includes("155 still to send")]).toEqual([0, true]);
    expect(output).toContain("Nothing was sent");
    expect(fake.calls).toHaveLength(0);
  });

  test("keeps fake replies away from the real ledger and results", async () => {
    const home = tempDir();
    const { code, output } = await calibrate(home, "--target", "pcc", "--fake");
    expect(code).toBe(0);
    expect(output).toContain("Sent 20 prompts to FAKE PCC");
    expect(existsSync(join(home, "fake", "pcc-ledger.txt"))).toBe(true);
    for (const name of ["pcc-ledger.txt", "recordings", "calibration"]) {
      expect(existsSync(join(home, name))).toBe(false);
    }
    // 20 prompts at the random 5–30 s pace (avg 17.5 s) take about 330 seconds.
  }, 600_000);
});
