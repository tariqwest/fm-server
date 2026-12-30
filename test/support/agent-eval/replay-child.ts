// ============================================================================
// replay-child.ts — Process-isolated replay worker.
//
// Run with `bun test test/support/agent-eval/replay-child.ts` from
// test/unit/AgentReplay.test.ts. The separate process matters: `mock.module`
// is process-wide in Bun, and the other unit tests already swap
// `fm-serve-anywhere` for their own stubs.
//
// The stub records the exact prompt and instructions the route would have sent
// to the model. Retention is therefore measured on the prepared payload, with
// no dependence on model behaviour or real inference.
// ============================================================================

import { expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InferenceService } from "../../../src/server/sdk/InferenceService.js";
import type { ReplayCase } from "./replay.js";

interface CapturedPayload {
  prompt: string;
  instructions?: string;
}

const payloads: CapturedPayload[] = [];

mock.module("fm-serve-anywhere", () => ({
  countTokens: async (text: string, options?: { instructions?: string }) => ({
    count: Math.ceil((text.length + (options?.instructions?.length ?? 0)) / 4),
  }),
  respond: async (prompt: string, options?: { instructions?: string }) => {
    payloads.push({
      prompt,
      ...(options?.instructions ? { instructions: options.instructions } : {}),
    });
    return { text: "replayed answer" };
  },
  fmServeAvailable: async () => [],
  getQuotaUsage: async () => [],
}));

const { closeAppContext, createApp } = await import("../../../src/server/app.js");
const { AGENT_TOOLS } = await import("./tools.js");
const { buildReplayCases, transcriptTokens } = await import("./replay.js");

const CONTEXT_WINDOW = 32_768;
const OUTPUT_RESERVE = 6000;
const INPUT_BUDGET = CONTEXT_WINDOW - OUTPUT_RESERVE;

const stubInference = {
  contextSize: 4096,
  tokenCountForPrompt: async (text: string) => Math.ceil(text.length / 4),
  tokenCountForResponse: async (text: string) => Math.ceil(text.length / 4),
  openSession: () => {
    throw new Error("The SDK backend must not open during replay");
  },
} as unknown as InferenceService;

interface ReplayOutcome {
  status: number;
  promptTokens: number;
  payload: string | null;
  inferenceCalls: number;
  error?: string;
}

async function runReplay(
  testCase: ReplayCase,
  strategy: "none" | "virtualize",
): Promise<ReplayOutcome> {
  const contextCacheDir = mkdtempSync(join(tmpdir(), "fm-replay-"));
  const app = createApp({
    inference: stubInference,
    contextCacheDir,
    contextWindow: CONTEXT_WINDOW,
    contextOutputReserve: OUTPUT_RESERVE,
    contextMaxRecentTurns: 4,
  });
  const before = payloads.length;
  try {
    const response = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "system",
        messages: testCase.messages,
        tools: AGENT_TOOLS,
        x_context_strategy: strategy,
        x_context_output_reserve: OUTPUT_RESERVE,
      }),
    });
    const body = (await response.json()) as {
      usage?: { prompt_tokens?: number };
      error?: { message?: string };
    };
    const captured = payloads.slice(before).at(-1);
    return {
      status: response.status,
      promptTokens: body.usage?.prompt_tokens ?? 0,
      payload: captured ? `${captured.instructions ?? ""}\n${captured.prompt}` : null,
      inferenceCalls: payloads.length - before,
      ...(body.error?.message ? { error: body.error.message } : {}),
    };
  } finally {
    closeAppContext(app);
    rmSync(contextCacheDir, { recursive: true, force: true });
  }
}

function percentReduction(before: number, after: number): number {
  if (before === 0) return 0;
  return Math.round(((before - after) / before) * 1000) / 10;
}

test("replay cases keep their required facts inside the input budget", async () => {
  const failures: string[] = [];
  const rows: Record<string, unknown>[] = [];

  for (const testCase of buildReplayCases()) {
    const rawTokens = transcriptTokens(testCase.messages);
    const [minRaw, maxRaw] = testCase.rawTokenRange;
    if (rawTokens < minRaw || rawTokens > maxRaw) {
      failures.push(
        `${testCase.id}: transcript is ${rawTokens} tokens, outside ${minRaw}-${maxRaw}`,
      );
    }

    const baseline = await runReplay(testCase, "none");
    if (testCase.expectBaselineOverflow) {
      if (baseline.status !== 400) {
        failures.push(`${testCase.id}: none/plain returned ${baseline.status}, expected 400`);
      }
      if (baseline.inferenceCalls !== 0) {
        failures.push(
          `${testCase.id}: none/plain called inference ${baseline.inferenceCalls} times`,
        );
      }
    } else if (baseline.status !== 200) {
      failures.push(`${testCase.id}: none/plain returned ${baseline.status}`);
    }

    const first = await runReplay(testCase, "virtualize");
    const second = await runReplay(testCase, "virtualize");
    if (first.status !== 200) {
      failures.push(
        `${testCase.id}: virtualize returned ${first.status} (${first.error ?? "no error"})`,
      );
      continue;
    }
    if (first.promptTokens > INPUT_BUDGET) {
      failures.push(
        `${testCase.id}: virtualize used ${first.promptTokens} tokens, over ${INPUT_BUDGET}`,
      );
    }
    const payload = first.payload ?? "";
    const missing = testCase.requiredFacts.filter((fact) => !payload.includes(fact));
    if (missing.length > 0) {
      failures.push(`${testCase.id}: missing required facts ${JSON.stringify(missing)}`);
    }
    if (!payload.includes("Additional function schemas (text fallback)")) {
      failures.push(`${testCase.id}: tool schemas were not injected`);
    }
    for (const tool of AGENT_TOOLS) {
      if (!payload.includes(`"name": "${tool.function.name}"`)) {
        failures.push(`${testCase.id}: tool ${tool.function.name} missing from the payload`);
      }
    }
    if (first.payload !== second.payload) {
      failures.push(`${testCase.id}: captured payload is not deterministic`);
    }

    const orderChecks: string[] = [];
    for (const pair of testCase.orderedFacts ?? []) {
      const earlierIndex = payload.indexOf(pair.earlier);
      const laterIndex = payload.indexOf(pair.later);
      const ordered = laterIndex >= 0 && (earlierIndex < 0 || laterIndex > earlierIndex);
      orderChecks.push(`${pair.later}:${ordered ? "ok" : "out-of-order"}`);
      if (!ordered) {
        failures.push(`${testCase.id}: ${pair.later} is missing or precedes ${pair.earlier}`);
      }
    }

    const confirmedLost = testCase.knownLostFacts.filter((fact) => !payload.includes(fact));
    const resolvedKnown = testCase.knownLostFacts.filter((fact) => payload.includes(fact));
    const resolvedContext = resolvedKnown.map((fact) => {
      const index = payload.indexOf(fact);
      return payload.slice(Math.max(0, index - 80), index + fact.length + 40);
    });

    if (testCase.maxOverheadRatio != null && baseline.promptTokens > 0) {
      const ratio = first.promptTokens / baseline.promptTokens;
      if (ratio > testCase.maxOverheadRatio) {
        failures.push(
          `${testCase.id}: virtualize overhead ${ratio.toFixed(2)}x exceeds ${testCase.maxOverheadRatio}x`,
        );
      }
    }

    rows.push({
      id: testCase.id,
      rawTokens,
      baseline: { status: baseline.status, promptTokens: baseline.promptTokens },
      virtual: {
        promptTokens: first.promptTokens,
        wholeRequestReductionPct: percentReduction(rawTokens, first.promptTokens),
      },
      toolCharsBefore: toolChars(testCase.messages),
      required: testCase.requiredFacts.length - missing.length,
      missing,
      confirmedLost,
      resolvedKnown,
      resolvedContext,
      payloadChars: { baseline: baseline.payload?.length ?? 0, virtual: payload.length },
      orderChecks,
      deterministic: first.payload === second.payload,
    });
  }

  console.log(JSON.stringify({ rows, failures }));
  expect(failures).toEqual([]);
}, 300_000);

/** Characters carried by tool messages before any pipeline reduction. */
function toolChars(messages: ReplayCase["messages"]): number {
  return messages.reduce((sum, message) => {
    if (message.role !== "tool") return sum;
    return sum + (typeof message.content === "string" ? message.content.length : 0);
  }, 0);
}
