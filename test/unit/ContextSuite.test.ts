// ============================================================================
// ContextSuite.test.ts — Deterministic fidelity tests for prompt compression
// and context virtualization. No model calls: these assert that the suite's
// facts survive the pipeline and that absent information is never fabricated
// into the prepared context.
// ============================================================================

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { translateMessagesForFm } from "../../src/server/context/backend-adapter.js";
import { resolveContextConfig } from "../../src/server/context/config.js";
import { ContextStore } from "../../src/server/context/store.js";
import { VirtualizedRunner } from "../../src/server/context/virtualized-runner.js";
import type { OpenAIMessage } from "../../src/server/openai/index.js";
import {
  type PromptCompressionMode,
  compressMessages,
} from "../../src/server/session/PromptCompressor.js";
import {
  CONTEXT_SUITE,
  type ContextCase,
  estimatedChars,
  suiteCase,
} from "../support/context-suite.js";

const dirs: string[] = [];

function makePipeline(maxRecentTurns = 1): {
  store: ContextStore;
  runner: VirtualizedRunner;
} {
  const contextCacheDir = mkdtempSync(join(tmpdir(), "fm-server-suite-"));
  dirs.push(contextCacheDir);
  const config = resolveContextConfig({
    contextCacheDir,
    contextWindow: 32768,
    contextOutputReserve: 1000,
    contextMaxRecentTurns: maxRecentTurns,
    contextMaxRamMb: 2,
    contextMaxDiskMb: 2,
  });
  const store = new ContextStore(config);
  return { store, runner: new VirtualizedRunner(store, config) };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function messagesText(messages: OpenAIMessage[]): string {
  return messages
    .map((message) => (typeof message.content === "string" ? message.content : ""))
    .join("\n");
}

interface FactSurface {
  fact: string;
  inPrompt: boolean;
  inArtifact: boolean;
  searchRank: number | null;
}

function surfaces(store: ContextStore, testCase: ContextCase, promptText: string): FactSurface[] {
  const artifacts = store
    .listArtifactIds()
    .map((id) => store.get(id) ?? "")
    .join("\n");
  const hits = store.search(testCase.query, 5);
  return testCase.facts.map((fact) => ({
    fact,
    inPrompt: promptText.includes(fact),
    inArtifact: artifacts.includes(fact),
    searchRank: hits.findIndex((hit) => hit.body.includes(fact)),
  }));
}

function preparedText(runner: VirtualizedRunner, testCase: ContextCase): string {
  const prepared = runner.prepare(testCase.messages);
  const translated = translateMessagesForFm(prepared.messages);
  return `${translated.instructions ?? ""}\n${translated.prompt}`;
}

describe("context suite — virtualized context keeps facts reachable", () => {
  for (const testCase of CONTEXT_SUITE) {
    test(`${testCase.id} (${testCase.category})`, () => {
      const { runner, store } = makePipeline();
      const prepared = runner.prepare(testCase.messages);
      const translated = translateMessagesForFm(prepared.messages);
      const promptText = `${translated.instructions ?? ""}\n${translated.prompt}`;

      const factSurfaces = surfaces(store, testCase, promptText);
      const missing = factSurfaces.filter((surface) => !surface.inPrompt && !surface.inArtifact);
      expect(missing.map((surface) => surface.fact)).toEqual([]);

      for (const forbidden of testCase.forbidden) {
        expect(promptText).not.toContain(forbidden);
      }

      // Long histories with maxRecentTurns=1 must actually compact, otherwise
      // this test would not exercise the virtualization path.
      if (testCase.messages.length > 4) {
        expect(prepared.compactedMessages).toBeGreaterThan(0);
      }
    });
  }
});

describe("context suite — retrieval surface", () => {
  for (const id of ["retrieval-head", "retrieval-middle", "retrieval-tail"]) {
    test(`${id} is discoverable through memory search`, () => {
      const { runner, store } = makePipeline();
      const testCase = suiteCase(id);
      const promptText = preparedText(runner, testCase);
      const searchable = store
        .search(testCase.query, 5)
        .some((hit) => hit.body.includes("WH-4417"));
      expect(searchable || promptText.includes("WH-4417")).toBe(true);
    });
  }

  test("every suite fact is either in the prompt, memory search, or a stored artifact", () => {
    for (const testCase of CONTEXT_SUITE) {
      const { runner, store } = makePipeline();
      const promptText = preparedText(runner, testCase);
      const hits = store.search(testCase.query, 5).map((hit) => hit.body);
      const artifacts = store
        .listArtifactIds()
        .map((id) => store.get(id) ?? "")
        .join("\n");
      for (const fact of testCase.facts) {
        const reachable =
          promptText.includes(fact) ||
          hits.some((body) => body.includes(fact)) ||
          artifacts.includes(fact);
        expect({ case: testCase.id, fact, reachable }).toEqual({
          case: testCase.id,
          fact,
          reachable: true,
        });
      }
    }
  });
});

describe("context suite — compaction recall", () => {
  test("a needle in dropped history expands on the next request", () => {
    const { runner } = makePipeline();
    const testCase = suiteCase("retrieval-head");
    const first = runner.prepare(testCase.messages);
    const pointer = first.messages.find(
      (message) =>
        typeof message.content === "string" &&
        message.content.includes("Earlier context is stored as artifact"),
    );
    expect(pointer).toBeDefined();
    if (!pointer) return;

    const recalled = runner.prepare([pointer, { role: "user", content: testCase.query }]);
    const translated = translateMessagesForFm(recalled.messages);
    expect(translated.instructions).toContain("proactive_memory");
    expect(translated.instructions).toContain("WH-4417");
  });

  test("preparation is deterministic for identical store state", () => {
    const testCase = suiteCase("multi-fact-projects");
    const first = makePipeline();
    const second = makePipeline();
    const firstRun = first.runner.prepare(testCase.messages);
    const secondRun = second.runner.prepare(testCase.messages);
    expect(JSON.stringify(secondRun.messages)).toBe(JSON.stringify(firstRun.messages));
    expect(secondRun.compactedMessages).toBe(firstRun.compactedMessages);
  });
});

describe("context suite — prompt compression fidelity", () => {
  const modes: PromptCompressionMode[] = ["lite", "filler"];

  for (const testCase of CONTEXT_SUITE) {
    test(`${testCase.id} survives lite and filler`, () => {
      for (const mode of modes) {
        const result = compressMessages(testCase.messages, mode);
        const text = messagesText(result.messages);
        for (const fact of testCase.facts) {
          expect(text).toContain(fact);
        }
        for (const forbidden of testCase.forbidden) {
          expect(text).not.toContain(forbidden);
        }
        expect(result.stats.charsAfter).toBeLessThanOrEqual(result.stats.charsBefore);
      }
    });
  }

  test("filler mode leaves fenced code and JSON payloads byte-identical", () => {
    const code = "```\nin order to run tests, please wait.\n```";
    const json = '{"note":"in order to test","count":3}';
    const messages: OpenAIMessage[] = [
      { role: "assistant", content: `Context:\n${code}` },
      { role: "tool", content: json },
      { role: "user", content: "plain question" },
    ];
    const result = compressMessages(messages, "filler");
    expect(result.messages[0]?.content).toContain(code);
    expect(result.messages[1]?.content).toBe(json);
  });

  test("filler mode does not rewrite the system instruction", () => {
    const system = "In order to comply, please follow the rules.";
    const result = compressMessages([{ role: "system", content: system }], "filler");
    expect(result.messages[0]?.content).toBe(system);
  });

  test("exact identifiers are never rewritten", () => {
    const testCase = suiteCase("exact-quote-incident");
    for (const mode of modes) {
      const result = compressMessages(testCase.messages, mode);
      const text = messagesText(result.messages);
      expect(text).toContain("INC-2026-0042-XY");
      expect(text).toContain("Kowalczyk");
      expect(text).toContain("fd_watchdog_timeout");
    }
  });
});

describe("context suite — deterministic scorecard", () => {
  test("reports context size and fact retention per case", () => {
    const rows = ["case                       category    chars  prompt  kept  search"];
    for (const testCase of CONTEXT_SUITE) {
      const { runner, store } = makePipeline();
      const promptText = preparedText(runner, testCase);
      const factSurfaces = surfaces(store, testCase, promptText);
      const kept = factSurfaces.filter((surface) => surface.inPrompt).length;
      const searchable = factSurfaces.filter((surface) => surface.searchRank >= 0).length;
      rows.push(
        [
          testCase.id.padEnd(26),
          testCase.category.padEnd(11),
          String(estimatedChars(testCase)).padStart(5),
          String(promptText.length).padStart(7),
          `${kept}/${testCase.facts.length}`.padStart(5),
          `${searchable}/${testCase.facts.length}`.padStart(7),
        ].join(" "),
      );
    }
    console.log(`\n${rows.join("\n")}\n`);
    expect(rows.length).toBe(CONTEXT_SUITE.length + 1);
  });
});
