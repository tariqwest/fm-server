// ============================================================================
// ToolCallHandler.test.ts — Offline checks for prompted tool-call argument
// normalization and schema validation, including the recorded PCC write loop.
// ============================================================================

import { describe, expect, test } from "bun:test";
import type { OpenAITool } from "../../src/server/openai/index.js";
import { ToolCallHandler } from "../../src/server/tools/ToolCallHandler.js";
import { invalidToolCallReason } from "../../src/server/tools/ToolCallValidation.js";

const WRITE_FILE_TOOL: OpenAITool = {
  type: "function",
  function: {
    name: "write_file",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
    },
  },
};

const READ_FILE_TOOL: OpenAITool = {
  type: "function",
  function: {
    name: "read_file",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, line: { type: "integer" } },
      required: ["path"],
    },
  },
};

/** Envelope emitted by the model; `arguments` holds whatever JSON value the model wrote. */
function envelope(name: string, argumentsValue: unknown, id: string): string {
  return JSON.stringify({
    tool_calls: [{ id, type: "function", function: { name, arguments: argumentsValue } }],
  });
}

describe("prompted tool call normalization (recorded PCC write loop)", () => {
  const content = [
    "export function handle(value: unknown) {",
    "  const normalized = normalize(value);",
    "  const guard = value != null;",
    "  if (!guard) return null;",
    "  return normalized;",
    "}",
    "",
    "function normalize(value: unknown) {",
    '  return String(value ?? "");',
    "}",
  ].join("\n");
  const writeArgs = { path: "src/core/parser.ts", content };
  const argsJSON = JSON.stringify(writeArgs);

  test("unwraps the JSON-encoded arguments string in all six repeated writes", () => {
    // The model encoded the arguments string one layer too deep inside the envelope.
    const encodedArguments = JSON.stringify(argsJSON);
    const ids = [
      "call_write_1",
      "call_write_2",
      "call_write_3",
      "call_write_4",
      "call_write_5",
      "call_write_6",
    ];
    const replies = ids.map((id) => envelope("write_file", encodedArguments, id));
    for (const reply of replies) {
      const calls = ToolCallHandler.detectToolCall(reply);
      expect(calls).toHaveLength(1);
      const call = calls?.[0];
      expect(call).toBeDefined();
      if (!call) return;
      expect(call.name).toBe("write_file");
      const parsed = JSON.parse(call.argumentsString);
      expect(parsed).toEqual(writeArgs);
      expect(parsed).not.toEqual({ value: encodedArguments });
      expect(invalidToolCallReason(reply, calls, [WRITE_FILE_TOOL])).toBeNull();
    }
  });

  test("keeps the normal single JSON-encoded string arguments valid", () => {
    const reply = envelope("write_file", argsJSON, "call_normal");
    const calls = ToolCallHandler.detectToolCall(reply);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls?.[0]?.argumentsString ?? "null")).toEqual(writeArgs);
    expect(invalidToolCallReason(reply, calls, [WRITE_FILE_TOOL])).toBeNull();
  });

  test("unwraps multiple encoding layers with a bounded loop", () => {
    const tripleEncoded = JSON.stringify(JSON.stringify(JSON.stringify(writeArgs)));
    expect(JSON.parse(ToolCallHandler.ensureJSONArguments(tripleEncoded))).toEqual(writeArgs);
  });

  test("recoverToolCalls also returns normalized arguments", () => {
    const encodedArguments = JSON.stringify(argsJSON);
    const complete = envelope("write_file", encodedArguments, "call_recover");
    const broken = complete.slice(0, -2); // drop closing `]}`
    const calls = ToolCallHandler.recoverToolCalls(broken, ["write_file"]);
    expect(calls).toHaveLength(1);
    expect(calls?.[0]?.name).toBe("write_file");
    expect(JSON.parse(calls?.[0]?.argumentsString ?? "null")).toEqual(writeArgs);
  });

  test("preserves existing behavior for objects, arrays, and plain strings", () => {
    expect(ToolCallHandler.ensureJSONArguments("")).toBe("{}");
    expect(ToolCallHandler.ensureJSONArguments('{"path":"a.ts"}')).toBe('{"path":"a.ts"}');
    expect(ToolCallHandler.ensureJSONArguments("[1,2]")).toBe("[1,2]");
    expect(ToolCallHandler.ensureJSONArguments("just a plain string")).toBe(
      '{"value":"just a plain string"}',
    );
    expect(ToolCallHandler.ensureJSONArguments('"not an object"')).toBe(
      '{"value":"\\"not an object\\""}',
    );
  });

  test("malformed and non-object JSON remain rejected", () => {
    const malformed = envelope("write_file", "{not json", "call_malformed");
    const malformedCalls = ToolCallHandler.detectToolCall(malformed);
    expect(invalidToolCallReason(malformed, malformedCalls, [WRITE_FILE_TOOL])).toContain(
      "not valid JSON",
    );

    const nonObject = envelope("write_file", "[1,2]", "call_array");
    const nonObjectCalls = ToolCallHandler.detectToolCall(nonObject);
    expect(invalidToolCallReason(nonObject, nonObjectCalls, [WRITE_FILE_TOOL])).toContain(
      "must be a JSON object",
    );

    const malformedEncoded = envelope(
      "write_file",
      JSON.stringify("{not json"),
      "call_malformed_encoded",
    );
    const malformedEncodedCalls = ToolCallHandler.detectToolCall(malformedEncoded);
    expect(
      invalidToolCallReason(malformedEncoded, malformedEncodedCalls, [WRITE_FILE_TOOL]),
    ).toContain("missing 'path'");
  });

  test("rejects enum and nested object or array item violations", () => {
    const structuredTool: OpenAITool = {
      type: "function",
      function: {
        name: "structured",
        parameters: {
          type: "object",
          properties: {
            mode: { type: "string", enum: ["read", "write"] },
            selection: { type: "object", enum: [{ a: 1, b: 2 }] },
            sequence: { type: "array", enum: [[1, 2]] },
            options: {
              type: "object",
              required: ["enabled"],
              properties: { enabled: { type: "boolean" } },
            },
            paths: { type: "array", items: { type: "string" } },
          },
          required: ["mode", "options", "paths"],
        },
      },
    };
    const valid = [
      {
        id: "valid",
        name: "structured",
        argumentsString: JSON.stringify({
          mode: "read",
          selection: { b: 2, a: 1 },
          sequence: [1, 2],
          options: { enabled: true },
          paths: ["a.ts"],
        }),
      },
    ];
    expect(invalidToolCallReason("", valid, [structuredTool])).toBeNull();

    const invalidCases = [
      {
        mode: "delete",
        selection: { a: 1, b: 2 },
        sequence: [1, 2],
        options: { enabled: true },
        paths: ["a.ts"],
      },
      { mode: "read", selection: { a: 1, b: 2 }, sequence: [1, 2], options: {}, paths: ["a.ts"] },
      {
        mode: "read",
        selection: { a: 1, b: 2 },
        sequence: [1, 2],
        options: { enabled: "yes" },
        paths: ["a.ts"],
      },
      {
        mode: "read",
        selection: { a: 1, b: 2 },
        sequence: [1, 2],
        options: { enabled: true },
        paths: [1],
      },
      {
        mode: "read",
        selection: { a: 1, b: 2 },
        sequence: [2, 1],
        options: { enabled: true },
        paths: ["a.ts"],
      },
      {
        mode: "read",
        selection: { a: 1, b: 3 },
        sequence: [1, 2],
        options: { enabled: true },
        paths: ["a.ts"],
      },
    ];
    for (const args of invalidCases) {
      const calls = [{ id: "invalid", name: "structured", argumentsString: JSON.stringify(args) }];
      expect(invalidToolCallReason("", calls, [structuredTool])).not.toBeNull();
    }
  });

  test("reports top-level errors and unavailable tool names", () => {
    const reply = envelope("write_file", JSON.stringify(argsJSON), "call_schema");
    const calls = ToolCallHandler.detectToolCall(reply);
    expect(calls).not.toBeNull();
    expect(invalidToolCallReason(reply, calls, [WRITE_FILE_TOOL])).toBeNull();

    const missing = [{ id: "1", name: "write_file", argumentsString: '{"path":"a.ts"}' }];
    expect(invalidToolCallReason("", missing, [WRITE_FILE_TOOL])).toContain("missing 'content'");

    const wrongType = [
      { id: "1", name: "write_file", argumentsString: '{"path":1,"content":"x"}' },
    ];
    expect(invalidToolCallReason("", wrongType, [WRITE_FILE_TOOL])).toContain(
      "need 'path' to be of type string",
    );

    const unknown = [{ id: "1", name: "open", argumentsString: "{}" }];
    expect(invalidToolCallReason("", unknown, [WRITE_FILE_TOOL, READ_FILE_TOOL])).toContain(
      "not an available function",
    );
  });
});
