// ============================================================================
// ContextSuiteApp.test.ts — HTTP-level checks that the virtualize and ccr
// paths send the expected context to fm-serve. `respond` is mocked and its
// arguments are inspected, so these tests stay deterministic and offline.
// ============================================================================

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveContextConfig } from "../../src/server/context/config.js";
import { BoundaryEnclosure } from "../../src/server/context/enclosure.js";
import { ContextStore } from "../../src/server/context/store.js";
import { VirtualizedRunner } from "../../src/server/context/virtualized-runner.js";
import type { InferenceService } from "../../src/server/sdk/InferenceService.js";
import { suiteCase } from "../support/context-suite.js";

interface RespondCall {
  prompt: string;
  model?: string;
  instructions?: string;
}

const calls: RespondCall[] = [];

mock.module("fm-serve-anywhere", () => ({
  countTokens: async (text: string, options?: { instructions?: string }) => ({
    count: Math.ceil((text.length + (options?.instructions?.length ?? 0)) / 4),
  }),
  respond: async (prompt: string, options?: { model?: string; instructions?: string }) => {
    calls.push({ prompt, model: options?.model, instructions: options?.instructions });
    if (prompt === "Read the replay fixture.") {
      return {
        text: JSON.stringify({
          tool_calls: [
            {
              id: "call_fixture",
              type: "function",
              function: { name: "read_file", arguments: '{"path":"fixture.txt"}' },
            },
          ],
        }),
      };
    }
    return { text: "recorded answer" };
  },
  fmServeAvailable: async () => [],
  getQuotaUsage: async () => [],
}));

const { closeAppContext, createApp } = await import("../../src/server/app.js");

const dirs: string[] = [];
const apps: Array<ReturnType<typeof createApp>> = [];

function makeApp() {
  const contextCacheDir = mkdtempSync(join(tmpdir(), "fm-server-suite-app-"));
  dirs.push(contextCacheDir);
  const inference = {
    contextSize: 4096,
    tokenCountForPrompt: async (text: string) => text.length,
    openSession: () => {
      throw new Error("SDK session must not open for fm-serve requests");
    },
  } as unknown as InferenceService;
  const app = createApp({
    inference,
    contextCacheDir,
    contextWindow: 32768,
    contextOutputReserve: 6000,
    contextMaxRecentTurns: 4,
  });
  apps.push(app);
  return app;
}

function chat(app: ReturnType<typeof createApp>, body: Record<string, unknown>) {
  return app.request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  calls.length = 0;
});

afterEach(() => {
  for (const app of apps.splice(0)) closeAppContext(app);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("virtualize forwards suite context to fm-serve", () => {
  test("returns client tool calls and accepts their results on the next turn", async () => {
    const app = makeApp();
    const messages = [{ role: "user", content: "Read the replay fixture." }];
    const request = {
      model: "system",
      x_context_strategy: "virtualize",
      tools: [
        {
          type: "function",
          function: {
            name: "read_file",
            parameters: {
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
            },
          },
        },
      ],
    };
    const first = await chat(app, { ...request, messages });
    expect(first.status).toBe(200);
    const { message, finish_reason } = (await first.json()).choices[0];
    expect(finish_reason).toBe("tool_calls");
    expect(message.content).toBeNull();
    const [call] = message.tool_calls;
    expect(call.function.name).toBe("read_file");
    expect(JSON.parse(call.function.arguments)).toEqual({ path: "fixture.txt" });

    const second = await chat(app, {
      ...request,
      messages: [
        ...messages,
        message,
        { role: "tool", tool_call_id: call.id, content: "fixture text" },
      ],
    });
    expect(second.status).toBe(200);
    expect((await second.json()).choices[0]).toMatchObject({
      finish_reason: "stop",
      message: { content: "recorded answer" },
    });
    expect(`${calls[1]?.instructions}\n${calls[1]?.prompt}`).toContain("fixture text");
  });
  test("recent needle reaches instructions through proactive memory", async () => {
    const testCase = suiteCase("retrieval-tail");
    const app = makeApp();
    const response = await chat(app, {
      model: "system",
      messages: testCase.messages,
      x_context_strategy: "virtualize",
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.choices[0].message.content).toBe("recorded answer");

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.model).toBe("system");
    expect(call?.prompt).toBe(testCase.query);
    expect(call?.instructions).toContain("<proactive_memory>");
    expect(call?.instructions).toContain("WH-4417");
    expect(call?.instructions).toContain("ccr_inspect");
    expect(call?.instructions).toContain("memory_search");
  });

  test("aggregation inspect recovers all four Meridian rows", () => {
    const testCase = suiteCase("aggregation-vendors");
    const contextCacheDir = mkdtempSync(join(tmpdir(), "fm-server-suite-inspect-"));
    dirs.push(contextCacheDir);
    const config = resolveContextConfig({
      contextCacheDir,
      contextWindow: 32768,
      contextOutputReserve: 6000,
      contextMaxRecentTurns: 1,
    });
    const store = new ContextStore(config);
    const runner = new VirtualizedRunner(store, config);
    try {
      const prepared = runner.prepare(testCase.messages);
      const promptText = prepared.messages
        .map((message) => (typeof message.content === "string" ? message.content : ""))
        .join("\n");
      const enclosure = new BoundaryEnclosure(store);
      const ids = new Set<string>([
        ...[...promptText.matchAll(/artifact ([a-f0-9]{64})/g)].map((match) => match[1] ?? ""),
        ...store.search("Meridian shipment", 10).map((hit) => hit.id),
      ]);
      const inspected = [...ids]
        .filter(Boolean)
        .map((id) =>
          enclosure.execute(
            "ccr_inspect",
            JSON.stringify({ id, start: 1, end: 400, query: "Meridian" }),
          ),
        )
        .join("\n");
      const rows = [
        "Shipment 8811 from vendor Meridian arrived on day 2.",
        "Shipment 8824 from vendor Meridian arrived on day 4.",
        "Shipment 8836 from vendor Meridian arrived on day 6.",
        "Shipment 8847 from vendor Meridian arrived on day 8.",
      ];
      for (const row of rows) {
        expect(inspected).toContain(row);
      }
    } finally {
      runner.close();
    }
  });

  test("virtualize rejects an SDK-routed system model", async () => {
    const app = makeApp();
    const testCase = suiteCase("retrieval-tail");
    const sdkApp = createApp({
      inference: {
        contextSize: 4096,
        openSession: () => {
          throw new Error("unreachable");
        },
      } as unknown as InferenceService,
      contextCacheDir: dirs[0] ?? mkdtempSync(join(tmpdir(), "fm-server-suite-app-")),
      contextWindow: 32768,
      useSdkForSystem: true,
    });
    apps.push(sdkApp);
    const response = await chat(sdkApp, {
      model: "system",
      messages: testCase.messages,
      x_context_strategy: "virtualize",
    });
    expect(response.status).toBe(400);
    expect(((await response.json()).error as { message: string }).message).toContain(
      "fm-serve backend",
    );
    expect(app).toBeDefined();
  });
});

describe("compression mode selection at the HTTP boundary", () => {
  const noisyHistory = [
    { role: "user", content: "earlier note: in order to    test please ping the queue" },
    { role: "assistant", content: "noted" },
    { role: "user", content: "summarize the note" },
  ];

  // Compression runs on the non-virtualize path, which is shared by both
  // backends. Drive it through a stub on-device session so the assertion does
  // not depend on how the shared fm-serve module mock resolved in this process.
  function makeSdkApp(captured: { instructions?: string; prompt?: string }[]) {
    const contextCacheDir = mkdtempSync(join(tmpdir(), "fm-server-suite-sdk-app-"));
    dirs.push(contextCacheDir);
    const inference = {
      contextSize: 4096,
      tokenCountForPrompt: async (text: string, instructions?: string) =>
        Math.ceil((text.length + (instructions?.length ?? 0)) / 4),
      tokenCountForResponse: async (text: string) => Math.ceil(text.length / 4),
      openSession: (_backend: string, instructions?: string) => {
        captured.push({ instructions });
        return { release: () => {} };
      },
      respond: async (_session: unknown, prompt: string) => {
        const last = captured.at(-1);
        if (last) last.prompt = prompt;
        return {
          content: "stub answer",
          finishReason: "stop",
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        };
      },
    } as unknown as InferenceService;
    const app = createApp({
      inference,
      contextCacheDir,
      contextWindow: 32768,
      contextOutputReserve: 6000,
      useSdkForSystem: true,
    });
    apps.push(app);
    return app;
  }

  test("ccr leaves messages unrewritten", async () => {
    const captured: { instructions?: string; prompt?: string }[] = [];
    const app = makeSdkApp(captured);
    const response = await chat(app, {
      model: "system",
      messages: noisyHistory,
      x_context_compression: "ccr",
    });

    expect(response.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.instructions).toContain("in order to    test please ping the queue");
  });

  test("filler rewrites the same history", async () => {
    const captured: { instructions?: string; prompt?: string }[] = [];
    const app = makeSdkApp(captured);
    const response = await chat(app, {
      model: "system",
      messages: noisyHistory,
      x_context_compression: "filler",
    });

    expect(response.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.instructions).toContain("to test ping the queue");
    expect(captured[0]?.instructions).not.toContain("in order to    test please");
  });
});
