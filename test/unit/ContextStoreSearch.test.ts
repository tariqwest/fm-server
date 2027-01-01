import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { resolveContextConfig } from "../../src/server/context/config.js";
import { ContextStore } from "../../src/server/context/store.js";

const dirs: string[] = [];
const stores: ContextStore[] = [];

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), "fm-context-search-"));
  dirs.push(dir);
  const store = new ContextStore(
    resolveContextConfig({ contextCacheDir: dir, contextMaxRamMb: 2, contextMaxDiskMb: 2 }),
  );
  stores.push(store);
  return { dir, store };
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("ContextStore passage search", () => {
  test("splits long turn bodies into passages at sentence boundaries", () => {
    const { store } = makeStore();
    const first = `Opening fact ${"padding ".repeat(35)}.`;
    const second = "Distinctive final passage marker.";
    const id = store.put(`${first} ${second}`);

    const hits = store.searchPassages("Distinctive final passage marker");

    expect(hits).toHaveLength(1);
    expect(hits[0].id).toBe(id);
    expect(hits[0].passage).toBe(second);
    expect(hits[0].passage.length).toBeLessThanOrEqual(400);
  });

  test("searchPassages returns passage text rather than the full turn body", () => {
    const { store } = makeStore();
    const body = `${"irrelevant background ".repeat(15)}. SearchableEndingPhrase.`;
    const id = store.put(body);

    const [hit] = store.searchPassages("SearchableEndingPhrase");

    expect(hit.id).toBe(id);
    expect(hit.passage).toContain("SearchableEndingPhrase");
    expect(hit.passage).not.toBe(body);
    expect(store.search("SearchableEndingPhrase")[0]).toEqual({
      id,
      body: hit.passage,
      score: hit.score,
    });
  });

  test("filters stop words without suppressing meaningful query terms", () => {
    const { store } = makeStore();
    store.put("Quartz is hidden behind the north panel.");
    store.put("The document says this and that, but nothing else.");

    const hits = store.searchPassages("the is and Quartz");

    expect(hits).toHaveLength(1);
    expect(hits[0].passage).toContain("Quartz");
    expect(store.searchPassages("the is and")).toEqual([]);
  });

  test("boosts an exact identifier hit over token-only matches", () => {
    const { store } = makeStore();
    const identifierBody = "The implementation lives at src/server/ContextBudget.ts.";
    store.put(identifierBody);
    store.put(
      "src server ContextBudget ts are repeated separately: src server ContextBudget ts src server ContextBudget ts.",
    );

    const hits = store.searchPassages("src/server/ContextBudget.ts");

    expect(hits[0].passage).toBe(identifierBody);
  });

  test("deduplicates matching passages by turn id and retains the best passage", () => {
    const { store } = makeStore();
    const multiPassageId = store.put(
      "Needle appears in the first passage.\n\nNeedle appears in the second passage.",
    );
    const anotherId = store.put("A single passage also contains Needle.");

    const hits = store.searchPassages("Needle", 2);

    expect(hits).toHaveLength(2);
    expect(new Set(hits.map((hit) => hit.id)).size).toBe(2);
    expect(hits.map((hit) => hit.id)).toContain(multiPassageId);
    expect(hits.map((hit) => hit.id)).toContain(anotherId);
  });

  test("reindexes existing turn blobs on schema upgrade", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-context-search-v1-"));
    dirs.push(dir);
    const blobsDir = join(dir, "blobs");
    const body = "Previously stored turn has ReindexMarker.";
    const id = "legacy-turn-id";
    const db = new Database(join(dir, "context.sqlite"));
    db.exec(`CREATE TABLE blobs (
      session_id TEXT NOT NULL,
      id TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      PRIMARY KEY (session_id, id)
    )`);
    db.prepare("INSERT INTO blobs VALUES (?, ?, ?, ?, ?)").run("legacy", id, body.length, 1, "turn");
    db.close();
    await Bun.write(join(dir, "placeholder"), "");
    rmSync(join(dir, "placeholder"));
    const { mkdirSync } = await import("node:fs");
    mkdirSync(blobsDir, { recursive: true });
    writeFileSync(join(blobsDir, id), body);

    const store = new ContextStore(
      resolveContextConfig({ contextCacheDir: dir, contextMaxRamMb: 2, contextMaxDiskMb: 2 }),
    );
    stores.push(store);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(store.searchPassages("ReindexMarker", 8, "legacy").map((hit) => hit.id)).toContain(id);
  });
});
