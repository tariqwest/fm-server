// ============================================================================
// OverflowSuite.eval.test.ts — Live comparison on histories that do not fit the
// 4k `system` window: lite, virtualize, and map-reduce, plus a filler-free
// control. Runs on `system` only.
//
// Environment:
//   FM_SERVER_EVAL=1            enable the live run
//   FM_SERVER_EVAL_CASE=<id>    only run one case
//   FM_SERVER_EVAL_MODES=<list> comma-separated subset of control,lite,virtualize,map-reduce
//   FM_SERVER_EVAL_REPEATS=3    passes over the whole suite
//   FM_SERVER_EVAL_MAX_REQUESTS stop after this many model requests
//   FM_SERVER_EVAL_RECORD=<file>  append every row, request, and raw reply as JSON Lines
// ============================================================================

import { describe, expect, test } from "bun:test";
import { liveModelReady } from "../support/agent-eval/diagnostics.js";
import { saveRow } from "../support/agent-eval/failure-record.js";
import {
  OVERFLOW_MODES,
  type OverflowRow,
  overflowOrder,
  runOverflowRow,
  summarizeOverflow,
} from "../support/agent-eval/overflow-run.js";
import {
  budgetStopReason,
  requestCap,
  sharedBudget,
} from "../support/agent-eval/request-budget.js";
import { OVERFLOW_SUITE } from "../support/overflow-suite.js";

const requested = process.env.FM_SERVER_EVAL === "1";
if (requested && (process.env.FM_SERVER_EVAL_MODEL ?? "system") !== "system") {
  throw new Error("The long-history suite compares strategies on the `system` window only");
}
const only = process.env.FM_SERVER_EVAL_CASE;
const cases = OVERFLOW_SUITE.filter(({ id }) => only === undefined || id === only);
if (requested && cases.length === 0) throw new Error(`Unknown FM_SERVER_EVAL_CASE '${only}'`);
const modesRequested = process.env.FM_SERVER_EVAL_MODES;
const modes =
  modesRequested === undefined
    ? OVERFLOW_MODES
    : OVERFLOW_MODES.filter((mode) => modesRequested.split(",").includes(mode));
if (requested && modesRequested !== undefined) {
  for (const name of modesRequested.split(",")) {
    if (!(OVERFLOW_MODES as readonly string[]).includes(name)) {
      throw new Error(`Unknown FM_SERVER_EVAL_MODES entry '${name}'`);
    }
  }
  if (modes.length === 0) throw new Error("FM_SERVER_EVAL_MODES selected no modes");
}
const repeats = Number(process.env.FM_SERVER_EVAL_REPEATS ?? 3);
if (!Number.isInteger(repeats) || repeats < 1) {
  throw new Error("FM_SERVER_EVAL_REPEATS must be a positive integer");
}
const ready = requested && (await liveModelReady("long-history suite", "system"));

(ready ? describe : describe.skip)("long-history suite — live scorecard", () => {
  test("compares strategies on histories larger than the window", async () => {
    const budget = sharedBudget("system", requestCap("system"));
    const order = overflowOrder(cases, repeats, modes);
    const rows: OverflowRow[] = [];
    console.log("\npass case                        mode         ok   facts calls     ms answer");
    for (const { pass, testCase, mode } of order) {
      if (budgetStopReason(budget)) break;
      const row = await runOverflowRow(testCase, mode, budget);
      // The cap cut this row short, so it says nothing about the mode.
      if (budget.refused) break;
      rows.push(row);
      saveRow({ row: `${row.id}/${mode}`, pass, ...row });
      console.log(
        [
          String(pass).padStart(4),
          row.id.padEnd(27),
          mode.padEnd(12),
          (row.passed ? "yes" : "no").padEnd(4),
          (row.factsInPrompt ? "yes" : "no").padEnd(5),
          String(row.calls.length).padStart(5),
          String(Math.round(row.elapsedMs)).padStart(6),
          row.passed
            ? row.answer.slice(0, 60)
            : `[${row.cause}] ${row.error ?? row.answer}`.slice(0, 120),
        ]
          .join(" ")
          .replace(/\s*\n\s*/g, " "),
      );
    }

    if (rows.length < order.length) {
      console.log(`\nPARTIAL RESULTS: ${rows.length} of ${order.length} rows ran.`);
    }
    const summary = summarizeOverflow(rows, modes);
    console.log("\nSummary (facts = the last prompt held everything the answer needs)");
    for (const mode of modes) {
      const total = summary.totals[mode];
      console.log(
        `${mode.padEnd(12)} ${total.passed}/${total.rows} passed, facts in ${total.factsInPrompt}/${total.rows}`,
      );
    }
    console.log(`Left out because the control failed: ${summary.excluded.join(", ") || "none"}`);
    for (const { other, difference, p } of summary.comparisons) {
      console.log(
        `virtualize minus ${other}: ${(difference * 100).toFixed(0)} points, p=${p.toFixed(3)} (paired by case)`,
      );
    }
    const causes = rows
      .filter((row) => row.mode === "virtualize" && !row.passed)
      .map((row) => `${row.cause}, facts ${row.factsInPrompt ? "in" : "not in"} the last prompt`);
    for (const cause of new Set(causes)) {
      console.log(
        `virtualize failures: ${causes.filter((item) => item === cause).length} ${cause}`,
      );
    }
    console.log(`${budget.sent} model requests sent\n`);
    expect(rows.length).toBeGreaterThan(0);
  }, 3_600_000);
});
