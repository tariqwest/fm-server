// ============================================================================
// inspect.ts — Pages through one artifact for `ccr_inspect`.
//
// Every page that leaves something out names the exact call that continues it,
// so repeated calls reach every character, including one-line artifacts.
// ============================================================================

export const MAX_INSPECT_CHARS = 12_000;

const DEFAULT_LINE_SPAN = 100;
/** Matching lines longer than this are shown as excerpts around each match. */
const LONG_LINE_CHARS = 1000;
const MATCH_CONTEXT_CHARS = 200;

export interface InspectRequest {
  id: string;
  /** First line, counted from 1. */
  start?: number;
  end?: number;
  /** Characters of the first line to skip. */
  offset?: number;
  query?: string;
}

export interface InspectPage {
  /** Rows labelled `line: text`, or `line+offset: text` when starting mid-line. */
  text: string;
  /** What the page shows, for notices and stubs. */
  covered: string;
  /** Call that continues this page; absent when nothing was left out. */
  next?: InspectRequest;
}

interface Segment {
  line: number;
  offset: number;
  text: string;
}

export function inspectArtifact(
  body: string,
  request: InspectRequest,
  maxChars = MAX_INSPECT_CHARS,
): InspectPage {
  const lines = body.split("\n");
  const start = Math.max(1, request.start ?? 1);
  if (start > lines.length) {
    return { text: `The artifact has only ${lines.length} lines.`, covered: "no lines" };
  }
  const firstLine = lines[start - 1] ?? "";
  const offset = Math.max(0, request.offset ?? 0);
  if (offset > firstLine.length) {
    const text = `Line ${start} has only ${firstLine.length} characters.`;
    return { text, covered: "no characters" };
  }
  const defaultEnd = request.query ? lines.length : start + DEFAULT_LINE_SPAN;
  const end = Math.min(lines.length, Math.max(start, request.end ?? defaultEnd));

  const segments: Segment[] = [];
  for (let line = start; line <= end; line += 1) {
    const from = line === start ? offset : 0;
    const text = (lines[line - 1] ?? "").slice(from);
    if (request.query) segments.push(...matchSegments(line, from, text, request.query));
    else segments.push({ line, offset: from, text });
  }
  if (segments.length === 0) {
    return {
      text: `No text matches ${JSON.stringify(request.query)} in lines ${start}-${end} of ${lines.length}.`,
      covered: "no matches",
    };
  }

  const rows: string[] = [];
  let used = 0;
  let last = segments[0] as Segment;
  let resume: { start: number; offset?: number } | undefined;
  for (const segment of segments) {
    const label = segment.offset > 0 ? `${segment.line}+${segment.offset}: ` : `${segment.line}: `;
    const room = maxChars - used - label.length;
    if (segment.text.length <= room) {
      rows.push(label + segment.text);
      used += label.length + segment.text.length + 1;
      last = segment;
      continue;
    }
    // A segment that fits a page of its own moves there whole. A longer one is
    // cut here, since no page could hold it.
    const cut = label.length + segment.text.length > maxChars ? safeCut(segment.text, room) : 0;
    if (cut > 0) {
      last = { ...segment, text: segment.text.slice(0, cut) };
      rows.push(label + last.text);
    }
    resume = { start: segment.line, offset: segment.offset + cut || undefined };
    break;
  }
  if (!resume && !request.query && request.end === undefined && end < lines.length) {
    resume = { start: end + 1 };
  }

  const first = segments[0] as Segment;
  return {
    text: rows.join("\n"),
    covered: describe(first, last, lines),
    next: resume && {
      id: request.id,
      start: resume.start,
      ...(resume.offset ? { offset: resume.offset } : {}),
      ...(request.end === undefined ? {} : { end: request.end }),
      ...(request.query ? { query: request.query } : {}),
    },
  };
}

function matchSegments(line: number, from: number, text: string, query: string): Segment[] {
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  if (text.length <= LONG_LINE_CHARS) {
    return pattern.test(text) ? [{ line, offset: from, text }] : [];
  }
  const ranges: Array<{ start: number; end: number }> = [];
  for (const match of text.matchAll(pattern)) {
    const start = Math.max(0, match.index - MATCH_CONTEXT_CHARS);
    const end = Math.min(text.length, match.index + match[0].length + MATCH_CONTEXT_CHARS);
    const previous = ranges.at(-1);
    if (previous && start <= previous.end) previous.end = end;
    else ranges.push({ start, end });
  }
  return ranges.map((range) => ({
    line,
    offset: from + range.start,
    text: text.slice(range.start, range.end),
  }));
}

/** Largest cut within `room` that does not split a surrogate pair. */
function safeCut(text: string, room: number): number {
  if (room <= 0) return 0;
  const code = text.charCodeAt(room - 1);
  return code >= 0xd800 && code <= 0xdbff ? room - 1 : room;
}

function describe(first: Segment, last: Segment, lines: string[]): string {
  const lineEnd = last.offset + last.text.length;
  const total = lines[last.line - 1]?.length ?? 0;
  const partial = lineEnd < total ? ` (line ${last.line} up to character ${lineEnd})` : "";
  const from = first.offset > 0 ? `${first.line}+${first.offset}` : `${first.line}`;
  return `lines ${from}-${last.line} of ${lines.length}${partial}`;
}
