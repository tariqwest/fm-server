// ============================================================================
// ToolCallValidation.ts — Validate parsed client tool calls against the
// request's tool schemas, shared by automatic routing and explicit routes.
// ============================================================================

import type { OpenAITool } from "../openai/index.js";
import { type ParsedToolCall, ToolCallHandler } from "./ToolCallHandler.js";

/** Explains why a reply is a broken tool call, or null when it is usable. */
export function invalidToolCallReason(
  rawContent: string,
  calls: ParsedToolCall[] | null,
  tools: OpenAITool[],
): string | null {
  if (!calls || calls.length === 0) {
    const attempted =
      /\{\s*"tool_calls"\s*:/.test(rawContent) && !ToolCallHandler.detectToolCall(rawContent);
    return attempted ? "the tool_calls JSON could not be parsed" : null;
  }
  for (const call of calls) {
    const tool = tools.find((candidate) => candidate.function.name === call.name);
    if (!tool) return `'${call.name}' is not an available function`;
    let args: unknown;
    try {
      args = JSON.parse(call.argumentsString);
    } catch {
      return `the arguments for '${call.name}' are not valid JSON`;
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      return `the arguments for '${call.name}' must be a JSON object`;
    }
    const problem = schemaProblem(args as Record<string, unknown>, tool.function.parameters);
    if (problem) return `the arguments for '${call.name}' ${problem}`;
  }
  return null;
}

/** Corrective prompt used for the one retry after an invalid tool call. */
export function toolCallCorrectionPrompt(prompt: string, reason: string): string {
  return `${prompt}\n\nYour previous reply was not a valid tool call: ${reason}. Reply again, using the exact tool calling format if you call a function.`;
}

/** Checks required keys and top-level primitive types only. */
function schemaProblem(args: Record<string, unknown>, parameters: unknown): string | null {
  if (!parameters || typeof parameters !== "object") return null;
  const schema = parameters as { required?: unknown; properties?: unknown };
  const required = Array.isArray(schema.required) ? schema.required : [];
  const missing = required.find((key) => typeof key === "string" && !(key in args));
  if (missing) return `are missing '${missing}'`;
  const properties = (schema.properties ?? {}) as Record<string, { type?: unknown } | undefined>;
  for (const [key, value] of Object.entries(args)) {
    const expected = properties[key]?.type;
    if (typeof expected === "string" && !matchesType(value, expected)) {
      return `need '${key}' to be of type ${expected}`;
    }
  }
  return null;
}

function matchesType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return typeof value === "number";
    case "integer":
      return Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    default:
      return true;
  }
}
