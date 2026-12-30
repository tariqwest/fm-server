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
          infer: async () => ({
            content: toolCall("memory_search", { query: "retry" }),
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
