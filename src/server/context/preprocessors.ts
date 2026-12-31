import type { OpenAIMessage } from "../openai/index.js";
import { messageText } from "../openai/index.js";

const MAX_OUTPUT_CHARS = 24_000;
const LOG_HEAD_LINES = 20;
const LOG_TAIL_LINES = 20;
const LOG_ERROR_LIMIT = 40;
const DIAGNOSTIC_WINDOW = 8;
const QUERY_WINDOW = 2;
const DIAGNOSTIC_LINE = /error|fail(?:ed|ure)?|warning|exception|fatal/i;
const STOP_TOKENS = new Set([
  "the",
  "and",
  "for",
  "which",
  "what",
  "that",
  "this",
  "with",
  "from",
  "have",
  "has",
  "does",
  "did",
  "are",
  "was",
  "were",
  "how",
  "many",
  "who",
  "whom",
  "whose",
  "when",
  "where",
  "why",
  "into",
  "onto",
  "about",
  "say",
  "said",
  "after",
  "before",
  "then",
  "than",
  "them",
  "they",
  "their",
  "there",
  "here",
  "each",
  "every",
  "record",
  "records",
  "page",
  "pages",
  "rule",
  "rules",
  "reply",
  "summarise",
  "summarize",
  "require",
  "requires",
  "required",
]);

export class PayloadPreprocessor {
  process(messages: OpenAIMessage[]): OpenAIMessage[] {
    const latestUser = [...messages].reverse().find((message) => message.role === "user");
    const query = messageText(latestUser ?? { role: "user", content: "" }) ?? "";
    return messages.map((message) => {
      if (message.role !== "tool" || typeof message.content !== "string") return message;
      const content = reducePayload(message.content, query);
      return content === message.content ? message : { ...message, content };
    });
  }
}

export function reducePayload(input: string, query = ""): string {
  const escapeCharacter = String.fromCharCode(27);
  const text = input.replace(new RegExp(`${escapeCharacter}\\[[0-?]*[ -/]*[@-~]`, "g"), "");
  const reduced = reduceStructuredText(text, query);
  if (reduced.length <= MAX_OUTPUT_CHARS) return reduced;
  return `${reduced.slice(0, 11_500)}\n… [${reduced.length - 23_000} characters elided; original content retained by caller] …\n${reduced.slice(-11_500)}`;
}

function reduceStructuredText(text: string, query: string): string {
  if (/^\s*[\[{]/.test(text)) {
    try {
      const value: unknown = JSON.parse(text);
      const compact = JSON.stringify(reduceJson(value, query));
      if (compact.length < text.length) return compact;
    } catch {
      // Continue with deterministic line-oriented reducers for partial JSON/log output.
    }
  }
  if (/^diff --git /m.test(text)) {
    return text
      .split(/(?=^diff --git )/m)
      .slice(0, 25)
      .map((file) => {
        const lines = file.split("\n");
        const kept = lines.filter(
          (line, index) => index < 8 || line.startsWith("+") || line.startsWith("-"),
        );
        return kept.slice(0, 53).join("\n");
      })
      .join("\n");
  }
  if (/^(?:[^\n:]+:\d+(?::\d+)?:|\s*at .+\(.+\))/m.test(text)) {
    const groups = new Map<string, string[]>();
    for (const line of text.split("\n")) {
      const match = line.match(/^(.+?:\d+(?::\d+)?):/);
      const key = match?.[1]?.replace(/:\d+(?::\d+)?$/, "") ?? "diagnostics";
      const group = groups.get(key) ?? [];
      if (group.length < 6) group.push(line);
      groups.set(key, group);
    }
    return [...groups.entries()]
      .slice(0, 25)
      .map(([file, lines]) => `${file}:\n${lines.join("\n")}`)
      .join("\n");
  }
  const lines = text.split("\n");
  if (lines.length <= 80) return text;
  if (lines.some((line) => DIAGNOSTIC_LINE.test(line))) return reduceLog(lines);
  return reduceSpecText(text, lines, query);
}

function reduceLog(lines: string[]): string {
  const keep = new Set<number>();
  for (let index = 0; index < Math.min(LOG_HEAD_LINES, lines.length); index += 1) keep.add(index);
  for (let index = Math.max(0, lines.length - LOG_TAIL_LINES); index < lines.length; index += 1) {
    keep.add(index);
  }
  const firstDiagnostic = lines.findIndex((line) => DIAGNOSTIC_LINE.test(line));
  if (firstDiagnostic >= 0) {
    const start = Math.max(0, firstDiagnostic - DIAGNOSTIC_WINDOW);
    const end = Math.min(lines.length - 1, firstDiagnostic + DIAGNOSTIC_WINDOW);
    for (let index = start; index <= end; index += 1) keep.add(index);
  }
  let keptErrors = 0;
  for (let index = 0; index < lines.length && keptErrors < LOG_ERROR_LIMIT; index += 1) {
    if (!DIAGNOSTIC_LINE.test(lines[index] ?? "")) continue;
    keep.add(index);
    keptErrors += 1;
  }
  return joinKeptLines(lines, keep);
}

function reduceSpecText(text: string, lines: string[], query: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  const keep = new Set<number>();
  for (let index = 0; index < Math.min(LOG_HEAD_LINES, lines.length); index += 1) keep.add(index);
  for (let index = Math.max(0, lines.length - LOG_TAIL_LINES); index < lines.length; index += 1) {
    keep.add(index);
  }
  for (let index = 0; index < lines.length; index += 1) {
    if (isHeading(lines[index] ?? "")) keep.add(index);
  }
  for (const index of distinctiveLineHits(lines, queryTokens(query))) {
    const start = Math.max(0, index - QUERY_WINDOW);
    const end = Math.min(lines.length - 1, index + QUERY_WINDOW);
    for (let cursor = start; cursor <= end; cursor += 1) keep.add(cursor);
  }
  const reduced = joinKeptLines(lines, keep);
  return `${reduced}\n… [interior paragraphs retained in the spilled artifact; heading index and query matches kept in-window] …`;
}

function isHeading(line: string): boolean {
  const trimmed = line.trim();
  return /^(#{1,6}\s+\S|[A-Z][\w /-]{2,80}:)$/.test(trimmed);
}

function joinKeptLines(lines: string[], keep: Set<number>): string {
  const ordered = [...keep].sort((left, right) => left - right);
  const output: string[] = [];
  let previous = -2;
  for (const index of ordered) {
    if (index > previous + 1) output.push("…");
    output.push(lines[index] ?? "");
    previous = index;
  }
  return output.join("\n");
}

export function queryTokens(query: string): string[] {
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const raw of query.match(/[\p{L}\p{N}_]+/gu) ?? []) {
    const token = raw.toLowerCase();
    if (token.length < 3 || STOP_TOKENS.has(token) || seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
  }
  return tokens;
}

function distinctiveLineHits(lines: string[], tokens: string[]): number[] {
  const hits = new Set<number>();
  const maxHits = Math.max(8, Math.ceil(lines.length * 0.15));
  for (const token of tokens) {
    const indexes = lines.flatMap((line, index) =>
      line.toLowerCase().includes(token) ? [index] : [],
    );
    if (indexes.length === 0 || indexes.length > maxHits) continue;
    for (const index of indexes) hits.add(index);
  }
  return [...hits];
}

function reduceJson(value: unknown, query: string): unknown {
  if (Array.isArray(value)) {
    if (value.length <= 8) return value.map((item) => reduceJson(item, query));
    const selected = new Set<number>([0, 1, value.length - 1]);
    const tokens = distinctiveJsonTokens(value, queryTokens(query));
    value.forEach((item, index) => {
      const blob = JSON.stringify(item);
      if (/error|warn|null|fail/i.test(blob)) selected.add(index);
      if (tokens.some((token) => blob.toLowerCase().includes(token))) selected.add(index);
    });
    for (const index of jsonOutlierIndexes(value, query)) selected.add(index);
    for (const index of jsonDuplicateIndexes(value, query)) selected.add(index);
    return [...selected]
      .sort((left, right) => left - right)
      .map((index) => reduceJson(value[index], query));
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length > 60)
      return Object.fromEntries(
        [...entries.slice(0, 40), ...entries.slice(-10)].map(([key, nested]) => [
          key,
          reduceJson(nested, query),
        ]),
      );
    return Object.fromEntries(entries.map(([key, nested]) => [key, reduceJson(nested, query)]));
  }
  return value;
}

function distinctiveJsonTokens(items: unknown[], tokens: string[]): string[] {
  return tokens.filter((token) => {
    const hits = items.filter((item) => JSON.stringify(item).toLowerCase().includes(token)).length;
    return hits > 0 && hits < items.length;
  });
}

function jsonOutlierIndexes(items: unknown[], query: string): number[] {
  const wantsMax = /largest|highest|maximum|\bmax\b|outlier/i.test(query);
  const wantsMin = /smallest|lowest|minimum|\bmin\b/i.test(query);
  if (!wantsMax && !wantsMin) return [];
  const fields = numericFields(items).filter((field) =>
    query.toLowerCase().includes(field.toLowerCase()),
  );
  const indexes: number[] = [];
  for (const field of fields) {
    let bestIndex = -1;
    let bestValue = wantsMax ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
    items.forEach((item, index) => {
      if (!item || typeof item !== "object") return;
      const value = (item as Record<string, unknown>)[field];
      if (typeof value !== "number" || !Number.isFinite(value)) return;
      if ((wantsMax && value > bestValue) || (wantsMin && value < bestValue)) {
        bestValue = value;
        bestIndex = index;
      }
    });
    if (bestIndex >= 0) indexes.push(bestIndex);
  }
  return indexes;
}

function jsonDuplicateIndexes(items: unknown[], query: string): number[] {
  if (!/share|duplicate|across|join|same/i.test(query)) return [];
  const fields = new Set<string>();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    for (const [key, value] of Object.entries(item)) {
      if (typeof value === "string" && query.toLowerCase().includes(key.toLowerCase()))
        fields.add(key);
      if (typeof value === "string" && /trace/i.test(key) && /trace/i.test(query)) fields.add(key);
    }
  }
  const indexes: number[] = [];
  for (const field of fields) {
    const counts = new Map<string, number[]>();
    items.forEach((item, index) => {
      if (!item || typeof item !== "object") return;
      const value = (item as Record<string, unknown>)[field];
      if (typeof value !== "string") return;
      const list = counts.get(value) ?? [];
      list.push(index);
      counts.set(value, list);
    });
    for (const list of counts.values()) {
      if (list.length > 1) indexes.push(...list);
    }
  }
  return indexes;
}

function numericFields(items: unknown[]): string[] {
  const fields = new Set<string>();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    for (const [key, value] of Object.entries(item)) {
      if (typeof value === "number") fields.add(key);
    }
  }
  return [...fields];
}

/** Keep a query-centered slice so spilled mid-document facts stay reachable. */
export function excerptForQuery(body: string, query: string, limit = 1200): string {
  if (body.length <= limit) return body;
  const lines = body.split("\n");
  if (lines.length < 8) {
    const tokens = queryTokens(query);
    const lower = body.toLowerCase();
    const hit = tokens
      .map((token) => lower.indexOf(token))
      .filter((index) => index >= 0)
      .sort((left, right) => left - right)[0];
    if (hit == null)
      return `${body.slice(0, Math.floor(limit / 2))}\n…\n${body.slice(-Math.floor(limit / 2))}`;
    const start = Math.max(0, hit - Math.floor(limit / 3));
    return body.slice(start, start + limit);
  }
  const keep = new Set<number>();
  for (let index = 0; index < Math.min(12, lines.length); index += 1) keep.add(index);
  for (let index = Math.max(0, lines.length - 8); index < lines.length; index += 1) keep.add(index);
  for (const index of distinctiveLineHits(lines, queryTokens(query))) {
    keep.add(index);
    if (index > 0) keep.add(index - 1);
    if (index + 1 < lines.length) keep.add(index + 1);
  }
  let excerpt = joinKeptLines(lines, keep);
  if (excerpt.length <= limit) return excerpt;
  const hits = new Set(distinctiveLineHits(lines, queryTokens(query)));
  const isEdge = (index: number) => index < 12 || index >= lines.length - 8;
  const ordered = [...keep].filter((index) => !hits.has(index)).sort((a, b) => a - b);
  // Lines around a hit go first, then the edges from the inside out. Cutting the
  // text at the limit instead would drop the hits and keep the opening lines.
  const fromEdge = (index: number) => Math.min(index, lines.length - 1 - index);
  const droppable = [
    ...ordered.filter((index) => !isEdge(index)),
    ...ordered.filter(isEdge).sort((a, b) => fromEdge(b) - fromEdge(a)),
  ];
  for (const index of droppable) {
    if (excerpt.length <= limit) break;
    keep.delete(index);
    excerpt = joinKeptLines(lines, keep);
  }
  return excerpt.length <= limit ? excerpt : excerpt.slice(0, limit);
}
