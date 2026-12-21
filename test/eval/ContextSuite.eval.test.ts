// ============================================================================
// ContextSuite.eval.test.ts — Live scorecard for prompt compression and
// context virtualization, run against the real fm-serve model.
//
// Skipped unless FM_SERVER_EVAL=1 and fm-serve reports an available model, so
// the default `bun test` run stays offline and deterministic.
//
// Environment:
//   FM_SERVER_EVAL=1            enable the live run
//   FM_SERVER_EVAL_CASE=<id>    only run one suite case
//   FM_SERVER_EVAL_STRICT=1     fail the run when any case errors
// ============================================================================

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countTokens, fmServeAvailable, respond } from "fm-serve-anywhere";
import { translateMessagesForFm } from "../../src/server/context/backend-adapter.js";
import { resolveContextConfig } from "../../src/server/context/config.js";
import { ContextStore } from "../../src/server/context/store.js";
import { VirtualizedRunner } from "../../src/server/context/virtualized-runner.js";
import {
  countFmServeTokens,
  prepareBudgetedContext,
} from "../../src/server/session/ContextBudget.js";
import {
  type PromptCompressionMode,
  compressMessages,
} from "../../src/server/session/PromptCompressor.js";
import { CONTEXT_SUITE, type ContextCase, scoreAnswer } from "../support/context-suite.js";

const CONTEXT_WINDOW = 32768;
const OUTPUT_RESERVE = 6000;
const MAX_RECENT_TURNS = 2;

type EvalMode = "off" | "lite" | "filler" | "virtualize";
const MODES: EvalMode[] = ["off", "lite", "filler", "virtualize"];

interface RunResult {
  answer: string;
  promptTokens: number;
  elapsedMs: number;
  compacted: number;
}

const requested = process.env.FM_SERVER_EVAL === "1";
const strict = process.env.FM_SERVER_EVAL_STRICT === "1";
const caseFilter = process.env.FM_SERVER_EVAL_CASE;
const available = requested ? Boolean(await fmServeAvailable()) : false;
const evalDescribe = available ? describe : describe.skip;

const cases = caseFilter
  ? CONTEXT_SUITE.filter((testCase) => testCase.id === caseFilter)
  : CONTEXT_SUITE;

async function runCompressionMode(
  testCase: ContextCase,
  mode: PromptCompressionMode,
): Promise<RunResult> {
  const started = performance.now();
  const compressed = compressMessages(testCase.messages, mode);
  const prepared = await prepareBudgetedContext({
    messages: compressed.messages,
    contextWindow: CONTEXT_WINDOW,
    outputReserve: OUTPUT_RESERVE,
    maxRecentTurns: MAX_RECENT_TURNS,
    strategy: "compact",
    countTokens: countFmServeTokens,
  });
  const result = await respond(prepared.finalPrompt, {
    model: "system",
    instructions: prepared.instructions,
  });
  return {
    answer: result.text,
    promptTokens: prepared.promptTokens,
    elapsedMs: performance.now() - started,
    compacted: prepared.compactedMessages,
  };
}

async function runVirtualize(testCase: ContextCase): Promise<RunResult> {
  const started = performance.now();
  const contextCacheDir = mkdtempSync(join(tmpdir(), "fm-server-eval-"));
  const config = resolveContextConfig({
    contextCacheDir,
    contextWindow: CONTEXT_WINDOW,
    contextOutputReserve: OUTPUT_RESERVE,
    contextMaxRecentTurns: MAX_RECENT_TURNS,
    contextMaxRamMb: 8,
    contextMaxDiskMb: 8,
  });
  const store = new ContextStore(config);
  const runner = new VirtualizedRunner(store, config);
  try {
    const prepared = runner.prepare(testCase.messages);
    const translated = translateMessagesForFm(prepared.messages);
    const promptTokens = (
      await countTokens(
        translated.prompt,
        translated.instructions ? { instructions: translated.instructions } : undefined,
      )
    ).count;
    const result = await respond(translated.prompt, {
      model: "system",
      instructions: translated.instructions,
    });
    return {
      answer: result.text,
      promptTokens,
      elapsedMs: performance.now() - started,
      compacted: prepared.compactedMessages,
    };
  } finally {
    runner.close();
    rmSync(contextCacheDir, { recursive: true, force: true });
  }
}

function runMode(testCase: ContextCase, mode: EvalMode): Promise<RunResult> {
  return mode === "virtualize" ? runVirtualize(testCase) : runCompressionMode(testCase, mode);
}

evalDescribe("context suite — live scorecard", () => {
  test("runs every case through every pipeline mode", async () => {
    if (!requested) {
      console.log("Set FM_SERVER_EVAL=1 to run the live context suite scorecard.");
      return;
    }
    if (!available) {
      console.log("Skipped: fm-serve is not available on this machine.");
      return;
    }

    const rows = [
      "case                          mode        pass   tokens  compacted  ms     answer",
    ];
    const totals = new Map<
      EvalMode,
      { passed: number; known: number; tokens: number; runs: number }
    >();
    const errors: string[] = [];
    const failures: string[] = [];
    const gapNotes: string[] = [];
    const resolvedGaps: string[] = [];

    for (const testCase of cases) {
      let baselineTokens: number | null = null;

      for (const mode of MODES) {
        let result: RunResult;
        try {
          result = await runMode(testCase, mode);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          errors.push(`${testCase.id}/${mode}: ${message}`);
          rows.push(
            [
              testCase.id.padEnd(29),
              mode.padEnd(10),
              "ERROR".padStart(4),
              "-".padStart(8),
              "-".padStart(9),
              "-".padStart(5),
              message.slice(0, 60),
            ].join(" "),
          );
          continue;
        }

        if (mode === "off") baselineTokens = result.promptTokens;
        const passed = scoreAnswer(testCase, result.answer);
        const knownGap = testCase.knownGaps?.find((gap) => gap.mode === mode);
        if (!passed && knownGap) {
          gapNotes.push(`${testCase.id}/${mode}: ${knownGap.reason}`);
        } else if (!passed) {
          failures.push(`${testCase.id}/${mode}`);
        } else if (knownGap) {
          resolvedGaps.push(`${testCase.id}/${mode}`);
        }
        if (result.answer.trim().length === 0) failures.push(`${testCase.id}/${mode}: empty`);
        if (
          (mode === "lite" || mode === "filler") &&
          baselineTokens !== null &&
          result.promptTokens > baselineTokens
        ) {
          failures.push(`${testCase.id}/${mode}: tokens grew over off baseline`);
        }

        const total = totals.get(mode) ?? { passed: 0, known: 0, tokens: 0, runs: 0 };
        total.passed += passed ? 1 : 0;
        total.known += !passed && knownGap ? 1 : 0;
        total.tokens += result.promptTokens;
        total.runs += 1;
        totals.set(mode, total);

        rows.push(
          [
            testCase.id.padEnd(29),
            mode.padEnd(10),
            (passed ? "yes" : knownGap ? "known" : "no").padStart(5),
            String(result.promptTokens).padStart(8),
            String(result.compacted).padStart(9),
            String(Math.round(result.elapsedMs)).padStart(5),
            result.answer.replace(/\s+/g, " ").slice(0, 60),
          ].join(" "),
        );
      }
    }

    console.log(`\n${rows.join("\n")}`);
    const summary = [...totals.entries()].map(
      ([mode, total]) =>
        `${mode}: ${total.passed}/${total.runs} passed, avg ${Math.round(total.tokens / Math.max(1, total.runs))} prompt tokens${total.known > 0 ? `, ${total.known} known gap` : ""}`,
    );
    console.log(`\nSummary\n${summary.join("\n")}\n`);
    if (errors.length > 0) console.log(`Errors\n${errors.join("\n")}\n`);
    if (gapNotes.length > 0) console.log(`Known gaps\n${gapNotes.join("\n")}\n`);
    if (resolvedGaps.length > 0) {
      console.log(`Resolved known gaps — drop them from knownGaps\n${resolvedGaps.join("\n")}\n`);
    }

    if (strict) {
      expect(errors).toEqual([]);
      expect(failures).toEqual([]);
    }
  }, 900_000);
});
