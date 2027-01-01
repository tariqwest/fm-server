// ============================================================================
// response-format.ts — Normalize OpenAI `response_format` for fm-serve-anywhere's
// native structured-output forwarding.
//
// fm-serve-anywhere only accepts `json_object` / wrapped `json_schema` formats, and its
// sanitizer treats a `json_schema` without an object `schema` as a bare schema.
// Normalizing here makes sure:
// - `text` is omitted instead of looking like JSON output;
// - `json_object` is forwarded as-is;
// - `json_schema.json_schema.schema` is always a plain object, with fm-serve-anywhere's
//   sanitizer left to strip unsupported keywords ($schema, additionalProperties,
//   cyclic $defs, and normalizing required).
// ============================================================================

import type { ResponseFormat } from "../openai/index.js";

export interface FmServeJsonSchema {
  name?: string;
  description?: string;
  schema: Record<string, unknown>;
  strict?: boolean;
}

export type FmServeResponseFormat =
  | { type: "json_object" }
  | { type: "json_schema"; json_schema: FmServeJsonSchema };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeResponseFormat(
  format: ResponseFormat | undefined,
): FmServeResponseFormat | undefined {
  if (!format || format.type === "text") return undefined;
  if (format.type === "json_object") return { type: "json_object" };

  const specification = format.json_schema;
  return {
    type: "json_schema",
    json_schema: {
      ...(specification.name !== undefined ? { name: specification.name } : {}),
      ...(specification.description !== undefined
        ? { description: specification.description }
        : {}),
      schema: isPlainObject(specification.schema) ? specification.schema : {},
      ...(specification.strict !== undefined ? { strict: specification.strict } : {}),
    },
  };
}
