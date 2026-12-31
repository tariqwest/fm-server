// ============================================================================
// replay.ts — Recorded transcripts for the deterministic, offline replay.
//
// Each case is a static transcript (history plus tool results plus one final
// question) that a real agent loop would have produced. The replay measures
// which facts survive the pipeline into the *prepared inference payload*, so
// results do not depend on a model's behaviour.
// ============================================================================

import type { ModelID } from "../../../src/server/backend/ModelBackend.js";
import {
  PCC_CONTEXT_WINDOW,
  SYSTEM_CONTEXT_WINDOW_8K,
  SYSTEM_CONTEXT_WINDOW_FALLBACK,
  defaultOutputReserveForWindow,
} from "../../../src/server/context/config.js";
import type { OpenAIMessage } from "../../../src/server/openai/index.js";
import {
  BUILD_LOG_TARGET,
  DIFF_DECISIVE_DELETION,
  DIFF_TARGET,
  INCIDENT_PAGE_BASE,
  OUTLIER_ID,
  RARE_ERROR_ID,
  RETRY_SPEC_503_FACT,
  RETRY_SPEC_HEADER_FACT,
  RETRY_SPEC_HEAD_FACT,
  RETRY_SPEC_MARKER,
  RETRY_SPEC_TAIL_FACT,
  RETRY_SPEC_URL,
  TRACE_JOIN_ID,
  buildLog,
  incidentPages,
  noisyDiff,
  pressureTurns,
  retrySpec,
} from "./fixtures.js";

// MARK: - Targets

export type ReplayTargetId = "system-4k" | "system-8k" | "pcc-32k" | "pcc-32k-4t";

export interface ReplayTarget {
  id: ReplayTargetId;
  model: ModelID;
  contextWindow: number;
  outputReserve: number;
  /** Explicit `contextMaxRecentTurns`; unset measures the token budget alone. */
  maxRecentTurns?: number;
}

function target(
  id: ReplayTargetId,
  model: ModelID,
  contextWindow: number,
  maxRecentTurns?: number,
): ReplayTarget {
  return {
    id,
    model,
    contextWindow,
    outputReserve: defaultOutputReserveForWindow(contextWindow),
    ...(maxRecentTurns ? { maxRecentTurns } : {}),
  };
}

/** Every case runs against every target; both `system` host sizes are pinned. */
export const REPLAY_TARGETS: ReplayTarget[] = [
  target("system-4k", "system", SYSTEM_CONTEXT_WINDOW_FALLBACK),
  target("system-8k", "system", SYSTEM_CONTEXT_WINDOW_8K),
  target("pcc-32k", "pcc", PCC_CONTEXT_WINDOW),
  // The cap keeps eviction and retrieval covered on a window with room to spare.
  target("pcc-32k-4t", "pcc", PCC_CONTEXT_WINDOW, 4),
];

/**
 * How a virtualized request ends on one target.
 * - `fits`: every inference call stays inside the window.
 * - `prompt-overflow`: rejected with 400 before any inference.
 * - `hop-overflow`: the first prompt fits, but a hidden-hop follow-up does not.
 */
export type ReplayOutcomeKind = "fits" | "prompt-overflow" | "hop-overflow" | "error";

export type ReplayGap =
  | { kind: "prompt-overflow" | "hop-overflow"; reason: string }
  /** Every call fits, but exactly these required facts reach none of them. */
  | { kind: "missing-facts"; facts: string[]; reason: string };

export interface OrderedFact {
  earlier: string;
  later: string;
}

export interface ReplayCase {
  id: string;
  title: string;
  purpose: string;
  messages: OpenAIMessage[];
  /** Facts that must reach the prepared payload. */
  requiredFacts: string[];
  /** Facts the pipeline drops today; reported, never asserted as a pass. */
  knownLostFacts: string[];
  /** Facts whose relative order proves freshness, not just presence. */
  orderedFacts?: OrderedFact[];
  /** Calibration window for the raw transcript estimate. */
  rawTokenRange: [number, number];
  /** True when the untouched transcript should be rejected without inference. */
  expectBaselineOverflow: boolean;
  /** True when the prompt holds the whole conversation, so retrieval is not offered. */
  selfContained?: boolean;
  /** Upper bound on virtualize token overhead over the `none` baseline. */
  maxOverheadRatio?: number;
  /**
   * Targets where virtualize cannot serve this case today. The replay fails when
   * a gap appears without an entry here, and when an entry no longer reproduces.
   */
  knownGaps?: Partial<Record<ReplayTargetId, ReplayGap>>;
}

/** Approximate counter used to calibrate transcripts (4 characters per token). */
export function transcriptTokens(messages: OpenAIMessage[]): number {
  let chars = 0;
  for (const message of messages) {
    if (typeof message.content === "string") chars += message.content.length;
    else if (Array.isArray(message.content)) {
      for (const part of message.content) if (part.type === "text") chars += part.text.length;
    }
    for (const call of message.tool_calls ?? []) {
      chars += call.function.name.length + call.function.arguments.length;
    }
  }
  return Math.ceil(chars / 4);
}

function system(content: string): OpenAIMessage {
  return { role: "system", content };
}

function user(content: string): OpenAIMessage {
  return { role: "user", content };
}

function assistant(content: string): OpenAIMessage {
  return { role: "assistant", content };
}

function toolStep(
  id: string,
  name: string,
  args: Record<string, unknown>,
  output: string,
): OpenAIMessage[] {
  return [
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    },
    { role: "tool", tool_call_id: id, content: output },
  ];
}

const REPLAY_SYSTEM =
  "You are a coding agent. Answer from the recorded tool output only. Be brief.";

// MARK: - Buried build diagnostic

function buildPatchCase(): ReplayCase {
  const messages: OpenAIMessage[] = [
    system(REPLAY_SYSTEM),
    ...pressureTurns(101, 18),
    user("The build is failing. Here is the build log."),
    ...toolStep("call_build", "bash", { command: "bun run build" }, buildLog()),
    user(
      "Which file and which error code does the build report? Reply with the path and the code.",
    ),
  ];
  return {
    id: "noisy-build-patch",
    title: "Buried build diagnostic",
    purpose:
      "A 58k-character bundler log sits in the recent window. Only the diagnostic line should reach the model.",
    messages,
    requiredFacts: [BUILD_LOG_TARGET, "TS2345", '{"command":"bun run build"}'],
    knownLostFacts: [],
    rawTokenRange: [27_000, 60_000],
    expectBaselineOverflow: true,
  };
}

// MARK: - Spec fetch that survives eviction

function specRecentCase(): ReplayCase {
  const messages: OpenAIMessage[] = [
    system(REPLAY_SYSTEM),
    ...pressureTurns(202, 22),
    user(`Read ${RETRY_SPEC_URL} and summarise the retry rules.`),
    ...toolStep("call_spec", "web_fetch", { url: RETRY_SPEC_URL }, retrySpec()),
    user("Which 429 rule, which 503 rule, and which retry header does the spec require?"),
  ];
  return {
    id: "spec-recent",
    title: "Retry spec in the recent window",
    purpose:
      "The spec fetch is the latest tool turn, so payload preprocessing must keep the mid-document 503 and retry-header rules.",
    messages,
    requiredFacts: [
      RETRY_SPEC_MARKER,
      RETRY_SPEC_HEAD_FACT,
      RETRY_SPEC_503_FACT,
      RETRY_SPEC_HEADER_FACT,
      RETRY_SPEC_TAIL_FACT,
    ],
    knownLostFacts: [],
    rawTokenRange: [27_000, 60_000],
    expectBaselineOverflow: true,
  };
}

// MARK: - Spec fetch that gets evicted

function specEvictedCase(): ReplayCase {
  const messages: OpenAIMessage[] = [
    system(REPLAY_SYSTEM),
    ...pressureTurns(303, 4),
    user(`Read ${RETRY_SPEC_URL} and keep it for later.`),
    ...toolStep("call_spec", "web_fetch", { url: RETRY_SPEC_URL }, retrySpec()),
    ...pressureTurns(404, 18),
    user("What does the fetched spec say about 503 retries and the retry header?"),
  ];
  return {
    id: "spec-evicted",
    title: "Retry spec after eviction",
    purpose:
      "Newer turns push the spec fetch out of the prompt on small windows and under a turn cap. Hidden hops inspect the spilled spec, and query-aware excerpts recover the mid-document 503 and retry-header rules plus the tail Retry-After rule.",
    messages,
    requiredFacts: [
      "Earlier context is stored as artifact",
      RETRY_SPEC_HEAD_FACT,
      RETRY_SPEC_503_FACT,
      RETRY_SPEC_HEADER_FACT,
      RETRY_SPEC_TAIL_FACT,
    ],
    knownLostFacts: [],
    knownGaps: {
      "system-4k": {
        kind: "missing-facts",
        facts: [RETRY_SPEC_HEAD_FACT],
        reason:
          "The excerpts keep the lines the question asks about; the 429 rule is not one of them and no longer fits next to them.",
      },
    },
    rawTokenRange: [27_000, 60_000],
    expectBaselineOverflow: true,
  };
}

// MARK: - Decisive diff hunk

function diffCase(): ReplayCase {
  const messages: OpenAIMessage[] = [
    system(REPLAY_SYSTEM),
    ...pressureTurns(505, 26),
    user("Here is the patch. Apply the change for src/core/parser.ts."),
    ...toolStep("call_diff", "bash", { command: "git diff" }, noisyDiff()),
    user("Which file drops the undefined guard, and what is the exact deleted line?"),
  ];
  return {
    id: "decisive-diff-hunk",
    title: "Decisive hunk among near matches",
    purpose:
      "Twenty near-identical hunks; only one deletes the undefined guard. Measures whether the decisive deletion survives.",
    messages,
    requiredFacts: [DIFF_TARGET, DIFF_DECISIVE_DELETION],
    knownLostFacts: [],
    rawTokenRange: [27_000, 60_000],
    expectBaselineOverflow: true,
  };
}

// MARK: - Repeated read with one changed value

function repeatedReadCase(): ReplayCase {
  const messages: OpenAIMessage[] = [
    system(REPLAY_SYSTEM),
    ...pressureTurns(606, 28),
    user("What is the approved budget for the Atlas retrofit?"),
    ...toolStep(
      "call_read_1",
      "read_file",
      { path: "config/atlas.json" },
      '{"project":"atlas","budget":"$42,000"}',
    ),
    user("The file changed. Read it again before answering."),
    ...toolStep(
      "call_read_2",
      "read_file",
      { path: "config/atlas.json" },
      '{"project":"atlas","budget":"$47,500"}',
    ),
    user("What is the approved Atlas budget now?"),
  ];
  return {
    id: "repeated-reads-changed-value",
    title: "Repeated read with one changed value",
    purpose:
      "The same file is read twice with different contents. The newest value must win, not just appear.",
    messages,
    requiredFacts: ["$47,500"],
    knownLostFacts: [],
    orderedFacts: [{ earlier: "$42,000", later: "$47,500" }],
    rawTokenRange: [27_000, 60_000],
    expectBaselineOverflow: true,
  };
}

// MARK: - Short dense control

function shortDenseCase(): ReplayCase {
  const messages: OpenAIMessage[] = [
    system(REPLAY_SYSTEM),
    user("Constraint A: the freeze window opens on 2026-01-05."),
    assistant("Recorded A."),
    user("Constraint B: only the payments service is exempt."),
    assistant("Recorded B."),
    user("Constraint C: rollback must finish inside 30 minutes."),
    assistant("Recorded C."),
    user("List the three release constraints."),
  ];
  return {
    id: "short-dense-control",
    title: "Short dense control",
    purpose:
      "Nothing needs compressing. Measures the fixed overhead virtualization adds to a small payload.",
    messages,
    requiredFacts: ["2026-01-05", "payments service", "30 minutes"],
    knownLostFacts: [],
    rawTokenRange: [60, 400],
    expectBaselineOverflow: false,
    selfContained: true,
    maxOverheadRatio: 1.05,
  };
}

// MARK: - Paginated JSON triage

function jsonTriageCase(): ReplayCase {
  const pages = incidentPages();
  const messages: OpenAIMessage[] = [system(REPLAY_SYSTEM), ...pressureTurns(707, 28)];
  messages.push(user(`Fetch ${INCIDENT_PAGE_BASE}1 and continue through every page.`));
  for (let page = 1; page <= 5; page += 1) {
    const url = `${INCIDENT_PAGE_BASE}${page}`;
    messages.push(...toolStep(`call_page_${page}`, "web_fetch", { url }, pages[url] ?? "{}"));
  }
  messages.push(
    user(
      "Which record has severity error, which record has the largest latencyMs, and how many records share a trace id across pages?",
    ),
  );
  return {
    id: "json-triage",
    title: "Paginated JSON triage",
    purpose:
      "Five reduced API pages: the rare error, latency outlier, and cross-page trace join stay reachable after query-aware reduction and CCR spill.",
    messages,
    requiredFacts: [RARE_ERROR_ID, OUTLIER_ID, TRACE_JOIN_ID],
    knownLostFacts: [],
    knownGaps: {
      "system-4k": {
        kind: "missing-facts",
        facts: [RARE_ERROR_ID, OUTLIER_ID],
        reason:
          "The answer needs all five pages, and about 1,000 tokens are left for retrieved text once the tool schemas are in the prompt.",
      },
    },
    rawTokenRange: [20_000, 60_000],
    expectBaselineOverflow: true,
  };
}

export function buildReplayCases(): ReplayCase[] {
  return [
    buildPatchCase(),
    specRecentCase(),
    specEvictedCase(),
    diffCase(),
    repeatedReadCase(),
    shortDenseCase(),
    jsonTriageCase(),
  ];
}

export function replayCaseById(id: string): ReplayCase {
  const found = buildReplayCases().find((testCase) => testCase.id === id);
  if (!found) throw new Error(`Unknown replay case '${id}'`);
  return found;
}
