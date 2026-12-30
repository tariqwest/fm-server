// ============================================================================
// RecordedReplies.test.ts — Replies `system` sent in a live run, played back
// through the hop loop, plus the offline token estimate checked against the
// prompt counts of that run. No model or fm-serve installation is required.
// ============================================================================

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveContextConfig } from "../../src/server/context/config.js";
import { BoundaryEnclosure } from "../../src/server/context/enclosure.js";
import {
  type HopInferenceResult,
  RepeatedRetrievalError,
  resolveVirtualizeHops,
} from "../../src/server/context/hop-loop.js";
import { ContextStore } from "../../src/server/context/store.js";
import { VirtualizedRunner } from "../../src/server/context/virtualized-runner.js";
import { messageText } from "../../src/server/openai/index.js";
import { CONTEXT_SUITE, suiteCase } from "../support/context-suite.js";
import recorded from "../support/recorded-system-replies.json";
import { estimateSystemTokens } from "../support/token-estimate.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const reply = (content: string): HopInferenceResult => ({
  content,
  finishReason: "stop",
  usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
});

/** The live run capped history at two turns, so the same artifacts exist here. */
function prepareCase(id: string) {
  const testCase = suiteCase(id);
  const dir = mkdtempSync(join(tmpdir(), "fm-server-recorded-"));
  const config = resolveContextConfig({ contextCacheDir: dir, contextMaxRecentTurns: 2 });
  const store = new ContextStore(config);
  const runner = new VirtualizedRunner(store, config);
  cleanups.push(() => {
    runner.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    testCase,
    enclosure: new BoundaryEnclosure(store),
    context: runner.prepare(testCase.messages),
  };
}

async function playBack(run: (typeof recorded.replies)[number], finalReply: string) {
  const { testCase, enclosure } = prepareCase(run.case);
  const [initial = "", ...later] = run.replies;
  const prompts: string[] = [];
  const finals: string[] = [];
  const result = resolveVirtualizeHops({
    initial: reply(initial),
    prompt: testCase.query,
    maxInternalHops: 4,
    enclosure,
    infer: async (prompt) => {
      prompts.push(prompt);
      const next = later.shift();
      if (next === undefined) throw new Error("asked for more replies than were recorded");
      return reply(next);
    },
    final: {
      infer: async (prompt) => {
        finals.push(prompt);
        return reply(finalReply);
      },
    },
  });
  return { result, prompts, finals };
}

/** Repeats itself only once the hops are used up. */
const NEW_CALLS_ONLY = recorded.replies.find(
  (run) => run.case === "multi-hop-red-key" && run.mode === "virtualize-buffered",
);

describe("recorded system replies", () => {
  for (const run of recorded.replies) {
    if (run.passed || run.case === "recency-atlas-budget" || run === NEW_CALLS_ONLY) continue;
    test(`${run.case}, ${run.mode}, run ${run.run}: a repeat leads to a final answer`, async () => {
      const { result, prompts, finals } = await playBack(run, "the answer");
      expect((await result).content).toBe("the answer");
      expect(finals).toHaveLength(1);
      expect(prompts.length + finals.length).toBeLessThan(run.replies.length);
      expect(finals[0]).toContain("[Repeated call. Its result (");
      expect(finals[0]).toContain("Answer the user's question now");
    });
  }

  test("different retrievals still run until the hop limit", async () => {
    if (!NEW_CALLS_ONLY) throw new Error("recording missing");
    const { result, prompts, finals } = await playBack(NEW_CALLS_ONLY, "the answer");
    await expect(result).rejects.toThrow("exceeded the hop limit");
    expect(prompts.length).toBeGreaterThanOrEqual(4);
    expect(finals).toHaveLength(0);
  });

  test("a model that ignores the final request ends with an error, not more hops", async () => {
    const run = recorded.replies.find((entry) => entry.case === "aggregation-vendors");
    if (!run) throw new Error("recording missing");
    const { result, finals } = await playBack(run, run.replies[0] ?? "");
    await expect(result).rejects.toBeInstanceOf(RepeatedRetrievalError);
    expect(finals).toHaveLength(1);
  });

  for (const { id, facts } of CONTEXT_SUITE) {
    test(`${id}: every fact is in the prompt, so retrieval is not offered`, () => {
      const { context } = prepareCase(id);
      expect(context.selfContained).toBe(true);
      const text = context.plainMessages.map((message) => messageText(message)).join("\n");
      for (const fact of facts) expect(text).toContain(fact);
      expect(text).not.toMatch(/ccr_inspect|memory_search|[a-f0-9]{64}/);
    });
  }

  test("the superseded budget is marked as older and precedes the current one", () => {
    const { context } = prepareCase("recency-atlas-budget");
    for (const messages of [context.messages, context.plainMessages]) {
      const text = messages.map((message) => messageText(message)).join("\n");
      const at = (part: string) => {
        expect(text.split(part)).toHaveLength(2);
        return text.indexOf(part);
      };
      expect(at("They are older than the messages below")).toBeLessThan(at("$42,000"));
      expect(at("$42,000")).toBeLessThan(at("$47,500"));
      const notes = messages.find((message) => messageText(message)?.includes("$42,000"));
      expect(messageText(notes ?? { role: "system", content: "" })).not.toContain("$47,500");
    }
  });
});

describe("offline token estimate", () => {
  for (const { source, promptTokens, text } of recorded.tokenSamples) {
    test(`${source} is within 6% of the live count`, () => {
      expect(Math.abs(estimateSystemTokens(text) / promptTokens - 1)).toBeLessThan(0.06);
    });
  }
});
