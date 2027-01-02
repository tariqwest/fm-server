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

const calls: Array<{
  model: Model;
  prompt: string;
  instructions: string;
  cap?: number;
  reasoningEffort?: string;
  responseFormat?: unknown;
  image?: string;
}> = [];
const replies: Record<Model, Reply> = { system: () => "", pcc: () => "" };
let pccHealth: Record<string, unknown>;
let healthProbes = 0;

mock.module("fm-serve-anywhere", () => ({
  countTokens: async (text: string, options?: { instructions?: string }) => ({
    count: Math.ceil((text.length + (options?.instructions?.length ?? 0)) / 4),
  }),
  respond: (
    prompt: string,
    options: {
      model: Model;
      instructions?: string;
      stream?: boolean;
      signal?: AbortSignal;
      maxCompletionTokens?: number;
      reasoningEffort?: string;
      responseFormat?: unknown;
      image?: string;
    },
  ) => {
    const instructions = options.instructions ?? "";
    calls.push({
      model: options.model,
      prompt,
      instructions,
      cap: options.maxCompletionTokens,
      reasoningEffort: options.reasoningEffort,
      responseFormat: options.responseFormat,
      image: options.image,
    });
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
    [
      "is first named by the call that exceeds the hop cap",
      (prompt: string) =>
        prompt.includes("Internal retrieval results:")
          ? toolCall("ccr_inspect", { id, start: 1, end: 20 })
          : toolCall("memory_search", { query: "nothing matches" }),
      1,
    ],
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

describe("explicit virtualize pages through results larger than a 4k window", () => {
  const INPUT_BUDGET = 4096 - 1100;
  const FACT = "WH-7731";
  const messages = [{ role: "user", content: "Read the note" }];
  const later = ["one", "two", "three", "four"].flatMap((word) => [
    { role: "user", content: `note ${word}` },
    { role: "assistant", content: `noted ${word}` },
  ]);
  const idOf = (log: string) =>
    new Bun.CryptoHasher("sha256").update(`assistant: ${log}`).digest("hex");
  const lines = (count: number, fact: number) =>
    Array.from({ length: count }, (_, index) =>
      index === fact ? `crate flagged as ${FACT}` : "pallet manifest entry",
    ).join("\n");

  /** Inspects the artifact, follows each notice, and answers once it sees the fact. */
  const followNotice = (first: Record<string, unknown>): Reply => {
    return (prompt) => {
      if (!prompt.includes("Internal retrieval results:")) return toolCall("ccr_inspect", first);
      if (prompt.includes(FACT)) return `found ${FACT}`;
      const next = prompt.match(/Fetch the rest with ccr_inspect (\{.*?\})\. /)?.[1];
      return next ? toolCall("ccr_inspect", JSON.parse(next)) : "gave up";
    };
  };

  async function ask(log: string, first: Record<string, unknown> = {}, stream = false) {
    start({ contextWindow: 4096, contextOutputReserve: 1100 });
    const fields = { model: "system", x_context_strategy: "virtualize" };
    await post({
      ...fields,
      messages: [{ role: "assistant", content: log }, ...later, ...messages],
    });
    calls.length = 0;
    replies.system = followNotice({ id: idOf(log), ...first });
    const response = await post({ ...fields, messages, stream });
    const wire = await response.text();
    expect(response.status, wire).toBe(200);
    expect(calls[0]?.instructions).not.toContain("pallet");
    for (const { prompt, instructions } of calls) {
      expect(Math.ceil((prompt.length + instructions.length) / 4)).toBeLessThanOrEqual(
        INPUT_BUDGET,
      );
    }
    expect(modelsCalled()).not.toContain("pcc");
    return wire;
  }

  for (const stream of [false, true]) {
    test(`a maximum-size inspect with the fact near its end, stream=${stream}`, async () => {
      const wire = await ask(lines(400, 390), { start: 1, end: 400 }, stream);
      expect(wire).toContain(`found ${FACT}`);
      expect(wire).not.toContain("ccr_inspect");
      expect(calls.length).toBeGreaterThan(2);
    });
  }

  test("a one-line artifact with the fact past the 12,000-character cap", async () => {
    const rows = Array.from({ length: 520 }, (_, row) => ({ row, item: "pallet" }));
    const log = JSON.stringify([...rows, { code: FACT }]);
    expect(log.indexOf(FACT)).toBeGreaterThan(12_000);
    expect(await ask(log)).toContain(`found ${FACT}`);
  });

  test("older results become stubs that keep the artifact id and range", async () => {
    const log = lines(400, 390);
    await ask(log, { start: 1, end: 400 });
    const last = calls.at(-1)?.prompt ?? "";
    expect(last).toMatch(new RegExp(`\\[Removed to make room: artifact ${idOf(log)} lines 1-\\d+`));
    expect(last.match(/Fetch the rest/g)?.length ?? 0).toBeLessThanOrEqual(1);
  });

  // Live, two searches took the third call to 4,461 tokens before results were budgeted.
  for (const stream of [false, true]) {
    test(`repeated searches never overflow the third call, stream=${stream}`, async () => {
      start({ contextWindow: 4096, contextOutputReserve: 1100 });
      const shipments = Array.from({ length: 6 }, (_, row) => ({
        role: "assistant",
        content: `${row % 2 ? "Meridian" : "Vendor"} shipment ${row}. ${`pallet ${row} `.repeat(300)}`,
      }));
      const fields = { model: "system", x_context_strategy: "virtualize" };
      await post({ ...fields, messages: [...shipments, ...later, ...messages] });
      calls.length = 0;
      replies.system = () => {
        const query = ["vendor", "Meridian"][calls.length - 1];
        return query ? toolCall("memory_search", { query }) : "4 shipments";
      };
      const response = await post({ ...fields, messages, stream });
      expect(await response.text()).toContain("4 shipments");
      const sizes = calls.map(({ prompt, instructions }) =>
        Math.ceil((prompt.length + instructions.length) / 4),
      );
      expect(sizes).toHaveLength(3);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(INPUT_BUDGET);
      expect(calls[2]?.prompt).toContain('[Removed to make room: search "vendor"');
      expect(calls[2]?.prompt).toContain("Meridian shipment");
    });
  }

  test("beyond the hop cap, the notice says so and a query still reaches the fact", async () => {
    const log = lines(8000, 7990);
    expect(await ask(log, { query: "flagged as" })).toContain(`found ${FACT}`);
    expect(calls).toHaveLength(2);

    let notices: string[] = [];
    const paging = followNotice({ id: idOf(log), start: 1, end: 8000 });
    replies.system = (prompt, instructions) => {
      notices = notices.concat(prompt.match(/\[Result truncated.*/g) ?? []);
      return paging(prompt, instructions);
    };
    const response = await post({ model: "system", x_context_strategy: "virtualize", messages });
    const pagingBody = (await response.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(pagingBody.choices[0]?.message.content).toBe("gave up");
    expect(notices).toHaveLength(4);
    expect(notices[0]).toContain("3 retrieval calls left");
    expect(notices[0]).toContain('"query"');
    expect(notices[3]).toContain("No retrieval calls are left");
  });
});

/** `fm serve` replies recorded on 2026-12-30, or read from Apple's own binaries. */
const FM_ERRORS = {
  overflow: "The session's transcript exceeded the model's context size.",
  tokenLimit: "Provided 4,120 tokens, but the maximum allowed is 4,096.",
  guardrail: "The model's safety guardrails were triggered.",
  refusal: "The model refused to answer.",
  quota: "The Private Cloud Compute usage quota has been reached.",
};
const EXPLICIT = { model: "system", x_context_strategy: "virtualize" };

describe("real fm serve error texts", () => {
  for (const text of [FM_ERRORS.overflow, FM_ERRORS.tokenLimit]) {
    for (const stream of [false, true]) {
      test(`explicit reports "${text}" as an overflow, stream=${stream}`, async () => {
        replies.system = fail(text);
        for (const fields of [EXPLICIT, { model: "system" }]) {
          const response = await post({ ...fields, stream });
          expect(response.status).toBe(stream ? 200 : 400);
          expect(await response.text()).toContain('"type":"context_length_exceeded"');
        }
        expect(modelsCalled()).not.toContain("pcc");
      });

      test(`auto escalates on "${text}", stream=${stream}`, async () => {
        replies.system = fail(text);
        const wire = await (await post({ stream })).text();
        expect(wire).toContain("pcc answer");
        expect(modelsCalled()).toEqual(["system", "pcc"]);
      });
    }

    test(`auto map-reduces when pcc reports "${text}"`, async () => {
      replies.system = mapReply;
      replies.pcc = fail(text);
      const { model, choice } = await answer({ messages: LONG });
      expect(model).toBe("system");
      expect(choice.message.content).toBe("reduced: WH-4417");
    });
  }

  test("a pcc quota error falls back and starts the cooldown", async () => {
    replies.system = mapReply;
    replies.pcc = fail(FM_ERRORS.quota);
    for (let request = 0; request < 2; request += 1) {
      expect((await answer({ messages: LONG })).model).toBe("system");
    }
    expect(modelsCalled().filter((model) => model === "pcc")).toHaveLength(1);
  });

  test("a guardrail error stays a 400 and does not switch models", async () => {
    replies.system = fail(FM_ERRORS.guardrail);
    for (const fields of [EXPLICIT, {}]) expect((await post(fields)).status).toBe(400);
    expect(modelsCalled()).toEqual(["system", "system"]);
  });

  for (const fields of [EXPLICIT, { model: "system" }, {}]) {
    test(`a refusal is a content_filter completion, ${JSON.stringify(fields)}`, async () => {
      replies.system = fail(FM_ERRORS.refusal);
      const { model, choice } = await answer(fields);
      expect(model).toBe("system");
      expect(choice.finish_reason).toBe("content_filter");
      expect(choice.message.refusal).toBe(FM_ERRORS.refusal);

      const wire = await (await post({ ...fields, stream: true })).text();
      expect(wire).toContain(`"refusal":"${FM_ERRORS.refusal}"`);
      expect(wire).toContain('"finish_reason":"content_filter"');
      expect(wire).not.toContain('"error"');
      expect(modelsCalled()).not.toContain("pcc");
    });
  }

  test("a refused connection is not reported as a model refusal", async () => {
    replies.system = fail("fm serve request failed: connect ECONNREFUSED /tmp/fm.sock");
    expect((await post(EXPLICIT)).status).toBe(500);
  });
});

describe("an internal call that does not parse", () => {
  const cut =
    '{"tool_calls": [{"id": "call_1", "type": "function", "function": {"name": "memory_se';
  const cutArguments = `${cut}arch", "arguments": "{\\"query\\": \\"ware`;
  // The next three were recorded from live `system` on 2026-12-30.
  const cutAtQuery =
    '{"tool_calls": [{"id": "call_001", "type": "function", "function": {"name": "memory_search", "arguments": "{\\"query\\": \\"';
  const inspectMissingBrace = (id: string) =>
    `{"tool_calls": [{"id": "call_001", "type": "function", "function": {"name": "ccr_inspect", "arguments": "{\\"id\\": \\"${id}\\"}"}]}`;
  const missingBrace =
    '{"tool_calls": [{"id": "call_001", "type": "memory_search", "function": {"name": "memory_search", "arguments": "{\\"query\\": \\"warehouse code\\"}"}]}';
  const broken = {
    "is cut off in its name": cut,
    "is cut off in its arguments": cutArguments,
    "is cut off where the live replies were": cutAtQuery,
    "is complete but malformed beyond recovery":
      '{"tool_calls": [{"id": "call_1", "type": "function", "function": {"name": "memory_search", "arguments": {"query": "code"}]}',
    "follows some prose": `Let me check. ${cutArguments}`,
    "uses function syntax": 'memory_search({"query": "ware',
    "is an empty reply": "  ",
  };
  const messages = [
    { role: "user", content: "Store warehouse code WH-4417." },
    { role: "assistant", content: "Stored." },
    { role: "user", content: "Which code?" },
  ];
  const expectClean = (wire: string) => {
    expect(wire).not.toMatch(/memory_se|ccr_inspect|tool_calls|internal_retrieval/);
  };

  for (const [name, text] of Object.entries(broken)) {
    for (const stream of [false, true]) {
      test(`explicit retries once, then returns an error when it ${name}, stream=${stream}`, async () => {
        replies.system = (prompt) => (prompt.includes("not usable") ? "WH-4417" : text);
        const recovered = await (await post({ ...EXPLICIT, messages, stream })).text();
        expect(recovered).toContain('"content":"WH-4417"');
        expectClean(recovered);
        expect(calls).toHaveLength(2);

        calls.length = 0;
        replies.system = () => text;
        const response = await post({ ...EXPLICIT, messages, stream });
        const wire = await response.text();
        expect(response.status).toBe(stream ? 200 : 500);
        expect(wire).toContain('"type":"server_error"');
        expect(wire).not.toContain('"finish_reason":"stop"');
        expectClean(wire);
        expect(modelsCalled()).toEqual(["system", "system"]);
        expect(healthProbes).toBe(0);
      });

      test(`auto escalates, then map-reduces when it ${name}, stream=${stream}`, async () => {
        replies.system = () => text;
        const escalated = await (await post({ messages, stream })).text();
        expect(escalated).toContain("pcc answer");
        expectClean(escalated);
        expect(modelsCalled()).toEqual(["system", "system", "pcc"]);

        replies.system = (prompt, instructions) =>
          /Facts:$|Facts from the conversation/.test(prompt)
            ? mapReply(prompt, instructions)
            : text;
        replies.pcc = () => text;
        const reduced = await (await post({ messages, stream })).text();
        expect(reduced).toContain("reduced: WH-4417");
        expectClean(reduced);

        calls.length = 0;
        pccHealth = { available: false, reason: "offline" };
        const offline = await (await post({ messages, stream })).text();
        expect(offline).toContain("reduced: WH-4417");
        expect(modelsCalled()).not.toContain("pcc");

        replies.system = () => text;
        const failed = await post({ messages, stream });
        const wire = await failed.text();
        expect(failed.status).toBe(stream ? 200 : 500);
        expect(wire).toContain('"error"');
        expect(wire).not.toContain('"finish_reason":"stop"');
        expectClean(wire);
      });
    }
  }

  const stored = new Bun.CryptoHasher("sha256")
    .update("user: Store warehouse code WH-4417.")
    .digest("hex");
  for (const [name, reply] of [
    ["memory_search", missingBrace],
    ["ccr_inspect", inspectMissingBrace(stored)],
  ] as const) {
    for (const fields of [EXPLICIT, {}]) {
      for (const stream of [false, true]) {
        test(`a complete ${name} call missing a brace runs without a retry, ${JSON.stringify({ ...fields, stream })}`, async () => {
          replies.system = (prompt) =>
            prompt.includes("Internal retrieval results:")
              ? `found ${prompt.match(/WH-\d+/)?.[0]}`
              : reply;
          const response = await post({ ...fields, messages, stream });
          const wire = await response.text();
          expect(response.status).toBe(200);
          expect(wire).toContain('"content":"found WH-4417"');
          expectClean(wire);
          expect(modelsCalled()).toEqual(["system", "system"]);
        });
      }
    }
  }

  test("a correction that would not fit is not sent", async () => {
    replies.system = () => cutArguments;
    const fields = { ...EXPLICIT, messages, x_context_output_reserve: 100 };
    await post(fields);
    const { prompt, instructions } = calls[0] ?? { prompt: "", instructions: "" };
    const used = Math.ceil((prompt.length + instructions.length) / 4);
    calls.length = 0;
    start({ contextWindow: used + 110, contextOutputReserve: 100 });
    expect((await post(fields)).status).toBe(500);
    expect(calls).toHaveLength(1);
  });

  for (const stream of [false, true]) {
    test(`an MCP follow-up never leaks one, stream=${stream}`, async () => {
      const mcp = { listTools: async () => [READ_FILE_TOOL], callTool: async () => "contents" };
      start({ mcpClients: [mcp] as never });
      replies.system = (prompt) =>
        prompt.includes("The tool returned:")
          ? prompt.includes("not usable")
            ? "from the file"
            : cutArguments
          : toolCall("read_file", { path: "a.ts" });
      const wire = await (await post({ ...EXPLICIT, messages, stream })).text();
      expect(wire).toContain("from the file");
      expectClean(wire);
    });
  }
});

describe("retrieval tools are offered only when the prompt leaves something out", () => {
  for (const fields of [EXPLICIT, {}]) {
    test(JSON.stringify(fields), async () => {
      await answer({ ...fields, messages: [{ role: "system", content: "Be brief." }, ...HELLO] });
      expect(calls[0]?.instructions).toContain("Be brief.");
      expect(calls[0]?.instructions).not.toMatch(/ccr_inspect|memory_search|Tool Calling Format/);

      calls.length = 0;
      await answer({
        ...fields,
        messages: [...HELLO, { role: "assistant", content: "Hi." }, ...HELLO],
      });
      expect(calls[0]?.instructions).toContain("Hi.");
      expect(calls[0]?.instructions).not.toMatch(/ccr_inspect|memory_search|artifact/);

      // The session keeps its history even when the client sends only the new turn.
      calls.length = 0;
      await answer({ ...fields });
      expect(calls[0]?.instructions).toContain('"name": "memory_search"');
      calls.length = 0;
      await answer({ ...fields }, "another-session");
      expect(calls[0]?.instructions).not.toContain("memory_search");
    });
  }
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
  expect(((await limited.json()) as { error: { type: string } }).error.type).toBe(
    "rate_limit_error",
  );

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
          // An earlier exchange the client no longer sends brings retrieval in.
          await answer({
            ...fields,
            messages: [
              { role: "user", content: "The warehouse code is printed on the blue folder." },
              { role: "assistant", content: "Noted." },
              ...HELLO,
            ],
          });
          calls.length = 0;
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
          ]) {
            expect(instructions.split(once).length - 1, once).toBe(1);
          }
          // Structured output is forwarded natively to fm-serve, not duplicated
          // as prompt instructions.
          expect(instructions).not.toContain("warehouse_answer");
          expect(calls[0]?.responseFormat).toEqual(response_format);
          if (messages.length > history.length) {
            for (const { content } of systems) expect(instructions).toContain(content);
          }
        });
      }
    }
  }
});

test("auto hidden hop follow-ups omit response_format while visible calls keep it", async () => {
  replies.system = (prompt) =>
    prompt.includes("Internal retrieval results:")
      ? "found WH-4417"
      : toolCall("memory_search", { query: "warehouse" });
  const response_format = { type: "json_object" };
  const { model, choice } = await answer({ messages: HELLO, response_format });
  expect(model).toBe("system");
  expect(choice.message.content).toBe("found WH-4417");
  expect(calls).toHaveLength(2);
  expect(calls[0]?.responseFormat).toEqual(response_format);
  expect(calls[1]?.responseFormat).toBeUndefined();
});

test("auto map-reduce notes omit response_format while the reduced answer keeps it", async () => {
  pccHealth = { available: false };
  replies.system = mapReply;
  const response_format = { type: "json_object" };
  const { model, choice } = await answer({ messages: LONG, response_format });
  expect(model).toBe("system");
  expect(choice.message.content).toBe("reduced: WH-4417");
  const notes = calls.filter((call) => call.prompt.endsWith("Facts:"));
  expect(notes.length).toBeGreaterThan(0);
  for (const note of notes) expect(note.responseFormat).toBeUndefined();
  expect(calls.at(-1)?.responseFormat).toEqual(response_format);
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
  const models = (await (await app.request("/v1/models")).json()) as {
    data: Array<{ id: string; context_window: number }>;
  };
  const windows = Object.fromEntries(models.data.map((entry) => [entry.id, entry.context_window]));
  expect(Object.keys(windows)).toEqual(["system", "pcc", "auto"]);
  expect(windows.auto).toBe(windows.pcc);

  expect((await post({ x_route: "explicit" })).status).toBe(400);
  expect((await post({ x_context_strategy: "compact" })).status).toBe(400);
  expect((await post({ x_route: "sometimes" })).status).toBe(400);
  expect((await app.request("/v1/quota-usage?model=auto")).status).toBe(400);
  expect(calls).toHaveLength(0);
});

test("the tier output reserve is passed as maxTokens on compact and auto routes", async () => {
  // Explicit compact reserves 512 tokens by default.
  replies.system = () => "x".repeat(4 * 600);
  const compact = await answer({ model: "system", messages: HELLO });
  expect(compact.choice.finish_reason).toBe("length");

  // Auto on the 4k system window reserves 1,100, so 600 tokens still stop.
  const auto = await answer({ messages: HELLO });
  expect(auto.model).toBe("system");
  expect(auto.choice.finish_reason).toBe("stop");

  replies.system = () => "x".repeat(4 * 1200);
  const capped = await answer({ messages: HELLO });
  expect(capped.model).toBe("system");
  expect(capped.choice.finish_reason).toBe("length");
});

test("the client's output cap applies to the answer but not to map-reduce notes", async () => {
  pccHealth = { available: false };
  replies.system = mapReply;
  const { choice } = await answer({ messages: LONG, max_tokens: 300 });
  expect(choice.message.content).toBe("reduced: WH-4417");
  const notes = calls.filter((call) => call.prompt.endsWith("Facts:"));
  expect(notes.length).toBeGreaterThan(0);
  expect(notes.every((call) => call.cap === undefined)).toBe(true);
  expect(calls.at(-1)?.cap).toBe(300);
});

test("a tool call cut off by the client's cap does not escalate to pcc", async () => {
  replies.system = () => toolCall("read_file", { path: "fixture.txt" }).slice(0, -20);
  const response = await post({ tools: [READ_FILE_TOOL], max_tokens: 5 });
  const body = await response.json();
  expect(body).toMatchObject({ model: "system", choices: [{ finish_reason: "length" }] });
  expect(calls.map((call) => call.model)).toEqual(["system"]);
});

describe("explicit client tool calls validate and retry once", () => {
  const strategies = [
    { name: "compact", fields: { model: "system" } },
    { name: "virtualize", fields: { model: "system", x_context_strategy: "virtualize" } },
  ];
  for (const stream of [false, true]) {
    for (const strategy of strategies) {
      test(`${strategy.name} stream=${stream}`, async () => {
        replies.system = (prompt) =>
          prompt.includes("not a valid tool call")
            ? toolCall("read_file", { path: "a.ts" })
            : toolCall("read_file", {});
        const response = await post({ ...strategy.fields, tools: [READ_FILE_TOOL], stream });
        const wire = await response.text();
        expect(response.status, wire).toBe(200);
        expect(calls).toHaveLength(2);
        expect(calls[1]?.prompt).toContain("not a valid tool call");
        const argumentText = stream
          ? (() => {
              const line = wire
                .split("\n")
                .find((entry) => entry.startsWith("data: ") && entry.includes('"tool_calls"'));
              const chunk = JSON.parse((line ?? "").slice(6));
              return chunk.choices[0].delta.tool_calls[0].function.arguments;
            })()
          : (() => {
              const json = JSON.parse(wire);
              return json.choices[0].message.tool_calls[0].function.arguments;
            })();
        expect(JSON.parse(argumentText)).toEqual({ path: "a.ts" });
      });
    }
  }
});
