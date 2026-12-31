// ============================================================================
// ContextSuite.eval.test.ts — Live scorecard for prompt compression and
// context virtualization, run against a real fm-serve model.
//
// Requests go through /v1/chat/completions at the model's own window, and
// virtualize runs both streamed and buffered. Hidden hops are only counted on the
// streamed row, where the server reports them.
//
// Skipped unless FM_SERVER_EVAL=1 and fm-serve reports the requested model, so
// the default `bun test` run stays offline and deterministic. A pcc run draws
// on a rolling 24-hour ledger of 100 requests across all eval runs: it refuses
// before sending when the plan cannot fit what is left, and otherwise stops at
// its effective cap or once its quota is reached or nearly reached.
//
// Environment:
//   FM_SERVER_EVAL=1            enable the live run
//   FM_SERVER_EVAL_CASE=<id>    only run one suite case
//   FM_SERVER_EVAL_MODEL=system model id (system | pcc), default system
//   FM_SERVER_EVAL_SET=core     core | full, default core on pcc, full on system
//   FM_SERVER_EVAL_MAX_REQUESTS=<n>  per-run cap, never above the daily ledger's remainder
//   FM_SERVER_EVAL_RECORD=<file>  append every row, request, and raw reply as JSON Lines
//   FM_SERVER_EVAL_STRICT=1     fail the run when any case errors
// ============================================================================

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeAppContext, createApp } from "../../src/server/app.js";
import type { InferenceService } from "../../src/server/sdk/InferenceService.js";
import { emptyReplyNote, postChat } from "../support/agent-eval/chat-client.js";
import {
  describeModelQuota,
  interruptionReason,
  liveStopReason,
  resolveLiveTarget,
} from "../support/agent-eval/diagnostics.js";
import { classifyFailure, describeFailure, saveRow } from "../support/agent-eval/failure-record.js";
import {
  type ContextMode,
  describePartialRun,
  isVirtualize,
} from "../support/agent-eval/request-budget.js";
import { type ContextCase, scoreAnswer } from "../support/context-suite.js";

const MAX_RECENT_TURNS = 2;

interface RunResult {
  answer: string;
  refusal?: string;
  /** Shown in place of the answer when the reply carried no text. */
  note?: string;
  promptTokens: number;
  elapsedMs: number;
  hops: number;
}

const strict = process.env.FM_SERVER_EVAL_STRICT === "1";
const live = await resolveLiveTarget("context suite", "system");
const { model } = live;
const { contextCases, contextModes } = live.selection;
const evalDescribe = live.available && contextCases.length > 0 ? describe : describe.skip;

const stubInference = {
  contextSize: live.contextWindow,
  openSession: () => {
    throw new Error("The SDK backend must not open for fm-serve evaluation runs");
  },
} as unknown as InferenceService;

async function runMode(testCase: ContextCase, mode: ContextMode): Promise<RunResult> {
  const started = performance.now();
  const contextCacheDir = mkdtempSync(join(tmpdir(), "fm-server-eval-"));
  const app = createApp({
    inference: stubInference,
    contextCacheDir,
    contextOutputReserve: live.outputReserve,
    contextMaxRecentTurns: MAX_RECENT_TURNS,
  });
  const virtualize = isVirtualize(mode);
  try {
    const result = await postChat(app, {
      model,
      messages: testCase.messages,
      stream: mode === "virtualize",
      x_context_strategy: virtualize ? "virtualize" : "compact",
      x_context_compression: virtualize ? "ccr" : mode,
      x_session_id: `eval-${testCase.id}`,
    });
    if (result.error) {
      const after = result.hops > 0 ? ` (after ${result.hops} hidden hops)` : "";
      throw new Error(`${result.error} (HTTP ${result.status})${after}`);
    }
    const note =
      result.refusal !== undefined
        ? `refused: ${result.refusal}`
        : result.toolCalls.length > 0
          ? `called ${result.toolCalls.map((call) => call.function.name).join(", ")}`
          : emptyReplyNote(result);
    return {
      answer: result.content ?? "",
      ...(result.refusal !== undefined ? { refusal: result.refusal } : {}),
      ...(note ? { note } : {}),
      promptTokens: result.promptTokens,
      elapsedMs: performance.now() - started,
      hops: result.hops,
    };
  } finally {
    closeAppContext(app);
    rmSync(contextCacheDir, { recursive: true, force: true });
  }
}

/** "2 hop limit, 1 wrong answer" */
function countKinds(kinds: string[]): string {
  return [...new Set(kinds)]
    .map((kind) => `${kinds.filter((item) => item === kind).length} ${kind}`)
    .join(", ");
}

evalDescribe("context suite — live scorecard", () => {
  test("runs every case through every pipeline mode", async () => {
    console.log(
      `\nContext suite on ${model}: ${live.contextWindow}-token window, ${live.outputReserve} reserved for output`,
    );
    // Rows print as they finish so an interrupted run still leaves a scorecard.
    const print = (line: string) => console.log(line);
    print("case                          mode                 pass   tokens  hops     ms answer");
    const totals = new Map<
      ContextMode,
      { passed: number; known: number; tokens: number; answered: number; kinds: string[] }
    >();
    const errors: string[] = [];
    const failures: string[] = [];
    const gapNotes: string[] = [];
    const resolvedGaps: string[] = [];
    const virtualizeFailures: string[] = [];
    const rows = contextCases.flatMap((item) => contextModes.map((mode) => `${item.id}/${mode}`));
    const finished: string[] = [];
    let interrupted: string | undefined;
    let stopped: string | undefined;

    for (const testCase of contextCases) {
      let baselineTokens: number | null = null;

      for (const mode of contextModes) {
        stopped ??= await liveStopReason(live);
        if (stopped) break;
        const firstCall = live.budget.calls.length;
        const row = `${testCase.id}/${mode}`;
        const total = totals.get(mode) ?? {
          passed: 0,
          known: 0,
          tokens: 0,
          answered: 0,
          kinds: [],
        };
        const recordFailure = (error?: string, refusal?: string) => {
          const calls = live.budget.calls.slice(firstCall);
          total.kinds.push(classifyFailure(calls, error, refusal));
          if (isVirtualize(mode)) {
            virtualizeFailures.push(describeFailure(row, calls, error, refusal));
          }
        };
        let result: RunResult;
        try {
          result = await runMode(testCase, mode);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          stopped = await interruptionReason(live);
          if (stopped) {
            interrupted = `${testCase.id}/${mode}`;
            const calls = live.budget.calls.slice(firstCall);
            print(`${testCase.id.padEnd(29)} ${mode.padEnd(19)}  interrupted, not scored`);
            console.log(describeFailure(interrupted, calls, message));
            break;
          }
          finished.push(`${testCase.id}/${mode}`);
          errors.push(`${testCase.id}/${mode}: ${message}`);
          totals.set(mode, total);
          recordFailure(message);
          saveRow({
            row,
            passed: false,
            error: message,
            calls: live.budget.calls.slice(firstCall),
          });
          print(
            [
              testCase.id.padEnd(29),
              mode.padEnd(19),
              "ERROR".padStart(5),
              "-".padStart(8),
              "-".padStart(5),
              "-".padStart(6),
              message.slice(0, 80),
            ].join(" "),
          );
          continue;
        }

        finished.push(`${testCase.id}/${mode}`);
        if (mode === "off") baselineTokens = result.promptTokens;
        const passed = scoreAnswer(testCase, result.answer);
        if (!passed) recordFailure(undefined, result.refusal);
        saveRow({ row, passed, ...result, calls: live.budget.calls.slice(firstCall) });
        const gapMode = isVirtualize(mode) ? "virtualize" : mode;
        const knownGap = testCase.knownGaps?.find((gap) => gap.mode === gapMode);
        if (!passed && knownGap) {
          gapNotes.push(`${testCase.id}/${mode}: ${knownGap.reason}`);
        } else if (!passed) {
          failures.push(`${testCase.id}/${mode}`);
        } else if (knownGap) {
          resolvedGaps.push(`${testCase.id}/${mode}`);
        }
        if (result.note) failures.push(`${testCase.id}/${mode}: ${result.note}`);
        if (
          (mode === "lite" || mode === "filler") &&
          baselineTokens !== null &&
          result.promptTokens > baselineTokens
        ) {
          failures.push(`${testCase.id}/${mode}: tokens grew over off baseline`);
        }

        total.passed += passed ? 1 : 0;
        total.known += !passed && knownGap ? 1 : 0;
        total.tokens += result.promptTokens;
        total.answered += 1;
        totals.set(mode, total);

        print(
          [
            testCase.id.padEnd(29),
            mode.padEnd(19),
            (passed ? "yes" : knownGap ? "known" : "no").padStart(5),
            String(result.promptTokens).padStart(8),
            String(result.hops).padStart(5),
            String(Math.round(result.elapsedMs)).padStart(6),
            (result.note ? `[${result.note}]` : result.answer.replace(/\s+/g, " ")).slice(0, 80),
          ].join(" "),
        );
      }
      if (stopped) break;
    }
    if (stopped) console.log(`\n${describePartialRun(stopped, rows, finished, interrupted)}`);
    const summary = [...totals.entries()].map(
      ([mode, total]) =>
        `${mode}: ${total.passed}/${total.passed + total.kinds.length} passed, avg ${Math.round(total.tokens / Math.max(1, total.answered))} prompt tokens${total.known > 0 ? `, ${total.known} known gap` : ""}${total.kinds.length > 0 ? `; not passed: ${countKinds(total.kinds)}` : ""}`,
    );
    console.log(`\nSummary\n${summary.join("\n")}`);
    console.log(`${live.budget.sent} model requests sent so far in this run\n`);
    if (errors.length > 0) {
      console.log(`Errors\n${errors.join("\n")}\n`);
      console.log(`Quota context\n${await describeModelQuota(model)}\n`);
    }
    if (failures.length > 0) console.log(`Misses\n${failures.join("\n")}\n`);
    if (gapNotes.length > 0) console.log(`Known gaps\n${gapNotes.join("\n")}\n`);
    if (virtualizeFailures.length > 0) {
      console.log(`Virtualize failures, raw replies\n${virtualizeFailures.join("\n")}\n`);
    }
    if (resolvedGaps.length > 0) {
      console.log(`Resolved known gaps — drop them from knownGaps\n${resolvedGaps.join("\n")}\n`);
    }

    if (strict) {
      expect(errors).toEqual([]);
      expect(failures).toEqual([]);
      expect(stopped).toBeUndefined();
    }
  }, 3_600_000);
});
