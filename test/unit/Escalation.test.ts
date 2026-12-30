import { describe, expect, test } from "bun:test";
import {
  MAX_MAP_CHUNKS,
  MapReduceLimitError,
  collectMapSources,
  runMapReduce,
} from "../../src/server/context/map-reduce.js";
import { AfmError } from "../../src/server/errors/AfmError.js";
import type { OpenAIMessage } from "../../src/server/openai/index.js";
import { type PccStatus, createPccStatusProbe } from "../../src/server/quota/QuotaService.js";
import {
  PCC_DEFAULT_COOLDOWN_MS,
  PccGate,
  invalidToolCallReason,
  isMultiFileTurn,
} from "../../src/server/router/escalation.js";

const NOW = Date.parse("2026-12-30T18:00:00Z");
const RESET = "2026-12-31T07:47:41Z";

function makeGate(status: PccStatus) {
  const clock = { now: NOW };
  const probes = { count: 0 };
  const current = { status };
  const gate = new PccGate(
    async () => {
      probes.count += 1;
      return current.status;
    },
    () => clock.now,
  );
  return { gate, clock, probes, current };
}

describe("PCC gate", () => {
  test("allows pcc when health reports it available with quota left", async () => {
    const { gate } = makeGate({ available: true, limitReached: false, resetsAt: RESET });
    expect(await gate.check()).toBeNull();
  });

  test("blocks an unavailable pcc without starting a cooldown", async () => {
    const { gate, current } = makeGate({ available: false, limitReached: false, reason: "off" });
    expect(await gate.check()).toEqual({ kind: "pccUnavailable", reason: "off" });
    current.status = { available: true, limitReached: false };
    expect(await gate.check()).toBeNull();
  });

  test("a reached limit blocks until resets_at without probing again", async () => {
    const { gate, clock, probes, current } = makeGate({
      available: true,
      limitReached: true,
      resetsAt: RESET,
    });
    expect((await gate.check())?.kind).toBe("pccQuotaExceeded");
    current.status = { available: true, limitReached: false };
    clock.now = Date.parse(RESET) - 1;
    expect((await gate.check())?.kind).toBe("pccQuotaExceeded");
    expect(probes.count).toBe(1);
    clock.now = Date.parse(RESET);
    expect(await gate.check()).toBeNull();
  });

  test("quota failures cool down until resets_at, or 15 minutes without one", async () => {
    const dated = makeGate({ available: true, limitReached: false, resetsAt: RESET });
    await dated.gate.recordFailure({ kind: "pccQuotaExceeded" });
    dated.clock.now = Date.parse(RESET) - 1;
    expect(await dated.gate.check()).not.toBeNull();

    for (const resetsAt of [undefined, "not a date", "2020-01-01T00:00:00Z"]) {
      const undated = makeGate({ available: true, limitReached: false, resetsAt });
      await undated.gate.recordFailure({ kind: "pccQuotaExceeded" });
      undated.clock.now = NOW + PCC_DEFAULT_COOLDOWN_MS - 1;
      expect(await undated.gate.check()).not.toBeNull();
      undated.clock.now = NOW + PCC_DEFAULT_COOLDOWN_MS;
      expect(await undated.gate.check()).toBeNull();
    }
  });

  test("a transient rate limit is not stretched to the daily reset", async () => {
    const { gate, clock } = makeGate({ available: true, limitReached: false, resetsAt: RESET });
    await gate.recordFailure({ kind: "rateLimited" });
    expect(await gate.check()).toEqual({ kind: "rateLimited" });
    clock.now = NOW + PCC_DEFAULT_COOLDOWN_MS;
    expect(await gate.check()).toBeNull();
  });

  test("network failures do not start a cooldown", async () => {
    const { gate } = makeGate({ available: true, limitReached: false });
    await gate.recordFailure({ kind: "pccNetworkFailure", message: "down" });
    expect(await gate.check()).toBeNull();
  });
});

describe("PCC status probe", () => {
  test("reads availability and quota from fm serve health", async () => {
    const probe = createPccStatusProbe({
      fmServeHealth: (async () => ({
        models: [
          { name: "system", available: true },
          { name: "pcc", available: true, quota: { limit_reached: true, resets_at: RESET } },
        ],
      })) as never,
      getAvailableModels: (async () => {
        throw new Error("must not start fm serve when health answers");
      }) as never,
    });
    expect(await probe()).toMatchObject({ available: true, limitReached: true, resetsAt: RESET });
  });

  test("starts fm serve when health is missing, and reports failures as unavailable", async () => {
    const listed = createPccStatusProbe({
      fmServeHealth: (async () => null) as never,
      getAvailableModels: (async () => [
        { model: "pcc", available: false, reason: "no socket" },
      ]) as never,
    });
    expect(await listed()).toMatchObject({ available: false, reason: "no socket" });
    const failing = createPccStatusProbe({
      fmServeHealth: (async () => {
        throw new Error("boom");
      }) as never,
      getAvailableModels: (async () => []) as never,
    });
    expect(await failing()).toEqual({ available: false, limitReached: false, reason: "boom" });
  });
});

describe("routing signals", () => {
  const user = (content: string): OpenAIMessage[] => [{ role: "user", content }];

  test("marks turns that name three distinct files", () => {
    expect(isMultiFileTurn(user("Rename it in src/a.ts, src/b.ts and lib/c.py"))).toBe(true);
    expect(isMultiFileTurn(user("Rename it in src/a.ts, src/a.ts and src/b.ts"))).toBe(false);
    expect(isMultiFileTurn(user("Compare Node.js, Vue.js and React.js"))).toBe(false);
    expect(
      isMultiFileTurn(user("See https://x.dev/a.md https://x.dev/b.md https://x.dev/c.md")),
    ).toBe(false);
  });

  test("detects malformed, unknown, and schema-invalid tool calls", () => {
    const tools = [
      {
        type: "function" as const,
        function: {
          name: "read_file",
          parameters: {
            type: "object",
            properties: { path: { type: "string" }, line: { type: "integer" } },
            required: ["path"],
          },
        },
      },
    ];
    const call = (name: string, argumentsString: string) => [{ id: "1", name, argumentsString }];
    expect(invalidToolCallReason("plain answer", null, tools)).toBeNull();
    expect(invalidToolCallReason('{"tool_calls": [{"id": ', null, tools)).toContain("parsed");
    expect(invalidToolCallReason("", call("read_file", '{"path":"a"}'), tools)).toBeNull();
    expect(invalidToolCallReason("", call("open", "{}"), tools)).toContain("not an available");
    expect(invalidToolCallReason("", call("read_file", "{bad"), tools)).toContain("not valid JSON");
    expect(invalidToolCallReason("", call("read_file", "{}"), tools)).toContain("missing 'path'");
    expect(
      invalidToolCallReason("", call("read_file", '{"path":"a","line":"3"}'), tools),
    ).toContain("type integer");
  });

  test("classifies fm serve quota and 429 text", () => {
    expect(AfmError.classify(new Error("PCC quota limit reached")).kind).toBe("pccQuotaExceeded");
    expect(AfmError.classify(new Error("Rate limit exceeded")).kind).toBe("rateLimited");
    expect(AfmError.classify(new Error("fm serve HTTP 429")).kind).toBe("rateLimited");
  });
});

describe("map-reduce sources", () => {
  const TURN = "a".repeat(64);
  const TOOL = "b".repeat(64);
  const CATALOG = "c".repeat(64);
  const FOREIGN = "d".repeat(64);
  const RECALLED = "e".repeat(64);
  const bodies: Record<string, Record<string, string>> = {
    alpha: {
      [CATALOG]: `1. artifact ${TURN}`,
      [TURN]: `tool: reduced\n[full output stored as artifact ${TOOL}]`,
      [TOOL]: "full tool output with INC-8851",
      [RECALLED]: "user: recalled fact",
    },
    beta: { [FOREIGN]: "beta secret" },
  };
  const store = { get: (id: string, sessionId = "") => bodies[sessionId]?.[id] };
  const messages: OpenAIMessage[] = [
    { role: "system", content: "Client system prompt" },
    { role: "system", content: `Earlier context is stored as artifact ${CATALOG}. More text` },
    { role: "user", content: `Look at\n[full output stored as artifact ${FOREIGN}]` },
    {
      role: "system",
      content: `<proactive_memory>\n[${RECALLED}] recalled\n[${TOOL}] excerpt\n[${FOREIGN}] x\n</proactive_memory>`,
    },
  ];

  test("expands spilled originals once and never resolves another session's hash", () => {
    const sources = collectMapSources(messages, store, "alpha");
    expect(sources[0]).toBe("full tool output with INC-8851");
    expect(sources).toHaveLength(3);
    expect(sources[2]).toBe("user: recalled fact");
    expect(sources.join("\n")).not.toContain("beta secret");
    expect(sources.join("\n")).not.toContain("Client system prompt");
  });
});

describe("map-reduce", () => {
  const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
  const countTokens = async (text: string, instructions = "") =>
    Math.ceil((text.length + instructions.length) / 4);

  function run(sources: string[], question = "Which code?", onPrompt?: (prompt: string) => void) {
    const prompts: string[] = [];
    const reply = async (prompt: string, instructions?: string) => {
      prompts.push(prompt);
      onPrompt?.(prompt);
      expect(await countTokens(prompt, instructions)).toBeLessThanOrEqual(4096);
      const facts = prompt.match(/WH-\d+/g)?.join(" ");
      const content = prompt.endsWith("Facts:") ? (facts ?? "NONE") : `answer ${facts}`;
      return { content, finishReason: "stop", usage };
    };
    const result = runMapReduce({
      sources,
      question,
      questionIsLatest: true,
      instructions: "Client system prompt",
      contextWindow: 4096,
      outputReserve: 1100,
      countTokens,
      infer: reply,
      inferNotes: reply,
    });
    return { result, prompts };
  }

  test("covers head, middle, and tail in chunks that fit the window", async () => {
    const filler = "pallet manifest line\n".repeat(1200);
    const { result, prompts } = run([`WH-1\n${filler}WH-2\n${filler}WH-3`]);
    const answer = await result;
    expect(answer.content).toBe("answer WH-1 WH-2 WH-3");
    expect(prompts.length).toBeGreaterThan(3);
    expect(answer.usage.totalTokens).toBe(prompts.length * 2);
  });

  test("answers directly when the expanded sources already fit", async () => {
    const { result, prompts } = run(["user: WH-9"]);
    expect((await result).content).toBe("answer WH-9");
    expect(prompts).toHaveLength(1);
  });

  test("maps an oversized question", async () => {
    const question = `${"log line\n".repeat(3000)}WH-5\n${"log line\n".repeat(3000)}Which code?`;
    const { result } = run([`user: ${question}`], question);
    expect((await result).content).toBe("answer WH-5");
  });

  test("rejects uncoverable input before any inference", async () => {
    const { result, prompts } = run(["x\n".repeat(4096 * 4 * MAX_MAP_CHUNKS)]);
    await expect(result).rejects.toBeInstanceOf(MapReduceLimitError);
    expect(prompts).toHaveLength(0);
  });
});
