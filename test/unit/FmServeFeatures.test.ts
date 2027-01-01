// ============================================================================
// FmServeFeatures.test.ts — HTTP/unit coverage for the fm-serve-anywhere PR #6 features:
// reasoning_effort, single-image input, native response_format forwarding, and
// `/v1/models` advertisements. fm-serve is stubbed so no live model is called.
// ============================================================================

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppConfig } from "../../src/server/app.js";
import { normalizeResponseFormat } from "../../src/server/fm-serve/response-format.js";
import type { InferenceService } from "../../src/server/sdk/InferenceService.js";

type Model = "system" | "pcc";

interface CapturedCall {
  prompt: string;
  model: Model;
  instructions?: string;
  stream?: boolean;
  maxCompletionTokens?: number;
  temperature?: number;
  topP?: number;
  seed?: number;
  reasoningEffort?: string;
  responseFormat?: unknown;
  image?: string;
}

const calls: CapturedCall[] = [];
const sdkCalls: Array<{ instructions?: string; prompt?: string; params?: unknown }> = [];
const sdkSessionInstructions: Array<string | undefined> = [];
let reply: (model: Model, prompt: string, options: CapturedCall) => string = () => "ok";
let failSystem = false;

const { defaultFmServeSocket } = await import("fm-serve-anywhere");
mock.module("fm-serve-anywhere", () => ({
  defaultFmServeSocket,
  countTokens: async (text: string, options?: { instructions?: string }) => ({
    count: Math.max(1, Math.ceil((text.length + (options?.instructions?.length ?? 0)) / 4)),
  }),
  respond: (prompt: string, options: Record<string, unknown> = {}) => {
    const model = (options.model as Model | undefined) ?? "pcc";
    const { signal: _signal, ...captured } = options;
    const entry = { prompt, ...captured, model } as CapturedCall;
    calls.push(entry);
    if (model === "system" && failSystem) throw new Error("context window exceeded");
    const text = reply(model, prompt, entry);
    const usage = {
      promptTokens: 3,
      completionTokens: 2,
      totalTokens: 5,
    };
    if (options.stream) {
      return (async function* () {
        yield { text, usage, finishReason: "stop" };
      })();
    }
    return Promise.resolve({ text, usage, finishReason: "stop" });
  },
  fmServeHealth: async () => ({
    models: [
      { name: "system", available: true },
      { name: "pcc", available: true },
    ],
  }),
  fmServeAvailable: async () => [],
  getAvailableModels: async () => [],
  getQuotaUsage: async () => [],
}));

const { closeAppContext, createApp } = await import("../../src/server/app.js");

const cacheDirs: string[] = [];
const apps: Array<ReturnType<typeof createApp>> = [];

function makeApp(config: Partial<AppConfig> = {}) {
  const contextCacheDir = mkdtempSync(join(tmpdir(), "fm-server-features-"));
  cacheDirs.push(contextCacheDir);
  const inference = {
    contextSize: 4096,
    tokenCountForPrompt: async (text: string, instructions?: string) =>
      Math.max(1, Math.ceil((text.length + (instructions?.length ?? 0)) / 4)),
    tokenCountForResponse: async (text: string) => Math.max(1, Math.ceil(text.length / 4)),
    openSession: (_backend: string, instructions?: string) => {
      sdkSessionInstructions.push(instructions);
      return { release() {} };
    },
    respond: async (
      _session: unknown,
      prompt: string,
      params?: { temperature?: number; maxTokens?: number; seed?: number },
    ) => {
      const entry: { instructions?: string; prompt?: string; params?: unknown } = {
        instructions: sdkSessionInstructions.at(-1),
        prompt,
        params,
      };
      sdkCalls.push(entry);
      return {
        content: "sdk reply",
        finishReason: "stop",
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      };
    },
    stream: async function* () {},
    countUsage: async () => ({ promptTokens: 1, completionTokens: 1, totalTokens: 2 }),
  } as unknown as InferenceService;
  const app = createApp({
    inference,
    contextCacheDir,
    contextWindow: 32768,
    contextOutputReserve: 100,
    ...config,
  });
  apps.push(app);
  return app;
}

function post(app: ReturnType<typeof createApp>, body: Record<string, unknown>) {
  return app.request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const imagePart = (url: string) => ({ type: "image_url", image_url: { url } });

beforeEach(() => {
  calls.length = 0;
  sdkCalls.length = 0;
  sdkSessionInstructions.length = 0;
  reply = () => "ok";
  failSystem = false;
});

afterEach(() => {
  for (const app of apps.splice(0)) closeAppContext(app);
  for (const dir of cacheDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("reasoning_effort", () => {
  test.each(["low", "medium", "high"] as const)(
    "forwards %s to fm-serve for pcc",
    async (effort) => {
      const app = makeApp();
      const response = await post(app, {
        model: "pcc",
        reasoning_effort: effort,
        messages: [{ role: "user", content: "hello" }],
      });
      expect(response.status).toBe(200);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.reasoningEffort).toBe(effort);
    },
  );

  test("omits reasoning effort for system on both fm-serve and on-device routes", async () => {
    const fmServeApp = makeApp();
    const fmServeResponse = await post(fmServeApp, {
      model: "system",
      reasoning_effort: "high",
      messages: [{ role: "user", content: "hello" }],
    });
    expect(fmServeResponse.status).toBe(200);
    expect(calls[0]?.reasoningEffort).toBeUndefined();
    expect("reasoningEffort" in (calls[0] ?? {})).toBe(false);

    calls.length = 0;
    const sdkApp = makeApp({ useSdkForSystem: true });
    const sdkResponse = await post(sdkApp, {
      model: "system",
      reasoning_effort: "high",
      messages: [{ role: "user", content: "hello" }],
    });
    expect(sdkResponse.status).toBe(200);
    expect(calls).toHaveLength(0);
    expect(sdkCalls).toHaveLength(1);
    const params = sdkCalls[0]?.params as Record<string, unknown>;
    expect(params.reasoningEffort).toBeUndefined();
    expect(params.responseFormat).toBeUndefined();
    expect(params.image).toBeUndefined();
  });

  test("rejects invalid reasoning effort values before inference", async () => {
    const app = makeApp();
    for (const invalid of ["extreme", "HIGH", 2]) {
      const response = await post(app, {
        model: "pcc",
        reasoning_effort: invalid,
        messages: [{ role: "user", content: "hello" }],
      });
      expect(response.status).toBe(400);
      expect((await response.json()).error.type).toBe("invalid_request_error");
    }
    expect(calls).toHaveLength(0);
  });

  test("auto forwards reasoning effort only to pcc when it escalates", async () => {
    failSystem = true;
    const app = makeApp({
      pccStatus: async () => ({ available: true, limitReached: false }),
    });
    reply = (model) => `${model} answer`;
    const response = await post(app, {
      model: "auto",
      reasoning_effort: "medium",
      messages: [{ role: "user", content: "hello" }],
    });
    expect(response.status).toBe(200);
    expect((await response.json()).model).toBe("pcc");
    expect(calls.map((call) => call.model)).toEqual(["system", "pcc"]);
    expect(calls[0]?.reasoningEffort).toBeUndefined();
    expect(calls[1]?.reasoningEffort).toBe("medium");
  });
});

describe("image input", () => {
  test("maps one image_url URL to fm-serve-anywhere's opaque image for fm-serve routes", async () => {
    const app = makeApp();
    const url = "data:image/png;base64,AA==";
    const response = await post(app, {
      model: "pcc",
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "Describe this image: " }, imagePart(url)],
        },
      ],
    });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.image).toBe(url);
    expect(calls[0]?.prompt).toBe("Describe this image: ");
  });

  test("forwards image for streaming system on fm-serve and non-image requests omit it", async () => {
    const app = makeApp();
    const url = "https://example.com/photo.png";
    const response = await post(app, {
      model: "system",
      stream: true,
      messages: [{ role: "user", content: [{ type: "text", text: "Look" }, imagePart(url)] }],
    });
    expect(response.status).toBe(200);
    await response.text();
    expect(calls[0]?.image).toBe(url);
    expect(calls[0]?.stream).toBe(true);

    calls.length = 0;
    const textOnly = await post(app, {
      model: "system",
      messages: [{ role: "user", content: "plain text" }],
    });
    expect(textOnly.status).toBe(200);
    expect(calls[0]?.image).toBeUndefined();
    expect("image" in (calls[0] ?? {})).toBe(false);
  });

  test("rejects image content on the on-device SDK route", async () => {
    const app = makeApp({ useSdkForSystem: true });
    const response = await post(app, {
      model: "system",
      messages: [{ role: "user", content: [{ type: "text", text: "Look" }, imagePart("x")] }],
    });
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.message).toContain("on-device SDK route");
    expect(calls).toHaveLength(0);
    expect(sdkSessionInstructions).toHaveLength(0);
  });

  test("auto still allows image input when useSdkForSystem is enabled", async () => {
    const app = makeApp({ useSdkForSystem: true });
    const response = await post(app, {
      model: "auto",
      messages: [{ role: "user", content: [{ type: "text", text: "Look" }, imagePart("x")] }],
    });
    expect(response.status).toBe(200);
    expect(calls[0]?.image).toBe("x");
  });

  test("rejects multiple images, empty URLs, and images outside user messages", async () => {
    const app = makeApp();
    const cases: Array<{ body: Record<string, unknown>; text: string }> = [
      {
        body: {
          model: "pcc",
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: "two" }, imagePart("a"), imagePart("b")],
            },
          ],
        },
        text: "Only one image",
      },
      {
        body: {
          model: "pcc",
          messages: [
            { role: "user", content: [{ type: "text", text: "one" }, imagePart("a")] },
            { role: "assistant", content: "ok" },
            { role: "user", content: [{ type: "text", text: "again" }, imagePart("b")] },
          ],
        },
        text: "Only one image",
      },
      {
        body: {
          model: "pcc",
          messages: [{ role: "user", content: [{ type: "text", text: "empty" }, imagePart("  ")] }],
        },
        text: "non-empty",
      },
      {
        body: {
          model: "pcc",
          messages: [
            { role: "user", content: "hi" },
            { role: "assistant", content: [{ type: "text", text: "x" }, imagePart("a")] },
            { role: "user", content: [{ type: "text", text: "again" }] },
          ],
        },
        text: "user",
      },
    ];
    for (const entry of cases) {
      const response = await post(app, entry.body);
      expect(response.status).toBe(400);
      expect((await response.json()).error.message).toContain(entry.text);
    }
    expect(calls).toHaveLength(0);
  });
});

describe("native response_format forwarding", () => {
  test("forwards json_schema and json_object for pcc and virtualize without prompt duplication", async () => {
    const app = makeApp();
    const schema = {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
    };
    const responseFormat = {
      type: "json_schema",
      json_schema: { name: "answer", description: "an answer", schema },
    };
    const response = await post(app, {
      model: "pcc",
      reasoning_effort: "low",
      response_format: responseFormat,
      x_context_strategy: "virtualize",
      messages: [{ role: "user", content: "hello" }],
    });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.responseFormat).toEqual(responseFormat);
    expect(calls[0]?.reasoningEffort).toBe("low");
    expect(calls[0]?.instructions ?? "").not.toContain("## Response format");
    expect(calls[0]?.instructions ?? "").not.toContain("Respond with JSON matching");

    calls.length = 0;
    const objectResponse = await post(app, {
      model: "pcc",
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: "hello" }],
    });
    expect(objectResponse.status).toBe(200);
    expect(calls[0]?.responseFormat).toEqual({ type: "json_object" });
  });

  test("omits response_format text and normalizes a missing or non-object schema", async () => {
    const app = makeApp();
    const textResponse = await post(app, {
      model: "pcc",
      response_format: { type: "text" },
      messages: [{ role: "user", content: "hello" }],
    });
    expect(textResponse.status).toBe(200);
    expect(calls[0]?.responseFormat).toBeUndefined();
    expect("responseFormat" in (calls[0] ?? {})).toBe(false);

    calls.length = 0;
    const missingSchema = await post(app, {
      model: "pcc",
      response_format: { type: "json_schema", json_schema: { name: "empty" } },
      messages: [{ role: "user", content: "hello" }],
    });
    expect(missingSchema.status).toBe(200);
    expect(calls[0]?.responseFormat).toEqual({
      type: "json_schema",
      json_schema: { name: "empty", schema: {} },
    });

    calls.length = 0;
    const nonObjectSchema = await post(app, {
      model: "pcc",
      response_format: {
        type: "json_schema",
        json_schema: { name: "bad", schema: "not-an-object" },
      },
      messages: [{ role: "user", content: "hello" }],
    });
    expect(nonObjectSchema.status).toBe(200);
    expect(calls[0]?.responseFormat).toEqual({
      type: "json_schema",
      json_schema: { name: "bad", schema: {} },
    });
  });

  test("auto forwards response_format and image to system and pcc attempts", async () => {
    failSystem = true;
    const app = makeApp({
      pccStatus: async () => ({ available: true, limitReached: false }),
    });
    reply = (model) => `${model} answer`;
    const response = await post(app, {
      model: "auto",
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: [{ type: "text", text: "Look" }, imagePart("img")] }],
    });
    expect(response.status).toBe(200);
    expect(calls.map((call) => call.model)).toEqual(["system", "pcc"]);
    for (const call of calls) {
      expect(call.responseFormat).toEqual({ type: "json_object" });
      expect(call.image).toBe("img");
    }
  });

  test("preserves on-device prompt-engineered response_format instructions", async () => {
    const app = makeApp({ useSdkForSystem: true });
    const schema = { type: "object", properties: { answer: { type: "string" } } };
    const response = await post(app, {
      model: "system",
      response_format: {
        type: "json_schema",
        json_schema: { name: "answer", schema },
      },
      messages: [{ role: "user", content: "hello" }],
    });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(0);
    expect(sdkCalls).toHaveLength(1);
    expect(sdkCalls[0]?.instructions).toContain("## Response format");
    expect(sdkCalls[0]?.instructions).toContain("Schema name: answer");
    expect(sdkCalls[0]?.instructions).toContain('"answer"');
  });
});

describe("normalizeResponseFormat", () => {
  test("handles each OpenAI form and leaves schema sanitization to fm-serve-anywhere", () => {
    expect(normalizeResponseFormat(undefined)).toBeUndefined();
    expect(normalizeResponseFormat({ type: "text" })).toBeUndefined();
    expect(normalizeResponseFormat({ type: "json_object" })).toEqual({ type: "json_object" });
    const schema = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { answer: { type: "string" } },
      additionalProperties: false,
    };
    expect(
      normalizeResponseFormat({
        type: "json_schema",
        json_schema: { name: "answer", strict: true, schema },
      }),
    ).toEqual({
      type: "json_schema",
      json_schema: { name: "answer", strict: true, schema },
    });
  });
});

describe("/v1/models advertisements", () => {
  test("lists reasoning_effort for pcc/auto and omits it from system", async () => {
    const fmServeApp = makeApp();
    const fmServeModels = (await (await fmServeApp.request("/v1/models")).json()).data as Array<{
      id: string;
      supported_parameters: string[];
      notes: string;
    }>;
    const system = fmServeModels.find((model) => model.id === "system");
    expect(system?.supported_parameters).not.toContain("reasoning_effort");
    expect(system?.notes).toContain("reasoning_effort");
    expect(system?.notes).toContain("ignored for 'system'");
    expect(system?.notes).toContain("image_url");
    for (const id of ["pcc", "auto"]) {
      const model = fmServeModels.find((entry) => entry.id === id);
      expect(model?.supported_parameters).toContain("reasoning_effort");
      expect(model?.notes).toContain("reasoning_effort");
      expect(model?.notes).toContain("image_url");
    }

    const sdkApp = makeApp({ useSdkForSystem: true });
    const sdkModels = (await (await sdkApp.request("/v1/models")).json()).data as Array<{
      id: string;
      supported_parameters: string[];
    }>;
    expect(sdkModels.find((model) => model.id === "system")?.supported_parameters).not.toContain(
      "reasoning_effort",
    );
    expect(sdkModels.find((model) => model.id === "pcc")?.supported_parameters).toContain(
      "reasoning_effort",
    );
  });
});
