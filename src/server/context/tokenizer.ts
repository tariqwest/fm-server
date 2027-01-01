import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { countTokens as countFmServeTokens } from "fm-serve-anywhere";

export class CachedTokenizer {
  private readonly counts = new Map<string, number>();
  private readonly db?: Database.Database;
  private countCalls = 0;
  private readonly pruneInterval = 500;

  constructor();
  constructor(dbPath: string, maxEntries?: number);
  constructor(maxEntries: number);
  constructor(dbPathOrMaxEntries?: string | number, configuredMaxEntries = 30_000) {
    const dbPath = typeof dbPathOrMaxEntries === "string" ? dbPathOrMaxEntries : undefined;
    this.maxEntries =
      typeof dbPathOrMaxEntries === "number" ? dbPathOrMaxEntries : configuredMaxEntries;
    if (dbPath) {
      mkdirSync(dirname(dbPath), { recursive: true });
      this.db = new Database(dbPath);
      this.db.pragma("journal_mode = WAL");
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS token_counts (
          key TEXT PRIMARY KEY,
          count INTEGER NOT NULL,
          accessed_at INTEGER NOT NULL
        )
      `);
      this.readPersistentCount = this.db.prepare("SELECT count FROM token_counts WHERE key = ?");
      this.touchPersistentCount = this.db.prepare(
        "UPDATE token_counts SET accessed_at = unixepoch() WHERE key = ?",
      );
      this.writePersistentCount = this.db.prepare(
        "INSERT OR REPLACE INTO token_counts (key, count, accessed_at) VALUES (?, ?, unixepoch())",
      );
      this.prunePersistentCounts = this.db.prepare(
        "DELETE FROM token_counts WHERE accessed_at < unixepoch() - 604800",
      );
    }
  }

  private readonly maxEntries: number;
  private readonly readPersistentCount?: Database.Statement;
  private readonly touchPersistentCount?: Database.Statement;
  private readonly writePersistentCount?: Database.Statement;
  private readonly prunePersistentCounts?: Database.Statement;

  async count(text: string, instructions?: string): Promise<number> {
    this.countCalls += 1;
    if (this.db && this.countCalls % this.pruneInterval === 0) {
      setImmediate(() => {
        if (this.db?.open) this.prune();
      });
    }

    const key = createHash("sha256")
      .update(instructions ?? "")
      .update("\0")
      .update(text)
      .digest("hex");
    const cached = this.counts.get(key);
    if (cached !== undefined) {
      this.counts.delete(key);
      this.counts.set(key, cached);
      return cached;
    }

    const persisted = this.readPersistentCount?.get(key) as { count: number } | undefined;
    if (persisted) {
      this.counts.set(key, persisted.count);
      this.evictOldestIfNeeded();
      this.touchPersistentCount?.run(key);
      return persisted.count;
    }

    const result = await countFmServeTokens(text, instructions ? { instructions } : undefined);
    this.counts.set(key, result.count);
    this.evictOldestIfNeeded();
    this.writePersistentCount?.run(key, result.count);
    return result.count;
  }

  prune(): void {
    this.prunePersistentCounts?.run();
  }

  close(): void {
    if (!this.db?.open) return;
    this.db.pragma("wal_checkpoint(TRUNCATE)");
    this.db.close();
  }

  private evictOldestIfNeeded(): void {
    if (this.counts.size <= this.maxEntries) return;
    const oldestKey = this.counts.keys().next().value;
    if (oldestKey !== undefined) this.counts.delete(oldestKey);
  }
}
