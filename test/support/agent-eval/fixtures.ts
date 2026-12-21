// ============================================================================
// fixtures.ts — Deterministic payload fixtures shared by the replay and live
// agent scenarios.
//
// These are seeded and byte-identical on every run. They deliberately look
// like the payloads an agent really receives (bundler logs, specs, paginated
// API pages, diffs) instead of clean needles, so retention results reflect the
// preprocessing pipeline rather than fixture design.
// ============================================================================

export interface TranscriptChunk {
  role: "user" | "assistant";
  content: string;
}

// MARK: - Seeded filler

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

const FILLER_SUBJECTS = [
  "operator",
  "reviewer",
  "dispatcher",
  "maintainer",
  "analyst",
  "producer",
  "curator",
  "steward",
] as const;

const FILLER_VERBS = [
  "annotated",
  "reordered",
  "summarized",
  "revisited",
  "archived",
  "renumbered",
  "cross-checked",
  "bookmarked",
] as const;

const FILLER_OBJECTS = [
  "the pallet manifest",
  "a queue shard",
  "the rota for bay 4",
  "an intake checklist",
  "the depot ledger",
  "a seasonal schedule",
  "the annex register",
  "a shift handover",
] as const;

export function estimatedTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Reproducible prose. Avoids vocabulary the scenarios grade against. */
export function fillerText(seed: number, chars: number): string {
  const random = mulberry32(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const sentences: string[] = [];
  let size = 0;
  while (size < chars) {
    const sentence = `${pick(FILLER_SUBJECTS)} ${pick(FILLER_VERBS)} ${pick(FILLER_OBJECTS)} in round ${1000 + Math.floor(random() * 8000)}.`;
    sentences.push(sentence);
    size += sentence.length + 1;
  }
  return sentences.join(" ");
}

/** Older conversation history used to force real context-window pressure. */
export function pressureTurns(seed: number, count: number, charsPerTurn = 4000): TranscriptChunk[] {
  return Array.from({ length: count }, (_, index) => {
    const isUser = index % 2 === 0;
    const body = fillerText(seed + index, charsPerTurn);
    return {
      role: isUser ? "user" : "assistant",
      content: isUser
        ? `Session note ${index + 1}: ${body}`
        : `Acknowledged note ${index + 1}. ${body}`,
    };
  });
}

// MARK: - Bundler log

export const BUILD_LOG_TARGET = "src/core/parser.ts";
export const BUILD_LOG_DIAGNOSTIC =
  "error: src/core/parser.ts:42:18 - TS2345: Argument of type 'string | undefined' is not assignable to parameter of type 'string'.";

function bundlerLine(index: number): string {
  const seconds = String(index % 60).padStart(2, "0");
  const minutes = String(Math.floor(index / 60) % 60).padStart(2, "0");
  const size = (0.4 + ((index * 37) % 900) / 100).toFixed(2);
  const status = index % 3 === 0 ? "(unchanged)" : index % 3 === 1 ? "(cached)" : "(emitted)";
  return `[12:${minutes}:${seconds}.418] bundling chunk ${index}/640 asset-${(index * 37) % 991}.js ${size} MB ${status}`;
}

/**
 * ~58k characters of bundler noise with the only diagnostic buried in the
 * middle. The log deliberately avoids `path:line:` prefixes and `at fn (file)`
 * stack frames so the pipeline's line-oriented truncator (not its diagnostics
 * grouper) is what decides whether the diagnostic survives.
 */
export function buildLog(lineCount = 640, diagnosticAt = 322): string {
  const lines = ["$ bun run build", "Resolving dependencies", "Resolved 0 packages"];
  for (let index = 0; index < lineCount; index += 1) {
    if (index === diagnosticAt) {
      lines.push(BUILD_LOG_DIAGNOSTIC);
      lines.push("  parseConfig received an optional segment");
      lines.push("error: build failed with 1 error");
    }
    lines.push(bundlerLine(index));
  }
  lines.push("build finished with 1 error");
  return lines.join("\n");
}

// MARK: - Retry specification

export const RETRY_SPEC_URL = "https://specs.internal/retry.md";
export const RETRY_SPEC_MARKER = "RETRY-SPEC-v7";
export const RETRY_SPEC_HEAD_FACT =
  "429 responses are retried up to 3 times with a 250 ms base delay.";
export const RETRY_SPEC_503_FACT = "503 responses are retried once after 1000 ms.";
export const RETRY_SPEC_HEADER_FACT = "Every retry attempt must send the X-Retry-Attempt header.";
export const RETRY_SPEC_TAIL_FACT =
  "Clients must surface the final Retry-After value when retries are exhausted.";

function specLine(index: number): string {
  return `- rule ${index + 100}: ${FILLER_SUBJECTS[index % FILLER_SUBJECTS.length]} ${FILLER_VERBS[index % FILLER_VERBS.length]} ${FILLER_OBJECTS[index % FILLER_OBJECTS.length]}`;
}

/**
 * ~520-line spec. The 429 rule sits in the head block, the 503 rule and the
 * header requirement sit mid-document, and the tail rule lands inside the last
 * kept lines, so head/tail truncation is directly observable.
 */
export function retrySpec(lineCount = 520): string {
  const lines = Array.from({ length: lineCount }, (_, index) => specLine(index));
  lines[0] = "# Retry policy specification";
  lines[1] = `Document ${RETRY_SPEC_MARKER} — client retry behaviour for internal APIs.`;
  lines[8] = RETRY_SPEC_HEAD_FACT;
  lines[Math.floor(lineCount * 0.38)] = RETRY_SPEC_503_FACT;
  lines[Math.floor(lineCount * 0.58)] = RETRY_SPEC_HEADER_FACT;
  lines[lineCount - 4] = RETRY_SPEC_TAIL_FACT;
  return lines.join("\n");
}

// MARK: - Paginated incident pages

export const INCIDENT_PAGE_BASE = "https://api.internal/incidents?page=";
export const RARE_ERROR_ID = "INC-8842";
export const OUTLIER_ID = "INC-8851";
export const TRACE_JOIN_ID = "tr-77c1";
export const INCIDENT_JOIN_COUNT = 2;

function incidentRecord(page: number, index: number): Record<string, unknown> {
  const id = `INC-${8800 + page * 12 + index}`;
  const base = {
    id,
    severity: index % 4 === 0 ? "warn" : "ok",
    code: index % 4 === 0 ? "E_RATE_LIMIT" : "E_OK",
    latencyMs: 120 + ((page * 53 + index * 17) % 400),
    traceId: `tr-${page}${index}a0`,
  };
  return base;
}

/**
 * Five pages of twelve records. Only one record carries `severity: "error"`,
 * one record is a latency outlier that carries no severity signal at all, and
 * one trace id is duplicated across pages 2 and 5 (the cross-page join).
 */
export function incidentPages(): Record<string, string> {
  const pages: Record<string, string> = {};
  for (let page = 1; page <= 5; page += 1) {
    const items = Array.from({ length: 12 }, (_, index) => incidentRecord(page, index));
    if (page === 2) {
      items[4] = {
        id: RARE_ERROR_ID,
        severity: "error",
        code: "E_SYNC_LOCK",
        latencyMs: 812,
        traceId: "tr-11a0",
      };
      items[7] = {
        id: "INC-8850",
        severity: "ok",
        code: "E_OK",
        latencyMs: 240,
        traceId: TRACE_JOIN_ID,
      };
    }
    if (page === 3) {
      items[9] = {
        id: OUTLIER_ID,
        severity: "ok",
        code: "E_OK",
        latencyMs: 12_400,
        traceId: "tr-90de",
      };
    }
    if (page === 5) {
      items[10] = {
        id: "INC-8879",
        severity: "ok",
        code: "E_OK",
        latencyMs: 318,
        traceId: TRACE_JOIN_ID,
      };
    }
    pages[`${INCIDENT_PAGE_BASE}${page}`] = JSON.stringify({
      page,
      total_pages: 5,
      next: page < 5 ? `${INCIDENT_PAGE_BASE}${page + 1}` : null,
      items,
    });
  }
  return pages;
}

// MARK: - Diff with near matches

export const DIFF_TARGET = "src/core/parser.ts";
export const DIFF_DECISIVE_DELETION = "-  if (value === undefined) return null;";

function nearMatchGuard(fileIndex: number): string {
  return `-  if (value === ${fileIndex === 3 ? "undefined" : "null"}) return null;`;
}

/**
 * Twenty near-identical guard-removal hunks. Only `src/core/parser.ts` deletes
 * the `undefined` guard; the rest are `null` guards that read almost the same.
 */
export function noisyDiff(fileCount = 20): string {
  const blocks: string[] = [];
  for (let index = 0; index < fileCount; index += 1) {
    const file = pathForDiff(index);
    const guard = index === 3 ? DIFF_DECISIVE_DELETION : nearMatchGuard(index);
    blocks.push(
      [
        `diff --git a/${file} b/${file}`,
        "index 1111111..2222222 100644",
        `--- a/${file}`,
        `+++ b/${file}`,
        "@@ -10,8 +10,8 @@ export function handle(value: unknown) {",
        "   const normalized = normalize(value);",
        guard,
        "+  const guard = value != null;",
        "+  if (!guard) return null;",
        "   return normalized;",
        " }",
      ].join("\n"),
    );
  }
  return blocks.join("\n");
}

function pathForDiff(index: number): string {
  return index === 3 ? DIFF_TARGET : `src/services/svc-${String(index).padStart(2, "0")}.ts`;
}
