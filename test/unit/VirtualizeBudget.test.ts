import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { translateMessagesForFm } from "../../src/server/context/backend-adapter.js";
import {
  defaultOutputReserveForWindow,
  resolveContextConfig,
} from "../../src/server/context/config.js";
import { BoundaryEnclosure } from "../../src/server/context/enclosure.js";
import { resolveVirtualizeHops } from "../../src/server/context/hop-loop.js";
import { ContextStore } from "../../src/server/context/store.js";
import {
  type VirtualizedContext,
  VirtualizedRunner,
} from "../../src/server/context/virtualized-runner.js";
import type { OpenAIMessage, OpenAITool } from "../../src/server/openai/index.js";

const WINDOWS = [4096, 8192, 32768];
const SESSION = "budget";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function makeRunner() {
  const dir = mkdtempSync(join(tmpdir(), "fm-server-budget-"));
  const config = resolveContextConfig({ contextCacheDir: dir });
  const store = new ContextStore(config);
  const runner = new VirtualizedRunner(store, config);
  cleanups.push(() => {
    runner.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { runner, store };
}

function render(context: VirtualizedContext) {
  const { prompt, instructions } = translateMessagesForFm(context.messages);
  return { prompt, instructions: `${instructions ?? ""}\n${JSON.stringify(context.tools)}` };
}

async function prepare(
  runner: VirtualizedRunner,
  messages: OpenAIMessage[],
  options: {
    window: number;
    tools?: OpenAITool[];
    charsPerToken?: number;
    maxRecentTurns?: number;
  },
) {
  const inputTokens = options.window - defaultOutputReserveForWindow(options.window);
  let counts = 0;
  const count = (prompt: string, instructions = "") =>
    Math.ceil((prompt.length + instructions.length) / (options.charsPerToken ?? 4));
  const context = await runner.prepareWithinBudget(messages, options.tools ?? [], SESSION, {
    inputTokens,
    render,
    countTokens: async (prompt, instructions) => {
      counts += 1;
      return count(prompt, instructions);
    },
    maxRecentTurns: options.maxRecentTurns,
  });
  const { prompt, instructions } = render(context);
  return {
    context,
    inputTokens,
    prompt,
    text: `${instructions}\n${prompt}`,
    tokens: count(prompt, instructions),
    counts,
  };
}

const user = (content: string): OpenAIMessage => ({ role: "user", content });
const assistant = (content: string): OpenAIMessage => ({ role: "assistant", content });
const toolResult = (id: string, content: string): OpenAIMessage => ({
  role: "tool",
  tool_call_id: id,
  content,
});
const toolCall = (...calls: Array<{ id: string; args: string }>): OpenAIMessage => ({
  role: "assistant",
  content: null,
  tool_calls: calls.map(({ id, args }) => ({
    id,
    type: "function" as const,
    function: { name: "read_file", arguments: args },
  })),
});

function prose(label: string, chars: number): string {
  let text = "";
  for (let line = 1; text.length < chars; line += 1) {
    text += `${label} paragraph ${line} discusses layout, spacing, and naming choices.\n`;
  }
  return text;
}

function chat(turns: number, chars: number): OpenAIMessage[] {
  return Array.from({ length: turns }, (_, index) => [
    user(`Question ${index}: ${prose(`q${index}`, chars)}`),
    assistant(`Answer ${index}: ${prose(`a${index}`, chars)}`),
  ]).flat();
}

/** Every call in the prompt has its results after it, and no result is alone. */
function expectPairsIntact(messages: OpenAIMessage[]) {
  const called = new Set<string>();
  const answered = new Set<string>();
  for (const message of messages) {
    for (const call of message.tool_calls ?? []) called.add(call.id);
    if (message.role === "tool") {
      expect(called.has(message.tool_call_id ?? "")).toBe(true);
      answered.add(message.tool_call_id ?? "");
    }
  }
  expect([...answered].sort()).toEqual([...called].sort());
}

describe("virtualize token budget", () => {
  for (const window of WINDOWS) {
    test(`fits a long agent session into ${window} tokens`, async () => {
      const { runner } = makeRunner();
      const messages: OpenAIMessage[] = [
        { role: "system", content: "You are a coding agent." },
        ...chat(30, 2_000),
        user("Read the settings files and report the port."),
        ...Array.from({ length: 12 }, (_, index) => [
          toolCall({ id: `call_${index}`, args: `{"path":"settings/${index}.txt"}` }),
          toolResult(`call_${index}`, `port-${index}\n${prose(`file${index}`, 3_000)}`),
        ]).flat(),
      ];
      const result = await prepare(runner, messages, { window });
      expect(result.tokens).toBeLessThan(result.inputTokens);
      expect(result.context.compactedMessages).toBeGreaterThan(0);
      expect(result.text).toContain("You are a coding agent.");
      expect(result.text).toContain("Read the settings files and report the port.");
      expect(result.text).toContain("port-11");
      expect(result.text).toContain("settings/11.txt");
      expectPairsIntact(result.context.messages);
    });

    test(`leaves a short conversation unchanged at ${window} tokens`, async () => {
      const { runner } = makeRunner();
      const messages = [
        user("Where is the config?"),
        toolCall({ id: "call_1", args: '{"path":"config.json"}' }),
        toolResult("call_1", '{"port":8080}'),
        assistant("It is in config.json."),
        user("Which port does it set?"),
      ];
      const result = await prepare(runner, messages, { window });
      expect(result.context.compactedMessages).toBe(0);
      expect(result.context.messages.filter((message) => message.role !== "system")).toEqual(
        messages,
      );
      expect(result.text).not.toContain("Earlier context is stored as artifact");
      expect(result.counts).toBe(1);
    });
  }

  test("keeps more history on a larger window", async () => {
    const messages = [...chat(30, 2_000), user("Summarize the decisions.")];
    const evicted: number[] = [];
    for (const window of WINDOWS) {
      const { runner } = makeRunner();
      evicted.push((await prepare(runner, messages, { window })).context.compactedMessages);
    }
    expect(evicted[0]).toBeGreaterThan(evicted[1] ?? 0);
    expect(evicted[1]).toBeGreaterThan(evicted[2] ?? 0);
  });

  test("tool schemas and system text count against the budget", async () => {
    const messages = [...chat(12, 1_200), user("Summarize the decisions.")];
    const tools: OpenAITool[] = Array.from({ length: 12 }, (_, index) => ({
      type: "function",
      function: {
        name: `tool_${index}`,
        description: `Runs step ${index} of the release checklist and reports its status.`,
        parameters: { type: "object", properties: { target: { type: "string" } } },
      },
    }));
    const plain = await prepare(makeRunner().runner, messages, { window: 8192 });
    const loaded = await prepare(
      makeRunner().runner,
      [{ role: "system", content: prose("policy", 4_000) }, ...messages],
      { window: 8192, tools },
    );
    expect(loaded.tokens).toBeLessThan(loaded.inputTokens);
    expect(loaded.context.compactedMessages).toBeGreaterThan(plain.context.compactedMessages);
  });

  test("keeps parallel calls with all of their results, or evicts them together", async () => {
    const { runner, store } = makeRunner();
    const old = [
      toolCall(
        { id: "old_a", args: '{"path":"old/alpha.txt"}' },
        { id: "old_b", args: '{"path":"old/beta.txt"}' },
      ),
      toolResult("old_a", `ALPHA-RESULT\n${prose("alpha", 3_000)}`),
      toolResult("old_b", `BETA-RESULT\n${prose("beta", 3_000)}`),
    ];
    const messages = [
      user("Read the old files."),
      ...old,
      assistant("Done."),
      ...chat(6, 1_500),
      user("Read the new files."),
      toolCall(
        { id: "new_a", args: '{"path":"new/alpha.txt"}' },
        { id: "new_b", args: '{"path":"new/beta.txt"}' },
      ),
      toolResult("new_a", "new alpha contents"),
      toolResult("new_b", "new beta contents"),
    ];
    const result = await prepare(runner, messages, { window: 4096 });
    expect(result.tokens).toBeLessThan(result.inputTokens);
    expectPairsIntact(result.context.messages);
    expect(result.text).toContain("new/alpha.txt");
    expect(result.text).toContain("new alpha contents");
    expect(result.text).toContain("new beta contents");

    const hit = store.search("old alpha beta", 10, SESSION).find((entry) => entry.body.includes("ALPHA-RESULT"));
    expect(hit?.body).toContain("old/alpha.txt");
    const artifact = hit ? store.get(hit.id, SESSION) : undefined;
    expect(artifact).toContain("BETA-RESULT");
    expect(artifact).toContain("old/alpha.txt");
    expect(artifact).toContain("old/beta.txt");
  });

  test("shortens an oversized current result and keeps the original inspectable", async () => {
    const { runner, store } = makeRunner();
    const output = `${prose("head", 40_000)}NEEDLE-7731\n${prose("tail", 40_000)}`;
    const messages = [
      user("Read notes.txt and tell me its last section."),
      toolCall({ id: "call_1", args: '{"path":"notes.txt"}' }),
      toolResult("call_1", output),
    ];
    const result = await prepare(runner, messages, { window: 4096 });
    expect(result.tokens).toBeLessThan(result.inputTokens);
    expectPairsIntact(result.context.messages);
    const id = result.text.match(/full output stored as artifact ([a-f0-9]{64})/)?.[1] ?? "";
    expect(store.get(id, SESSION)).toContain("NEEDLE-7731");
    expect(store.get(id, SESSION)).toContain("notes.txt");
    expect(store.get(id, "another-session")).toBeFalsy();
  });

  test("lists evicted turns that ccr_inspect can open only in the same session", async () => {
    const { runner, store } = makeRunner();
    const messages = [
      user("The staging password hint is ORCHID-42."),
      assistant("Noted."),
      ...chat(12, 1_500),
      user("Continue with the layout."),
    ];
    const result = await prepare(runner, messages, { window: 4096 });
    expect(
      result.context.messages.some((message) => message.content === messages[0]?.content),
    ).toBe(false);
    const catalogId = result.text.match(
      /Earlier context is stored as artifact ([a-f0-9]{64})/,
    )?.[1];
    const catalog = store.get(catalogId ?? "", SESSION) ?? "";
    const ids = [...catalog.matchAll(/artifact ([a-f0-9]{64})/g)].map((match) => match[1] ?? "");
    expect(ids).toHaveLength(result.context.compactedMessages);
    const inspect = (session: string) =>
      ids
        .map((id) =>
          new BoundaryEnclosure(store, session).execute("ccr_inspect", JSON.stringify({ id })),
        )
        .join("\n");
    expect(inspect(SESSION)).toContain("ORCHID-42");
    expect(inspect("another-session")).not.toContain("ORCHID-42");

    const recalled = await prepare(
      runner,
      [...messages, assistant("Done."), user("What was the staging password hint?")],
      { window: 4096 },
    );
    expect(recalled.tokens).toBeLessThan(recalled.inputTokens);
    expect(recalled.text).toContain("ORCHID-42");
  });

  test("converges when the tokenizer is denser than the first guess", async () => {
    const { runner } = makeRunner();
    const messages = [...chat(40, 2_000), user("Summarize the decisions.")];
    const result = await prepare(runner, messages, { window: 8192, charsPerToken: 1.7 });
    expect(result.tokens).toBeLessThan(result.inputTokens);
    expect(result.tokens).toBeGreaterThan(result.inputTokens * 0.4);
    expect(result.counts).toBeLessThanOrEqual(7);
  });

  test("an explicit turn cap still limits history on a large window", async () => {
    const { runner } = makeRunner();
    const messages = [...chat(8, 200), user("Summarize the decisions.")];
    const result = await prepare(runner, messages, { window: 32768, maxRecentTurns: 2 });
    const kept = result.context.messages.filter((message) => message.role !== "system");
    expect(kept).toEqual(messages.slice(-5));
  });

  test("returns an over-budget minimum so the route can reject it", async () => {
    const { runner } = makeRunner();
    const latest = user(prose("request", 40_000));
    const result = await prepare(runner, [...chat(4, 1_000), latest], { window: 4096 });
    expect(result.tokens).toBeGreaterThan(result.inputTokens);
    expect(result.prompt).toBe(String(latest.content));
  });

  test("sends the request unchanged when only the hop room is missing", async () => {
    const { runner } = makeRunner();
    const messages = [user("Old note."), assistant("Noted."), user(prose("request", 10_900))];
    const result = await prepare(runner, messages, { window: 4096 });
    expect(result.tokens).toBeLessThanOrEqual(result.inputTokens);
    expect(result.tokens).toBeGreaterThan(result.inputTokens - 300);
    expect(result.context.compactedMessages).toBe(0);
  });

  // Hashes and code can tokenize more densely than 4 characters per token.
  for (const charsPerToken of [4, 3]) {
    for (const parallel of [1, 3]) {
      test(`leaves a 4k hop useful room: ${parallel} call(s), ${charsPerToken} chars/token`, async () => {
        const { runner, store } = makeRunner();
        const paths = Array.from({ length: parallel }, (_, index) => `logs/${index}.txt`);
        const messages = [
          ...chat(4, 1_000),
          user("Read the logs and report the failure."),
          ...paths.flatMap((path, index) => [
            toolCall({ id: `call_${index}`, args: `{"path":"${path}"}` }),
            toolResult(`call_${index}`, prose(`log${index}`, 30_000)),
          ]),
        ];
        const result = await prepare(runner, messages, { window: 4096, charsPerToken });
        const ids = [...result.text.matchAll(/artifact ([a-f0-9]{64})/g)]
          .map((match) => match[1] ?? "")
          .filter((id, index, all) => all.indexOf(id) === index)
          .filter((id) => store.get(id, SESSION)?.includes("logs/"))
          .slice(-parallel);
        expect(ids).toHaveLength(parallel);

        const { prompt, instructions } = render(result.context);
        const count = (text: string) =>
          Math.ceil((text.length + instructions.length) / charsPerToken);
        const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
        const inspect = JSON.stringify({
          tool_calls: ids.map((id, index) => ({
            id: `hop_${index}`,
            type: "function",
            function: { name: "ccr_inspect", arguments: JSON.stringify({ id }) },
          })),
        });
        const followups: string[] = [];
        await resolveVirtualizeHops({
          initial: { content: inspect, finishReason: "stop", usage },
          prompt,
          maxInternalHops: 4,
          enclosure: new BoundaryEnclosure(store, SESSION),
          inputBudget: result.inputTokens,
          countTokens: async (text) => count(text),
          infer: async (text) => {
            followups.push(text);
            return { content: "done", finishReason: "stop", usage };
          },
        });
        const followup = followups[0] ?? "";
        expect(count(followup)).toBeLessThanOrEqual(result.inputTokens);
        expect(followup.startsWith(`The user asked: ${prompt}`)).toBe(true);
        const rows = followup
          .split("\n")
          .filter((line) => /^(ccr_inspect: )?\d+(\+\d+)?: /.test(line));
        expect(rows.join("\n").length).toBeGreaterThan(parallel === 1 ? 1_000 : 600);
        // One notice per artifact: the hop pages the original, not the excerpt.
        expect(followup.match(/\[Result truncated:/g)).toHaveLength(parallel);
      });
    }
  }
});
