// ============================================================================
// OverflowOrder.test.ts — Offline pins for the long-history runner's order and
// summary helpers, including the FM_SERVER_EVAL_MODES subset used to rerun one
// mode (the map-reduce follow-up after fm-serve-anywhere 2.1) without paying
// for the other three.
// ============================================================================

import { describe, expect, test } from "bun:test";
import {
  OVERFLOW_MODES,
  type OverflowMode,
  type OverflowRow,
  overflowOrder,
  summarizeOverflow,
} from "../support/agent-eval/overflow-run.js";
import { OVERFLOW_SUITE } from "../support/overflow-suite.js";

const row = (id: string, mode: OverflowMode, passed: boolean): OverflowRow => ({
  id,
  mode,
  passed,
  factsInPrompt: passed,
  answer: "",
  elapsedMs: 0,
  calls: [],
  ...(passed ? {} : { cause: "wrong answer" }),
});

describe("overflowOrder", () => {
  test("defaults to every mode, rotated across passes", () => {
    const order = overflowOrder(OVERFLOW_SUITE, 3);
    expect(order.length).toBe(OVERFLOW_SUITE.length * OVERFLOW_MODES.length * 3);
    for (const testCase of OVERFLOW_SUITE) {
      const modes = order.filter((entry) => entry.testCase.id === testCase.id).map((e) => e.mode);
      for (const mode of OVERFLOW_MODES) {
        expect(modes.filter((m) => m === mode).length).toBe(3);
      }
    }
  });

  test("a single-mode subset runs only that mode", () => {
    const order = overflowOrder(OVERFLOW_SUITE, 3, ["map-reduce"]);
    expect(order.length).toBe(OVERFLOW_SUITE.length * 3);
    expect(order.every((entry) => entry.mode === "map-reduce")).toBe(true);
    expect(order.map((entry) => entry.pass)).toEqual(
      Array.from({ length: 3 }, (_, pass) => OVERFLOW_SUITE.map(() => pass + 1)).flat(),
    );
  });

  test("rejects an empty mode list", () => {
    expect(() => overflowOrder(OVERFLOW_SUITE, 1, [])).toThrow("at least one mode");
  });
});

describe("summarizeOverflow", () => {
  test("default summary keeps the control exclusion and both comparisons", () => {
    const rows = [
      row("a", "control", true),
      row("a", "lite", true),
      row("a", "virtualize", true),
      row("a", "map-reduce", false),
      row("b", "control", false),
      row("b", "virtualize", true),
    ];
    const summary = summarizeOverflow(rows);
    expect(summary.excluded).toEqual(["b"]);
    expect(summary.totals["map-reduce"]).toEqual({ passed: 0, rows: 1, factsInPrompt: 0 });
    expect(summary.comparisons.map((c) => c.other)).toEqual(["lite", "map-reduce"]);
  });

  test("a map-reduce-only run keeps every case and skips comparisons", () => {
    const rows = [row("a", "map-reduce", true), row("b", "map-reduce", false)];
    const summary = summarizeOverflow(rows, ["map-reduce"]);
    expect(summary.excluded).toEqual([]);
    expect(summary.totals["map-reduce"]).toEqual({ passed: 1, rows: 2, factsInPrompt: 1 });
    expect(summary.comparisons).toEqual([]);
    expect(Object.keys(summary.totals)).toEqual(["map-reduce"]);
  });

  test("a subset without virtualize reports totals but no pairing", () => {
    const rows = [
      row("a", "control", true),
      row("a", "map-reduce", true),
      row("b", "control", false),
      row("b", "map-reduce", true),
    ];
    const summary = summarizeOverflow(rows, ["control", "map-reduce"]);
    expect(summary.excluded).toEqual(["b"]);
    expect(summary.totals["map-reduce"].rows).toBe(1);
    expect(summary.comparisons).toEqual([]);
  });
});