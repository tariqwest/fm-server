// ============================================================================
// overflow-run.ts — Runs one long-history case through one mode, and compares
// modes by the rules fixed before the first live run.
//
// Every mode gets the same messages, window, and output reserve, buffered, with
// no turn cap. `auto` tries virtualize before map-reduce, so map-reduce is
// called directly here to measure it alone.
// ============================================================================

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeAppContext, createApp } from "../../../src/server/app.js";
import {
  collectMapSources,
  latestUserText,
  runMapReduce,
} from "../../../src/server/context/map-reduce.js";
import { CachedTokenizer } from "../../../src/server/context/tokenizer.js";
import { FmServeInferenceService } from "../../../src/server/fm-serve/FmServeInferenceService.js";
import type { InferenceService } from "../../../src/server/sdk/InferenceService.js";
import { SUITE_SYSTEM_PROMPT } from "../context-suite.js";
import { type OverflowCase, gradeAnswer, holdsFacts } from "../overflow-suite.js";
import { postChat } from "./chat-client.js";
import { type ModelCall, classifyFailure } from "./failure-record.js";
import type { RequestBudget } from "./request-budget.js";

export const OVERFLOW_WINDOW = 4096;
export const OVERFLOW_RESERVE = 1100;

/** `control` sends the same turns without filler. */
export const OVERFLOW_MODES = ["control", "lite", "virtualize", "map-reduce"] as const;
export type OverflowMode = (typeof OVERFLOW_MODES)[number];

export interface OverflowRow {
  id: string;
  mode: OverflowMode;
  passed: boolean;
  /** Whether the last prompt held what the answer needs; false when none was sent. */
  factsInPrompt: boolean;
  /** Set when the row failed. */
  cause?: string;
  answer: string;
  error?: string;
  elapsedMs: number;
  calls: ModelCall[];
}

interface Reply {
  answer: string;
  error?: string;
  refusal?: string;
}

const stubInference = {
  contextSize: OVERFLOW_WINDOW,
  openSession: () => {
    throw new Error("The SDK backend must not open for fm-serve evaluation runs");
  },
} as unknown as InferenceService;

async function viaServer(testCase: OverflowCase, mode: OverflowMode): Promise<Reply> {
  const contextCacheDir = mkdtempSync(join(tmpdir(), "fm-overflow-"));
  const app = createApp({
    inference: stubInference,
    contextCacheDir,
    contextWindow: OVERFLOW_WINDOW,
    contextOutputReserve: OVERFLOW_RESERVE,
  });
  const virtualize = mode === "virtualize";
  try {
    const result = await postChat(app, {
      model: "system",
      messages: mode === "control" ? testCase.control : testCase.messages,
      x_context_strategy: virtualize ? "virtualize" : "compact",
      x_context_compression: virtualize ? "ccr" : mode === "lite" ? "lite" : "off",
      x_session_id: `overflow-${testCase.id}`,
    });
    return {
      answer: result.content ?? "",
      ...(result.error ? { error: result.error } : {}),
      ...(result.refusal !== undefined ? { refusal: result.refusal } : {}),
    };
  } finally {
    closeAppContext(app);
    rmSync(contextCacheDir, { recursive: true, force: true });
  }
}

async function viaMapReduce({ messages }: OverflowCase): Promise<Reply> {
  const tokenizer = new CachedTokenizer();
  try {
    const result = await runMapReduce({
      sources: collectMapSources(messages, { get: () => undefined }, "overflow"),
      question: latestUserText(messages),
      questionIsLatest: messages.at(-1)?.role === "user",
      instructions: SUITE_SYSTEM_PROMPT,
      contextWindow: OVERFLOW_WINDOW,
      outputReserve: OVERFLOW_RESERVE,
      countTokens: (text, instructions) => tokenizer.count(text, instructions),
      infer: (prompt, instructions) =>
        FmServeInferenceService.respond(prompt, instructions, "system"),
      inferNotes: (prompt, instructions) =>
        FmServeInferenceService.respond(prompt, instructions, "system"),
    });
    return { answer: result.content };
  } catch (err) {
    return { answer: "", error: err instanceof Error ? err.message : String(err) };
  }
}

export async function runOverflowRow(
  testCase: OverflowCase,
  mode: OverflowMode,
  budget: Pick<RequestBudget, "calls">,
): Promise<OverflowRow> {
  const firstCall = budget.calls.length;
  const started = performance.now();
  const reply = await (mode === "map-reduce" ? viaMapReduce(testCase) : viaServer(testCase, mode));
  const calls = budget.calls.slice(firstCall);
  const last = calls.at(-1);
  const passed = !reply.error && gradeAnswer(testCase, reply.answer);
  return {
    id: testCase.id,
    mode,
    passed,
    factsInPrompt:
      last !== undefined && holdsFacts(testCase, `${last.instructions ?? ""}\n${last.prompt}`),
    ...(passed ? {} : { cause: classifyFailure(calls, reply.error, reply.refusal) }),
    answer: reply.answer,
    ...(reply.error ? { error: reply.error } : {}),
    elapsedMs: performance.now() - started,
    calls,
  };
}

/** Whole passes, with the mode order rotated so no mode always runs first. */
export function overflowOrder(
  cases: OverflowCase[],
  repeats: number,
  modes: readonly OverflowMode[] = OVERFLOW_MODES,
) {
  if (modes.length === 0) throw new Error("overflowOrder needs at least one mode");
  return Array.from({ length: repeats }, (_, pass) =>
    cases.flatMap((testCase, index) =>
      modes.map((_mode, offset) => ({
        pass: pass + 1,
        testCase,
        mode: modes[(offset + index + pass) % modes.length] as OverflowMode,
      })),
    ),
  ).flat();
}

// MARK: - Comparison

export interface OverflowSummary {
  /** Cases whose control failed at least half the time; left out of every total. */
  excluded: string[];
  totals: Record<OverflowMode, { passed: number; rows: number; factsInPrompt: number }>;
  /** Virtualize against each other mode, paired by case. */
  comparisons: Array<{ other: OverflowMode; difference: number; p: number }>;
}

/** Exact two-sided sign-flip test on per-case differences. */
export function pairedP(differences: number[]): number {
  const observed = Math.abs(differences.reduce((sum, value) => sum + value, 0));
  const total = 2 ** differences.length;
  let extreme = 0;
  for (let mask = 0; mask < total; mask += 1) {
    const sum = differences.reduce(
      (acc, value, index) => acc + ((mask >> index) & 1 ? -value : value),
      0,
    );
    if (Math.abs(sum) >= observed - 1e-9) extreme += 1;
  }
  return extreme / total;
}

/**
 * Guardrail blocks and errors count as failures. The case is the unit of
 * comparison, because repeats of one prompt are not independent.
 */
export function summarizeOverflow(
  rows: OverflowRow[],
  modes: readonly OverflowMode[] = OVERFLOW_MODES,
): OverflowSummary {
  const ids = [...new Set(rows.map((row) => row.id))];
  const of = (id: string, mode: OverflowMode) =>
    rows.filter((row) => row.id === id && row.mode === mode);
  const rate = (id: string, mode: OverflowMode) => {
    const matching = of(id, mode);
    return matching.filter((row) => row.passed).length / Math.max(1, matching.length);
  };
  // Without control rows there is nothing to exclude on; every case stays in.
  const excluded = modes.includes("control")
    ? ids.filter((id) => rate(id, "control") <= 0.5)
    : [];
  const kept = ids.filter((id) => !excluded.includes(id));
  const total = (mode: OverflowMode) => {
    const matching = kept.flatMap((id) => of(id, mode));
    return {
      passed: matching.filter((row) => row.passed).length,
      rows: matching.length,
      factsInPrompt: matching.filter((row) => row.factsInPrompt).length,
    };
  };
  return {
    excluded,
    totals: Object.fromEntries(modes.map((mode) => [mode, total(mode)])) as Record<
      OverflowMode,
      { passed: number; rows: number; factsInPrompt: number }
    >,
    // Pairing needs virtualize rows and a second mode to compare against.
    comparisons:
      modes.includes("virtualize") && modes.length > 1
        ? (["lite", "map-reduce"] as const)
            .filter((other) => modes.includes(other))
            .map((other) => {
              const differences = kept.map((id) => rate(id, "virtualize") - rate(id, other));
              const sum = differences.reduce((acc, value) => acc + value, 0);
              return { other, difference: sum / Math.max(1, kept.length), p: pairedP(differences) };
            })
        : [],
  };
}
