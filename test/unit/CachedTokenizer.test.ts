import { afterEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

let tokenCountCalls = 0;

const { defaultFmServeSocket } = await import("fm-serve-anywhere");
mock.module("fm-serve-anywhere", () => ({
  defaultFmServeSocket,
  countTokens: async (text: string, options?: { instructions?: string }) => {
    tokenCountCalls += 1;
    return { count: text.length + (options?.instructions?.length ?? 0) };
  },
}));

const { CachedTokenizer } = await import("../../src/server/context/tokenizer.js");
const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "fm-tokenizer-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  tokenCountCalls = 0;
});

describe("CachedTokenizer", () => {
  test("uses only the in-memory LRU when no database path is provided", async () => {
    const tokenizer = new CachedTokenizer(1);
    expect(await tokenizer.count("first")).toBe(5);
    expect(await tokenizer.count("first")).toBe(5);
    expect(await tokenizer.count("second")).toBe(6);
    expect(await tokenizer.count("first")).toBe(5);
    expect(tokenCountCalls).toBe(3);
    tokenizer.close();
  });

  test("loads a persisted count in a fresh instance without recounting", async () => {
    const dbPath = join(makeDir(), "token-counts.sqlite");
    const first = new CachedTokenizer(dbPath);
    expect(await first.count("persist me", "instructions")).toBe(22);
    first.close();

    const second = new CachedTokenizer(dbPath);
    expect(await second.count("persist me", "instructions")).toBe(22);
    expect(tokenCountCalls).toBe(1);
    second.close();
  });

  test("prune removes database rows older than seven days", () => {
    const dbPath = join(makeDir(), "token-counts.sqlite");
    const tokenizer = new CachedTokenizer(dbPath);
    const db = new Database(dbPath);
    db.prepare("INSERT INTO token_counts (key, count, accessed_at) VALUES (?, ?, ?)").run(
      "old-entry",
      12,
      0,
    );
    db.prepare("INSERT INTO token_counts (key, count, accessed_at) VALUES (?, ?, unixepoch())").run(
      "fresh-entry",
      34,
    );

    tokenizer.prune();

    expect(db.prepare("SELECT count FROM token_counts WHERE key = ?").get("old-entry")).toBeUndefined();
    expect(db.prepare("SELECT count FROM token_counts WHERE key = ?").get("fresh-entry")).toEqual({
      count: 34,
    });
    db.close();
    tokenizer.close();
  });

  test("close is safe without an opened database", () => {
    const tokenizer = new CachedTokenizer();
    expect(() => tokenizer.close()).not.toThrow();
  });
});
