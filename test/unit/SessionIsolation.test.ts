import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveContextConfig } from "../../src/server/context/config.js";
import { BoundaryEnclosure } from "../../src/server/context/enclosure.js";
import {
  PROCESS_DEFAULT_SESSION_ID,
  hashFirstSystemUserPair,
  resolveContextSessionId,
} from "../../src/server/context/session-id.js";
import { ContextStore } from "../../src/server/context/store.js";
import { VirtualizedRunner } from "../../src/server/context/virtualized-runner.js";

const dirs: string[] = [];

function makeStore() {
  const path = mkdtempSync(join(tmpdir(), "fm-server-session-"));
  dirs.push(path);
  const config = resolveContextConfig({
    contextCacheDir: path,
    contextMaxDiskMb: 2,
    contextMaxRamMb: 2,
    contextMaxRecentTurns: 1,
  });
  return { config, store: new ContextStore(config) };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("CCR session identity", () => {
  test("prefers the header, then the body, then the first system+user hash", () => {
    const messages = [
      { role: "system" as const, content: "You are a coding agent." },
      { role: "user" as const, content: "Fix the build." },
    ];
    expect(
      resolveContextSessionId({
        header: "header-session",
        body: "body-session",
        messages,
      }).sessionId,
    ).toBe("header-session");
    expect(resolveContextSessionId({ body: "body-session", messages }).sessionId).toBe(
      "body-session",
    );
    expect(resolveContextSessionId({ messages }).sessionId).toBe(hashFirstSystemUserPair(messages));
  });

  test("falls back to the process default when no identity is available", () => {
    const resolved = resolveContextSessionId({
      messages: [{ role: "tool", content: "ok", tool_call_id: "call_1" }],
    });
    expect(resolved.sessionId).toBe(PROCESS_DEFAULT_SESSION_ID);
  });
});

describe("CCR session isolation", () => {
  test("search, list, and get stay inside one session", () => {
    const { store } = makeStore();
    const secret = "warehouse code WH-4417 belongs to session alpha";
    const id = store.put(secret, "turn", "alpha");
    store.indexTurn(id, secret, "alpha");

    expect(store.get(id, "alpha")).toBe(secret);
    expect(store.get(id, "beta")).toBeUndefined();
    expect(store.search("WH-4417", 5, "alpha")).toHaveLength(1);
    expect(store.search("WH-4417", 5, "beta")).toHaveLength(0);
    expect(store.listArtifactIds("alpha")).toContain(id);
    expect(store.listArtifactIds("beta")).toEqual([]);
    store.close();
  });

  test("ccr_inspect cannot read another session's hash", () => {
    const { store } = makeStore();
    const id = store.put("session alpha artifact", "turn", "alpha");
    const alpha = new BoundaryEnclosure(store, "alpha");
    const beta = new BoundaryEnclosure(store, "beta");
    expect(alpha.execute("ccr_inspect", JSON.stringify({ id }))).toContain(
      "session alpha artifact",
    );
    expect(beta.execute("ccr_inspect", JSON.stringify({ id }))).toContain("is not available");
    expect(beta.execute("memory_search", JSON.stringify({ query: "artifact" }))).toBe("[]");
    store.close();
  });

  test("virtualize prepare does not recall another session's spilled turns", () => {
    const { config, store } = makeStore();
    const runner = new VirtualizedRunner(store, config);
    runner.prepare(
      [
        { role: "user", content: "Remember token ALPHA-SECRET-991" },
        { role: "assistant", content: "stored" },
        { role: "user", content: "later question" },
      ],
      [],
      "alpha",
    );
    const recalled = runner.prepare(
      [{ role: "user", content: "What was the stored token?" }],
      [],
      "beta",
    );
    const text = recalled.messages
      .map((message) => (typeof message.content === "string" ? message.content : ""))
      .join("\n");
    expect(text).not.toContain("ALPHA-SECRET-991");
    const sameSession = runner.prepare(
      [{ role: "user", content: "What was the stored token?" }],
      [],
      "alpha",
    );
    const sameText = sameSession.messages
      .map((message) => (typeof message.content === "string" ? message.content : ""))
      .join("\n");
    expect(sameText).toContain("ALPHA-SECRET-991");
    runner.close();
  });

  test("per-turn compaction artifacts stay inside one session and remain inspectable by id", () => {
    const { config, store } = makeStore();
    const runner = new VirtualizedRunner(store, { ...config, maxRecentTurns: 1 });
    const prepared = runner.prepare(
      [
        { role: "user", content: "Shipment 8811 from vendor Meridian arrived on day 2." },
        { role: "assistant", content: "noted first shipment" },
        { role: "user", content: "Shipment 8847 from vendor Meridian arrived on day 8." },
        { role: "assistant", content: "noted last shipment" },
        { role: "user", content: "recent question" },
        { role: "assistant", content: "recent answer" },
        { role: "user", content: "current" },
      ],
      [],
      "alpha",
    );
    const summary = prepared.messages.find(
      (message) =>
        typeof message.content === "string" &&
        message.content.includes("Earlier context is stored as artifact"),
    );
    const ids = [...String(summary?.content).matchAll(/artifact ([a-f0-9]{64})/g)].map(
      (match) => match[1] ?? "",
    );
    expect(ids.length).toBeGreaterThan(1);
    expect(store.listArtifactIds("alpha").length).toBeGreaterThan(0);
    expect(store.listArtifactIds("beta")).toEqual([]);
    const alpha = new BoundaryEnclosure(store, "alpha");
    const beta = new BoundaryEnclosure(store, "beta");
    const inspected = ids
      .map((id) => alpha.execute("ccr_inspect", JSON.stringify({ id, start: 1, end: 20 })))
      .join("\n");
    expect(inspected).toContain("Shipment 8811 from vendor Meridian arrived on day 2.");
    expect(inspected).toContain("Shipment 8847 from vendor Meridian arrived on day 8.");
    for (const id of ids) {
      expect(beta.execute("ccr_inspect", JSON.stringify({ id }))).toContain("is not available");
    }
    runner.close();
  });
});
