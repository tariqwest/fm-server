// ============================================================================
// server.e2e.test.ts — End-to-end tests against a spawned fm-server.
//
// The server runs the real launcher, HTTP stack, and fm-serve-anywhere, but
// talks to a fake `fm serve`, so the suite never contacts a live model.
//
// Environment:
//   FM_SERVER_E2E_MODEL=system|pcc  also send one short request to that live
//                                   model (`pcc` spends the Apple ID's quota)
// ============================================================================

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { isNativeAvailable } from "javascript-apple-fm-sdk";
import { parseEventStream } from "../support/agent-eval/chat-client.js";
import {
  FAKE_TOKEN_COUNT,
  FAKE_USAGE,
  type FakeFmServe,
  fakeReply,
  startFakeFmServe,
} from "../support/fake-fm-serve.js";

const SERVER_TOKEN = "sk-test-e2e";
const AUTH_HEADERS = {
  Authorization: `Bearer ${SERVER_TOKEN}`,
  "Content-Type": "application/json",
};

interface SpawnedServer {
  url: string;
  stop(): Promise<void>;
}

/** A fixed port would let concurrent checkouts test each other's server. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function spawnServer(env: Record<string, string>): Promise<SpawnedServer> {
  const root = join(import.meta.dirname, "../..");
  if (!existsSync(join(root, "dist/server/index.js"))) {
    throw new Error("dist/server/index.js not found; run pnpm run build before e2e tests");
  }
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const child: ChildProcess = spawn("node", [join(root, "bin/fm-server-server.js")], {
    stdio: ["ignore", "pipe", "pipe"],
    cwd: root,
    env: {
      ...process.env,
      ...env,
      FM_SERVER_HOST: "127.0.0.1",
      FM_SERVER_PORT: String(port),
      FM_SERVER_TOKEN: SERVER_TOKEN,
    },
  });
  let output = "";
  child.stdout?.on("data", (data) => {
    output += data.toString();
  });
  child.stderr?.on("data", (data) => {
    output += data.toString();
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const stop = async () => {
    child.kill("SIGTERM");
    await Promise.race([exited, Bun.sleep(1_000)]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  };

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && child.exitCode === null) {
    const response = await fetch(`${url}/health`).catch(() => null);
    if (response?.ok) return { url, stop };
    await Bun.sleep(100);
  }
  await stop();
  throw new Error(`Server did not start (exit code ${child.exitCode}): ${output}`);
}

function postHello(url: string, body: Record<string, unknown>): Promise<Response> {
  return fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: AUTH_HEADERS,
    body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }], ...body }),
  });
}

const describeE2E = isNativeAvailable() ? describe : describe.skip;

describeE2E("E2E: fm-server serve", () => {
  let backend: FakeFmServe;
  let server: SpawnedServer;

  beforeAll(async () => {
    backend = startFakeFmServe();
    server = await spawnServer(backend.env);
  }, 20000);

  afterAll(async () => {
    await server?.stop();
    backend?.stop();
  });

  beforeEach(() => {
    backend.calls.length = 0;
    backend.failWith(undefined);
    backend.overflowAfter(undefined);
  });

  it("health endpoint returns ok", async () => {
    const res = await fetch(`${server.url}/health`);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body).toHaveProperty("status", "ok");
    expect(body).toHaveProperty("model");
  });

  it("models endpoint returns available models", async () => {
    const res = await fetch(`${server.url}/v1/models`, { headers: AUTH_HEADERS });
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body).toHaveProperty("object", "list");
    expect(body.data.map((m: { id: string }) => m.id)).toContain("system");
    expect(body.data.map((m: { id: string }) => m.id)).toContain("pcc");
    const windows = Object.fromEntries(
      body.data.map((m: { id: string; context_window: number }) => [m.id, m.context_window]),
    );
    expect(windows.pcc).toBe(32768);
    expect(windows.system).toBeGreaterThan(0);
    expect(windows.system).toBeLessThanOrEqual(8192);
    expect(windows.system).not.toBe(32768);
  });

  for (const model of ["system", "pcc"]) {
    it(`routes buffered ${model} chat completions to fm-serve by default`, async () => {
      const res = await postHello(server.url, { model });
      expect(res.status).toBe(200);

      const body = await res.json();
      expect(body.object).toBe("chat.completion");
      expect(body.model).toBe(model);
      expect(body.choices[0].message.content).toBe(fakeReply(model));
      expect(body.choices[0].finish_reason).toBe("stop");
      expect(body.usage).toMatchObject({
        prompt_tokens: FAKE_TOKEN_COUNT,
        completion_tokens: FAKE_TOKEN_COUNT,
      });
      expect(backend.calls.map((call) => [call.model, call.stream])).toEqual([[model, false]]);
      expect(backend.calls[0]?.messages.at(-1)?.content).toContain("Hello");
    });

    it(`streams ${model} chat completions from fm-serve`, async () => {
      const res = await postHello(server.url, { model, stream: true });
      const wire = await res.text();

      expect(parseEventStream(res.status, wire)).toMatchObject({
        status: 200,
        content: fakeReply(model),
        finishReason: "stop",
      });
      expect(wire).toContain(`"model":"${model}"`);
      expect(backend.calls.map((call) => [call.model, call.stream])).toEqual([[model, true]]);
    });

    it(`reports a ${model} backend failure as an error response`, async () => {
      backend.failWith("model backend is down");
      const res = await postHello(server.url, { model });

      expect(res.status).toBeGreaterThanOrEqual(500);
      expect((await res.json()).error.message).toContain("model backend is down");
      expect(backend.calls).toHaveLength(1);
    });
  }

  const READ_FILE = {
    type: "function",
    function: { name: "read_file", parameters: { type: "object", properties: {} } },
  };
  for (const [name, fields] of [
    ["a plain request", {}],
    ["a request with tools", { tools: [READ_FILE] }],
    ["virtualize", { x_context_strategy: "virtualize" }],
    ["virtualize with tools", { x_context_strategy: "virtualize", tools: [READ_FILE] }],
  ] as const) {
    it(`ends ${name} with length when the reply fills the context window`, async () => {
      backend.overflowAfter("a partial answer");
      const res = await postHello(server.url, {
        model: "system",
        stream: true,
        stream_options: { include_usage: true },
        ...fields,
      });
      const wire = await res.text();

      expect(parseEventStream(res.status, wire)).toMatchObject({
        content: "a partial answer",
        finishReason: "length",
      });
      expect(wire).not.toContain('"error"');
      // An overflow carries no usage, so the counts come from `fm count-tokens`.
      expect(wire).toContain(
        `"usage":{"prompt_tokens":${FAKE_TOKEN_COUNT},"completion_tokens":${FAKE_TOKEN_COUNT}`,
      );
      expect(backend.calls).toHaveLength(1);
    });
  }

  it("still reports an overflow before any text as an error", async () => {
    backend.overflowAfter("");
    const wire = await (await postHello(server.url, { model: "system", stream: true })).text();

    expect(wire).toContain("context_length_exceeded");
    expect(wire).not.toContain('"finish_reason":"length"');
  });

  for (const strategy of ["compact", "virtualize"]) {
    it(`sends generation options and returns the reported usage with ${strategy}`, async () => {
      const res = await postHello(server.url, {
        model: "system",
        stream: true,
        stream_options: { include_usage: true },
        x_context_strategy: strategy,
        max_tokens: 64,
        temperature: 0.2,
        top_p: 0.9,
        seed: 7,
      });

      expect(await res.text()).toContain(`"usage":${JSON.stringify(FAKE_USAGE)}`);
      expect(backend.calls[0]).toMatchObject({
        max_completion_tokens: 64,
        temperature: 0.2,
        top_p: 0.9,
        seed: 7,
      });
      expect(JSON.stringify(backend.calls[0]?.messages)).not.toContain("Generation controls");
    });
  }

  it("rejects invalid model IDs without calling the backend", async () => {
    const res = await postHello(server.url, { model: "invalid-model-id" });

    expect(res.status).toBe(400);
    expect(backend.calls).toHaveLength(0);
  });

  it("rejects a missing bearer token without calling the backend", async () => {
    const res = await fetch(`${server.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "pcc", messages: [{ role: "user", content: "Hello" }] }),
    });

    expect(res.status).toBe(401);
    expect(backend.calls).toHaveLength(0);
  });
});

const liveModel = process.env.FM_SERVER_E2E_MODEL;

describe.skipIf(!liveModel || !isNativeAvailable())("E2E: live model (opt-in)", () => {
  it(`answers one ${liveModel ?? "live"} request`, async () => {
    const server = await spawnServer({});
    try {
      const res = await postHello(server.url, { model: liveModel });
      const body = await res.json();
      expect({ status: res.status, error: body.error }).toEqual({ status: 200, error: undefined });
      expect(body.choices[0].message.content.trim()).not.toBe("");
    } finally {
      await server.stop();
    }
  }, 60000);
});
