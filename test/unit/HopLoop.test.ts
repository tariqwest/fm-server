import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveContextConfig } from "../../src/server/context/config.js";
import { BoundaryEnclosure } from "../../src/server/context/enclosure.js";
import {
  HopLimitError,
  partitionToolCalls,
  resolveVirtualizeHops,
} from "../../src/server/context/hop-loop.js";
import { ContextStore } from "../../src/server/context/store.js";

function toolCall(name: string, args: Record<string, unknown>, id = "call_1"): string {
  return JSON.stringify({
    tool_calls: [
      {
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  });
}

describe("hidden hop loop", () => {
  test("partitions internal retrieval calls from client tools", () => {
    const { internal, external } = partitionToolCalls([
      { id: "a", name: "ccr_inspect", argumentsString: "{}" },
      { id: "b", name: "read_file", argumentsString: "{}" },
      { id: "c", name: "memory_search", argumentsString: "{}" },
    ]);
    expect(internal.map((call) => call.name)).toEqual(["ccr_inspect", "memory_search"]);
    expect(external.map((call) => call.name)).toEqual(["read_file"]);
  });

  test("executes inspect hops and returns the follow-up answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-hop-loop-"));
    const store = new ContextStore(resolveContextConfig({ contextCacheDir: dir }));
    const id = store.put("Shipment 8847 from vendor Meridian arrived on day 8.", "turn");
    const enclosure = new BoundaryEnclosure(store);
    try {
      const hopped = await resolveVirtualizeHops({
        initial: {
          content: toolCall("ccr_inspect", { id }),
          finishReason: "stop",
          usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 },
        },
        prompt: "How many Meridian shipments?",
        maxInternalHops: 4,
        enclosure,
        infer: async (prompt) => {
          expect(prompt).toContain("Internal retrieval results:");
          expect(prompt).toContain("Meridian");
          return {
            content: "Meridian, 4 shipments",
            finishReason: "stop",
            usage: { promptTokens: 12, completionTokens: 5, totalTokens: 17 },
          };
        },
      });
      expect(hopped.hops).toBe(1);
      expect(hopped.content).toBe("Meridian, 4 shipments");
      expect(hopped.clientCalls).toBeNull();
      expect(hopped.usage.totalTokens).toBe(31);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("returns only client tool calls when the model mixes internal tools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-hop-mix-"));
    const store = new ContextStore(resolveContextConfig({ contextCacheDir: dir }));
    const id = store.put("artifact body", "turn");
    const enclosure = new BoundaryEnclosure(store);
    try {
      const hopped = await resolveVirtualizeHops({
        initial: {
          content: JSON.stringify({
            tool_calls: [
              {
                id: "call_internal",
                type: "function",
                function: { name: "ccr_inspect", arguments: JSON.stringify({ id }) },
              },
              {
                id: "call_client",
                type: "function",
                function: { name: "read_file", arguments: '{"path":"fixture.txt"}' },
              },
            ],
          }),
          finishReason: "stop",
          usage: { promptTokens: 8, completionTokens: 3, totalTokens: 11 },
        },
        prompt: "Read the fixture.",
        maxInternalHops: 4,
        enclosure,
        infer: async () => {
          throw new Error("mixed tool calls must not start another hop");
        },
      });
      expect(hopped.clientCalls?.map((call) => call.name)).toEqual(["read_file"]);
      expect(hopped.hops).toBe(0);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("trims oversized hop results so follow-ups fit a 4k window", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-hop-budget-4k-"));
    const store = new ContextStore(resolveContextConfig({ contextCacheDir: dir }));
    const body = Array.from(
      { length: 400 },
      (_, index) => `log line ${index + 1} ${"payload ".repeat(12)}`,
    ).join("\n");
    const id = store.put(body, "turn");
    const enclosure = new BoundaryEnclosure(store);
    const inputBudget = 4096 - 1100;
    const countTokens = async (prompt: string) => Math.ceil(prompt.length / 4);
    try {
      const hopped = await resolveVirtualizeHops({
        initial: {
          content: toolCall("ccr_inspect", { id, start: 1, end: 400 }),
          finishReason: "stop",
          usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 },
        },
        prompt: "Summarize the spilled log.",
        maxInternalHops: 4,
        enclosure,
        inputBudget,
        countTokens,
        infer: async (prompt) => {
          expect(await countTokens(prompt)).toBeLessThanOrEqual(inputBudget);
          expect(prompt).toMatch(/truncat/i);
          expect(prompt).toMatch(/ccr_inspect/);
          expect(prompt).toMatch(/start/i);
          return {
            content: "trimmed hop answer",
            finishReason: "stop",
            usage: { promptTokens: 20, completionTokens: 4, totalTokens: 24 },
          };
        },
      });
      expect(hopped.content).toBe("trimmed hop answer");
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("re-checks hop follow-ups against a 32k window minus reserve", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-hop-budget-32k-"));
    const store = new ContextStore(resolveContextConfig({ contextCacheDir: dir }));
    const body = Array.from(
      { length: 800 },
      (_, index) => `row ${index + 1} ${"value ".repeat(20)}`,
    ).join("\n");
    const id = store.put(body, "turn");
    const enclosure = new BoundaryEnclosure(store);
    const inputBudget = 32768 - 6000;
    const countTokens = async (prompt: string) => Math.ceil(prompt.length / 4);
    const prompt = `Summarize the spilled table. ${"context ".repeat(12_000)}`;
    try {
      await resolveVirtualizeHops({
        initial: {
          content: toolCall("ccr_inspect", { id, start: 1, end: 800 }),
          finishReason: "stop",
          usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 },
        },
        prompt,
        maxInternalHops: 4,
        enclosure,
        inputBudget,
        countTokens,
        infer: async (followup) => {
          expect(await countTokens(followup)).toBeLessThanOrEqual(inputBudget);
          return {
            content: "32k hop answer",
            finishReason: "stop",
            usage: { promptTokens: 20, completionTokens: 4, totalTokens: 24 },
          };
        },
      });
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // With 800 tokens, one result fits next to the question and a second does not.
  for (const inputBudget of [800, undefined]) {
    test(`repeats count only while their result is shown, budget=${inputBudget}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "fm-hop-repeat-"));
      const store = new ContextStore(resolveContextConfig({ contextCacheDir: dir }));
      const put = (name: string) => store.put(`${name} ${`${name} detail `.repeat(120)}`, "turn");
      const [first, second, third] = [put("alpha"), put("beta"), put("gamma")];
      const inspect = (...ids: string[]) =>
        JSON.stringify({
          tool_calls: ids.map((id) => ({
            id: "call",
            type: "function",
            function: { name: "ccr_inspect", arguments: JSON.stringify({ id }) },
          })),
        });
      const replies = inputBudget
        ? [inspect(second), inspect(first), inspect(first, third), "done"]
        : [inspect(first, third), "done"];
      const prompts: string[] = [];
      const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
      try {
        const hopped = await resolveVirtualizeHops({
          initial: { content: inspect(first), finishReason: "stop", usage },
          prompt: "Compare the notes.",
          maxInternalHops: 4,
          enclosure: new BoundaryEnclosure(store),
          inputBudget,
          countTokens: async (prompt) => Math.ceil(prompt.length / 4),
          infer: async (prompt) => {
            prompts.push(prompt);
            return { content: replies[prompts.length - 1] ?? "", finishReason: "stop", usage };
          },
        });
        expect(hopped.content).toBe("done");
        const stub = `[Removed to make room: artifact ${first}`;
        const last = prompts.at(-1);
        expect(last).toContain("gamma detail");
        if (inputBudget) {
          expect(prompts).toHaveLength(4);
          expect(prompts[1]).toContain(stub);
          expect(prompts[2]).toContain("alpha detail");
          expect(prompts[2]).not.toContain("Repeated call");
          expect(last).toContain(stub);
          expect(last).not.toContain("Repeated call");
        } else {
          expect(prompts).toHaveLength(2);
          expect(last).toContain("alpha detail");
          expect(last?.match(/Repeated call/g)).toHaveLength(1);
          expect(last).not.toContain("Answer the user's question now");
        }
      } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  test("stops at the hop cap instead of looping", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-hop-cap-"));
    const store = new ContextStore(resolveContextConfig({ contextCacheDir: dir }));
    const enclosure = new BoundaryEnclosure(store);
    try {
      await expect(
        resolveVirtualizeHops({
          initial: {
            content: toolCall("memory_search", { query: "retry" }),
            finishReason: "stop",
            usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
          },
          prompt: "retry rules",
          maxInternalHops: 2,
          enclosure,
          infer: async (prompt) => ({
            content: toolCall("memory_search", { query: `retry ${prompt.length}` }),
            finishReason: "stop",
            usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
          }),
        }),
      ).rejects.toBeInstanceOf(HopLimitError);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
