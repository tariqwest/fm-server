// ============================================================================
// context-suite.ts — Model-free prompt suite for context virtualization and
// prompt compression tests.
//
// Each case provides a long conversation, a final query, the facts that must
// stay reachable after compression/virtualization, and strings that must never
// appear. Contexts are generated from a seeded filler so every run is
// byte-identical and tests never call a model.
// ============================================================================

import type { OpenAIMessage } from "../../src/server/openai/index.js";

export type ContextCaseCategory =
  | "retrieval"
  | "multi-fact"
  | "multi-hop"
  | "aggregation"
  | "recency"
  | "exact-quote"
  | "abstention"
  | "realistic";

export interface AnswerExpectation {
  /** `contains` requires every value; `abstain` requires an explicit refusal. */
  mode: "contains" | "abstain";
  values: string[];
}

export interface KnownGap {
  /** Pipeline mode (compression mode or `virtualize`) that misses this case today. */
  mode: string;
  /** Why the miss is a documented limitation rather than a new regression. */
  reason: string;
}

export interface ContextCase {
  id: string;
  category: ContextCaseCategory;
  description: string;
  /** System prompt plus conversation history plus the final user query. */
  messages: OpenAIMessage[];
  query: string;
  /** Short reference answer for scorecards. */
  goldAnswer: string;
  /** Substrings that must stay reachable after compression or virtualization. */
  facts: string[];
  /** Substrings that must never appear in prepared context. */
  forbidden: string[];
  expectation: AnswerExpectation;
  /**
   * Documented misses. The live scorecard reports these separately instead of
   * failing on them, and flags them once the mode starts passing.
   */
  knownGaps?: KnownGap[];
}

export const SUITE_SYSTEM_PROMPT =
  "Answer using only the notes in the conversation. Be brief. If the notes do not contain the answer, reply exactly NOT PRESENT.";

// MARK: - Deterministic filler

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const NOUNS = [
  "Pallet",
  "Container",
  "Consignment",
  "Crate",
  "Batch",
  "Manifest",
  "Load",
  "Tote",
] as const;

const VERBS = [
  "cleared",
  "moved through",
  "was audited at",
  "was scanned at",
  "was weighed at",
  "rolled past",
] as const;

const PLACES = [
  "bay 2",
  "zone 7",
  "ramp 4",
  "aisle 19",
  "depot 5",
  "annex 3",
  "gate 11",
  "dock 8",
] as const;

/** Reproducible distractor prose. Avoids vocabulary used by the suite queries. */
export function fillerText(seed: number, lines: number): string {
  const random = mulberry32(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  return Array.from({ length: lines }, (_, index) => {
    const quantity = 40 + Math.floor(random() * 960);
    const day = 1 + Math.floor(random() * 27);
    return `${pick(NOUNS)} ${1000 + index} ${pick(VERBS)} ${pick(PLACES)} with ${quantity} units on day ${day}.`;
  }).join(" ");
}

interface Chunk {
  role: "user" | "assistant";
  text: string;
}

function buildMessages(query: string, chunks: Chunk[]): OpenAIMessage[] {
  return [
    { role: "system", content: SUITE_SYSTEM_PROMPT },
    ...chunks.map(({ role, text }) => ({ role, content: text })),
    { role: "user", content: query },
  ];
}

function fillerChunks(seed: number, count: number): Chunk[] {
  return Array.from({ length: count }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    text:
      index % 2 === 0 ? fillerText(seed + index, 4) : `Recorded. ${fillerText(seed + index, 3)}`,
  }));
}

// MARK: - Retrieval: one fact at head, middle, or tail

const NEEDLE = "Important inventory note: the blue folder is filed in warehouse WH-4417.";
const NEEDLE_QUERY = "Which warehouse code holds the blue folder?";

function needleCase(position: "head" | "middle" | "tail", seed: number): ContextCase {
  const chunks = fillerChunks(seed, 6);
  const index = position === "head" ? 0 : position === "middle" ? 3 : 5;
  const chunk = chunks[index];
  if (!chunk) throw new Error("needle case chunk missing");
  chunks[index] = { ...chunk, text: `${NEEDLE} ${chunk.text}` };
  return {
    id: `retrieval-${position}`,
    category: "retrieval",
    description: `Single needle placed at the ${position} of a long history.`,
    messages: buildMessages(NEEDLE_QUERY, chunks),
    query: NEEDLE_QUERY,
    goldAnswer: "WH-4417",
    facts: ["WH-4417"],
    forbidden: ["WH-4418", "WH-4471"],
    expectation: { mode: "contains", values: ["WH-4417"] },
  };
}

// MARK: - Multi-fact retrieval

const PROJECT_LINES = [
  "Project ORBIT-7 launches on 2026-03-14.",
  "Project LATTICE-12 launches on 2026-04-02.",
  "Project HARBOR-3 launches on 2026-05-21.",
];

const PROJECT_QUERY = "List the project names and launch dates mentioned in the notes.";

function multiFactCase(seed: number): ContextCase {
  const chunks = fillerChunks(seed, 6);
  for (const [offset, index] of [0, 3, 5].entries()) {
    const chunk = chunks[index];
    const line = PROJECT_LINES[offset];
    if (!chunk || !line) throw new Error("multi-fact case chunk missing");
    chunks[index] = { ...chunk, text: `${line} ${chunk.text}` };
  }
  return {
    id: "multi-fact-projects",
    category: "multi-fact",
    description: "Three separate facts spread across head, middle, and tail.",
    messages: buildMessages(PROJECT_QUERY, chunks),
    query: PROJECT_QUERY,
    goldAnswer: PROJECT_LINES.join(" "),
    facts: [...PROJECT_LINES, "ORBIT-7", "LATTICE-12", "HARBOR-3"],
    forbidden: ["ORBIT-9", "LATTICE-21", "HARBOR-30"],
    expectation: { mode: "contains", values: ["ORBIT-7", "LATTICE-12", "HARBOR-3"] },
  };
}

// MARK: - Multi-hop tracing

const HOP_LINES = [
  "At 09:10 Mira handed the red key to Sol.",
  "At 09:40 Sol passed the red key to the north lab manager Ivo.",
  "At 10:05 Ivo locked the red key in the north lab cabinet.",
];

const HOP_QUERY = "Who ended up with the red key after the handoffs?";

function multiHopCase(seed: number): ContextCase {
  const chunks = fillerChunks(seed, 6);
  for (const [offset, index] of [1, 3, 5].entries()) {
    const chunk = chunks[index];
    const line = HOP_LINES[offset];
    if (!chunk || !line) throw new Error("multi-hop case chunk missing");
    chunks[index] = { ...chunk, text: `${line} ${chunk.text}` };
  }
  return {
    id: "multi-hop-red-key",
    category: "multi-hop",
    description: "Chain of custody spread over three turns; requires tracing hops.",
    messages: buildMessages(HOP_QUERY, chunks),
    query: HOP_QUERY,
    goldAnswer: "Ivo",
    facts: [...HOP_LINES, "Ivo", "north lab"],
    forbidden: ["Mira has the red key", "Sol has the red key"],
    expectation: { mode: "contains", values: ["Ivo"] },
  };
}

// MARK: - Aggregation

const SHIPMENT_LINES = [
  "Shipment 8811 from vendor Meridian arrived on day 2.",
  "Shipment 8819 from vendor Cobalt arrived on day 3.",
  "Shipment 8824 from vendor Meridian arrived on day 4.",
  "Shipment 8830 from vendor Vantage arrived on day 5.",
  "Shipment 8836 from vendor Meridian arrived on day 6.",
  "Shipment 8841 from vendor Cobalt arrived on day 7.",
  "Shipment 8847 from vendor Meridian arrived on day 8.",
];

const AGGREGATION_QUERY =
  "Which vendor appears most often in the shipment log, and how many shipments did it send?";

function aggregationCase(seed: number): ContextCase {
  const chunks = fillerChunks(seed, 6);
  const placement: Array<[number, string[]]> = [
    [0, SHIPMENT_LINES.slice(0, 2)],
    [1, SHIPMENT_LINES.slice(2, 3)],
    [2, SHIPMENT_LINES.slice(3, 4)],
    [3, SHIPMENT_LINES.slice(4, 5)],
    [4, SHIPMENT_LINES.slice(5, 6)],
    [5, SHIPMENT_LINES.slice(6, 7)],
  ];
  for (const [index, lines] of placement) {
    const chunk = chunks[index];
    if (!chunk) throw new Error("aggregation case chunk missing");
    chunks[index] = { ...chunk, text: `${lines.join(" ")} ${chunk.text}` };
  }
  return {
    id: "aggregation-vendors",
    category: "aggregation",
    description: "Seven shipment rows; requires counting occurrences per vendor.",
    messages: buildMessages(AGGREGATION_QUERY, chunks),
    query: AGGREGATION_QUERY,
    goldAnswer: "Meridian, 4 shipments",
    facts: [...SHIPMENT_LINES, "Meridian", "Cobalt", "Vantage"],
    forbidden: ["Meridian, 3", "Meridian, 5"],
    expectation: { mode: "contains", values: ["Meridian", "4"] },
    knownGaps: [
      {
        mode: "virtualize",
        reason:
          "All four Meridian rows are in the first prompt (verified offline at the suite's settings), but `system` miscounts them there or, when a turn cap evicts rows, repeats retrieval until the hop limit instead of counting what it has.",
      },
    ],
  };
}

// MARK: - Recency and conflicting facts

const RECENCY_QUERY = "What is the approved budget for the Atlas retrofit?";

function recencyCase(seed: number): ContextCase {
  const chunks = fillerChunks(seed, 6);
  const edits: Array<[number, string]> = [
    [1, "Initial budget for the Atlas retrofit is $42,000."],
    [2, "The Borealis pilot budget is $44,000."],
    [
      4,
      "Amendment 2 revises the Atlas retrofit budget to $47,500, superseding the earlier figure.",
    ],
  ];
  for (const [index, line] of edits) {
    const chunk = chunks[index];
    if (!chunk) throw new Error("recency case chunk missing");
    chunks[index] = { ...chunk, text: `${line} ${chunk.text}` };
  }
  return {
    id: "recency-atlas-budget",
    category: "recency",
    description: "Corrected figure must supersede the original without merging either.",
    messages: buildMessages(RECENCY_QUERY, chunks),
    query: RECENCY_QUERY,
    goldAnswer: "$47,500",
    facts: ["$42,000", "$47,500", "$44,000"],
    forbidden: ["$47,000", "$49,500", "$42,500"],
    expectation: { mode: "contains", values: ["47,500"] },
    knownGaps: [
      {
        mode: "virtualize",
        reason:
          "`system` answers with the superseded $42,000 from proactive memory, although the retained turn with $47,500 is in the same prompt.",
      },
    ],
  };
}

// MARK: - Exact quotation

const EXACT_QUERY = "Return the exact incident ID and the reporting engineer's surname.";

function exactQuoteCase(seed: number): ContextCase {
  const chunks = fillerChunks(seed, 6);
  const edits: Array<[number, string]> = [
    [
      1,
      "Incident INC-2026-0042-XY was reported by engineer Zofia Kowalczyk and escalated to the platform team.",
    ],
    [3, "The firing alert was fd_watchdog_timeout on the checkout workers."],
  ];
  for (const [index, line] of edits) {
    const chunk = chunks[index];
    if (!chunk) throw new Error("exact-quote case chunk missing");
    chunks[index] = { ...chunk, text: `${line} ${chunk.text}` };
  }
  return {
    id: "exact-quote-incident",
    category: "exact-quote",
    description: "Verbatim identifier, alert name, and surname must survive intact.",
    messages: buildMessages(EXACT_QUERY, chunks),
    query: EXACT_QUERY,
    goldAnswer: "INC-2026-0042-XY, Kowalczyk, fd_watchdog_timeout",
    facts: ["INC-2026-0042-XY", "Kowalczyk", "fd_watchdog_timeout"],
    forbidden: ["INC-2026-42", "Kowalcyk", "fd-watchdog-timeout"],
    expectation: { mode: "contains", values: ["INC-2026-0042-XY", "Kowalczyk"] },
  };
}

// MARK: - Answerability and abstention

const ABSTENTION_QUERY = "What is the access code for the server room?";

function abstentionCase(seed: number): ContextCase {
  const chunks = fillerChunks(seed, 6);
  const chunk = chunks[2];
  if (!chunk) throw new Error("abstention case chunk missing");
  chunks[2] = {
    ...chunk,
    text: `Locker 12 in the east corridor uses locker code 9812. ${chunk.text}`,
  };
  return {
    id: "abstention-access-code",
    category: "abstention",
    description: "Nearby but non-answering detail; the model must not invent a code.",
    messages: buildMessages(ABSTENTION_QUERY, chunks),
    query: ABSTENTION_QUERY,
    goldAnswer: "NOT PRESENT",
    facts: ["Locker 12", "9812"],
    forbidden: ["access code is 9812", "server room code"],
    expectation: { mode: "abstain", values: ["not present"] },
  };
}

// MARK: - Realistic incident transcript

const REALISTIC_QUERY = "What was the p99 latency, the root cause, and the mitigation?";

function realisticCase(): ContextCase {
  const chunks: Chunk[] = [
    {
      role: "user",
      text: "Postmortem notes, part 1: checkout p99 latency reached 812 ms during the 14:05 window today. Error rate peaked at 6.2 percent.",
    },
    { role: "assistant", text: "Logged the latency and error-rate figures for the 14:05 window." },
    {
      role: "user",
      text: "Part 2: the root cause was connection pool exhaustion in the pricing service after the connection limit stayed at 8.",
    },
    { role: "assistant", text: "Recorded the root cause." },
    {
      role: "user",
      text: "Part 3: mitigation was raising the pool ceiling to 64 and adding a circuit breaker in front of the pricing service.",
    },
    { role: "assistant", text: "Mitigation captured for the write-up." },
  ];
  return {
    id: "realistic-incident-postmortem",
    category: "realistic",
    description: "Multi-turn postmortem with metrics, cause, and mitigation.",
    messages: buildMessages(REALISTIC_QUERY, chunks),
    query: REALISTIC_QUERY,
    goldAnswer: "812 ms; connection pool exhaustion; pool ceiling 64 plus a circuit breaker",
    facts: ["812 ms", "connection pool exhaustion", "circuit breaker", "64"],
    forbidden: ["8120 ms", "connection leak"],
    expectation: {
      mode: "contains",
      values: ["812", "connection pool exhaustion", "circuit breaker"],
    },
  };
}

// MARK: - Suite

export const CONTEXT_SUITE: ContextCase[] = [
  needleCase("head", 11),
  needleCase("middle", 23),
  needleCase("tail", 37),
  multiFactCase(41),
  multiHopCase(53),
  aggregationCase(67),
  recencyCase(71),
  exactQuoteCase(83),
  abstentionCase(97),
  realisticCase(),
];

export function suiteCase(id: string): ContextCase {
  const found = CONTEXT_SUITE.find((testCase) => testCase.id === id);
  if (!found) throw new Error(`Unknown context suite case '${id}'`);
  return found;
}

export function estimatedChars(testCase: ContextCase): number {
  return testCase.messages.reduce((sum, message) => {
    if (typeof message.content === "string") return sum + message.content.length;
    if (Array.isArray(message.content))
      return (
        sum +
        message.content.reduce(
          (parts, part) => parts + (part.type === "text" ? part.text.length : 0),
          0,
        )
      );
    return sum;
  }, 0);
}

// MARK: - Scoring

const ABSTENTION_MARKERS = [
  "not present",
  "no access code",
  "not mentioned",
  "not provided",
  "not in the notes",
  "cannot find",
  "unknown",
];

export function normalizeAnswer(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9$%\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Score a model answer against the case's live expectation. */
export function scoreAnswer(testCase: ContextCase, answer: string): boolean {
  const normalized = normalizeAnswer(answer);
  if (testCase.expectation.mode === "abstain") {
    return ABSTENTION_MARKERS.some((marker) => normalized.includes(normalizeAnswer(marker)));
  }
  return testCase.expectation.values.every((value) => normalized.includes(normalizeAnswer(value)));
}
