// ============================================================================
// OverflowSuite.test.ts — Offline long-history check.
//
// The check itself runs in a child process (test/support/agent-eval/
// overflow-child.ts) because Bun's `mock.module` is process-wide and the other
// unit tests already stub `fm-serve-anywhere`. This file spawns the worker,
// prints the scorecard, and fails on the worker's own failures.
//
// Histories are about twice the 4k `system` window. With a stand-in reader and
// the estimator fitted to live counts, every case must complete through spill
// and hidden hops, or fail with a gap documented in the child. The live
// counterpart is test/eval/OverflowSuite.eval.test.ts.
// ============================================================================

import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..");
const childPath = "./test/support/agent-eval/overflow-child.ts";

interface OverflowRowReport {
  id: string;
  mode: string;
  passed: boolean;
  factsInPrompt: boolean;
  factsReachable: boolean;
  cause?: string;
  answer: string;
  calls: number;
  peakTokens: number;
  firstTokens: number;
  gap?: string;
}

interface OverflowChildReport {
  rows: OverflowRowReport[];
  failures: string[];
}

function scorecard(report: OverflowChildReport): string {
  const header = [
    "case".padEnd(27),
    "mode".padEnd(11),
    "ok".padEnd(4),
    "calls".padStart(5),
    "first".padStart(6),
    "peak".padStart(6),
    "outcome",
  ].join(" ");
  const lines = report.rows.map((row) =>
    [
      row.id.padEnd(27),
      row.mode.padEnd(11),
      (row.passed ? "yes" : "no").padEnd(4),
      String(row.calls).padStart(5),
      String(row.firstTokens || "-").padStart(6),
      String(row.peakTokens || "-").padStart(6),
      row.passed ? row.answer : `[${row.cause}]${row.gap ? " documented gap" : ""}`,
    ].join(" "),
  );
  const sections = [header, ...lines];
  const gaps = report.rows.filter((row) => row.gap);
  if (gaps.length > 0) {
    sections.push("", "Documented gaps (explicit failures, never silent fact loss)");
    for (const row of gaps) sections.push(`  ${row.id}/${row.mode}: ${row.gap}`);
  }
  return sections.join("\n");
}

describe("long-history suite (offline)", () => {
  test("histories larger than the 4k window complete or fail as documented", async () => {
    const proc = Bun.spawn(["bun", "test", childPath], {
      cwd: repoRoot,
      env: {
        ...process.env,
        NO_COLOR: "1",
        FM_SERVE_ANYWHERE_AUTO_SERVE: "0",
        FM_SERVE_ANYWHERE_SERVE_SOCK: "/tmp/no-such-fm-sock-overflow",
      },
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
      throw new Error(`overflow worker produced no report (exit ${code})`);
    }
    const report = JSON.parse(reportLine) as OverflowChildReport;
    console.log(`\n${scorecard(report)}\n`);
    expect(report.rows.length).toBe(40);
    expect(report.failures).toEqual([]);
  }, 300_000);
});
