// ============================================================================
// auto-route-child.ts — Process-isolated HTTP checks for automatic routing.
//
// fm-serve is stubbed with a per-model script, so no live PCC quota is spent.
// ============================================================================

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppConfig } from "../../src/server/app.js";
import type { InferenceService } from "../../src/server/sdk/InferenceService.js";

type Model = "system" | "pcc";
type Reply = (prompt: string, instructions: string) => string;

const calls: Array<{ model: Model; prompt: string; instructions: string }> = [];
const replies: Record<Model, Reply> = { system: () => "", pcc: () => "" };
let pccHealth: Record<string, unknown>;
let healthProbes = 0;

mock.module("fm-serve-anywhere", () => ({
  countTokens: async (text: string, options?: { instructions?: string }) => ({
    count: Math.ceil((text.length + (options?.instructions?.length ?? 0)) / 4),
  }),
  respond: (
    prompt: string,
    options: { model: Model; instructions?: string; stream?: boolean; signal?: AbortSignal },
  ) => {
    const instructions = options.instructions ?? "";
    calls.push({ model: options.model, prompt, instructions });
    const finish = async () => ({ text: replies[options.model](prompt, instructions) });
    if (!options.stream) return finish();
    return (async function* () {
      yield await finish();
    })();
  },
  fmServeHealth: async () => {
    healthProbes += 1;
    return { models: [{ name: "pcc", ...pccHealth }] };
  },
  getAvailableModels: async () => [],
  getQuotaUsage: async () => [],
  fmServeAvailable: async () => [],
}));

const { closeAppContext, createApp } = await import("../../src/server/app.js");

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

const toolCall = (name: string, args: Record<string, unknown>) =>
  JSON.stringify({
    tool_calls: [
      { id: "call_1", type: "function", function: { name, arguments: JSON.stringify(args) } },
    ],
  });

const HELLO = [{ role: "user", content: "hello" }];
/** Overflows a 4k/8k `system` window but fits `pcc`. */
const LONG = [
  { role: "user", content: "Store warehouse code WH-4417." },
  { role: "assistant", content: `Stored. ${"pallet manifest entry\n".repeat(2000)}` },
  { role: "user", content: "Which warehouse code did I store?" },
];
/** Copies warehouse codes from each excerpt, then answers with them. */
const mapReply: Reply = (prompt) => {
  const codes = [...new Set(prompt.match(/WH-\d+/g) ?? [])].join(" ");
  return prompt.endsWith("Facts:") ? codes || "NONE" : `reduced: ${codes}`;
};
const fail = (message: string): Reply => {
  return () => {
    throw new Error(message);
  };
};

let app: ReturnType<typeof createApp>;
let cacheDir: string;

function start(config: Partial<AppConfig> = {}) {
  if (app) closeAppContext(app);
  app = createApp({
    inference: {
      contextSize: 4096,
      openSession: () => {
        throw new Error("automatic routing must not open an SDK session");
      },
    } as unknown as InferenceService,
    contextCacheDir: cacheDir,
    ...config,
  });
}

beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "fm-server-auto-route-"));
  calls.length = 0;
  healthProbes = 0;
  pccHealth = { available: true, quota: { limit_reached: false } };
  replies.system = () => "system answer";
  replies.pcc = () => "pcc answer";
  start();
});

afterEach(() => {
  closeAppContext(app);
  rmSync(cacheDir, { recursive: true, force: true });
});

function post(body: Record<string, unknown>, sessionId = "alpha") {
  return app.request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-session-id": sessionId },
    body: JSON.stringify({ model: "auto", messages: HELLO, ...body }),
  });
}

/** Post, expect 200, and return the serving model, content, and raw body. */
async function answer(body: Record<string, unknown>, sessionId?: string) {
  const response = await post(body, sessionId);
  const wire = await response.text();
  expect(response.status, wire).toBe(200);
  const json = JSON.parse(wire);
  return { model: json.model, choice: json.choices[0], usage: json.usage, wire };
}

const modelsCalled = () => calls.map((call) => call.model);

test("explicit system never probes or calls pcc, even when it fails or overflows", async () => {
  for (const x_route of [undefined, "explicit"]) {
    for (const x_context_strategy of [undefined, "virtualize"]) {
      const base = { model: "system", x_route, x_context_strategy };
      expect((await post(base)).status).toBe(200);
      expect((await post({ ...base, messages: LONG, x_context_strategy: "none" })).status).toBe(
        400,
      );
      expect((await post({ ...base, stream: true })).status).toBe(200);
      replies.system = fail("context window exceeded");
      expect((await post(base)).status).toBe(400);
      replies.system = () => toolCall("read_file", {});
      expect((await post({ ...base, tools: [READ_FILE_TOOL] })).status).toBe(200);
      replies.system = () => "system answer";
    }
  }
  expect(modelsCalled()).not.toContain("pcc");
  expect(healthProbes).toBe(0);
});

test("auto answers on system when the turn fits, without probing pcc", async () => {
  for (const body of [{}, { model: "system", x_route: "auto" }, { model: " AUTO " }]) {
    const { model, choice } = await answer(body);
    expect(model).toBe("system");
    expect(choice.message.content).toBe("system answer");
  }
  expect(modelsCalled()).toEqual(["system", "system", "system"]);
  expect(healthProbes).toBe(0);
});

test("auto uses fm-serve for system even when the SDK route is enabled", async () => {
  start({ useSdkForSystem: true });
  expect((await answer({})).model).toBe("system");
});

test("oversized, multi-file, and hop-exhausted turns escalate to pcc", async () => {
  expect((await answer({ messages: LONG })).model).toBe("pcc");
  expect(modelsCalled()).toEqual(["pcc"]);

  calls.length = 0;
  const files = [{ role: "user", content: "Refactor src/a.ts, src/b.ts and src/c.ts" }];
  expect((await answer({ messages: files })).model).toBe("pcc");
  expect(modelsCalled()).toEqual(["pcc"]);

  calls.length = 0;
  start({ contextMaxInternalHops: 2 });
  replies.system = () => toolCall("memory_search", { query: "warehouse" });
  const exhausted = await answer({});
  expect(exhausted.model).toBe("pcc");
  expect(exhausted.wire).not.toContain("memory_search");
  expect(modelsCalled()).toEqual(["system", "system", "system", "pcc"]);
});

test("a hop result that would overflow system escalates instead of being sent", async () => {
  await answer({ model: "pcc", x_route: "auto", messages: LONG });
  calls.length = 0;
  const id = new Bun.CryptoHasher("sha256").update(`assistant: ${LONG[1]?.content}`).digest("hex");
  replies.system = () => toolCall("ccr_inspect", { id, start: 1, end: 2000 });
  start({ contextWindow: 4096, contextOutputReserve: 1100 });
  expect((await answer({})).model).toBe("pcc");
  expect(modelsCalled()).toEqual(["system", "pcc"]);
});

describe("an inspect result too large for a 4k system window", () => {
  // About 12,000 characters once numbered, with the fact near the end.
  const log = Array.from({ length: 400 }, (_, index) =>
    index === 390 ? "crate flagged as WH-7731" : "pallet manifest entry",
  ).join("\n");
  const id = new Bun.CryptoHasher("sha256").update(`assistant: ${log}`).digest("hex");
  const inspect = toolCall("ccr_inspect", { id, start: 1, end: 400 });
  // Matches only the newer turns, so the log is absent from the proactive memory
  // and a hop is the one way to reach it.
  const messages = [{ role: "user", content: "Read the note" }];
  const inspectThenAnswer: Reply = (prompt) =>
    prompt.includes("Internal retrieval results:")
      ? `found: ${prompt.match(/WH-\d+/)?.[0] ?? "nothing"}`
      : inspect;

  beforeEach(async () => {
    start({ contextWindow: 4096, contextOutputReserve: 1100 });
    const later = ["one", "two", "three", "four"].flatMap((word) => [
      { role: "user", content: `note ${word}` },
      { role: "assistant", content: `noted ${word}` },
    ]);
    await post({ messages: [{ role: "assistant", content: log }, ...later, ...messages] });
    calls.length = 0;
  });

  afterEach(() => {
    expect(calls[0]?.instructions).toContain("<proactive_memory>");
    expect(calls[0]?.instructions).not.toContain("pallet");
  });

  test("escalates to pcc without asking system to answer from trimmed text", async () => {
    replies.system = inspectThenAnswer;
    replies.pcc = inspectThenAnswer;
    start({ contextOutputReserve: 1100 });
    const { model, choice } = await answer({ messages });
    expect(model).toBe("pcc");
    expect(choice.message.content).toBe("found: WH-7731");
    expect(modelsCalled()).toEqual(["system", "pcc", "pcc"]);
    expect(JSON.stringify(calls)).not.toContain("Result truncated");
  });

  for (const [name, reply, hops] of [
    ["does not fit", () => inspect, 4],
    ["runs out of hops", () => toolCall("ccr_inspect", { id, start: 1, end: 20 }), 1],
    [
      "arrives through memory_search",
      (prompt: string) =>
        prompt.includes("Internal retrieval results:")
          ? inspect
          : toolCall("memory_search", { query: "crate flagged" }),
      1,
    ],
  ] as Array<[string, Reply, number]>) {
    test(`map-reduces the full artifact when pcc is unavailable and it ${name}`, async () => {
      start({ contextWindow: 4096, contextOutputReserve: 1100, contextMaxInternalHops: hops });
      pccHealth = { available: false, reason: "offline" };
      replies.system = (prompt, instructions) =>
        /Facts:$|Facts from the conversation/.test(prompt)
          ? mapReply(prompt, instructions)
          : reply(prompt, instructions);
      const { model, choice } = await answer({ messages });
      expect(model).toBe("system");
      expect(choice.message.content).toBe("reduced: WH-7731");
      expect(JSON.stringify(calls)).not.toContain("Result truncated");
    });
  }

  test("falls back to map-reduce when the result does not fit pcc either", async () => {
    replies.pcc = () => inspect;
    replies.system = mapReply;
    const { model, choice } = await answer({ model: "pcc", x_route: "auto", messages });
    expect(model).toBe("system");
    expect(choice.message.content).toBe("reduced: WH-7731");
  });

  test("streams the escalated answer", async () => {
    replies.system = inspectThenAnswer;
    replies.pcc = inspectThenAnswer;
    start({ contextOutputReserve: 1100 });
    const body = await (await post({ messages, stream: true })).text();
    expect(body).toContain('"content":"found: WH-7731"');
    expect(body).not.toContain('"model":"system"');
  });
});

test("a malformed system tool call retries once, then escalates", async () => {
  const tools = [READ_FILE_TOOL];
  replies.system = (prompt) =>
    toolCall("read_file", prompt.includes("not a valid tool call") ? { path: "a.ts" } : {});
  const retried = await answer({ tools });
  expect(retried.model).toBe("system");
  expect(retried.choice.message.tool_calls[0].function.arguments).toBe('{"path":"a.ts"}');
  expect(modelsCalled()).toEqual(["system", "system"]);

  calls.length = 0;
  replies.system = () => toolCall("read_file", {});
  replies.pcc = () => toolCall("read_file", { path: "b.ts" });
  const escalated = await answer({ tools });
  expect(escalated.model).toBe("pcc");
  expect(escalated.choice.finish_reason).toBe("tool_calls");
  expect(modelsCalled()).toEqual(["system", "system", "pcc"]);

  calls.length = 0;
  pccHealth = { available: false, reason: "offline" };
  expect((await answer({ tools })).model).toBe("system");
  expect(modelsCalled()).toEqual(["system", "system"]);
});

test("a pcc 429 falls back to system map-reduce and starts a cooldown", async () => {
  replies.system = mapReply;
  replies.pcc = fail("Private Cloud Compute quota limit reached");
  const first = await answer({ messages: LONG });
  expect(first.model).toBe("system");
  expect(first.choice.message.content).toBe("reduced: WH-4417");
  expect(first.usage.total_tokens).toBeGreaterThan(0);
  expect(modelsCalled().filter((model) => model === "pcc")).toHaveLength(1);

  replies.pcc = () => "pcc answer";
  expect((await answer({ messages: LONG })).model).toBe("system");
  expect(modelsCalled().filter((model) => model === "pcc")).toHaveLength(1);
});

test("a reached quota or offline pcc is skipped without calling it", async () => {
  replies.system = mapReply;
  for (const health of [
    { available: true, quota: { limit_reached: true } },
    { available: false, reason: "offline" },
  ]) {
    pccHealth = health;
    expect((await answer({ messages: LONG })).choice.message.content).toBe("reduced: WH-4417");
  }
  expect(modelsCalled()).not.toContain("pcc");
});

test("pcc with x_route auto starts on pcc and falls back to a plain system answer", async () => {
  const body = { model: "pcc", x_route: "auto" };
  expect((await answer(body)).model).toBe("pcc");
  replies.pcc = fail("fm serve HTTP 429");
  const fallback = await answer(body);
  expect(fallback.model).toBe("system");
  expect(fallback.choice.message.content).toBe("system answer");
});

test("when nothing fits, the client gets the reason pcc was refused", async () => {
  // A system prompt cannot be mapped, so this fits only pcc.
  const messages = [{ role: "system", content: "rule\n".repeat(8000) }, ...HELLO];
  pccHealth = { available: true, quota: { limit_reached: true } };
  const limited = await post({ messages });
  expect(limited.status).toBe(429);
  expect((await limited.json()).error.type).toBe("rate_limit_error");

  pccHealth = { available: false, reason: "offline" };
  expect((await post({ messages })).status).toBe(503);

  const streamed = await post({ messages, stream: true });
  const body = await streamed.text();
  expect(body).toContain('"type":"server_error"');
  expect(body.trimEnd().endsWith("data: [DONE]")).toBe(true);

  const huge = [{ role: "system", content: "rule\n".repeat(40_000) }, ...HELLO];
  pccHealth = { available: true };
  expect((await post({ messages: huge })).status).toBe(400);
  expect(calls).toHaveLength(0);
});

test("content-policy failures do not switch models", async () => {
  replies.system = fail("blocked by guardrail");
  expect((await post({})).status).toBe(400);
  expect(modelsCalled()).toEqual(["system"]);
  replies.pcc = fail("blocked by guardrail");
  expect((await post({ messages: LONG })).status).toBe(400);
  expect(modelsCalled()).toEqual(["system", "pcc"]);
});

test("streaming reports the serving model, hides hops, and sends usage", async () => {
  replies.pcc = (prompt) =>
    prompt.includes("Internal retrieval results:")
      ? "pcc hop answer"
      : toolCall("memory_search", { query: "warehouse" });
  const response = await post({
    messages: LONG,
    stream: true,
    stream_options: { include_usage: true },
  });
  const body = await response.text();
  expect(body).toContain(": route=pcc");
  expect(body).toContain(": hop=1");
  expect(body).toContain('"delta":{"role":"assistant"}');
  expect(body).toContain('"delta":{"content":"pcc hop answer"}');
  expect(body).toContain('"total_tokens"');
  expect(body).toContain("data: [DONE]");
  expect(body).not.toContain("memory_search");
  expect(body).toContain('"model":"pcc"');
  expect(body).not.toContain('"model":"system"');
});

test("streaming map-reduce emits keepalives and streams tool calls", async () => {
  pccHealth = { available: false };
  replies.system = (prompt, instructions) =>
    prompt.endsWith("Facts:")
      ? mapReply(prompt, instructions)
      : toolCall("read_file", { path: "codes.txt" });
  const response = await post({ messages: LONG, stream: true, tools: [READ_FILE_TOOL] });
  const body = await response.text();
  expect(body).toContain(": route=system-map-reduce");
  expect(body).toMatch(/: map=1\/\d+/);
  expect(body).toContain('"name":"read_file"');
  expect(body).toContain('"finish_reason":"tool_calls"');
  expect(body).toContain('"model":"system"');
  expect(body).not.toContain("ccr_inspect");
});

test("map-reduce never reads another session's artifacts", async () => {
  replies.system = mapReply;
  pccHealth = { available: false };
  const secret = "WH-9999 belongs to beta";
  const beta = [
    { role: "assistant", content: secret },
    { role: "user", content: `Remember. ${"filler line\n".repeat(3000)}` },
  ];
  await answer({ messages: beta }, "beta");
  const foreignId = new Bun.CryptoHasher("sha256").update(`assistant: ${secret}`).digest("hex");

  calls.length = 0;
  const pointed = [
    { role: "user", content: `Notes\n[full output stored as artifact ${foreignId}]` },
    ...LONG,
  ];
  const alpha = await answer({ messages: pointed }, "alpha");
  expect(alpha.choice.message.content).toBe("reduced: WH-4417");
  expect(JSON.stringify(calls)).not.toContain("WH-9999");

  const own = await answer({ messages: pointed }, "beta");
  expect(own.choice.message.content).toContain("WH-9999");
});

test("MCP tools run once when the follow-up escalates", async () => {
  let executions = 0;
  start({
    mcpClients: [
      {
        listTools: async () => [READ_FILE_TOOL],
        callTool: async () => {
          executions += 1;
          return "manifest entry\n".repeat(3000);
        },
      },
    ] as never,
  });
  replies.system = () => toolCall("read_file", { path: "a.ts" });
  const { model, choice } = await answer({});
  expect(model).toBe("pcc");
  expect(choice.message.content).toBe("pcc answer");
  expect(executions).toBe(1);
  expect(modelsCalled()).toEqual(["system", "pcc"]);
});

describe("tool schemas appear once in the prompt", () => {
  const history = [
    { role: "user", content: "Store warehouse code WH-4417." },
    { role: "assistant", content: "Stored." },
    { role: "user", content: "Which warehouse code did I store?" },
  ];
  const systems = [
    { role: "system", content: "You are a warehouse agent." },
    { role: "system", content: "Answer in one line." },
  ];
  const response_format = {
    type: "json_schema",
    json_schema: { name: "code", schema: { type: "object", title: "warehouse_answer" } },
  };
  const routes = {
    explicit: { model: "system", x_context_strategy: "virtualize" },
    auto: { model: "auto" },
  };

  for (const [route, fields] of Object.entries(routes)) {
    for (const [prefix, messages] of [
      ["several system messages", [...systems, ...history]],
      ["no system message", history],
    ] as const) {
      for (const source of ["client", "mcp"]) {
        test(`${route}: ${prefix}, ${source} tools`, async () => {
          if (source === "mcp") {
            start({ mcpClients: [{ listTools: async () => [READ_FILE_TOOL] }] as never });
          }
          const tools = source === "client" ? [READ_FILE_TOOL] : undefined;
          await answer({ ...fields, messages, tools, response_format });

          expect(calls).toHaveLength(1);
          const instructions = calls[0]?.instructions ?? "";
          // The proactive memory makes this more than one system message in every case.
          expect(instructions).toContain("<proactive_memory>");
          for (const once of [
            "## Tool Calling Format",
            "Additional function schemas",
            '"name": "read_file"',
            '"name": "ccr_inspect"',
            '"name": "memory_search"',
            "warehouse_answer",
          ]) {
            expect(instructions.split(once).length - 1, once).toBe(1);
          }
          if (messages.length > history.length) {
            for (const { content } of systems) expect(instructions).toContain(content);
          }
        });
      }
    }
  }
});

test("an aborted request does not fall through to pcc", async () => {
  const controller = new AbortController();
  replies.system = () => {
    controller.abort();
    throw new Error("context window exceeded");
  };
  await Promise.resolve(
    app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: HELLO }),
      signal: controller.signal,
    }),
  ).catch(() => undefined);
  expect(modelsCalled()).toEqual(["system"]);
  expect(healthProbes).toBe(0);
});

test("models lists auto, and contradictory routing fields are rejected", async () => {
  const models = await (await app.request("/v1/models")).json();
  const windows = Object.fromEntries(
    models.data.map((entry: { id: string; context_window: number }) => [
      entry.id,
      entry.context_window,
    ]),
  );
  expect(Object.keys(windows)).toEqual(["system", "pcc", "auto"]);
  expect(windows.auto).toBe(windows.pcc);

  expect((await post({ x_route: "explicit" })).status).toBe(400);
  expect((await post({ x_context_strategy: "compact" })).status).toBe(400);
  expect((await post({ x_route: "sometimes" })).status).toBe(400);
  expect((await app.request("/v1/quota-usage?model=auto")).status).toBe(400);
  expect(calls).toHaveLength(0);
});
