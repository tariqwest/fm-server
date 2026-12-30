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
  target: string;
  id: string;
  inputBudget: number;
  rawTokens: number;
  baseline: { status: number; promptTokens: number };
  outcome: string;
  gap?: { kind: string; reason: string; facts?: string[] };
  firstPromptTokens: number;
  peakCallTokens: number;
  reductionPct: number;
  schemaCopies: number;
  factCount: number;
  missing: string[];
  confirmedLost: string[];
  resolvedKnown: string[];
  orderChecks: string[];
  deterministic: boolean;
}

interface ReplayReport {
  rows: ReplayRow[];
  failures: string[];
}

function scorecard(report: ReplayReport): string {
  const header = [
    "target".padEnd(10),
    "case".padEnd(29),
    "raw".padStart(6),
    "none".padStart(5),
    "budget".padStart(6),
    "first".padStart(6),
    "peak".padStart(6),
    "saved".padStart(6),
    "schemas".padStart(7),
    "facts".padStart(5),
    "order".padStart(5),
    "det".padStart(4),
    "outcome",
  ].join(" ");
  const lines = report.rows.map((row) =>
    [
      row.target.padEnd(10),
      row.id.padEnd(29),
      String(row.rawTokens).padStart(6),
      String(row.baseline.status === 400 ? "400" : row.baseline.promptTokens).padStart(5),
      String(row.inputBudget).padStart(6),
      String(row.firstPromptTokens).padStart(6),
      String(row.peakCallTokens || "-").padStart(6),
      `${row.reductionPct}%`.padStart(6),
      String(row.schemaCopies || "-").padStart(7),
      `${row.factCount - row.missing.length}/${row.factCount}`.padStart(5),
      (row.orderChecks.length === 0
        ? "-"
        : row.orderChecks.every((c) => c.endsWith(":ok"))
          ? "ok"
          : "bad"
      ).padStart(5),
      (row.deterministic ? "yes" : "no").padStart(4),
      row.outcome,
    ].join(" "),
  );
  const sections = [header, ...lines];
  const list = (title: string, entries: string[]) => {
    if (entries.length > 0) sections.push("", title, ...entries.map((entry) => `  ${entry}`));
  };
  list(
    "Documented gaps (virtualize cannot fully serve the case on this window)",
    report.rows.flatMap((row) =>
      row.gap
        ? [
            `${row.target}/${row.id}: ${row.gap.kind} ${JSON.stringify(row.gap.facts ?? [])} — ${row.gap.reason}`,
          ]
        : [],
    ),
  );
  list(
    "Measured losses (documented, not failures)",
    report.rows
      .filter((row) => row.confirmedLost.length > 0)
      .map((row) => `${row.target}/${row.id}: ${row.confirmedLost.join(", ")}`),
  );
  list(
    "Known losses that now survive — update knownLostFacts",
    report.rows
      .filter((row) => row.resolvedKnown.length > 0)
      .map((row) => `${row.target}/${row.id}: ${row.resolvedKnown.join(", ")}`),
  );
  return sections.join("\n");
}

describe("agent context replay", () => {
  test("keeps required facts inside the system 4k/8k and pcc 32k windows", async () => {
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

    expect([...new Set(report.rows.map((row) => row.target))]).toEqual([
      "system-4k",
      "system-8k",
      "pcc-32k",
      "pcc-32k-4t",
    ]);
    expect(report.failures).toEqual([]);
  }, 300_000);
});
