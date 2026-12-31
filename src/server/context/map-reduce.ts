// ============================================================================
// map-reduce.ts — Answer an oversized turn on `system` when PCC cannot run it.
//
// Spilled artifacts are read back through the session-scoped store, split into
// chunks that fit the small window, reduced to facts one chunk at a time, and
// answered from those facts. An input that cannot be covered in full is
// rejected instead of being answered from a silent subset.
// ============================================================================

import { type OpenAIMessage, messageText } from "../openai/index.js";
import { type HopInferenceResult, addUsage } from "./hop-loop.js";
import type { ContextStore } from "./store.js";

/**
 * Upper bound on chunks per pass. At a 4k window this covers more than the 32k
 * PCC window, so any turn PCC could have held can still be mapped.
 */
export const MAX_MAP_CHUNKS = 24;
const MAX_MAP_PASSES = 3;
const MAP_OUTPUT_RESERVE = 400;
/** Conservative packing ratio; every chunk is still checked with the tokenizer. */
const CHARS_PER_TOKEN = 3;

const CATALOG_LINE = /^\d+\. artifact ([a-f0-9]{64})$/;
const SPILL_POINTER = /\n\[full output stored as artifact ([a-f0-9]{64})\]$/;
const COMPACTION_SUMMARY = /^Earlier context is stored as artifact ([a-f0-9]{64})\./;
const MEMORY_ENTRY = /^\[([a-f0-9]{64})\] /gm;

const MAP_INSTRUCTIONS =
  "You extract facts from one excerpt of a longer conversation. List every fact that could help with the current request, one per line. Copy identifiers, numbers, paths, and error text verbatim. Do not answer the request. Reply NONE when the excerpt has nothing relevant.";

export class MapReduceLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MapReduceLimitError";
  }
}

export function latestUserText(messages: OpenAIMessage[]): string {
  const latest = messages.filter((message) => message.role === "user").at(-1);
  return latest ? (messageText(latest) ?? "") : "";
}

/**
 * Expand prepared virtualize messages into full source texts. Reduced tool
 * outputs and compacted turns are replaced by their stored originals. Lookups
 * use `sessionId`, so a hash owned by another session never resolves.
 * `retrieved` adds artifacts that only a hidden hop reached.
 */
export function collectMapSources(
  messages: OpenAIMessage[],
  store: Pick<ContextStore, "get">,
  sessionId: string,
  retrieved: Iterable<string> = [],
): string[] {
  const sources: string[] = [];
  const seen = new Set<string>();
  const visited = new Set<string>();

  const emit = (text: string) => {
    const body = text.trim();
    if (/^(?:user|assistant|tool):$/.test(body) || !body || seen.has(body)) return;
    seen.add(body);
    sources.push(body);
  };
  const visit = (id: string): boolean => {
    if (visited.has(id)) return true;
    const body = store.get(id, sessionId);
    if (body === undefined) return false;
    visited.add(id);
    expand(body);
    return true;
  };
  const expand = (text: string) => {
    const catalog = text.split("\n").map((line) => line.match(CATALOG_LINE)?.[1]);
    if (catalog.every((id): id is string => id !== undefined)) {
      for (const id of catalog) visit(id);
      return;
    }
    const spilled = text.match(SPILL_POINTER)?.[1];
    if (spilled && visit(spilled)) return;
    emit(text);
  };

  const recalled: string[] = [];
  for (const message of messages) {
    const text = messageText(message) ?? "";
    if (message.role === "system") {
      const catalogId = text.match(COMPACTION_SUMMARY)?.[1];
      if (catalogId) visit(catalogId);
      else if (text.startsWith("<proactive_memory>")) {
        for (const match of text.matchAll(MEMORY_ENTRY)) if (match[1]) recalled.push(match[1]);
      }
      continue;
    }
    const calls = (message.tool_calls ?? [])
      .map((call) => `${call.function.name}(${call.function.arguments})`)
      .join(", ");
    expand(`${message.role}: ${[text, calls && `called ${calls}`].filter(Boolean).join("\n")}`);
  }
  for (const id of [...recalled, ...retrieved]) visit(id);
  return sources;
}

export interface MapReduceOptions {
  sources: string[];
  question: string;
  /** False when tool results follow the latest user message. */
  questionIsLatest: boolean;
  /** Client system prompt, client tools, and response format; no internal tools. */
  instructions: string | undefined;
  contextWindow: number;
  outputReserve: number;
  countTokens: (text: string, instructions?: string) => Promise<number>;
  infer: (prompt: string, instructions?: string) => Promise<HopInferenceResult>;
  /** Extracts facts. The client never sees them, so its output cap must not apply. */
  inferNotes: (prompt: string, instructions?: string) => Promise<HopInferenceResult>;
  onChunk?: (chunk: number, total: number) => Promise<void> | void;
}

export async function runMapReduce(options: MapReduceOptions): Promise<HopInferenceResult> {
  const { contextWindow, countTokens, infer, inferNotes } = options;
  const mapCapacity = contextWindow - Math.min(MAP_OUTPUT_RESERVE, Math.floor(contextWindow / 4));
  // `max_tokens` is a ceiling, so an oversized reservation may not starve the input.
  const answerCapacity =
    contextWindow - Math.min(options.outputReserve, Math.floor(contextWindow / 2));

  // A pasted log can itself be the oversized part. Keep its ends as the request
  // and map the full text like any other source.
  const questionLimit = Math.floor((mapCapacity * CHARS_PER_TOKEN) / 4);
  const oversizedQuestion = options.question.length > questionLimit;
  const question = oversizedQuestion
    ? `${options.question.slice(0, Math.floor(questionLimit / 2))}\n…\n${options.question.slice(-Math.floor(questionLimit / 2))}`
    : options.question;
  let notes = oversizedQuestion
    ? options.sources
    : options.sources.filter((source) => source !== `user: ${options.question}`.trim());

  const answerPrompt = (facts: string[]) =>
    [
      facts.length > 0
        ? `Facts from the conversation and stored context:\n${facts.join("\n\n")}`
        : "",
      `Current request:\n${question}`,
      options.questionIsLatest
        ? "Respond to the current request using these facts."
        : "Work on the current request has already started, and the facts include its tool results. Continue from there.",
    ]
      .filter(Boolean)
      .join("\n\n");
  const answerFits = async (facts: string[]) =>
    (await countTokens(answerPrompt(facts), options.instructions)) <= answerCapacity;

  if (!(await answerFits([]))) {
    throw new MapReduceLimitError(
      "The system prompt, tools, and current request do not fit the `system` context window.",
    );
  }

  let usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let ready = await answerFits(notes);
  for (let pass = 0; !ready && pass < MAX_MAP_PASSES; pass += 1) {
    const mapPrompt = (chunk: string) =>
      `Current request:\n${question}\n\nExcerpt:\n${chunk}\n\nFacts:`;
    const chunks = await chunkSources(
      notes,
      async (chunk) => (await countTokens(mapPrompt(chunk), MAP_INSTRUCTIONS)) <= mapCapacity,
      (mapCapacity - (await countTokens(mapPrompt(""), MAP_INSTRUCTIONS))) * CHARS_PER_TOKEN,
    );
    const facts: string[] = [];
    // Sequential on purpose: the on-device model rejects concurrent requests.
    for (const [index, chunk] of chunks.entries()) {
      await options.onChunk?.(index + 1, chunks.length);
      const mapped = await inferNotes(mapPrompt(chunk), MAP_INSTRUCTIONS);
      usage = addUsage(usage, mapped.usage);
      const text = mapped.content.trim();
      if (text && !/^none\.?$/i.test(text)) facts.push(text);
    }
    notes = facts;
    ready = await answerFits(notes);
  }
  if (!ready) {
    throw new MapReduceLimitError("Extracted facts do not fit the `system` context window.");
  }

  const answer = await infer(answerPrompt(notes), options.instructions);
  return { ...answer, usage: addUsage(usage, answer.usage) };
}

async function chunkSources(
  sources: string[],
  fits: (chunk: string) => Promise<boolean>,
  maxChars: number,
): Promise<string[]> {
  if (maxChars < 1) {
    throw new MapReduceLimitError("The `system` context window is too small to map any context.");
  }
  const packed: string[] = [];
  let current = "";
  for (const piece of sources.flatMap((source) => splitText(source, maxChars))) {
    if (current && current.length + piece.length + 2 > maxChars) {
      packed.push(current);
      current = "";
    }
    current = current ? `${current}\n\n${piece}` : piece;
  }
  if (current) packed.push(current);

  const chunks: string[] = [];
  const pending = packed;
  while (pending.length > 0) {
    // Checked before any inference so an uncoverable input costs no model calls.
    if (pending.length + chunks.length > MAX_MAP_CHUNKS) {
      throw new MapReduceLimitError(
        `The spilled context needs more than ${MAX_MAP_CHUNKS} chunks on \`system\`.`,
      );
    }
    const chunk = pending.shift() ?? "";
    if (await fits(chunk)) {
      chunks.push(chunk);
    } else if (chunk.length < 2) {
      throw new MapReduceLimitError("The `system` context window is too small to map any context.");
    } else {
      pending.unshift(...splitText(chunk, Math.ceil(chunk.length / 2)));
    }
  }
  return chunks;
}

function splitText(text: string, maxChars: number): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > maxChars) {
    const newline = rest.lastIndexOf("\n", maxChars);
    const cut = newline > maxChars / 2 ? newline : maxChars;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) parts.push(rest);
  return parts;
}
