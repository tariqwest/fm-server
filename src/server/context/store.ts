import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { LRUCache } from "lru-cache";
import type { ContextEngineConfig } from "./types.js";

export class ContextStore {
  private readonly db: Database.Database;
  private readonly memory: LRUCache<string, string>;
  private readonly blobsDir: string;

  constructor(private readonly config: ContextEngineConfig) {
    mkdirSync(config.cacheDir, { recursive: true });
    this.blobsDir = join(config.cacheDir, "blobs");
    mkdirSync(this.blobsDir, { recursive: true });
    this.db = new Database(join(config.cacheDir, "context.sqlite"));
    this.db.pragma("journal_mode = WAL");
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, bytes INTEGER NOT NULL, created_at INTEGER NOT NULL, kind TEXT NOT NULL)",
    );
    this.db.exec(
      "CREATE VIRTUAL TABLE IF NOT EXISTS turn_fts USING fts5(id UNINDEXED, body, tokenize = 'porter unicode61')",
    );
    this.db.exec("CREATE TABLE IF NOT EXISTS artifact_pointers (artifact_id TEXT PRIMARY KEY)");
    this.memory = new LRUCache({
      maxSize: config.maxRamMb * 1024 * 1024,
      sizeCalculation: (value) => Buffer.byteLength(value),
    });
    this.evictDisk();
  }

  put(body: string, kind = "turn"): string {
    const id = createHash("sha256").update(body).digest("hex");
    const path = join(this.blobsDir, id);
    if (!this.memory.has(id)) this.memory.set(id, body);
    writeFileSync(path, body);
    this.db
      .prepare("INSERT OR REPLACE INTO blobs (id, bytes, created_at, kind) VALUES (?, ?, ?, ?)")
      .run(id, Buffer.byteLength(body), Date.now(), kind);
    if (kind === "turn" || kind === "tool-output") {
      this.db.prepare("DELETE FROM turn_fts WHERE id = ?").run(id);
      this.db.prepare("INSERT INTO turn_fts (id, body) VALUES (?, ?)").run(id, body);
    }
    if (kind === "pointer") {
      const artifactId = body.match(/artifact ([a-f0-9]{64})/)?.[1];
      if (artifactId)
        this.db
          .prepare("INSERT OR IGNORE INTO artifact_pointers (artifact_id) VALUES (?)")
          .run(artifactId);
    }
    this.evictDisk();
    return id;
  }

  get(id: string): string | undefined {
    const hot = this.memory.get(id);
    if (hot !== undefined) return hot;
    const row = this.db.prepare("SELECT id FROM blobs WHERE id = ?").get(id) as
      | { id: string }
      | undefined;
    if (!row) return undefined;
    const body = readFileSync(join(this.blobsDir, id), "utf8");
    this.memory.set(id, body);
    return body;
  }

  indexTurn(id: string, body: string): void {
    this.db.prepare("DELETE FROM turn_fts WHERE id = ?").run(id);
    this.db.prepare("INSERT INTO turn_fts (id, body) VALUES (?, ?)").run(id, body);
    this.db.prepare("INSERT OR IGNORE INTO artifact_pointers (artifact_id) VALUES (?)").run(id);
  }

  listArtifactIds(): string[] {
    const rows = this.db
      .prepare("SELECT artifact_id FROM artifact_pointers ORDER BY rowid DESC")
      .all() as Array<{ artifact_id: string }>;
    return rows.map((row) => row.artifact_id);
  }

  search(query: string, limit = 5): Array<{ id: string; body: string; score: number }> {
    const terms = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
    if (terms.length === 0) return [];
    const safe = terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" OR ");
    try {
      const rows = this.db
        .prepare(
          "SELECT id, body, bm25(turn_fts) AS score FROM turn_fts WHERE turn_fts MATCH ? ORDER BY score LIMIT ?",
        )
        .all(safe, limit) as Array<{ id: string; body: string; score: number }>;
      return rows.map((row) => ({ ...row, body: this.get(row.id) ?? row.body }));
    } catch {
      return [];
    }
  }

  close(): void {
    this.db.pragma("wal_checkpoint(TRUNCATE)");
    this.db.close();
  }

  private evictDisk(): void {
    const rows = this.db
      .prepare("SELECT id, bytes FROM blobs ORDER BY created_at ASC")
      .all() as Array<{ id: string; bytes: number }>;
    let total = rows.reduce((sum, row) => sum + row.bytes, 0);
    const cap = this.config.maxDiskMb * 1024 * 1024;
    for (const row of rows) {
      if (total <= cap) break;
      const path = join(this.blobsDir, row.id);
      try {
        unlinkSync(path);
      } catch {
        /* Already removed. */
      }
      this.memory.delete(row.id);
      this.db.prepare("DELETE FROM blobs WHERE id = ?").run(row.id);
      this.db.prepare("DELETE FROM turn_fts WHERE id = ?").run(row.id);
      total -= row.bytes;
    }
  }
}
