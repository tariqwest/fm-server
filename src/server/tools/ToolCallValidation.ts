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

/** Checks the JSON Schema constraints used by OpenAI tool parameters. */
function schemaProblem(value: unknown, parameters: unknown, path = ""): string | null {
  if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) return null;
  const schema = parameters as {
    type?: unknown;
    enum?: unknown;
    required?: unknown;
    properties?: unknown;
    items?: unknown;
  };
  const location = path ? `'${path}'` : "the value";
  if (typeof schema.type === "string" && !matchesType(value, schema.type)) {
    return `need ${location} to be of type ${schema.type}`;
  }
  if (
    Array.isArray(schema.enum) &&
    !schema.enum.some((candidate) => isJsonEqual(value, candidate))
  ) {
    return `${location} must be one of ${JSON.stringify(schema.enum)}`;
  }

  if (matchesType(value, "object")) {
    const object = value as Record<string, unknown>;
    const required = Array.isArray(schema.required) ? schema.required : [];
    const missing = required.find((key) => typeof key === "string" && !Object.hasOwn(object, key));
    if (missing) return `are missing '${path ? `${path}.` : ""}${missing}'`;
    if (
      schema.properties &&
      typeof schema.properties === "object" &&
      !Array.isArray(schema.properties)
    ) {
      for (const [key, propertySchema] of Object.entries(schema.properties)) {
        if (!Object.hasOwn(object, key)) continue;
        const problem = schemaProblem(object[key], propertySchema, path ? `${path}.${key}` : key);
        if (problem) return problem;
      }
    }
  }

  if (Array.isArray(value) && schema.items !== undefined) {
    for (let index = 0; index < value.length; index += 1) {
      const problem = schemaProblem(value[index], schema.items, `${path}[${index}]`);
      if (problem) return problem;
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
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    default:
      return true;
  }
}

function isJsonEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => isJsonEqual(value, right[index]))
    );
  }
  if (!left || typeof left !== "object" || !right || typeof right !== "object") return false;
  const leftEntries = Object.entries(left);
  const rightObject = right as Record<string, unknown>;
  return (
    leftEntries.length === Object.keys(rightObject).length &&
    leftEntries.every(
      ([key, value]) => Object.hasOwn(rightObject, key) && isJsonEqual(value, rightObject[key]),
    )
  );
}
