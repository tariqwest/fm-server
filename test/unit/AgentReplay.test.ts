// ============================================================================
// AgentReplay.test.ts — Deterministic agent-context replay.
//
// The replay itself runs in a child process (test/support/agent-eval/
// replay-child.ts) because Bun's `mock.module` is process-wide and the other
// unit tests already stub `fm-serve-anywhere`. This file only spawns the
// worker, prints the scorecard, and fails on the worker's own failures.
//
// No model, network, or fm-serve installation is required.
// ============================================================================

import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..");
// Bun only treats an argument as a path when it starts with `./` (or is a
// `*.test.ts` file), and the worker deliberately is not a `.test` file: it must
// not be picked up by the default `bun test` run.
const childPath = "./test/support/agent-eval/replay-child.ts";

interface ReplayRow {
  id: string;
  rawTokens: number;
  toolCharsBefore: number;
  baseline: { status: number; promptTokens: number };
  virtual: { promptTokens: number; wholeRequestReductionPct: number };
  required: number;
  missing: string[];
  confirmedLost: string[];
  resolvedKnown: string[];
  hopMissReasons?: Array<{ fact: string; reason: string }>;
  orderChecks: string[];
  deterministic: boolean;
}

interface ReplayReport {
  rows: ReplayRow[];
  failures: string[];
}

function scorecard(report: ReplayReport): string {
  const header = [
    "case".padEnd(29),
    "raw".padStart(7),
    "none".padStart(6),
    "virtual".padStart(8),
    "saved".padStart(6),
    "facts".padStart(5),
    "lost".padStart(4),
    "order".padStart(5),
    "det".padStart(4),
  ].join(" ");
  const lines = report.rows.map((row) =>
    [
      row.id.padEnd(29),
      String(row.rawTokens).padStart(7),
      String(row.baseline.status === 400 ? "400" : row.baseline.promptTokens).padStart(6),
      String(row.virtual.promptTokens).padStart(8),
      `${row.virtual.wholeRequestReductionPct}%`.padStart(6),
      String(row.required).padStart(5),
      String(row.confirmedLost.length).padStart(4),
      (row.orderChecks.length === 0
        ? "-"
        : row.orderChecks.every((c) => c.endsWith(":ok"))
          ? "ok"
          : "bad"
      ).padStart(5),
      (row.deterministic ? "yes" : "no").padStart(4),
    ].join(" "),
  );
  const losses = report.rows
    .filter((row) => row.confirmedLost.length > 0)
    .map((row) => `  ${row.id}: ${row.confirmedLost.join(", ")}`);
  const resolved = report.rows
    .filter((row) => row.resolvedKnown.length > 0)
    .map((row) => `  ${row.id}: ${row.resolvedKnown.join(", ")}`);
  const sections = [header, ...lines];
  if (losses.length > 0) sections.push("", "Measured losses (documented, not failures)", ...losses);
  const hopMisses = report.rows.flatMap((row) =>
    (row.hopMissReasons ?? []).map((miss) => `  ${row.id}: ${miss.fact} — ${miss.reason}`),
  );
  if (hopMisses.length > 0) {
    sections.push("", "Hop misses (fact still unreachable after inspect/search)", ...hopMisses);
  }
  if (resolved.length > 0) {
    sections.push("", "Known losses that now survive — update knownLostFacts", ...resolved);
  }
  return sections.join("\n");
}

describe("agent context replay", () => {
  test("holds the input budget while keeping required facts", async () => {
    const proc = Bun.spawn(["bun", "test", childPath], {
      cwd: repoRoot,
      env: { ...process.env, NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    const reportLine = stdout
      .split("\n")
      .reverse()
      .find((line) => line.trim().startsWith('{"rows"'));
    if (!reportLine) {
      console.log(stdout);
      console.log(stderr);
      throw new Error(`replay worker produced no report (exit ${code})`);
    }

    const report = JSON.parse(reportLine) as ReplayReport;
    console.log(`\n${scorecard(report)}\n`);

    for (const row of report.rows) {
      expect({ id: row.id, missing: row.missing }).toEqual({ id: row.id, missing: [] });
      expect({ id: row.id, deterministic: row.deterministic }).toEqual({
        id: row.id,
        deterministic: true,
      });
    }
    expect(report.failures).toEqual([]);
  }, 300_000);
});
