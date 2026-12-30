// ============================================================================
// overflow-child.ts — Process-isolated offline check for the long-history
// suite. Run with `bun test ./test/support/agent-eval/overflow-child.ts` from
// test/unit/OverflowSuite.test.ts; `mock.module` is process-wide in Bun, so the
// stand-ins must not share a process with the other unit tests.
//
// The stand-in model answers whenever the facts are in front of it and
// otherwise searches once with the question. Token counts use the estimator
// fitted to live `system` counts, never characters/4. Every case must end with
// the right answer (spill plus hidden hops), with its facts still reachable
// through retrieval, or with a gap documented below; anything else fails.
// ============================================================================

import { expect, mock, test } from "bun:test";
import { OVERFLOW_SUITE, gradeAnswer, holdsFacts, perfectReader } from "../overflow-suite.js";
import { estimateSystemTokens } from "../token-estimate.js";

const WINDOW_ERROR = "The session's transcript exceeded the model's context size.";
const INPUT_BUDGET = 4096 - 1100;

interface CapturedCall {
  prompt: string;
  instructions?: string;
  tokens: number;
}

const captured: CapturedCall[] = [];

mock.module("fm-serve-anywhere", () => ({
  countTokens: async (text: string, options?: { instructions?: string }) => ({
    count: estimateSystemTokens(`${options?.instructions ?? ""}\n${text}`),
  }),
  respond: (prompt: string, options?: { instructions?: string; stream?: boolean }) => {
    const instructions = options?.instructions ?? "";
    const tokens = estimateSystemTokens(`${instructions}\n${prompt}`);
    captured.push({ prompt, instructions, tokens });
    if (tokens > INPUT_BUDGET) {
      const failure = async () => {
        throw new Error(WINDOW_ERROR);
      };
      if (options?.stream) {
        return (async function* () {
          await failure();
          yield { text: "" };
        })();
      }
      return failure();
    }
    const text = perfectReader(instructions, prompt);
    if (options?.stream) {
      return (async function* () {
        yield { text };
      })();
    }
    return Promise.resolve({ text });
  },
  fmServeAvailable: async () => [],
  getQuotaUsage: async () => [],
}));

const { runOverflowRow, OVERFLOW_MODES } = await import("./overflow-run.js");

/**
 * Gaps measured with the stand-in reader before any live run, frozen with the
 * cases. Each is an explicit failure, never a silently dropped fact: compact
 * has no retrieval, so a fact outside its kept turns is gone, and one search
 * with the question's words cannot walk a paraphrased multi-hop chain.
 */
const KNOWN_GAPS: Record<string, string> = {
  "early-keyword/lite":
    "compact keeps the newest turns; the turn-1 serial is dropped from the prompt and compact offers no retrieval",
  "corrected-early-paraphrase/lite":
    "compact keeps the newest turns; the turn-5 correction is dropped and compact offers no retrieval",
  "combined-three-leads/lite":
    "compact keeps the newest turns; the Osaka and Quito leads are dropped and compact offers no retrieval",
  "combined-supplier-chain/lite":
    "compact keeps the newest turns; the KV-30 supplier link is dropped and compact offers no retrieval",
  "combined-supplier-chain/virtualize":
    "one search with the question's words returns the KV-30 and Gdansk notes but not the KV-30-to-Brandt link; the chain needs a second, differently-worded search",
  "tool-json-older/lite":
    "the asset register is an older tool result; compact drops it and offers no retrieval",
  "tool-text-latest/lite":
    "the latest tool result is kept whole, and it alone exceeds the input budget, so compact is rejected with 400 before any model call",
};

interface RowReport {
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

test("long histories complete through spill and hops or fail as documented", async () => {
  const budget = { calls: [] };
  const rows: RowReport[] = [];
  const failures: string[] = [];
  for (const testCase of OVERFLOW_SUITE) {
    for (const mode of OVERFLOW_MODES) {
      const before = captured.length;
      const row = await runOverflowRow(testCase, mode, budget as never);
      const calls = captured.slice(before);
      const label = `${testCase.id}/${mode}`;
      const gap = KNOWN_GAPS[label];
      const delivered = calls
        .map((call) => `${call.instructions ?? ""}\n${call.prompt}`)
        .join("\n");
      const reachable = testCase.needed.every((value) => delivered.includes(value));
      rows.push({
        id: testCase.id,
        mode,
        passed: row.passed,
        factsInPrompt: row.factsInPrompt,
        factsReachable: reachable,
        ...(row.cause ? { cause: row.cause } : {}),
        answer: row.answer.slice(0, 100),
        calls: calls.length,
        peakTokens: Math.max(0, ...calls.map((call) => call.tokens)),
        firstTokens: calls[0]?.tokens ?? 0,
        ...(gap ? { gap } : {}),
      });
      if (mode === "control") {
        // The filler-free control proves the case is answerable at all.
        if (!row.passed) failures.push(`${label}: control failed (${row.cause})`);
        continue;
      }
      if (row.passed) {
        if (gap) failures.push(`${label}: documented gap no longer reproduces; remove it`);
        continue;
      }
      if (gap) {
        // A documented gap must still be an explicit failure. Where the gap is
        // the stand-in's single query rather than the pipeline, every fact
        // must still reach some prompt; a fact no call ever carried is silent
        // loss and fails even here.
        if (gap.startsWith("one search") && !reachable) {
          failures.push(`${label}: facts are unreachable, beyond the documented gap`);
        }
        continue;
      }
      failures.push(
        `${label}: failed (${row.cause}) without a documented gap; answer=${JSON.stringify(row.answer.slice(0, 80))}`,
      );
    }
  }
  console.log(JSON.stringify({ rows, failures }));
  expect(failures).toEqual([]);
}, 300_000);

test("grading rejects distractors and superseded values", () => {
  const byId = (id: string) => {
    const found = OVERFLOW_SUITE.find((testCase) => testCase.id === id);
    if (!found) throw new Error(`missing case ${id}`);
    return found;
  };
  const corrected = byId("corrected-late-keyword");
  expect(gradeAnswer(corrected, "16:15")).toBe(true);
  expect(gradeAnswer(corrected, "It now starts at 16:15, not 14:30.")).toBe(true);
  expect(gradeAnswer(corrected, "14:30")).toBe(false);
  expect(gradeAnswer(corrected, "NOT PRESENT")).toBe(false);
  const early = byId("early-keyword");
  expect(gradeAnswer(early, "GX-2093")).toBe(true);
  expect(gradeAnswer(early, "GX-2039")).toBe(false);
  const ordered = byId("combined-three-leads");
  expect(gradeAnswer(ordered, "Ingrid Solberg, Kenji Arata, Paloma Reyes")).toBe(true);
  expect(gradeAnswer(ordered, "Kenji Arata, Ingrid Solberg, Paloma Reyes")).toBe(false);
  expect(holdsFacts(early, "serial number GX-2093")).toBe(true);
  expect(holdsFacts(early, "serial number GX-2039")).toBe(false);
});
