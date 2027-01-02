// ============================================================================
// virtualized-parity-child.ts — Process-isolated virtualize OpenAI-parity checks.
//
// Bun's `mock.module` is process-wide, so these HTTP assertions run in a child
// process instead of sharing the fm-serve stub with the other unit tests.
// ============================================================================

import { expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InferenceService } from "../../src/server/sdk/InferenceService.js";

const TOOL_CALL_JSON = JSON.stringify({
  tool_calls: [
    {
      id: "call_fixture",
      type: "function",
      function: { name: "read_file", arguments: '{"path":"fixture.txt"}' },
    },
  ],
});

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

const respondCalls: Array<{
  prompt: string;
  instructions?: string;
  stream?: boolean;
  signal?: AbortSignal;
  maxCompletionTokens?: number;
  temperature?: number;
  topP?: number;
  seed?: number;
}> = [];
let holdUntilAbort = false;
let mcpFollowup = false;

mock.module("fm-serve-anywhere", () => ({
  countTokens: async (text: string, options?: { instructions?: string }) => ({
    count: text.length + (options?.instructions?.length ?? 0),
  }),
  respond: (prompt: string, options?: Omit<(typeof respondCalls)[number], "prompt">) => {
    respondCalls.push({ prompt, ...options });
    const finish = async () => {
      if (holdUntilAbort) {
        await new Promise<never>((_, reject) => {
          const fail = () => reject(new Error("Request aborted"));
          if (options?.signal?.aborted) {
            fail();
            return;
          }
          options?.signal?.addEventListener("abort", fail, { once: true });
        });
      }
      const wantsTool =
        (prompt === "Read the replay fixture." ||
          (options?.instructions ?? "").includes("read_file")) &&
        !(mcpFollowup && prompt.includes("The tool returned:"));
      return wantsTool ? TOOL_CALL_JSON : "virtualized answer";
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
  mcpClients?: Array<{
    listTools: () => Promise<Array<typeof READ_FILE_TOOL>>;
    callTool: (name: string, args: string) => Promise<string>;
  }>,
) {
  const contextCacheDir = mkdtempSync(join(tmpdir(), "fm-server-virtualized-parity-"));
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
    contextWindow: 4096,
    contextOutputReserve: 64,
    mcpClients: mcpClients as never,
  });
  return { app, contextCacheDir };
}

test("virtualize stream emits role, content, and [DONE]", async () => {
  const { app, contextCacheDir } = makeApp();
  try {
    const response = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "system",
        stream: true,
        messages: [{ role: "user", content: "hello" }],
        x_context_strategy: "virtualize",
      }),
    });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('"delta":{"role":"assistant"}');
    expect(body).toContain('"delta":{"content":"virtualized answer"}');
    expect(body).toContain("data: [DONE]");
    // Streamed upstream, so a reply cut off by the context window keeps its text.
    expect(respondCalls.at(-1)?.stream).toBe(true);
  } finally {
    closeAppContext(app);
    rmSync(contextCacheDir, { recursive: true, force: true });
  }
});

test("virtualize stream emits tool_calls chunks for client tools", async () => {
  const { app, contextCacheDir } = makeApp();
  try {
    const response = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "system",
        stream: true,
        messages: [{ role: "user", content: "Read the replay fixture." }],
        tools: [READ_FILE_TOOL],
        x_context_strategy: "virtualize",
      }),
    });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('"delta":{"role":"assistant"}');
    expect(body).toContain('"tool_calls"');
    expect(body).toContain('"name":"read_file"');
    expect(body).toContain('"finish_reason":"tool_calls"');
    expect(body).toContain("data: [DONE]");
    expect(body).not.toContain('"delta":{"content":');
  } finally {
    closeAppContext(app);
    rmSync(contextCacheDir, { recursive: true, force: true });
  }
});

test("MCP-injected tools auto-execute on virtualize", async () => {
  mcpFollowup = true;
  const executed: string[] = [];
  const { app, contextCacheDir } = makeApp([
    {
      listTools: async () => [READ_FILE_TOOL],
      callTool: async (name, args) => {
        executed.push(`${name}:${args}`);
        return "fixture text";
      },
    },
  ]);
  try {
    const response = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "system",
        messages: [{ role: "user", content: "Read the replay fixture." }],
        x_context_strategy: "virtualize",
      }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      choices: Array<{ finish_reason: string; message: { content: string } }>;
    };
    expect(executed).toEqual(['read_file:{"path":"fixture.txt"}']);
    expect(body.choices[0]?.finish_reason).toBe("stop");
    expect(body.choices[0]?.message.content).toBe("virtualized answer");
    expect(respondCalls.length).toBeGreaterThanOrEqual(2);
  } finally {
    mcpFollowup = false;
    closeAppContext(app);
    rmSync(contextCacheDir, { recursive: true, force: true });
  }
});

test("AbortSignal cancels an in-flight virtualize call", async () => {
  holdUntilAbort = true;
  const { app, contextCacheDir } = makeApp();
  const controller = new AbortController();
  try {
    const pending = Promise.resolve(
      app.request("/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "system",
          messages: [{ role: "user", content: "hello" }],
          x_context_strategy: "virtualize",
        }),
        signal: controller.signal,
      }),
    );
    const started = Date.now();
    while (respondCalls.length === 0 && Date.now() - started < 1000) {
      await Bun.sleep(10);
    }
    expect(respondCalls.length).toBeGreaterThan(0);
    expect(respondCalls[0]?.signal).toBeDefined();
    controller.abort();
    const outcome = await Promise.race([
      pending.then(
        async (response) => ({
          kind: "response" as const,
          status: response.status,
          body: await response.text(),
        }),
        (err: unknown) => ({ kind: "error" as const, message: String(err) }),
      ),
      Bun.sleep(1000).then(() => ({ kind: "timeout" as const })),
    ]);
    expect(outcome.kind).not.toBe("timeout");
    if (outcome.kind === "response") {
      expect(outcome.status).toBeGreaterThanOrEqual(400);
      expect(outcome.body).toMatch(/abort/i);
    } else if (outcome.kind === "error") {
      expect(outcome.message).toMatch(/abort/i);
    } else {
      throw new Error("request timed out before aborting");
    }
  } finally {
    holdUntilAbort = false;
    closeAppContext(app);
    rmSync(contextCacheDir, { recursive: true, force: true });
  }
});

test("virtualize sends generation options natively, not as instruction text", async () => {
  const { app, contextCacheDir } = makeApp();
  try {
    const response = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "pcc",
        temperature: 0.2,
        max_tokens: 32,
        top_p: 0.9,
        seed: 7,
        messages: [{ role: "user", content: "hello" }],
        x_context_strategy: "virtualize",
      }),
    });
    expect(response.status).toBe(200);
    const call = respondCalls.at(-1);
    expect(call).toMatchObject({
      maxCompletionTokens: 32,
      temperature: 0.2,
      topP: 0.9,
      seed: 7,
    });
    expect(call?.instructions ?? "").not.toContain("Generation controls");
  } finally {
    closeAppContext(app);
    rmSync(contextCacheDir, { recursive: true, force: true });
  }
});
