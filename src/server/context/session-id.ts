// ============================================================================
// session-id.ts — Resolve the CCR session that owns spilled artifacts.
//
// Identity order: `x-session-id` header, optional body `x_session_id`, hash of
// the first system+user pair, then a process default with a warning.
// ============================================================================

import { createHash } from "node:crypto";
import { type OpenAIMessage, messageText } from "../openai/index.js";

export const DEFAULT_CONTEXT_SESSION_ID = "default";
export const PROCESS_DEFAULT_SESSION_ID = "process-default";
export const MAX_SESSION_ID_LENGTH = 256;

let warnedProcessDefault = false;

export function normalizeSessionId(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed;
}

export function hashFirstSystemUserPair(messages: OpenAIMessage[]): string | undefined {
  const system = messages.find((message) => message.role === "system");
  const user = messages.find((message) => message.role === "user");
  if (!system && !user) return undefined;
  const payload = `${system ? (messageText(system) ?? "") : ""}\n${user ? (messageText(user) ?? "") : ""}`;
  return createHash("sha256").update(payload).digest("hex");
}

export function resolveContextSessionId(options: {
  header?: string | null;
  body?: string | null;
  messages: OpenAIMessage[];
  warn?: (message: string) => void;
}): { sessionId: string; error?: string } {
  const header = normalizeSessionId(options.header);
  const body = normalizeSessionId(options.body);
  const explicit = header ?? body;
  if (explicit) {
    if (explicit.length > MAX_SESSION_ID_LENGTH) {
      return {
        sessionId: PROCESS_DEFAULT_SESSION_ID,
        error: `Session id must be at most ${MAX_SESSION_ID_LENGTH} characters.`,
      };
    }
    return { sessionId: explicit };
  }

  const hashed = hashFirstSystemUserPair(options.messages);
  if (hashed) return { sessionId: hashed };

  const message =
    "No x-session-id header or x_session_id body field, and no system/user pair to hash; using the process-default CCR session.";
  if (!warnedProcessDefault) {
    warnedProcessDefault = true;
    options.warn?.(message);
    console.warn(message);
  }
  return { sessionId: PROCESS_DEFAULT_SESSION_ID };
}
