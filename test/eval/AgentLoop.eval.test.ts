// ============================================================================
// AgentLoop.eval.test.ts — Live agent-loop matrix for context strategies.
//
// Each scenario runs a real client-side tool loop against
// /v1/chat/completions: the model sees only the prepared payload, executes
// tools through a sandboxed fixture toolkit, and is graded on the resulting
// workspace state rather than on its prose.
//
// Skipped unless FM_SERVER_EVAL=1 and fm-serve reports the requested model, so
// the default `bun test` run stays offline and deterministic. The offline
// counterpart is test/unit/AgentReplay.test.ts.
//
// Environment:
//   FM_SERVER_EVAL=1            enable the live run
//   FM_SERVER_EVAL_CASE=<id>    only run one scenario
//   FM_SERVER_EVAL_MODEL=pcc    model id (system | pcc), default pcc
//   FM_SERVER_EVAL_STRICT=1     fail on graded misses, errors, or overflow
// ============================================================================

import { describe, expect, test } from "bun:test";
import { fmServeAvailable } from "fm-serve-anywhere";
import { describeModelQuota } from "../support/agent-eval/diagnostics.js";
import {
  type AgentRunMetrics,
  runAgentScenario,
  summarizeGrade,
} from "../support/agent-eval/runner.js";
import { LIVE_SCENARIOS, scenarioById } from "../support/agent-eval/scenarios.js";

interface MatrixRow {
  strategy: "none" | "compact" | "virtualize";
  compression: "off" | "lite" | "filler" | "ccr";
}

/** Baseline, then each progressive pipeline stage on the same scenarios. */
const MATRIX: MatrixRow[] = [
  { strategy: "none", compression: "off" },
  { strategy: "compact", compression: "off" },
  { strategy: "compact", compression: "lite" },
  { strategy: "compact", compression: "filler" },
  { strategy: "virtualize", compression: "ccr" },
];

const requested = process.env.FM_SERVER_EVAL === "1";
const strict = process.env.FM_SERVER_EVAL_STRICT === "1";
const caseFilter = process.env.FM_SERVER_EVAL_CASE;
const model = (process.env.FM_SERVER_EVAL_MODEL ?? "pcc") as "system" | "pcc";

const availability = requested ? await fmServeAvailable() : null;
const modelStatus = availability?.find((entry) => entry.model === model);
const modelAvailable = modelStatus?.available === true;
// Report why the run cannot start, plus quota detail: `fm-serve` only reports
// a short reason, while /v1/quota-usage and the serve health payload explain
// whether a quota is reached and when it resets.
const skipReport =
  requested && !modelAvailable
    ? [
        `Skipping live agent eval (${model}): ${trimPeriod(
          modelStatus?.reason ?? "fm-serve did not report the model as available",
        )}.`,
        await describeModelQuota(model),
      ].join("\n")
    : null;
if (skipReport) console.log(skipReport);
const evalDescribe = modelAvailable ? describe : describe.skip;

const scenarios = caseFilter ? [scenarioById(caseFilter)] : LIVE_SCENARIOS;

function modeLabel(row: MatrixRow): string {
  return `${row.strategy}/${row.compression}`;
}

/** fm-serve reasons already end with a period; the report adds its own. */
function trimPeriod(text: string): string {
  return text.trim().replace(/\.+$/, "");
}

function turnTrace(result: AgentRunMetrics): string {
  return result.turns
    .map((turn) => `${turn.step}:${turn.estimatedTokens}->${turn.promptTokens}`)
    .join(" ");
}

evalDescribe("agent loop — live context matrix", () => {
  test("grades every scenario through every strategy and compression mode", async () => {
    const rows = [
      [
        "case".padEnd(24),
        "mode".padEnd(16),
        "grade".padStart(6),
        "known".padStart(5),
        "term".padStart(10),
        "steps".padStart(5),
        "tools".padStart(5),
        "bad".padStart(3),
        "ovf".padStart(3),
        "peak".padStart(7),
        "total".padStart(7),
        "ms".padStart(6),
      ].join(" "),
    ];
    const traces: string[] = [];
    const errors: string[] = [];
    const failures: string[] = [];
    const gapNotes: string[] = [];
    const overflow: string[] = [];
    const totals = new Map<
      string,
      { passed: number; checks: number; peak: number; runs: number }
    >();

    for (const scenario of scenarios) {
      for (const mode of MATRIX) {
        const label = `${scenario.id}/${modeLabel(mode)}`;
        let result: AgentRunMetrics;
        try {
          result = await runAgentScenario(scenario, {
            model,
            strategy: mode.strategy,
            compression: mode.compression,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          errors.push(`${label}: ${message}`);
          rows.push(
            [
              scenario.id.padEnd(24),
              modeLabel(mode).padEnd(16),
              "ERROR".padStart(6),
              "-".padStart(5),
              "-".padStart(10),
              "-".padStart(5),
              "-".padStart(5),
              "-".padStart(3),
              "-".padStart(3),
              "-".padStart(7),
              "-".padStart(7),
              "-".padStart(6),
            ].join(" "),
          );
          continue;
        }

        const summary = summarizeGrade(result.grade);
        const checks = result.grade?.checks ?? [];
        const misses = checks.filter((check) => !check.passed && !check.knownGap);
        const gaps = checks.filter((check) => !check.passed && check.knownGap);

        if (result.error) errors.push(`${label}: ${result.error}`);
        if (result.overflow) overflow.push(`${label} (peak ${result.peakPromptTokens})`);
        for (const gap of gaps) gapNotes.push(`${label}/${gap.id}: ${gap.knownGap ?? gap.detail}`);
        for (const miss of misses) failures.push(`${label}/${miss.id}: ${miss.detail}`);
        if (result.termination === "max_steps") {
          failures.push(`${label}: hit the ${scenario.maxSteps}-step budget without an answer`);
        }

        const total = totals.get(modeLabel(mode)) ?? {
          passed: 0,
          checks: 0,
          peak: 0,
          runs: 0,
        };
        total.passed += summary.passed;
        total.checks += checks.length;
        total.peak = Math.max(total.peak, result.peakPromptTokens);
        total.runs += 1;
        totals.set(modeLabel(mode), total);

        traces.push(
          `${label.padEnd(44)} raw≈${String(result.estimatedTokens).padStart(7)} ${turnTrace(result)}`,
        );

        rows.push(
          [
            scenario.id.padEnd(24),
            modeLabel(mode).padEnd(16),
            `${summary.passed}/${checks.length}`.padStart(6),
            String(summary.known).padStart(5),
            result.termination.padStart(10),
            String(result.steps).padStart(5),
            String(result.toolCalls).padStart(5),
            String(result.invalidToolCalls).padStart(3),
            (result.overflow ? "yes" : "no").padStart(3),
            String(result.peakPromptTokens).padStart(7),
            String(result.promptTokens).padStart(7),
            String(Math.round(result.elapsedMs)).padStart(6),
          ].join(" "),
        );
      }
    }

    console.log(`\n${rows.join("\n")}`);

    const summary = [...totals.entries()].map(
      ([mode, total]) =>
        `${mode}: ${total.passed}/${total.checks} checks passed over ${total.runs} runs, peak ${total.peak} prompt tokens`,
    );
    console.log(`\nSummary\n${summary.join("\n")}\n`);

    console.log(`Per-turn tokens (estimated->server)\n${traces.join("\n")}\n`);
    if (overflow.length > 0) console.log(`Overflow\n${overflow.join("\n")}\n`);
    if (gapNotes.length > 0) console.log(`Known gaps\n${gapNotes.join("\n")}\n`);
    if (errors.length > 0) {
      console.log(`Errors\n${errors.join("\n")}\n`);
      // Errors are usually quota exhaustion or throttling: attach the quota
      // report so a failed live run explains itself.
      console.log(`Quota context\n${await describeModelQuota(model)}\n`);
    }
    if (failures.length > 0) console.log(`Misses\n${failures.join("\n")}\n`);

    if (strict) {
      expect({ errors, misses: failures }).toEqual({ errors: [], misses: [] });
    }
  }, 1_800_000);
});
