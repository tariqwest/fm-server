// ============================================================================
// compactor.ts — Decides which turns stay in the prompt and which move to CCR.
//
// Selection is pure: it works in characters and stores nothing, so the runner
// can try several candidates against the tokenizer and persist only the last.
// ============================================================================

import type { OpenAIMessage } from "../openai/index.js";
import { excerptForQuery } from "./preprocessors.js";
import { artifactIdFor } from "./store.js";
import { type Turn, renderedChars, shortenTurn } from "./turns.js";

const MEMORY_HITS = 3;
const MEMORY_EXCERPT_CHARS = 1200;
const MIN_MEMORY_EXCERPT_CHARS = 300;
/** `[<64 hex>] ` and a newline around each excerpt. */
const MEMORY_ENTRY_CHARS = 70;
/** Share of the optional room held back for excerpts of evicted turns. */
const MEMORY_SHARE = 0.35;
const CATALOG_BASE_CHARS = 420;
const CATALOG_LINE_CHARS = 80;
/** Each id costs about 50 tokens, and the full list is one retrieval away. */
const MIN_CATALOG_LINES = 3;
// Without this, `system` answered with a superseded figure from memory although
// the corrected one was in the conversation.
const MEMORY_HEADING =
  "Notes from earlier in this conversation, oldest first. They are older than the messages below. Where they disagree, the messages below are right.";
/** A single older turn above this share of the budget is skipped, not a cut-off. */
const OVERSIZED_SHARE = 0.25;
const MIN_SHORTENED_CHARS = 800;
const CATALOG_BODY = /^\d+\. artifact [a-f0-9]{64}(?:\n|$)/;

/** Character room for all turns, memory, and references. */
export interface TurnRoom {
  /** Ceiling for optional content; the rest stays free for hidden hops. */
  soft: number;
  /** Ceiling for the other steps of the exchange in progress. */
  active: number;
  /** Ceiling for the tool turn that the request depends on. */
  hard: number;
}

export const UNLIMITED_ROOM: TurnRoom = {
  soft: Number.POSITIVE_INFINITY,
  active: Number.POSITIVE_INFINITY,
  hard: Number.POSITIVE_INFINITY,
};

export interface MemoryHit {
  id: string;
  body: string;
}

export interface CompactionInput {
  turns: Turn[];
  hits: MemoryHit[];
  query: string;
  room: TurnRoom;
  /** Optional operator cap on retained history messages. */
  maxMessages?: number;
  /** True when a tool output was reduced, so hops may need room to read it. */
  spilled: boolean;
  /** True when the session stored content that is not one of `turns`. */
  storedElsewhere: boolean;
}

export interface CompactionResult {
  /** Memory and reference messages; belongs after the client's system messages. */
  context: OpenAIMessage[];
  /** The same notes without artifact ids, for a prompt that offers no retrieval. */
  plainContext: OpenAIMessage[];
  /** True when the prompt holds everything stored for the session in full. */
  selfContained: boolean;
  conversation: OpenAIMessage[];
  /** Turns replaced by a reference. */
  evicted: Turn[];
  /** Full list of evicted artifacts, stored behind the reference. */
  catalog: string | undefined;
}

export function compactTurns(input: CompactionInput): CompactionResult {
  const { turns, room, query } = input;
  const { kept, used } = selectTurns(input);
  const evicted = turns.filter((_, index) => !kept.has(index));
  const conversation = turns.flatMap((_, index) => kept.get(index) ?? []);
  const stored = evicted.filter((turn): turn is Turn & { id: string } => turn.id !== undefined);
  const minLines = Math.min(MIN_CATALOG_LINES, stored.length);
  const reserve = stored.length > 0 ? CATALOG_BASE_CHARS + minLines * CATALOG_LINE_CHARS : 0;

  const keptInFull = turns.every(
    (turn, index) => !kept.has(index) || (turn.complete && kept.get(index) === turn.messages),
  );
  const storedChars = stored.reduce((sum, turn) => sum + turn.body.length + MEMORY_ENTRY_CHARS, 0);
  const selfContained =
    !input.storedElsewhere &&
    keptInFull &&
    storedChars <=
      Math.min(MEMORY_HITS * MEMORY_EXCERPT_CHARS, room.soft - used - MEMORY_HEADING.length);

  let left = room.soft - used - reserve - MEMORY_HEADING.length;
  let notes: MemoryHit[] = [];
  if (selfContained) {
    notes = stored.map(({ id, body }) => ({ id, body }));
  } else {
    const position = new Map(turns.map((turn, index) => [turn.id, index]));
    for (const hit of input.hits) {
      if (notes.length >= MEMORY_HITS) break;
      const index = position.get(hit.id);
      if (CATALOG_BODY.test(hit.body) || (index !== undefined && kept.has(index))) continue;
      const limit = Math.min(MEMORY_EXCERPT_CHARS, left - MEMORY_ENTRY_CHARS);
      if (limit < Math.min(MIN_MEMORY_EXCERPT_CHARS, hit.body.length)) break;
      const body = excerptForQuery(hit.body, query, limit);
      notes.push({ id: hit.id, body });
      left -= body.length + MEMORY_ENTRY_CHARS;
    }
    // Hits arrive by relevance. Content from outside this history comes first.
    const age = (note: MemoryHit) => position.get(note.id) ?? -1;
    notes.sort((a, b) => age(a) - age(b));
  }

  const context: OpenAIMessage[] = [];
  let catalog: string | undefined;
  if (stored.length > 0) {
    const lines = stored.map((turn, index) => `${index + 1}. artifact ${turn.id}`);
    catalog = lines.join("\n");
    const extra = Math.max(0, Math.floor(left / CATALOG_LINE_CHARS));
    const shown = lines.slice(-Math.min(lines.length, minLines + extra));
    const heading =
      shown.length === lines.length
        ? "Per-turn artifacts:"
        : `It lists all ${lines.length} evicted turns, oldest first. Most recent Per-turn artifacts:`;
    context.push({
      role: "system",
      content: `Earlier context is stored as artifact ${artifactIdFor(catalog)}. ${heading}\n${shown.join("\n")}\nRelevant excerpts are added to the current prompt when a later request matches this context.`,
    });
  }
  // The notes come last so that they directly precede the conversation.
  if (notes.length > 0) {
    const entries = notes.map((note) => `[${note.id}] ${note.body}`).join("\n");
    context.push({
      role: "system",
      content: `<proactive_memory>\n${MEMORY_HEADING}\n${entries}\n</proactive_memory>`,
    });
  }
  const plainContext: OpenAIMessage[] =
    notes.length > 0
      ? [
          {
            role: "system",
            content: `${MEMORY_HEADING}\n${notes.map((note) => note.body).join("\n")}`,
          },
        ]
      : [];
  return { context, plainContext, selfContained, conversation, evicted, catalog };
}

/**
 * Keep the latest user message, the last message, and the tool turn the request
 * depends on. Then add, while room lasts, the rest of the current exchange and
 * older turns from newest to oldest.
 */
function selectTurns(input: CompactionInput): {
  kept: Map<number, OpenAIMessage[]>;
  used: number;
} {
  const { turns, room, query, spilled } = input;
  const cost = turns.map((turn) => renderedChars(turn.messages));
  const total = cost.reduce((sum, chars) => sum + chars, 0);
  const messageCount = turns.reduce((sum, turn) => sum + turn.messages.length, 0);
  const maxMessages = input.maxMessages ?? Number.POSITIVE_INFINITY;
  if (total <= (spilled ? room.soft : room.hard) && messageCount <= maxMessages + 1) {
    return { kept: new Map(turns.map((turn, index) => [index, turn.messages])), used: total };
  }

  const kept = new Map<number, OpenAIMessage[]>();
  let used = 0;
  let keptMessages = 0;
  const keep = (index: number, messages: OpenAIMessage[]) => {
    kept.set(index, messages);
    used += renderedChars(messages);
    keptMessages += messages.length;
  };
  const reserve =
    CATALOG_BASE_CHARS + Math.min(MIN_CATALOG_LINES, turns.length) * CATALOG_LINE_CHARS;
  const left = (limit: number) => limit - used - reserve;

  const last = turns.length - 1;
  const isUser = (turn: Turn) => turn.messages[0]?.role === "user";
  const latestUser = lastIndexBefore(turns, turns.length, isUser);
  const lastTools = lastIndexBefore(turns, turns.length, (turn) => turn.hasTools);
  // A question right after a tool run is about that run, so it counts as current.
  const exchangeStart =
    lastTools > latestUser
      ? latestUser + 1
      : Math.max(0, lastIndexBefore(turns, latestUser, isUser));
  const dependency = lastTools >= exchangeStart ? lastTools : -1;
  const activeStart = dependency >= 0 ? exchangeStart : turns.length;

  for (const index of new Set([latestUser, last])) {
    const turn = turns[index];
    if (turn && index !== dependency) keep(index, turn.messages);
  }
  const needed = turns[dependency];
  if (needed) {
    // A shortened result is only complete through a hop, so leave hops their room.
    const fits = (cost[dependency] ?? 0) <= left(room.hard);
    keep(dependency, fits ? needed.messages : shortenTurn(needed, left(room.soft), query));
  }

  // The last message is not history, so the operator cap does not count it.
  const underCap = (turn: Turn) => keptMessages - 1 + turn.messages.length <= maxMessages;
  for (let index = last; index >= activeStart; index -= 1) {
    const turn = turns[index];
    if (!turn || kept.has(index)) continue;
    if (!underCap(turn)) return { kept, used };
    if ((cost[index] ?? 0) <= left(room.active)) keep(index, turn.messages);
    else if (left(room.active) >= MIN_SHORTENED_CHARS) {
      keep(index, shortenTurn(turn, left(room.active), query));
    }
  }

  const recallable = input.hits.some(
    (hit) => !kept.has(turns.findIndex((turn) => turn.id === hit.id)),
  );
  const optional = Math.max(0, left(room.soft));
  const entryChars = MEMORY_EXCERPT_CHARS + MEMORY_ENTRY_CHARS;
  const memoryRoom = recallable
    ? Math.min(
        MEMORY_HITS * entryChars,
        Math.max(optional * MEMORY_SHARE, Math.min(entryChars, optional * 0.5)),
      )
    : 0;
  for (let index = Math.min(activeStart, last) - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (!turn || kept.has(index)) continue;
    if (!underCap(turn)) break;
    const chars = cost[index] ?? 0;
    if (chars <= left(room.soft) - memoryRoom) keep(index, turn.messages);
    else if (chars <= room.soft * OVERSIZED_SHARE) break;
  }

  // "Yes, do that" needs the reply it answers, even when only part of it fits.
  const previous = turns[latestUser - 1];
  const spare = left(room.soft) - memoryRoom;
  if (previous && !kept.has(latestUser - 1) && underCap(previous) && spare >= MIN_SHORTENED_CHARS) {
    keep(latestUser - 1, shortenTurn(previous, spare, query));
  }
  return { kept, used };
}

function lastIndexBefore(turns: Turn[], end: number, matches: (turn: Turn) => boolean): number {
  for (let index = end - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (turn && matches(turn)) return index;
  }
  return -1;
}
