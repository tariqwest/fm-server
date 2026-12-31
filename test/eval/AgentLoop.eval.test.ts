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
// The model also selects the window: `system` runs at the host's 4k/8k and
// `pcc` at 32k. A pcc run draws on a rolling 24-hour ledger of 100 requests
// across all eval runs: it refuses before sending when the plan cannot fit
// what is left, and otherwise stops at its effective cap or once its quota is
// reached or nearly reached.
//
// Environment:
//   FM_SERVER_EVAL=1            enable the live run
//   FM_SERVER_EVAL_CASE=<id>    only run one scenario
//   FM_SERVER_EVAL_MODEL=pcc    model id (system | pcc), default pcc
//   FM_SERVER_EVAL_SET=core     core | full, default core on pcc, full on system
//   FM_SERVER_EVAL_MAX_REQUESTS=<n>  per-run cap, never above the daily ledger's remainder
//   FM_SERVER_EVAL_RECORD=<file>  append every row, request, and raw reply as JSON Lines
//   FM_SERVER_EVAL_STRICT=1     fail on graded misses, errors, or overflow
// ============================================================================

import { describe, expect, test } from "bun:test";
import {
  describeModelQuota,
  interruptionReason,
  liveStopReason,
  resolveLiveTarget,
} from "../support/agent-eval/diagnostics.js";
import { describeFailure, saveRow } from "../support/agent-eval/failure-record.js";
import { type AgentMode, describePartialRun } from "../support/agent-eval/request-budget.js";
import {
  type AgentRunMetrics,
  gradeSeedWorkspace,
  runAgentScenario,
  summarizeGrade,
} from "../support/agent-eval/runner.js";

/**
 * Modes that cannot start these long sessions on a small window. Overflows here
 * are reported as documented gaps; any other error still counts as an error.
 */
const SYSTEM_OVERFLOW_GAPS: Record<string, string> = {
  "none/off": "none never compacts, and every scenario starts above the system window",
};

const strict = process.env.FM_SERVER_EVAL_STRICT === "1";
const live = await resolveLiveTarget("agent eval", "pcc");
const { model } = live;
const { scenarios, agentModes } = live.selection;
const evalDescribe = live.available && scenarios.length > 0 ? describe : describe.skip;

function modeLabel(row: AgentMode): string {
  return `${row.strategy}/${row.compression}`;
}

function turnTrace(result: AgentRunMetrics): string {
  return result.turns
    .map(
      (turn) =>
        `${turn.step}:${turn.estimatedTokens}->${turn.promptTokens}${turn.hops > 0 ? `(${turn.hops} hops)` : ""}`,
    )
    .join(" ");
}

evalDescribe("agent loop — live context matrix", () => {
  test("grades every scenario through every strategy and compression mode", async () => {
    console.log(
      `\nAgent loop on ${model}: ${live.contextWindow}-token window, ${live.outputReserve} reserved for output`,
    );
    // Rows print as they finish so an interrupted run still leaves a scorecard.
    const print = (line: string) => console.log(line);
    print(
      [
        "case".padEnd(24),
        "mode".padEnd(16),
        "grade".padStart(6),
        "seed".padStart(5),
        "known".padStart(5),
        "term".padStart(10),
        "steps".padStart(5),
        "tools".padStart(5),
        "bad".padStart(3),
        "hops".padStart(4),
        "ovf".padStart(3),
        "peak".padStart(7),
        "total".padStart(7),
        "ms".padStart(7),
      ].join(" "),
    );
    const traces: string[] = [];
    const errors: string[] = [];
    const failures: string[] = [];
    const gapNotes: string[] = [];
    const overflow: string[] = [];
    const virtualizeFailures: string[] = [];
    const totals = new Map<
      string,
      { passed: number; checks: number; seed: number; answered: number; peak: number; runs: number }
    >();
    const rows = scenarios.flatMap((item) =>
      agentModes.map((mode) => `${item.id}/${modeLabel(mode)}`),
    );
    const finished: string[] = [];
    let interrupted: string | undefined;
    let stopped = await liveStopReason(live);

    for (const scenario of scenarios) {
      if (stopped) break;
      const seed = summarizeGrade(await gradeSeedWorkspace(scenario)).passed;
      for (const mode of agentModes) {
        stopped ??= await liveStopReason(live);
        if (stopped) break;
        const label = `${scenario.id}/${modeLabel(mode)}`;
        const firstCall = live.budget.calls.length;
        let result: AgentRunMetrics;
        try {
          result = await runAgentScenario(scenario, {
            model,
            strategy: mode.strategy,
            compression: mode.compression,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          finished.push(label);
          errors.push(`${label}: ${message}`);
          print(
            [
              scenario.id.padEnd(24),
              modeLabel(mode).padEnd(16),
              "ERROR".padStart(6),
              "-".padStart(5),
              "-".padStart(5),
              "-".padStart(10),
              "-".padStart(5),
              "-".padStart(5),
              "-".padStart(3),
              "-".padStart(4),
              "-".padStart(3),
              "-".padStart(7),
              "-".padStart(7),
              "-".padStart(7),
            ].join(" "),
          );
          continue;
        }

        if (result.error) stopped = await interruptionReason(live);
        if (stopped) {
          interrupted = label;
          const calls = live.budget.calls.slice(firstCall);
          print(`${scenario.id.padEnd(24)} ${modeLabel(mode).padEnd(16)} interrupted, not scored`);
          console.log(describeFailure(label, calls, result.error));
          break;
        }
        finished.push(label);
        const calls = live.budget.calls.slice(firstCall);
        saveRow({ row: label, ...result, calls });

        const summary = summarizeGrade(result.grade);
        const checks = result.grade?.checks ?? [];
        const misses = checks.filter((check) => !check.passed && !check.knownGap);
        const gaps = checks.filter((check) => !check.passed && check.knownGap);

        const overflowGap =
          model === "system" && result.overflow && result.turns.length === 0
            ? SYSTEM_OVERFLOW_GAPS[modeLabel(mode)]
            : undefined;
        if (overflowGap) gapNotes.push(`${label}: ${overflowGap} (${result.error})`);
        else if (result.error) errors.push(`${label}: ${result.error}`);
        if (result.overflow) overflow.push(`${label} (peak ${result.peakPromptTokens})`);
        for (const gap of gaps) gapNotes.push(`${label}/${gap.id}: ${gap.knownGap ?? gap.detail}`);
        if (!overflowGap) {
          for (const miss of misses) failures.push(`${label}/${miss.id}: ${miss.detail}`);
        }
        if (
          mode.strategy === "virtualize" &&
          (result.error || result.termination !== "answer" || misses.length > 0)
        ) {
          virtualizeFailures.push(describeFailure(label, calls, result.error, result.refusal));
        }
        if (result.refusal !== undefined) failures.push(`${label}: refused: ${result.refusal}`);
        if (result.emptyReply) failures.push(`${label}: ${result.emptyReply}`);
        if (result.termination === "max_steps") {
          failures.push(`${label}: hit the ${scenario.maxSteps}-step budget without an answer`);
        }

        const total = totals.get(modeLabel(mode)) ?? {
          passed: 0,
          checks: 0,
          seed: 0,
          answered: 0,
          peak: 0,
          runs: 0,
        };
        total.passed += summary.passed;
        total.checks += checks.length;
        total.seed += seed;
        total.answered += result.termination === "answer" ? 1 : 0;
        total.peak = Math.max(total.peak, result.peakPromptTokens);
        total.runs += 1;
        totals.set(modeLabel(mode), total);

        traces.push(
          `${label.padEnd(44)} raw≈${String(result.estimatedTokens).padStart(7)} ${turnTrace(result)}`,
        );

        print(
          [
            scenario.id.padEnd(24),
            modeLabel(mode).padEnd(16),
            `${summary.passed}/${checks.length}`.padStart(6),
            String(seed).padStart(5),
            String(summary.known).padStart(5),
            result.termination.padStart(10),
            String(result.steps).padStart(5),
            String(result.toolCalls).padStart(5),
            String(result.invalidToolCalls).padStart(3),
            String(result.hops).padStart(4),
            (result.overflow ? "yes" : "no").padStart(3),
            String(result.peakPromptTokens).padStart(7),
            String(result.promptTokens).padStart(7),
            String(Math.round(result.elapsedMs)).padStart(7),
          ].join(" "),
        );
      }
      if (stopped) break;
    }
    if (stopped) console.log(`\n${describePartialRun(stopped, rows, finished, interrupted)}`);

    const summary = [...totals.entries()].map(
      ([mode, total]) =>
        `${mode}: ${total.passed}/${total.checks} checks passed (${total.seed} hold before any edit), ${total.answered}/${total.runs} runs answered, peak ${total.peak} prompt tokens`,
    );
    console.log(`\nSummary\n${summary.join("\n")}`);
    console.log(`${live.budget.sent} model requests sent so far in this run\n`);

    console.log(`Per-turn tokens (estimated->server)\n${traces.join("\n")}\n`);
    if (overflow.length > 0) console.log(`Overflow\n${overflow.join("\n")}\n`);
    if (gapNotes.length > 0) console.log(`Known gaps\n${gapNotes.join("\n")}\n`);
    if (virtualizeFailures.length > 0) {
      console.log(`Virtualize failures, raw replies\n${virtualizeFailures.join("\n")}\n`);
    }
    if (errors.length > 0) {
      console.log(`Errors\n${errors.join("\n")}\n`);
      // Errors are usually quota exhaustion or throttling: attach the quota
      // report so a failed live run explains itself.
      console.log(`Quota context\n${await describeModelQuota(model)}\n`);
    }
    if (failures.length > 0) console.log(`Misses\n${failures.join("\n")}\n`);

    if (strict) {
      expect({ errors, misses: failures, stopped }).toEqual({
        errors: [],
        misses: [],
        stopped: undefined,
      });
    }
  }, 7_200_000);
});
