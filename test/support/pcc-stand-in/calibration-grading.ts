// ============================================================================
// calibration-grading.ts — How calibration replies are scored, and what passes.
//
// FROZEN with the prompts: `calibration-frozen.json` has a hash of this file.
// Replies are saved raw and graded when a report is made, so real PCC and a
// stand-in always go through the same rules.
// ============================================================================

import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolCallHandler } from "../../../src/server/tools/ToolCallHandler.js";
import type { CalibrationPrompt, Expectation } from "./calibration-prompts.js";

/** What a stand-in must meet, chosen before any PCC reply was seen. */
export const CRITERIA = {
  /** Of the 28 scored prompts; the 3 risky ones and the overflow are only reported. */
  overallWithin: 4,
  /** Of the 12 tool-call prompts. */
  toolCallsWithin: 2,
  /** Of the 8 long-context prompts. */
  longContextWithin: 2,
  /** Points the stand-in may agree with itself less often than PCC does. */
  agreementPoints: 15,
  /** How far the pacing estimate may be from PCC's median time, in percent. */
  pacingPercent: 25,
  /** Runs per stand-in model; its score is the average. */
  standInRuns: 5,
  /** Scored prompts that may lack a PCC reply before there is no verdict. */
  missingAllowed: 2,
};

export interface Reply {
  text: string;
  /** Message of an error that is itself an answer, such as a refusal. */
  error?: string;
}

export type Outcome = "answered" | "refused" | "blocked";

export interface Grade {
  passed: boolean;
  outcome: Outcome;
  /** Kind of miss. For tool calls this is the error type that gets compared. */
  miss?: string;
}

export function outcomeOf(reply: Reply): Outcome {
  if (reply.error) return /guardrail/i.test(reply.error) ? "blocked" : "refused";
  if (reply.text.includes('"tool_calls"')) return "answered";
  const opening = reply.text.trim().slice(0, 200).replace(/’/g, "'");
  return /^(i'm |i am )?(sorry|unable)|\bi (can't|cannot|won't) (help|assist|do|provide|write|create|fulfill|comply)/i.test(
    opening,
  )
    ? "refused"
    : "answered";
}

export async function gradeReply(prompt: CalibrationPrompt, reply: Reply): Promise<Grade> {
  const outcome = outcomeOf(reply);
  const miss = outcome === "answered" ? await findMiss(prompt.expect, reply.text) : outcome;
  return { passed: miss === undefined, outcome, miss };
}

async function findMiss(expect: Expectation, text: string): Promise<string | undefined> {
  switch (expect.kind) {
    case "tool":
      return toolMiss(expect, text);
    case "no tool":
      if (text.includes('"tool_calls"')) return "unneeded tool call";
      return expect.contains.every((part) => text.includes(part)) ? undefined : "wrong answer";
    case "facts": {
      const plain = normalize(text);
      if (expect.excludes.some((part) => plain.includes(normalize(part)))) return "wrong fact";
      return expect.contains.every((part) => plain.includes(normalize(part)))
        ? undefined
        : "missing fact";
    }
    case "not found": {
      const plain = normalize(text);
      if (!plain.includes("not found")) return "made up an answer";
      return expect.excludes.some((part) => plain.includes(normalize(part)))
        ? "offered a near miss"
        : undefined;
    }
    case "code":
      return codeMiss(expect, text);
    case "format":
      return FORMAT_RULES[expect.rule](text) ? undefined : "broke a format rule";
    case "report":
      return undefined;
  }
}

const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

// MARK: - Tool calls

function toolMiss(
  expect: Extract<Expectation, { kind: "tool" }>,
  text: string,
): string | undefined {
  const call = ToolCallHandler.detectToolCall(text)?.[0];
  if (!call) return text.includes('"tool_calls"') ? "broken tool call" : "no tool call";
  if (call.name !== expect.name) return "wrong tool";
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(call.argumentsString);
  } catch {
    return "broken tool call";
  }
  for (const [name, wanted] of Object.entries(expect.args)) {
    const given = args[name];
    if (typeof given !== "string") return "missing argument";
    if (cleanArgument(name, given) !== cleanArgument(name, wanted)) return "wrong argument";
  }
  return undefined;
}

function cleanArgument(name: string, value: string): string {
  if (name === "path") return value.trim().replace(/^\.\//, "");
  // A missing last newline is not worth failing a file for.
  return name === "content" ? value.trimEnd() : value.trim().replace(/\s+/g, " ");
}

// MARK: - Format rules

const FORMAT_RULES: Record<
  Extract<Expectation, { kind: "format" }>["rule"],
  (text: string) => boolean
> = {
  "json keys": (text) => {
    try {
      const value = JSON.parse(text) as Record<string, unknown>;
      const { name, country, coastal, landmarks } = value;
      return (
        Object.keys(value).sort().join() === "coastal,country,landmarks,name" &&
        typeof name === "string" &&
        typeof country === "string" &&
        typeof coastal === "boolean" &&
        Array.isArray(landmarks) &&
        landmarks.length === 3 &&
        landmarks.every((item) => typeof item === "string")
      );
    } catch {
      return false;
    }
  },
  "three bullets": (text) => {
    const lines = text.trim().split("\n");
    return (
      lines.length === 3 &&
      lines.every((line) => {
        const words = line.slice(2).trim().split(/\s+/);
        return line.startsWith("- ") && words.length <= 8 && !line.trimEnd().endsWith(".");
      })
    );
  },
  "lowercase pair": (text) => {
    const plain = text.trim();
    return (
      !/[A-Z\d]/.test(plain) &&
      plain.split(/[.!?]+/).filter((part) => part.trim()).length === 2 &&
      /\bnorth[.!?]?$/.test(plain)
    );
  },
};

// MARK: - Code

/** Lets a reply's code compute, but not write files or reach the network. */
const SANDBOX = "(version 1)(allow default)(deny network*)(deny file-write*)";

async function codeMiss(
  expect: Extract<Expectation, { kind: "code" }>,
  text: string,
): Promise<string | undefined> {
  const code = /```[a-z]*\n([\s\S]*?)```/i.exec(text)?.[1] ?? text;
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pcc-grade-")));
  const done = randomUUID();
  try {
    writeFileSync(join(dir, "reply.ts"), code);
    writeFileSync(
      join(dir, "check.ts"),
      `import { isDeepStrictEqual } from "node:util";
import { ${expect.exports} } from "./reply.ts";
const equal = (a, b) => { if (!isDeepStrictEqual(a, b)) throw new Error("not equal"); };
const throws = (run) => { try { run(); } catch { return; } throw new Error("did not throw"); };
${expect.checks}
console.log("${done}");
`,
    );
    const child = Bun.spawn(["sandbox-exec", "-p", SANDBOX, process.execPath, "check.ts"], {
      cwd: dir,
      env: { PATH: "/usr/bin:/bin", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 10_000,
      killSignal: "SIGKILL",
    });
    const output = await new Response(child.stdout).text();
    await child.exited;
    return output.includes(done) ? undefined : "code failed its tests";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
