// ============================================================================
// hidden-hops-child.ts — Process-isolated HTTP checks for virtualize hops.
//
// Bun's `mock.module` is process-wide, so these assertions run in a child
// process with a scripted fm-serve stub that can emit internal tool calls.
// ============================================================================

import { expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InferenceService } from "../../src/server/sdk/InferenceService.js";

type Script =
  | "inspect-then-answer"
  | "always-inspect"
  | "always-new"
  | "mixed-tools"
  | "plain"
  | "long";

type CompletionBody = {
  choices: Array<{
    finish_reason: string;
    message: {
      content: string | null;
      tool_calls?: Array<{ function: { name: string; arguments: string } }>;
    };
  }>;
};
type ErrorBody = { error: { type: string; message: string } };

let script: Script = "plain";
const respondCalls: Array<{
  prompt: string;
  instructions?: string;
  responseFormat?: unknown;
  hasResponseFormat: boolean;
}> = [];

function inspectCall(id: string): string {
  return JSON.stringify({
    tool_calls: [
      {
        id: "call_inspect",
        type: "function",
        function: {
          name: "ccr_inspect",
          arguments: JSON.stringify({ id, start: 1, end: 400 }),
        },
      },
    ],
  });
}

function mixedCall(id: string): string {
  return JSON.stringify({
    tool_calls: [
      {
        id: "call_inspect",
        type: "function",
        function: {
          name: "ccr_inspect",
          arguments: JSON.stringify({ id, start: 1, end: 40 }),
        },
      },
      {
        id: "call_read",
        type: "function",
        function: { name: "read_file", arguments: '{"path":"fixture.txt"}' },
      },
    ],
  });
}

function artifactId(text: string): string | undefined {
  const perTurn = text.split("Per-turn artifacts:")[1];
  const source = perTurn ?? text;
  return (
    source.match(/artifact ([a-f0-9]{64})/)?.[1] ??
    text.match(/artifact ([a-f0-9]{64})/)?.[1] ??
    text.match(/\[([a-f0-9]{64})\]/)?.[1] ??
    undefined
  );
}

mock.module("fm-serve-anywhere", () => ({
  countTokens: async (text: string, options?: { instructions?: string }) => ({
    count: Math.ceil((text.length + (options?.instructions?.length ?? 0)) / 4),
  }),
  respond: (
    prompt: string,
    options?: { instructions?: string; stream?: boolean; responseFormat?: unknown },
  ) => {
    respondCalls.push({
      prompt,
      instructions: options?.instructions,
      responseFormat: options?.responseFormat,
      hasResponseFormat: Boolean(options && "responseFormat" in options),
    });
    const payload = `${options?.instructions ?? ""}\n${prompt}`;
    const id = artifactId(payload) ?? "0".repeat(64);
    const finish = async () => {
      if (script === "always-inspect") return inspectCall(id);
      if (script === "always-new") return inspectCall(String(respondCalls.length).repeat(64));
      if (script === "mixed-tools") return mixedCall(id);
      if (script === "long") return "x".repeat(4 * 600);
      if (script === "inspect-then-answer") {
        if (prompt.includes("Internal retrieval results:")) return "hop recovered answer";
        return inspectCall(id);
      }
      return "plain virtualized answer";
    };
    if (options?.stream) {
      return (async function* () {
        yield { text: await finish() };
      })();
    }
    return finish().then((text) => ({ text }));
  },
  getQuotaUsage: async () => [],
  fmServeAvailable: async () => [],
}));

const { closeAppContext, createApp } = await import("../../src/server/app.js");

function makeApp(
  maxInternalHops = 4,
  window: { contextWindow?: number; contextOutputReserve?: number } = {},
) {
  const contextCacheDir = mkdtempSync(join(tmpdir(), "fm-server-hidden-hops-"));
  const inference = {
    contextSize: 4096,
    tokenCountForPrompt: async (text: string) => text.length,
    openSession: () => {
      throw new Error("SDK session must not open for virtualize requests");
    },
  } as unknown as InferenceService;
  const app = createApp({
    inference,
    contextCacheDir,
    contextWindow: window.contextWindow ?? 32768,
    contextOutputReserve: window.contextOutputReserve ?? 512,
    contextMaxRecentTurns: 1,
    contextMaxInternalHops: maxInternalHops,
  });
  return { app, contextCacheDir };
}

function countedTokens(call: { prompt: string; instructions?: string }): number {
  return Math.ceil((call.prompt.length + (call.instructions?.length ?? 0)) / 4);
}

const HISTORY = [
  // Too long to repeat in full once evicted, so retrieval stays on offer.
  {
    role: "user",
    content: `Store the warehouse code WH-4417 for later. ${"It is on the blue folder. ".repeat(200)}`,
  },
  { role: "assistant", content: "Recorded the warehouse code." },
  { role: "user", content: "Unrelated filler about pallets and manifests. ".repeat(20) },
  { role: "assistant", content: "Acknowledged filler." },
  { role: "user", content: "What warehouse code did I give you?" },
];

const HELLO = [{ role: "user", content: "hello" }];

const READ_FILE_TOOL = {
  type: "function" as const,
  function: {
    name: "read_file",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
};

const RESPONSE_FORMAT = {
  type: "json_schema",
  json_schema: {
    name: "answer",
    schema: { type: "object", properties: { answer: { type: "string" } } },
  },
};

test("inspect hop returns one HTTP answer and never leaks internal tools", async () => {
  script = "inspect-then-answer";
  respondCalls.length = 0;
  const { app, contextCacheDir } = makeApp();
  try {
    const response = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "system",
        messages: HISTORY,
        x_context_strategy: "virtualize",
      }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as CompletionBody;
    const wire = JSON.stringify(body);
    expect(body.choices[0]?.message.content).toBe("hop recovered answer");
    expect(wire).not.toContain("ccr_inspect");
    expect(wire).not.toContain("memory_search");
    expect(respondCalls.length).toBe(2);
    expect(`${respondCalls[0]?.instructions}\n${respondCalls[0]?.prompt}`).toContain("ccr_inspect");
    expect(respondCalls[1]?.prompt).toContain("Internal retrieval results:");
  } finally {
    closeAppContext(app);
    rmSync(contextCacheDir, { recursive: true, force: true });
  }
});

test("hidden virtualize hops omit the client's response_format", async () => {
  script = "inspect-then-answer";
  respondCalls.length = 0;
  const { app, contextCacheDir } = makeApp();
  try {
    const response = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "pcc",
        messages: HISTORY,
        response_format: RESPONSE_FORMAT,
        x_context_strategy: "virtualize",
      }),
    });
    expect(response.status).toBe(200);
    expect(respondCalls).toHaveLength(2);
    expect(respondCalls[0]?.responseFormat).toEqual(RESPONSE_FORMAT);
    expect(respondCalls[1]?.responseFormat).toBeUndefined();
    expect(respondCalls[1]?.hasResponseFormat).toBe(false);
  } finally {
    closeAppContext(app);
    rmSync(contextCacheDir, { recursive: true, force: true });
  }
});

test("the final virtualize call keeps response_format after a repeated retrieval", async () => {
  script = "always-inspect";
  respondCalls.length = 0;
  const { app, contextCacheDir } = makeApp();
  try {
    const response = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "pcc",
        messages: HISTORY,
        response_format: RESPONSE_FORMAT,
        x_context_strategy: "virtualize",
      }),
    });
    expect(response.status).toBe(500);
    expect(respondCalls).toHaveLength(3);
    expect(respondCalls[0]?.responseFormat).toEqual(RESPONSE_FORMAT);
    expect(respondCalls[1]?.responseFormat).toBeUndefined();
    expect(respondCalls[1]?.hasResponseFormat).toBe(false);
    expect(respondCalls[2]?.responseFormat).toEqual(RESPONSE_FORMAT);
  } finally {
    closeAppContext(app);
    rmSync(contextCacheDir, { recursive: true, force: true });
  }
});

test("streaming hops emit keepalive comments and hide internal tools", async () => {
  script = "inspect-then-answer";
  respondCalls.length = 0;
  const { app, contextCacheDir } = makeApp();
  try {
    const response = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "pcc",
        stream: true,
        messages: HISTORY,
        x_context_strategy: "virtualize",
      }),
    });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain(": hop=1");
    expect(body).toContain("hop recovered answer");
    expect(body).toContain("data: [DONE]");
    expect(body).not.toContain("ccr_inspect");
    expect(body).not.toContain("memory_search");
    expect(respondCalls.length).toBe(2);
  } finally {
    closeAppContext(app);
    rmSync(contextCacheDir, { recursive: true, force: true });
  }
});

test("mixed internal and client tools return only the client call", async () => {
  script = "mixed-tools";
  respondCalls.length = 0;
  const { app, contextCacheDir } = makeApp();
  try {
    const response = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "system",
        messages: HISTORY,
        tools: [READ_FILE_TOOL],
        x_context_strategy: "virtualize",
      }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as CompletionBody;
    const wire = JSON.stringify(body);
    expect(body.choices[0]?.finish_reason).toBe("tool_calls");
    expect(body.choices[0]?.message.tool_calls).toHaveLength(1);
    expect(body.choices[0]?.message.tool_calls?.[0]?.function.name).toBe("read_file");
    expect(wire).not.toContain("ccr_inspect");
    expect(wire).not.toContain("memory_search");
    expect(respondCalls.length).toBe(1);
  } finally {
    closeAppContext(app);
    rmSync(contextCacheDir, { recursive: true, force: true });
  }
});

test("hop follow-ups fit a 4k window and explain truncated inspects", async () => {
  script = "inspect-then-answer";
  respondCalls.length = 0;
  const { app, contextCacheDir } = makeApp(4, { contextWindow: 4096, contextOutputReserve: 1100 });
  const bulky = [
    { role: "user", content: `Spill this log. ${"payload line with detail. ".repeat(800)}` },
    { role: "assistant", content: "Stored the log." },
    { role: "user", content: "Unrelated filler about pallets and manifests. ".repeat(20) },
    { role: "assistant", content: "Acknowledged filler." },
    { role: "user", content: "What did the spilled log contain?" },
  ];
  try {
    const response = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "system",
        messages: bulky,
        x_context_strategy: "virtualize",
        x_context_output_reserve: 1100,
      }),
    });
    expect(response.status).toBe(200);
    expect(respondCalls.length).toBe(2);
    const followup = respondCalls[1];
    expect(followup).toBeDefined();
    if (!followup) return;
    expect(countedTokens(followup)).toBeLessThanOrEqual(4096 - 1100);
    expect(followup.prompt).toMatch(/truncat/i);
    expect(followup.prompt).toMatch(/ccr_inspect/);
    expect(JSON.stringify(await response.json())).not.toContain("ccr_inspect");
  } finally {
    closeAppContext(app);
    rmSync(contextCacheDir, { recursive: true, force: true });
  }
});

test("hop follow-ups fit a 32k window minus reserve", async () => {
  script = "inspect-then-answer";
  respondCalls.length = 0;
  const { app, contextCacheDir } = makeApp(4, { contextWindow: 32768, contextOutputReserve: 6000 });
  const bulky = [
    { role: "user", content: `Spill this table. ${"row value detail ".repeat(6000)}` },
    { role: "assistant", content: "Stored the table." },
    { role: "user", content: "Unrelated filler about pallets and manifests. ".repeat(40) },
    { role: "assistant", content: "Acknowledged filler." },
    { role: "user", content: "Summarize the spilled table." },
  ];
  try {
    const response = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "pcc",
        messages: bulky,
        x_context_strategy: "virtualize",
        x_context_output_reserve: 6000,
      }),
    });
    expect(response.status).toBe(200);
    expect(respondCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of respondCalls) {
      expect(countedTokens(call)).toBeLessThanOrEqual(32768 - 6000);
    }
  } finally {
    closeAppContext(app);
    rmSync(contextCacheDir, { recursive: true, force: true });
  }
});

test("hop cap returns a structured 500 instead of looping", async () => {
  script = "always-new";
  respondCalls.length = 0;
  const { app, contextCacheDir } = makeApp(2);
  try {
    const response = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "system",
        messages: HISTORY,
        x_context_strategy: "virtualize",
      }),
    });
    expect(response.status).toBe(500);
    const body = (await response.json()) as ErrorBody;
    expect(body.error.type).toBe("server_error");
    expect(body.error.message).toContain("hop limit");
    expect(JSON.stringify(body)).not.toContain("ccr_inspect");
    expect(respondCalls.length).toBe(3);
  } finally {
    closeAppContext(app);
    rmSync(contextCacheDir, { recursive: true, force: true });
  }
});

for (const stream of [false, true]) {
  test(`a repeated retrieval gets one final request without the tools, stream=${stream}`, async () => {
    script = "always-inspect";
    respondCalls.length = 0;
    const { app, contextCacheDir } = makeApp();
    try {
      const response = await app.request("/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "system",
          messages: HISTORY,
          tools: [READ_FILE_TOOL],
          stream,
          x_context_strategy: "virtualize",
        }),
      });
      const wire = await response.text();
      expect(response.status).toBe(stream ? 200 : 500);
      expect(wire).toContain("kept repeating an internal retrieval");
      expect(wire).not.toContain("ccr_inspect");

      expect(respondCalls).toHaveLength(3);
      const [first, , last] = respondCalls;
      expect(first?.instructions).toContain('"name": "ccr_inspect"');
      expect(last?.instructions).not.toMatch(/ccr_inspect|memory_search/);
      expect(last?.instructions).toContain('"name": "read_file"');
      expect(last?.prompt).toContain("[Repeated call. Its result");
      expect(last?.prompt).toContain("Answer the user's question now");
    } finally {
      closeAppContext(app);
      rmSync(contextCacheDir, { recursive: true, force: true });
    }
  });
}

test("the output reserve is passed as maxTokens when the request sets none", async () => {
  script = "long";
  respondCalls.length = 0;
  const { app, contextCacheDir } = makeApp(4, { contextOutputReserve: 512 });
  try {
    const body = (await (
      await app.request("/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "system",
          messages: HELLO,
          x_context_strategy: "virtualize",
        }),
      })
    ).json()) as CompletionBody;
    expect(body.choices[0]?.finish_reason).toBe("length");

    // A client max_tokens can be larger than the reserve, so 600 tokens stop.
    const capped = (await (
      await app.request("/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "system",
          messages: HELLO,
          max_tokens: 700,
          x_context_strategy: "virtualize",
        }),
      })
    ).json()) as CompletionBody;
    expect(capped.choices[0]?.finish_reason).toBe("stop");
  } finally {
    closeAppContext(app);
    rmSync(contextCacheDir, { recursive: true, force: true });
  }
});
