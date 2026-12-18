import { describe, expect, test } from "bun:test";
import type { OpenAIMessage } from "../../src/server/openai/index.js";
import { prepareBudgetedContext } from "../../src/server/session/ContextBudget.js";
import { compressMessages } from "../../src/server/session/PromptCompressor.js";

describe("PromptCompressor — off mode", () => {
  test("passes messages through untouched with zero stats", () => {
    const messages: OpenAIMessage[] = [
      { role: "system", content: "  Be   brief.  \n\n\n" },
      { role: "user", content: "in order to test please" },
    ];
    const result = compressMessages(messages, "off");
    expect(result.messages).toBe(messages);
    expect(result.stats.messagesChanged).toBe(0);
    expect(result.stats.textPartsChanged).toBe(0);
  });
});

describe("PromptCompressor — lite mode", () => {
  test("collapses whitespace and blank-line runs", () => {
    const result = compressMessages(
      [{ role: "user", content: "hello   world\n\n\n\nsecond   line  " }],
      "lite",
    );
    expect(result.messages[0].content).toBe("hello world\n\nsecond line");
    expect(result.stats.messagesChanged).toBe(1);
  });

  test("dedupes consecutive identical system messages", () => {
    const messages: OpenAIMessage[] = [
      { role: "system", content: "Be brief." },
      { role: "system", content: "Be brief." },
      { role: "user", content: "hi" },
    ];
    const result = compressMessages(messages, "lite");
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0]).toEqual({ role: "system", content: "Be brief." });
    expect(result.messages[1]).toEqual({ role: "user", content: "hi" });
    expect(result.stats.messagesChanged).toBe(1);
  });

  test("dedupes repeated paragraphs within a system message", () => {
    const result = compressMessages(
      [{ role: "system", content: "Rule one.\n\nRule two.\n\nRule one." }],
      "lite",
    );
    expect(result.messages[0].content).toBe("Rule one.\n\nRule two.");
  });

  test("preserves JSON documents verbatim", () => {
    const json = '{"a":  1, "b": [1,2,3]}';
    const result = compressMessages([{ role: "tool", content: json }], "lite");
    expect(result.messages[0].content).toBe(json);
  });

  test("preserves tool_calls arguments and pairing", () => {
    const messages: OpenAIMessage[] = [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "lookup", arguments: "{  }" } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "result" },
    ];
    const result = compressMessages(messages, "lite");
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0].tool_calls?.[0].function.arguments).toBe("{  }");
    expect(result.messages[1].tool_call_id).toBe("call_1");
  });

  test("does not mutate input messages", () => {
    const messages: OpenAIMessage[] = [{ role: "user", content: "a   b" }];
    compressMessages(messages, "lite");
    expect(messages[0].content).toBe("a   b");
  });
});

describe("PromptCompressor — filler mode", () => {
  test("removes filler phrases on assistant/user text", () => {
    const result = compressMessages(
      [
        { role: "user", content: "in order to fix this, please actually check." },
        { role: "assistant", content: "basically due to the fact that it broke" },
        { role: "user", content: "ok" },
      ],
      "filler",
    );
    expect(result.messages[0].content).toBe("to fix this, check.");
    expect(result.messages[1].content).toBe("because it broke");
  });

  test("leaves the final user message untouched in filler mode", () => {
    const result = compressMessages(
      [
        { role: "user", content: "earlier" },
        { role: "assistant", content: "answer" },
        { role: "user", content: "in order to be safe please do not change me" },
      ],
      "filler",
    );
    expect(result.messages[2].content).toBe("in order to be safe please do not change me");
  });

  test("leaves fenced code blocks and indented code lines untouched", () => {
    const content = [
      "please review this:",
      "```",
      "in order to run",
      "```",
      "  in order to indent",
    ].join("\n");
    const result = compressMessages([{ role: "assistant", content }], "filler");
    expect(result.messages[0].content).toContain("in order to run");
    expect(result.messages[0].content).toContain("  in order to indent");
    expect(result.messages[0].content).toContain("review this:");
  });

  test("does not rewrite system messages with filler rules", () => {
    const result = compressMessages(
      [{ role: "system", content: "in order to comply, please follow." }],
      "filler",
    );
    expect(result.messages[0].content).toBe("in order to comply, please follow.");
  });

  test("handles array content parts and drops empty collapsed text parts", () => {
    const result = compressMessages(
      [
        {
          role: "assistant",
          content: [
            { type: "text", text: "please" },
            { type: "text", text: "in order to help" },
          ],
        },
      ],
      "filler",
    );
    const content = result.messages[0].content;
    expect(Array.isArray(content)).toBe(true);
    if (Array.isArray(content)) {
      expect(content.every((p) => p.type === "text" && p.text.length > 0)).toBe(true);
    }
  });
});

describe("PromptCompressor — compression reduces length before budgeting", () => {
  test("lowers character count for verbose whitespace-heavy input", () => {
    const verbose = Array.from({ length: 50 }, () => "spam   spam    spam").join("\n\n\n");
    const result = compressMessages([{ role: "user", content: verbose }], "lite");
    expect(result.stats.charsAfter).toBeLessThan(result.stats.charsBefore);
  });

  test("compressed messages fit budget without dropping history where raw would compact", async () => {
    const verbose = Array.from({ length: 25 }, () => "a   b   c").join("\n\n\n");
    const messages: OpenAIMessage[] = [
      { role: "user", content: verbose },
      { role: "assistant", content: "ok" },
      { role: "user", content: "short" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "final question" },
    ];
    const countTokens = async (prompt: string, instructions?: string) =>
      Math.ceil(`${instructions ?? ""} ${prompt}`.length / 4);
    const compressed = compressMessages(messages, "lite");
    const raw = await prepareBudgetedContext({
      messages,
      contextWindow: 80,
      outputReserve: 10,
      maxRecentTurns: 1,
      strategy: "compact",
      countTokens,
    });
    const lite = await prepareBudgetedContext({
      messages: compressed.messages,
      contextWindow: 80,
      outputReserve: 10,
      maxRecentTurns: 1,
      strategy: "compact",
      countTokens,
    });
    expect(raw.compactedMessages).toBeGreaterThan(0);
    expect(lite.compactedMessages).toBe(0);
  });
});
