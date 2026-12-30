import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { LRUCache } from "lru-cache";
import { DEFAULT_CONTEXT_SESSION_ID } from "./session-id.js";
import type { ContextEngineConfig } from "./types.js";

const LEGACY_SESSION_ID = "legacy";

/** Content-addressed id that `put` assigns to a body. */
export function artifactIdFor(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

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
    this.migrate();
    this.memory = new LRUCache({
      maxSize: config.maxRamMb * 1024 * 1024,
      sizeCalculation: (value) => Buffer.byteLength(value),
    });
    this.evictDisk();
  }

  put(body: string, kind = "turn", sessionId = DEFAULT_CONTEXT_SESSION_ID): string {
    const id = artifactIdFor(body);
    const path = join(this.blobsDir, id);
    if (!this.memory.has(id)) this.memory.set(id, body);
    writeFileSync(path, body);
    this.db
      .prepare(
        "INSERT OR REPLACE INTO blobs (session_id, id, bytes, created_at, kind) VALUES (?, ?, ?, ?, ?)",
      )
      .run(sessionId, id, Buffer.byteLength(body), Date.now(), kind);
    if (kind === "turn" || kind === "tool-output") {
      this.db.prepare("DELETE FROM turn_fts WHERE session_id = ? AND id = ?").run(sessionId, id);
      this.db
        .prepare("INSERT INTO turn_fts (session_id, id, body) VALUES (?, ?, ?)")
        .run(sessionId, id, body);
    }
    if (kind === "pointer") {
      const artifactId = body.match(/artifact ([a-f0-9]{64})/)?.[1];
      if (artifactId)
        this.db
          .prepare(
            "INSERT OR IGNORE INTO artifact_pointers (session_id, artifact_id) VALUES (?, ?)",
          )
          .run(sessionId, artifactId);
    }
    this.evictDisk();
    return id;
  }

  get(id: string, sessionId = DEFAULT_CONTEXT_SESSION_ID): string | undefined {
    const row = this.db
      .prepare("SELECT id FROM blobs WHERE session_id = ? AND id = ?")
      .get(sessionId, id) as { id: string } | undefined;
    if (!row) return undefined;
    const hot = this.memory.get(id);
    if (hot !== undefined) return hot;
    const body = readFileSync(join(this.blobsDir, id), "utf8");
    this.memory.set(id, body);
    return body;
  }

  indexTurn(id: string, body: string, sessionId = DEFAULT_CONTEXT_SESSION_ID): void {
    this.db.prepare("DELETE FROM turn_fts WHERE session_id = ? AND id = ?").run(sessionId, id);
    this.db
      .prepare("INSERT INTO turn_fts (session_id, id, body) VALUES (?, ?, ?)")
      .run(sessionId, id, body);
    this.db
      .prepare("INSERT OR IGNORE INTO artifact_pointers (session_id, artifact_id) VALUES (?, ?)")
      .run(sessionId, id);
  }

  /** Ids of every stored turn and tool output, without the lists that point at them. */
  listContentIds(sessionId = DEFAULT_CONTEXT_SESSION_ID): string[] {
    const rows = this.db
      .prepare("SELECT id FROM blobs WHERE session_id = ? AND kind != 'pointer'")
      .all(sessionId) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  listArtifactIds(sessionId = DEFAULT_CONTEXT_SESSION_ID): string[] {
    const rows = this.db
      .prepare("SELECT artifact_id FROM artifact_pointers WHERE session_id = ? ORDER BY rowid DESC")
      .all(sessionId) as Array<{ artifact_id: string }>;
    return rows.map((row) => row.artifact_id);
  }

  search(
    query: string,
    limit = 5,
    sessionId = DEFAULT_CONTEXT_SESSION_ID,
  ): Array<{ id: string; body: string; score: number }> {
    const terms = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
    if (terms.length === 0) return [];
    const safe = terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" OR ");
    try {
      const rows = this.db
        .prepare(
          `SELECT id, body, bm25(turn_fts) AS score FROM turn_fts
           WHERE turn_fts MATCH ? AND session_id = ? ORDER BY score LIMIT ?`,
        )
        .all(safe, sessionId, limit) as Array<{ id: string; body: string; score: number }>;
      return rows.map((row) => ({ ...row, body: this.get(row.id, sessionId) ?? row.body }));
    } catch {
      return [];
    }
  }

  close(): void {
    this.db.pragma("wal_checkpoint(TRUNCATE)");
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS blobs (
        session_id TEXT NOT NULL,
        id TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        PRIMARY KEY (session_id, id)
      )`,
    );
    this.db.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS turn_fts USING fts5(
        session_id UNINDEXED, id UNINDEXED, body, tokenize = 'porter unicode61'
      )`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS artifact_pointers (
        session_id TEXT NOT NULL,
        artifact_id TEXT NOT NULL,
        PRIMARY KEY (session_id, artifact_id)
      )`,
    );

    const blobColumns = this.columnNames("blobs");
    if (blobColumns.length > 0 && !blobColumns.includes("session_id")) {
      this.db.exec(`
        CREATE TABLE blobs_v2 (
          session_id TEXT NOT NULL,
          id TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          kind TEXT NOT NULL,
          PRIMARY KEY (session_id, id)
        );
        INSERT INTO blobs_v2 (session_id, id, bytes, created_at, kind)
          SELECT '${LEGACY_SESSION_ID}', id, bytes, created_at, kind FROM blobs;
        DROP TABLE blobs;
        ALTER TABLE blobs_v2 RENAME TO blobs;
      `);
    }

    const ftsColumns = this.columnNames("turn_fts");
    if (ftsColumns.length > 0 && !ftsColumns.includes("session_id")) {
      this.db.exec(`
        CREATE TABLE turn_fts_migrate AS SELECT id, body FROM turn_fts;
        DROP TABLE turn_fts;
        CREATE VIRTUAL TABLE turn_fts USING fts5(
          session_id UNINDEXED, id UNINDEXED, body, tokenize = 'porter unicode61'
        );
        INSERT INTO turn_fts (session_id, id, body)
          SELECT '${LEGACY_SESSION_ID}', id, body FROM turn_fts_migrate;
        DROP TABLE turn_fts_migrate;
      `);
    }

    const pointerColumns = this.columnNames("artifact_pointers");
    if (pointerColumns.length > 0 && !pointerColumns.includes("session_id")) {
      this.db.exec(`
        CREATE TABLE artifact_pointers_v2 (
          session_id TEXT NOT NULL,
          artifact_id TEXT NOT NULL,
          PRIMARY KEY (session_id, artifact_id)
        );
        INSERT INTO artifact_pointers_v2 (session_id, artifact_id)
          SELECT '${LEGACY_SESSION_ID}', artifact_id FROM artifact_pointers;
        DROP TABLE artifact_pointers;
        ALTER TABLE artifact_pointers_v2 RENAME TO artifact_pointers;
      `);
    }
  }

  private columnNames(table: string): string[] {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    return rows.map((row) => row.name);
  }

  private evictDisk(): void {
    const rows = this.db
      .prepare("SELECT session_id, id, bytes FROM blobs ORDER BY created_at ASC")
      .all() as Array<{ session_id: string; id: string; bytes: number }>;
    let total = rows.reduce((sum, row) => sum + row.bytes, 0);
    const cap = this.config.maxDiskMb * 1024 * 1024;
    for (const row of rows) {
      if (total <= cap) break;
      this.db
        .prepare("DELETE FROM blobs WHERE session_id = ? AND id = ?")
        .run(row.session_id, row.id);
      this.db
        .prepare("DELETE FROM turn_fts WHERE session_id = ? AND id = ?")
        .run(row.session_id, row.id);
      this.db
        .prepare("DELETE FROM artifact_pointers WHERE session_id = ? AND artifact_id = ?")
        .run(row.session_id, row.id);
      const remaining = this.db.prepare("SELECT 1 FROM blobs WHERE id = ?").get(row.id);
      if (!remaining) {
        const path = join(this.blobsDir, row.id);
        try {
          unlinkSync(path);
        } catch {
          /* Already removed. */
        }
        this.memory.delete(row.id);
      }
      total -= row.bytes;
    }
  }
}
