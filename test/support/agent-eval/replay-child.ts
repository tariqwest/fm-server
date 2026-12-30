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
// no dependence on model behaviour or real inference. It also enforces the
// target's window the way `fm serve` does, so a fact only counts when the call
// carrying it would have been accepted.
// ============================================================================

import { expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InferenceService } from "../../../src/server/sdk/InferenceService.js";
import { estimateSystemTokens } from "../token-estimate.js";
import type { ReplayCase, ReplayOutcomeKind, ReplayTarget } from "./replay.js";

interface CapturedPayload {
  model?: string;
  text: string;
  tokens: number;
  accepted: boolean;
}

const payloads: CapturedPayload[] = [];
let replayHop = 0;
let activeWindow = 0;

/** Verbatim `fm serve` message for a prompt larger than the model's window. */
const WINDOW_ERROR = "The session's transcript exceeded the model's context size.";

function artifactIdFrom(text: string): string | undefined {
  const perTurn = text.split("Per-turn artifacts:")[1];
  const source = perTurn ?? text;
  return (
    source.match(/artifact ([a-f0-9]{64})/)?.[1] ??
    text.match(/artifact ([a-f0-9]{64})/)?.[1] ??
    text.match(/\[([a-f0-9]{64})\]/)?.[1] ??
    undefined
  );
}

function hopToolCalls(
  calls: Array<{ name: "ccr_inspect" | "memory_search"; args: Record<string, unknown> }>,
): string {
  return JSON.stringify({
    tool_calls: calls.map((call, index) => ({
      id: `call_replay_hop_${index + 1}`,
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.args) },
    })),
  });
}

function scriptedAnswer(
  prompt: string,
  options?: { model?: string; instructions?: string },
): { text: string } {
  const payload = `${options?.instructions ?? ""}\n${prompt}`;
  const tokens = estimateSystemTokens(payload);
  const accepted = tokens <= activeWindow;
  payloads.push({
    ...(options?.model ? { model: options.model } : {}),
    text: payload,
    tokens,
    accepted,
  });
  if (!accepted) throw new Error(WINDOW_ERROR);
  if (!prompt.includes("Internal retrieval results:")) replayHop = 0;
  if (prompt.includes("Internal retrieval results:")) {
    const ids = [...new Set(prompt.match(/[a-f0-9]{64}/g) ?? [])].slice(0, 5);
    if (replayHop < 2 && ids.length > 0) {
      replayHop += 1;
      return {
        text: hopToolCalls(
          ids.map((id) => ({
            name: "ccr_inspect" as const,
            args: { id, start: 1, end: 200 },
          })),
        ),
      };
    }
    return { text: "replayed answer" };
  }
  const artifactId = artifactIdFrom(payload);
  const calls: Array<{ name: "ccr_inspect" | "memory_search"; args: Record<string, unknown> }> = [];
  if (payload.includes("ccr_inspect") && artifactId) {
    calls.push({ name: "ccr_inspect", args: { id: artifactId, start: 1, end: 400 } });
  }
  if (payload.includes("memory_search")) {
    calls.push({ name: "memory_search", args: { query: prompt } });
  }
  if (calls.length > 0) {
    replayHop = 1;
    return { text: hopToolCalls(calls) };
  }
  return { text: "replayed answer" };
}

mock.module("fm-serve-anywhere", () => ({
  countTokens: async (text: string, options?: { instructions?: string }) => ({
    count: estimateSystemTokens(`${options?.instructions ?? ""}\n${text}`),
  }),
  respond: (
    prompt: string,
    options?: { model?: string; instructions?: string; stream?: boolean },
  ) => {
    if (options?.stream) {
      return (async function* () {
        yield scriptedAnswer(prompt, options);
      })();
    }
    return (async () => scriptedAnswer(prompt, options))();
  },
  fmServeAvailable: async () => [],
  getQuotaUsage: async () => [],
}));

const { closeAppContext, createApp } = await import("../../../src/server/app.js");
const { AGENT_TOOLS } = await import("./tools.js");
const { isContextOverflow, postChat } = await import("./chat-client.js");
const { REPLAY_TARGETS, buildReplayCases, transcriptTokens } = await import("./replay.js");

const stubInference = {
  contextSize: 4096,
  tokenCountForPrompt: async (text: string) => estimateSystemTokens(text),
  tokenCountForResponse: async (text: string) => estimateSystemTokens(text),
  openSession: () => {
    throw new Error("The SDK backend must not open during replay");
  },
} as unknown as InferenceService;

interface ReplayOutcome {
  kind: ReplayOutcomeKind;
  status: number;
  promptTokens: number;
  /** First prompt size, including one the server refused to send. */
  firstPromptTokens: number;
  peakCallTokens: number;
  payload: string;
  /** Every accepted call joined; the only text that counts as delivered. */
  delivered: string;
  inferenceCalls: number;
  hops: number;
  models: string[];
  wire: string;
  error?: string;
}

function outcomeKind(
  error: string | undefined,
  calls: CapturedPayload[],
  status: number,
): ReplayOutcomeKind {
  if (!error) return "fits";
  if (!isContextOverflow(error)) return "error";
  if (calls.length === 0) return status === 400 ? "prompt-overflow" : "error";
  return calls[0]?.accepted ? "hop-overflow" : "error";
}

async function runReplay(
  testCase: ReplayCase,
  target: ReplayTarget,
  strategy: "none" | "virtualize",
  stream = false,
): Promise<ReplayOutcome> {
  const contextCacheDir = mkdtempSync(join(tmpdir(), "fm-replay-"));
  const app = createApp({
    inference: stubInference,
    contextCacheDir,
    // `pcc` runs without an override so the route's own window stays covered.
    // `system` depends on the host's SDK, so both host sizes are pinned.
    ...(target.model === "pcc" ? {} : { contextWindow: target.contextWindow }),
    contextOutputReserve: target.outputReserve,
    contextMaxRecentTurns: target.maxRecentTurns,
  });
  activeWindow = target.contextWindow;
  const before = payloads.length;
  try {
    const result = await postChat(app, {
      model: target.model,
      messages: testCase.messages,
      tools: AGENT_TOOLS,
      stream,
      x_context_strategy: strategy,
      x_context_output_reserve: target.outputReserve,
      x_session_id: "replay",
    });
    const calls = payloads.slice(before);
    const accepted = calls.filter((call) => call.accepted);
    const refusedTokens = Number(result.error?.match(/\((\d+) (?:estimated )?tokens/)?.[1] ?? 0);
    return {
      kind: outcomeKind(result.error, calls, result.status),
      status: result.status,
      promptTokens: result.promptTokens,
      firstPromptTokens: calls[0]?.tokens ?? refusedTokens,
      peakCallTokens: Math.max(0, ...calls.map((call) => call.tokens)),
      payload: accepted[0]?.text ?? "",
      delivered: accepted.map((call) => call.text).join("\n\n"),
      inferenceCalls: calls.length,
      hops: result.hops,
      models: [...new Set(calls.map((call) => call.model ?? "unset"))],
      wire: result.wire,
      ...(result.error ? { error: result.error } : {}),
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

function missingFacts(testCase: ReplayCase, text: string): string[] {
  return testCase.requiredFacts.filter((fact) => !text.includes(fact));
}

const SCHEMA_HEADING = "Additional function schemas (text fallback)";

async function replayCase(
  testCase: ReplayCase,
  target: ReplayTarget,
): Promise<{ row: Record<string, unknown>; failures: string[] }> {
  const label = `${target.id}/${testCase.id}`;
  const failures: string[] = [];
  const fail = (message: string) => failures.push(`${label}: ${message}`);
  const inputBudget = target.contextWindow - target.outputReserve;

  const rawTokens = transcriptTokens(testCase.messages);
  const [minRaw, maxRaw] = testCase.rawTokenRange;
  if (rawTokens < minRaw || rawTokens > maxRaw) {
    fail(`transcript is ${rawTokens} tokens, outside ${minRaw}-${maxRaw}`);
  }

  const baseline = await runReplay(testCase, target, "none");
  if (testCase.expectBaselineOverflow) {
    if (baseline.status !== 400) fail(`none/plain returned ${baseline.status}, expected 400`);
    if (baseline.inferenceCalls !== 0) {
      fail(`none/plain called inference ${baseline.inferenceCalls} times`);
    }
  } else if (baseline.status !== 200) {
    fail(`none/plain returned ${baseline.status}`);
  }

  const first = await runReplay(testCase, target, "virtualize");
  const second = await runReplay(testCase, target, "virtualize");
  const streamed = await runReplay(testCase, target, "virtualize", true);

  const gap = testCase.knownGaps?.[target.id];
  const missingGap = gap?.kind === "missing-facts" ? gap : undefined;
  const expected = gap && !missingGap ? gap.kind : "fits";
  if (first.kind !== expected) {
    fail(
      expected !== "fits" && first.kind === "fits"
        ? `documented ${expected} gap no longer reproduces; remove it from knownGaps`
        : `virtualize ended as ${first.kind}, expected ${expected} (${first.error ?? "no error"})`,
    );
  }

  const deterministic =
    first.delivered === second.delivered && first.peakCallTokens === second.peakCallTokens;
  if (!deterministic) fail("captured payload is not deterministic");
  if (streamed.kind !== first.kind || streamed.delivered !== first.delivered) {
    fail(`streaming ended as ${streamed.kind} or sent different payloads than buffered`);
  }
  if (streamed.kind === "fits" && streamed.hops !== streamed.inferenceCalls - 1) {
    fail(`stream reported ${streamed.hops} hops for ${streamed.inferenceCalls} inference calls`);
  }
  for (const [mode, outcome] of [
    ["buffered", first],
    ["streamed", streamed],
  ] as const) {
    if (/ccr_inspect|memory_search/.test(outcome.wire)) {
      fail(`${mode} response leaked an internal tool name`);
    }
  }
  const wrongModels = first.models.filter((model) => model !== target.model);
  if (wrongModels.length > 0) fail(`inference ran on ${wrongModels.join(", ")}`);

  const { payload, delivered } = first;
  const missing = missingFacts(testCase, delivered);
  const orderChecks: string[] = [];

  // A refused prompt delivers nothing, so its facts are lost by definition and
  // stay visible in `missing`. Everything the model did receive is asserted.
  if (first.inferenceCalls > 0) {
    if (first.firstPromptTokens > inputBudget) {
      fail(`first prompt used ${first.firstPromptTokens} tokens, over ${inputBudget}`);
    }
    const documented = missingGap?.facts ?? [];
    const lost = missing.filter((fact) => !documented.includes(fact));
    const recovered = documented.filter((fact) => !missing.includes(fact));
    if (lost.length > 0) fail(`missing required facts ${JSON.stringify(lost)}`);
    if (recovered.length > 0) {
      fail(`documented gap no longer loses ${JSON.stringify(recovered)}; update knownGaps`);
    }
    if (!payload.includes(SCHEMA_HEADING)) fail("tool schemas were not injected");
    for (const { function: tool } of AGENT_TOOLS) {
      if (!payload.includes(`"name": "${tool.name}"`)) fail(`tool ${tool.name} is missing`);
    }
    for (const name of ["ccr_inspect", "memory_search"]) {
      const offered = payload.includes(`"name": "${name}"`);
      if (offered === Boolean(testCase.selfContained)) {
        fail(`${name} was ${offered ? "offered although nothing was left out" : "not offered"}`);
      }
    }
    for (const pair of testCase.orderedFacts ?? []) {
      const earlierIndex = delivered.indexOf(pair.earlier);
      const laterIndex = delivered.indexOf(pair.later);
      const ordered = laterIndex >= 0 && (earlierIndex < 0 || laterIndex > earlierIndex);
      orderChecks.push(`${pair.later}:${ordered ? "ok" : "out-of-order"}`);
      if (!ordered) fail(`${pair.later} is missing or precedes ${pair.earlier}`);
    }
    if (testCase.maxOverheadRatio != null && baseline.promptTokens > 0) {
      const ratio = first.firstPromptTokens / baseline.promptTokens;
      if (ratio > testCase.maxOverheadRatio) {
        fail(`virtualize overhead ${ratio.toFixed(2)}x exceeds ${testCase.maxOverheadRatio}x`);
      }
    }
  }

  return {
    failures,
    row: {
      target: target.id,
      id: testCase.id,
      inputBudget,
      rawTokens,
      baseline: { status: baseline.status, promptTokens: baseline.promptTokens },
      outcome: first.kind,
      ...(gap ? { gap } : {}),
      firstPromptTokens: first.firstPromptTokens,
      peakCallTokens: first.peakCallTokens,
      reductionPct: percentReduction(rawTokens, first.firstPromptTokens),
      schemaCopies: payload.split(SCHEMA_HEADING).length - 1,
      toolCharsBefore: toolChars(testCase.messages),
      factCount: testCase.requiredFacts.length,
      missing,
      singleShotMissing: missingFacts(testCase, payload),
      confirmedLost: testCase.knownLostFacts.filter((fact) => !delivered.includes(fact)),
      resolvedKnown: testCase.knownLostFacts.filter((fact) => delivered.includes(fact)),
      inferenceCalls: first.inferenceCalls,
      orderChecks,
      deterministic,
    },
  };
}

test("replay cases keep their facts inside every model window or fail as documented", async () => {
  const failures: string[] = [];
  const rows: Record<string, unknown>[] = [];
  for (const target of REPLAY_TARGETS) {
    for (const testCase of buildReplayCases()) {
      const result = await replayCase(testCase, target);
      rows.push(result.row);
      failures.push(...result.failures);
    }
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
