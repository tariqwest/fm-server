import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { translateMessagesForFm } from "../../src/server/context/backend-adapter.js";
import { resolveContextConfig } from "../../src/server/context/config.js";
import { reducePayload } from "../../src/server/context/preprocessors.js";
import { ContextStore } from "../../src/server/context/store.js";
import { ToolSchemaThinner } from "../../src/server/context/tool-thinner.js";
import { VirtualizedRunner } from "../../src/server/context/virtualized-runner.js";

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
});
