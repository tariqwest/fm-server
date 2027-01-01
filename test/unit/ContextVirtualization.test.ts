import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { translateMessagesForFm } from "../../src/server/context/backend-adapter.js";
import { resolveContextConfig } from "../../src/server/context/config.js";
import { excerptForQuery, reducePayload } from "../../src/server/context/preprocessors.js";
import { ContextStore } from "../../src/server/context/store.js";
import { ToolSchemaThinner } from "../../src/server/context/tool-thinner.js";
import { VirtualizedRunner } from "../../src/server/context/virtualized-runner.js";
import { messageText } from "../../src/server/openai/index.js";
import {
  OUTLIER_ID,
  RETRY_SPEC_503_FACT,
  RETRY_SPEC_HEADER_FACT,
  incidentPages,
  retrySpec,
} from "../support/agent-eval/fixtures.js";

const dirs: string[] = [];
function store() {
  const path = mkdtempSync(join(tmpdir(), "fm-server-context-"));
  dirs.push(path);
  const config = resolveContextConfig({
    contextCacheDir: path,
    contextMaxDiskMb: 1,
    contextMaxRamMb: 1,
  });
  return { config, store: new ContextStore(config) };
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("context virtualization", () => {
  test("stores artifacts and retrieves FTS matches", () => {
    const { store: contextStore } = store();
    const id = contextStore.put("TypeScript error TS2345 in src/auth.ts", "turn");
    expect(contextStore.get(id)).toContain("TS2345");
    expect(contextStore.search("TS2345 auth")).toHaveLength(1);
    contextStore.close();
  });

  test("removes ANSI and retains diff headers and changed lines", () => {
    const output = reducePayload(
      `\u001b[31mred\u001b[0m\n${[
        "diff --git a/a.ts b/a.ts",
        "--- a/a.ts",
        "+++ b/a.ts",
        ...Array.from({ length: 30 }, (_, i) => (i % 3 ? ` context${i}` : `+changed${i}`)),
      ].join("\n")}`,
    );
    expect(output).toContain("red");
    expect(output).not.toContain("\u001b");
    expect(output).toContain("+changed");
  });

  test("log reducer keeps a window around the first diagnostic", () => {
    const lines = Array.from({ length: 120 }, (_, index) => `ok line ${index}`);
    lines[40] = "error: first diagnostic TS2345";
    lines[41] = "  parseConfig received an optional segment";
    lines[90] = "error: later failure";
    const output = reducePayload(lines.join("\n"));
    expect(output).toContain("error: first diagnostic TS2345");
    expect(output).toContain("parseConfig received an optional segment");
    expect(output).toContain("ok line 32");
    expect(output).toContain("error: later failure");
    expect(output).not.toContain("ok line 60");
  });

  test("JSON reducer keeps query matches and numeric outliers", () => {
    const page = incidentPages()["https://api.internal/incidents?page=3"] ?? "{}";
    const output = reducePayload(
      page,
      "Which record has severity error, which record has the largest latencyMs, and how many records share a trace id across pages?",
    );
    expect(output).toContain(OUTLIER_ID);
    expect(output).toContain("12400");
  });

  test("spec reducer keeps mid-document query matches instead of dropping them", () => {
    const output = reducePayload(
      retrySpec(),
      "Which 429 rule, which 503 rule, and which retry header does the spec require?",
    );
    expect(output).toContain("# Retry policy specification");
    expect(output).toContain(RETRY_SPEC_503_FACT);
    expect(output).toContain(RETRY_SPEC_HEADER_FACT);
    expect(output.length).toBeLessThan(retrySpec().length);
  });

  test("head and tail elision still bounds oversized payloads", () => {
    const payload = `${"alpha ".repeat(3_000)}MIDNEEDLE${" omega".repeat(3_000)}`;
    const output = reducePayload(payload);
    expect(payload.length).toBeGreaterThan(24_000);
    expect(output.length).toBeLessThan(payload.length);
    expect(output).toContain("characters elided");
    expect(output.startsWith("alpha")).toBe(true);
    expect(output.endsWith("omega")).toBe(true);
  });

  test("query excerpts surface mid-document facts from a spilled spec", () => {
    const excerpt = excerptForQuery(
      retrySpec(),
      "What does the fetched spec say about 503 retries and the retry header?",
    );
    expect(excerpt).toContain("429 responses are retried up to 3 times with a 250 ms base delay.");
    expect(excerpt).toContain(RETRY_SPEC_503_FACT);
    expect(excerpt).toContain(RETRY_SPEC_HEADER_FACT);
    expect(excerpt.length).toBeLessThanOrEqual(1200);
  });

  test("thins schemas but pins active tools", () => {
    const tools = Array.from({ length: 100 }, (_, i) => ({
      type: "function" as const,
      function: {
        name: `tool_${i}`,
        description: "long description ".repeat(20),
        parameters: { type: "object", properties: { field: { type: "string", examples: ["x"] } } },
      },
    }));
    const result = new ToolSchemaThinner().thin(tools, new Set(["tool_99"]));
    expect(result.some((tool) => tool.function.name === "tool_99")).toBe(true);
    expect(result.length).toBeLessThan(tools.length);
    expect(JSON.stringify(result)).not.toContain("examples");
  });

  test("compacts older context to a retrievable pointer and translates messages", () => {
    const { config, store: contextStore } = store();
    const runner = new VirtualizedRunner(contextStore, { ...config, maxRecentTurns: 1 });
    const result = runner.prepare([
      { role: "user", content: "old question with identifier TS2345" },
      { role: "assistant", content: "old answer" },
      { role: "user", content: "recent question" },
      { role: "assistant", content: "recent answer" },
      { role: "user", content: "current" },
    ]);
    expect(result.compactedMessages).toBeGreaterThan(0);
    const first = translateMessagesForFm(result.messages);
    expect(first.instructions).toContain("Earlier context is stored as artifact");
    expect(first.prompt).toContain("current");
    const pointer = result.messages.find(
      (message) =>
        typeof message.content === "string" &&
        message.content.includes("Earlier context is stored as artifact"),
    );
    if (!pointer) throw new Error("Expected a compacted artifact pointer");
    const recalled = runner.prepare([pointer, { role: "user", content: "old question TS2345" }]);
    const translated = translateMessagesForFm(recalled.messages);
    expect(translated.instructions).toContain("proactive_memory");
    expect(translated.instructions).toContain("TS2345");
    runner.close();
  });

  test("compacts older turns into per-turn artifacts", () => {
    const { config, store: contextStore } = store();
    const runner = new VirtualizedRunner(contextStore, { ...config, maxRecentTurns: 1 });
    const result = runner.prepare([
      { role: "user", content: "Shipment 8811 from vendor Meridian arrived on day 2." },
      { role: "assistant", content: "noted first shipment" },
      { role: "user", content: "Shipment 8847 from vendor Meridian arrived on day 8." },
      { role: "assistant", content: "noted last shipment" },
      { role: "user", content: "recent question" },
      { role: "assistant", content: "recent answer" },
      { role: "user", content: "current" },
    ]);
    const summary = result.messages.find(
      (message) =>
        typeof message.content === "string" &&
        message.content.includes("Earlier context is stored as artifact"),
    );
    expect(summary?.content).toContain("Per-turn artifacts:");
    const ids = [...String(summary?.content).matchAll(/artifact ([a-f0-9]{64})/g)].map(
      (match) => match[1],
    );
    const bodies = ids.map((id) => contextStore.get(id ?? "") ?? "");
    expect(bodies.some((body) => body.includes("Shipment 8811 from vendor Meridian"))).toBe(true);
    expect(bodies.some((body) => body.includes("Shipment 8847 from vendor Meridian"))).toBe(true);
    expect(
      bodies.some((body) => body.includes("Shipment 8811") && body.includes("Shipment 8847")),
    ).toBe(false);
    runner.close();
  });

  test("spilled prompts tell the model to search before answering or replying NOT PRESENT", () => {
    const { config, store: contextStore } = store();
    const runner = new VirtualizedRunner(contextStore, { ...config, maxRecentTurns: 1 });
    const result = runner.prepare([
      { role: "user", content: `Old note: serial GX-2093. ${"detail ".repeat(700)}` },
      { role: "assistant", content: "Noted the old serial." },
      { role: "user", content: "Unrelated recent question." },
      { role: "assistant", content: "Unrelated recent answer." },
      { role: "user", content: "What serial did the old note mention?" },
    ]);
    expect(result.selfContained).toBe(false);
    expect(result.compactedMessages).toBeGreaterThan(0);
    const hint = String(result.messages[0]?.content ?? "");
    expect(hint).toContain("memory_search");
    expect(hint).toContain("ccr_inspect");
    expect(hint).toContain("distinctive terms from the question");
    expect(hint).toContain("before answering or replying NOT PRESENT");
    expect(hint).toContain("Do not guess from an excerpt");
    expect(hint).toContain("prefer another search with better terms over NOT PRESENT");
    expect(hint).toContain("These tools are not available to the client.");
    const plain = result.plainMessages.map((message) => messageText(message)).join("\n");
    expect(plain).not.toMatch(/Spilled artifacts|memory_search|ccr_inspect|distinctive terms/);
    runner.close();
  });

  test("self-contained fitting prompts omit the retrieval hint and nudge", () => {
    const { config, store: contextStore } = store();
    const runner = new VirtualizedRunner(contextStore, config);
    const result = runner.prepare([
      { role: "user", content: "Where is the config?" },
      { role: "assistant", content: "It is in config.json." },
      { role: "user", content: "Which port does it set?" },
    ]);
    expect(result.selfContained).toBe(true);
    const effective = result.selfContained ? result.plainMessages : result.messages;
    const text = effective.map((message) => messageText(message)).join("\n");
    expect(text).not.toMatch(/Spilled artifacts|memory_search|ccr_inspect|distinctive terms/);
    expect(text).not.toContain("NOT PRESENT");
    const plain = result.plainMessages.map((message) => messageText(message)).join("\n");
    expect(plain).not.toMatch(/Spilled artifacts|memory_search|ccr_inspect/);
    runner.close();
  });

  test("spills original tool output so a reduced JSON outlier stays inspectable", () => {
    const { config, store: contextStore } = store();
    const runner = new VirtualizedRunner(contextStore, config);
    const page = incidentPages()["https://api.internal/incidents?page=3"] ?? "{}";
    runner.prepare([
      { role: "user", content: "Fetch the incident page." },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_page",
            type: "function",
            function: {
              name: "web_fetch",
              arguments: '{"url":"https://api.internal/incidents?page=3"}',
            },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_page", content: page },
      {
        role: "user",
        content: "Which record has the largest latencyMs?",
      },
    ]);
    const spilled = contextStore
      .search(OUTLIER_ID, 5)
      .some((hit) => hit.body.includes(OUTLIER_ID) && hit.body.includes(page.slice(0, 20)));
    expect(
      spilled || contextStore.search("latencyMs", 5).some((hit) => hit.body.includes(OUTLIER_ID)),
    ).toBe(true);
    runner.close();
  });
});
