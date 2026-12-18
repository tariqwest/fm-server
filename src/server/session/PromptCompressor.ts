// ============================================================================
// PromptCompressor.ts — Lightweight, deterministic prompt compression applied
// to OpenAI messages before context budgeting.
//
// Modes:
// - off:    pass-through, zero changes.
// - lite:   formatting-only cleanup (whitespace/blank lines, duplicate system
//           messages, repeated instruction paragraphs). No semantic rewrite.
// - filler: lite + conservative filler/phrase removal on user/assistant text.
//           Tool-call arguments, code blocks, JSON payloads, and the final user
//           message (in filler mode) are left untouched.
// ============================================================================

import type { ContentPart, OpenAIMessage } from "../openai/index.js";
import { messageText } from "../openai/index.js";

export type PromptCompressionMode = "off" | "lite" | "filler";

export interface PromptCompressionStats {
  mode: PromptCompressionMode;
  messagesChanged: number;
  textPartsChanged: number;
  charsBefore: number;
  charsAfter: number;
}

export interface CompressMessagesResult {
  messages: OpenAIMessage[];
  stats: PromptCompressionStats;
}

const FILLER_RULES: Array<[RegExp, string]> = [
  [/\bin order to\b/gi, "to"],
  [/\bas a result of\b/gi, "because"],
  [/\bdue to the fact that\b/gi, "because"],
  [/\bat this point in time\b/gi, "now"],
  [/\bin the event that\b/gi, "if"],
  [/\bfor the purpose of\b/gi, "to"],
  [/\bwould you mind\b/gi, ""],
  [/\bif you could possibly\b/gi, ""],
  [/\bplease\b/gi, ""],
  [/\bbasically\b/gi, ""],
  [/\bactually\b/gi, ""],
  [/\bi think\b/gi, ""],
];

/** True when text looks like a complete JSON document (object or array). */
function isJsonDocument(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * Collapse whitespace without destroying leading indentation (which carries
 * meaning in code blocks). Blank-line runs collapse to a single newline.
 */
function collapseWhitespace(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (const raw of lines) {
    if (/^[ \t]/.test(raw)) {
      // Indented line (likely code): preserve leading whitespace, trim end.
      out.push(raw.replace(/[ \t]+$/g, ""));
    } else {
      // Ordinary line: collapse internal whitespace runs to one space.
      out.push(raw.replace(/[ \t]+/g, " ").trimEnd());
    }
  }
  let result = out.join("\n");
  // Collapse 3+ newlines (two or more blank lines) to a single blank line.
  result = result.replace(/\n{3,}/g, "\n\n");
  return result.trim();
}

/** Remove exact duplicate paragraphs from a system/instruction block. */
function dedupeParagraphs(text: string): string {
  const paragraphs = text.split(/\n{2,}/);
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const paragraph of paragraphs) {
    const key = paragraph.trim();
    if (!key) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(paragraph);
  }
  return kept.join("\n\n");
}

/** Apply lite formatting cleanup to a plain (non-JSON) text block. */
function liteText(text: string, role: OpenAIMessage["role"]): string {
  let next = collapseWhitespace(text);
  if (role === "system") next = dedupeParagraphs(next);
  return next;
}

/** Apply conservative filler removal to non-code lines. */
function fillerText(text: string): string {
  const FENCE = /```[\s\S]*?```/g;
  let result = "";
  let lastIndex = 0;
  let match = FENCE.exec(text);

  const transformSegment = (segment: string): string => {
    return segment
      .split("\n")
      .map((line) => {
        // Leave indented (code) lines and empty lines untouched.
        if (!line.trim() || /^[ \t]/.test(line)) return line;
        let next = line;
        for (const [pattern, replacement] of FILLER_RULES) {
          next = next.replace(pattern, replacement);
        }
        // Clean artifacts left by removals: double spaces, spaces before punctuation.
        next = next
          .replace(/[ \t]{2,}/g, " ")
          .replace(/[ \t]+([,.!?;:])/g, "$1")
          .trim();
        return next;
      })
      .join("\n");
  };

  while (match !== null) {
    result += transformSegment(text.slice(lastIndex, match.index));
    result += match[0];
    lastIndex = match.index + match[0].length;
    match = FENCE.exec(text);
  }
  result += transformSegment(text.slice(lastIndex));
  return result;
}

function compressContent(
  content: OpenAIMessage["content"],
  role: OpenAIMessage["role"],
  mode: PromptCompressionMode,
  allowFiller: boolean,
): { content: OpenAIMessage["content"]; changed: boolean; textPartsChanged: number } {
  if (content == null) {
    return { content, changed: false, textPartsChanged: 0 };
  }

  const transformText = (text: string): string => {
    if (!text || isJsonDocument(text)) return text;
    let next = liteText(text, role);
    if (mode === "filler" && allowFiller && role !== "system") {
      next = fillerText(next);
    }
    return next;
  };

  if (typeof content === "string") {
    const next = transformText(content);
    return {
      content: next,
      changed: next !== content,
      textPartsChanged: next !== content ? 1 : 0,
    };
  }

  let textPartsChanged = 0;
  let changed = false;
  const parts: ContentPart[] = [];
  for (const part of content) {
    if (part.type !== "text") {
      parts.push(part);
      continue;
    }
    const next = transformText(part.text);
    if (next !== part.text) {
      textPartsChanged += 1;
      changed = true;
    }
    // Drop text parts that collapse to empty; keep at least one part if the
    // message had content to begin with.
    if (next === "" && part.text !== "") continue;
    parts.push(next === part.text ? part : { ...part, text: next });
  }
  if (parts.length === 0 && content.length > 0) {
    parts.push({ type: "text", text: "" });
  }
  return { content: parts, changed, textPartsChanged };
}

/**
 * Compress messages according to the selected mode. Does not mutate input.
 * Returns the (possibly deduplicated) message array plus change statistics.
 */
export function compressMessages(
  messages: OpenAIMessage[],
  mode: PromptCompressionMode,
): CompressMessagesResult {
  if (mode === "off") {
    return {
      messages,
      stats: { mode, messagesChanged: 0, textPartsChanged: 0, charsBefore: 0, charsAfter: 0 },
    };
  }

  const lastIndex = messages.length - 1;
  const output: OpenAIMessage[] = [];
  let messagesChanged = 0;
  let textPartsChanged = 0;
  let charsBefore = 0;
  let charsAfter = 0;

  for (const [i, message] of messages.entries()) {
    const beforeText = messageText(message) ?? "";
    const prev = output[output.length - 1];

    // Lite: drop consecutive duplicate system messages.
    if (
      message.role === "system" &&
      prev !== undefined &&
      prev.role === "system" &&
      (messageText(prev) ?? "").trim() === beforeText.trim()
    ) {
      messagesChanged += 1;
      continue;
    }

    charsBefore += beforeText.length;

    // In filler mode, never rewrite the final user message (it drives the
    // turn); lite whitespace cleanup still applies.
    const isFinalUser = mode === "filler" && i === lastIndex && message.role === "user";
    const {
      content,
      changed,
      textPartsChanged: partsChanged,
    } = compressContent(message.content, message.role, mode, !isFinalUser);

    const afterText = messageText({ ...message, content }) ?? "";
    charsAfter += afterText.length;
    textPartsChanged += partsChanged;

    if (changed) {
      messagesChanged += 1;
      output.push({ ...message, content });
    } else {
      output.push(message);
    }
  }

  return {
    messages: output,
    stats: { mode, messagesChanged, textPartsChanged, charsBefore, charsAfter },
  };
}
