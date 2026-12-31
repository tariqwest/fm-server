// ============================================================================
// overflow-map-reduce-child.ts — Process-isolated LIVE rerun of the
// long-history suite's map-reduce rows only. Not a `.test` file: `bun test`
// never picks it up. Run explicitly:
//
//   FM_SERVER_EVAL=1 FM_SERVER_EVAL_RECORD=<file.jsonl> \
//     bun test ./test/support/agent-eval/overflow-map-reduce-child.ts --timeout 3600000
//
// This is the named post-2.1 follow-up (fm-server#15): score the map-reduce
// fallback alone on `system`, 10 cases x FM_SERVER_EVAL_REPEATS passes
// (default 3), without paying for control/lite/virtualize again. The full
// matrix equivalent is FM_SERVER_EVAL_MODES=map-reduce on the eval suite once
// that lands; this worker exists so the rerun does not wait on a merge.
//
// `system` only — on-device, free, never PCC. Refuses to run without
// FM_SERVER_EVAL=1 so it can never fire accidentally.
// ============================================================================

import { describe, expect, test } from "bun:test";
import { liveModelReady } from "./diagnostics.js";
import { saveRow } from "./failure-record.js";
import { overflowOrder, runOverflowRow, summarizeOverflow } from "./overflow-run.js";
import { requestCap, sharedBudget } from "./request-budget.js";
import { OVERFLOW_SUITE } from "../overflow-suite.js";

const requested = process.env.FM_SERVER_EVAL === "1";
if (!requested) {
  console.log("Set FM_SERVER_EVAL=1 to run the live map-reduce rerun. Nothing sent.");
}
const repeats = Number(process.env.FM_SERVER_EVAL_REPEATS ?? 3);
if (!Number.isInteger(repeats) || repeats < 1) {
  throw new Error("FM_SERVER_EVAL_REPEATS must be a positive integer");
}
const only = process.env.FM_SERVER_EVAL_CASE;
const cases = OVERFLOW_SUITE.filter(({ id }) => only === undefined || id === only);
if (requested && cases.length === 0) throw new Error(`Unknown FM_SERVER_EVAL_CASE '${only}'`);
const ready = requested && (await liveModelReady("map-reduce rerun", "system"));

(ready ? describe : describe.skip)("map-reduce rerun — live, system only", () => {
  test("scores the fallback alone over the long-history cases", async () => {
    const budget = sharedBudget("system", requestCap("system"));
    const order = overflowOrder(cases, repeats, ["map-reduce"]);
    const rows = [];
    console.log("\npass case                        ok   facts calls     ms answer");
    for (const { pass, testCase } of order) {
      const row = await runOverflowRow(testCase, "map-reduce", budget);
      rows.push(row);
      saveRow({ row: `${row.id}/map-reduce`, pass, ...row });
      console.log(
        [
          String(pass).padStart(4),
          row.id.padEnd(27),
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
    const summary = summarizeOverflow(rows, ["map-reduce"]);
    const total = summary.totals["map-reduce"];
    console.log(
      `\nmap-reduce ${total.passed}/${total.rows} passed, facts in ${total.factsInPrompt}/${total.rows}`,
    );
    const causes = rows.filter((row) => !row.passed).map((row) => row.cause ?? "unknown");
    for (const cause of new Set(causes)) {
      console.log(`failures: ${causes.filter((item) => item === cause).length} ${cause}`);
    }
    console.log(`${budget.sent} model requests sent\n`);
    expect(rows.length).toBe(order.length);
  }, 3_600_000);
});