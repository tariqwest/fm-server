import { describe, expect, test } from "bun:test";
import { prepareBudgetedContext } from "../../src/server/session/ContextBudget.js";
import { makeContext } from "../../src/server/session/ContextManager.js";

describe("ContextManager.makeContext — basic shapes", () => {
  test("single-turn user message: empty instructions, prompt = content", () => {
    const out = makeContext({ messages: [{ role: "user", content: "hi" }] });
    expect(out.instructions).toBe("");
    expect(out.finalPrompt).toBe("hi");
    expect(out.historyCount).toBe(0);
  });

  test("system message becomes the base instructions", () => {
    const out = makeContext({
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "hi" },
      ],
    });
    expect(out.instructions).toBe("Be brief.");
    expect(out.finalPrompt).toBe("hi");
  });

  test("multi-turn history is folded into instructions under a transcript header", () => {
    const out = makeContext({
      messages: [
        { role: "system", content: "Be helpful." },
        { role: "user", content: "what is 2+2?" },
        { role: "assistant", content: "4" },
        { role: "user", content: "and 5+5?" },
      ],
    });
    expect(out.finalPrompt).toBe("and 5+5?");
    expect(out.historyCount).toBe(2);
    expect(out.instructions).toContain("Be helpful.");
    expect(out.instructions).toContain("Conversation so far:");
    expect(out.instructions).toContain("User: what is 2+2?");
    expect(out.instructions).toContain("Assistant: 4");
  });
});

describe("ContextManager.makeContext — tool turns", () => {
  test("trailing role:'tool' message flips to a follow-up prompt", () => {
    const out = makeContext({
      messages: [
        { role: "user", content: "what is 7*7?" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "c1", type: "function", function: { name: "calc", arguments: '{"expr":"7*7"}' } },
          ],
        },
        { role: "tool", tool_call_id: "c1", content: "49" },
      ],
    });
    expect(out.finalPrompt).toContain("49");
    expect(out.instructions).toContain("Assistant called tool(s): calc(");
  });

  test("tool instructions are injected when tools are present", () => {
    const out = makeContext({
      messages: [{ role: "user", content: "hi" }],
      tools: [
        {
          type: "function",
          function: {
            name: "search",
            description: "Search the web",
            parameters: { type: "object", properties: { q: { type: "string" } } },
          },
        },
      ],
      injectToolInstructions: true,
    });
    expect(out.instructions).toContain("Tool Calling Format");
    expect(out.instructions).toContain("(search)");
  });
});

describe("ContextBudget", () => {
  test("preserves the latest turn and compacts older history to fit", async () => {
    const messages = [
      { role: "user" as const, content: "old secret" },
      { role: "assistant" as const, content: "old answer" },
      { role: "user" as const, content: "recent question" },
      { role: "assistant" as const, content: "recent answer" },
      { role: "user" as const, content: "current question" },
    ];
    const result = await prepareBudgetedContext({
      messages,
      contextWindow: 76,
      outputReserve: 10,
      maxRecentTurns: 1,
      strategy: "compact",
      countTokens: async (prompt, instructions) =>
        Math.ceil(`${instructions ?? ""} ${prompt}`.length / 2) +
        (instructions?.includes("old secret") ? 20 : 0),
    });
    expect(result.finalPrompt).toBe("current question");
    expect(result.instructions).toContain("recent question");
    expect(result.compactedMessages).toBeGreaterThan(0);
    expect(result.promptTokens).toBeLessThanOrEqual(66);
  });

  test("summarizes dropped history newest-first so the tail survives truncation", async () => {
    const messages = [
      { role: "user" as const, content: "oldest dropped fact: ORBIT-OLD" },
      { role: "assistant" as const, content: "oldest acknowledgement" },
      { role: "user" as const, content: "newest dropped fact: ORBIT-NEW" },
      { role: "assistant" as const, content: "newest acknowledgement" },
      { role: "user" as const, content: "retained question" },
      { role: "assistant" as const, content: "retained answer" },
      { role: "user" as const, content: "current question" },
    ];
    const result = await prepareBudgetedContext({
      messages,
      contextWindow: 200,
      outputReserve: 20,
      maxRecentTurns: 1,
      strategy: "compact",
      countTokens: async (_prompt, instructions) =>
        instructions?.includes("ORBIT-OLD") && !instructions.includes("Earlier conversation summary:")
          ? 1000
          : Math.ceil((instructions?.length ?? 0) / 10),
    });

    const newestIndex = result.instructions.indexOf("ORBIT-NEW");
    const oldestIndex = result.instructions.indexOf("ORBIT-OLD");
    expect(newestIndex).toBeGreaterThanOrEqual(0);
    expect(oldestIndex).toBeGreaterThanOrEqual(0);
    expect(newestIndex).toBeLessThan(oldestIndex);
  });

  test("promotes dropped history matching the current query", async () => {
    const result = await prepareBudgetedContext({
      messages: [
        { role: "user", content: "The archive records QUASAR-771." },
        { role: "assistant", content: "Saved." },
        { role: "user", content: "A later note about unrelated inventory." },
        { role: "assistant", content: "Noted." },
        { role: "user", content: "retained question" },
        { role: "assistant", content: "retained answer" },
        { role: "user", content: "Find QUASAR-771." },
      ],
      currentQuery: "Find QUASAR-771",
      contextWindow: 200,
      outputReserve: 20,
      maxRecentTurns: 1,
      strategy: "compact",
      countTokens: async (_prompt, instructions) =>
        instructions?.includes("QUASAR-771") && !instructions.includes("Earlier conversation summary:")
          ? 1000
          : Math.ceil((instructions?.length ?? 0) / 10),
    });

    const relevantIndex = result.instructions.indexOf("QUASAR-771");
    const unrelatedIndex = result.instructions.indexOf("unrelated inventory");
    expect(relevantIndex).toBeGreaterThanOrEqual(0);
    expect(unrelatedIndex).toBeGreaterThanOrEqual(0);
    expect(relevantIndex).toBeLessThan(unrelatedIndex);
  });

  test("keeps artifact pointers explicit when compacting their source messages", async () => {
    const artifactId = "a".repeat(64);
    const result = await prepareBudgetedContext({
      messages: [
        {
          role: "user",
          content: `${"ArchivePaddingToken details ".repeat(55)}[full output stored as artifact ${artifactId}]`,
        },
        { role: "assistant", content: "Archived." },
        { role: "user", content: "retained question" },
        { role: "assistant", content: "retained answer" },
        { role: "user", content: "current question" },
      ],
      contextWindow: 600,
      outputReserve: 100,
      maxRecentTurns: 1,
      strategy: "compact",
      countTokens: async (_prompt, instructions) => {
        if (instructions?.includes("ArchivePaddingToken") && !instructions.includes("Earlier conversation summary:"))
          return 1000;
        return Math.ceil((instructions?.length ?? 0) / 2);
      },
    });

    expect(result.instructions).toContain(`Earlier context is stored as artifact ${artifactId}`);
  });

  test("rejects an oversized mandatory prompt after compaction", async () => {
    await expect(
      prepareBudgetedContext({
        messages: [{ role: "user", content: "a prompt that cannot fit" }],
        contextWindow: 5,
        outputReserve: 2,
        strategy: "compact",
        countTokens: async () => 10,
      }),
    ).rejects.toThrow("exceeds the input budget");
  });

  test("none strategy rejects instead of dropping history", async () => {
    await expect(
      prepareBudgetedContext({
        messages: [
          { role: "user", content: "earlier" },
          { role: "assistant", content: "answer" },
          { role: "user", content: "current" },
        ],
        contextWindow: 20,
        outputReserve: 5,
        strategy: "none",
        countTokens: async () => 30,
      }),
    ).rejects.toThrow("exceeds the input budget");
  });
});

describe("ContextManager.makeContext — validation", () => {
  test("empty messages throws", () => {
    expect(() => makeContext({ messages: [] })).toThrow();
  });

  test("trailing assistant message is rejected (last must be user or tool)", () => {
    expect(() =>
      makeContext({
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "hi back" },
        ],
      }),
    ).toThrow();
  });

  test("trailing user message with no text content throws", () => {
    expect(() => makeContext({ messages: [{ role: "user", content: null }] })).toThrow();
  });
});
