import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { LRUCache } from "lru-cache";
import { DEFAULT_CONTEXT_SESSION_ID } from "./session-id.js";
import type { ContextEngineConfig } from "./types.js";

const LEGACY_SESSION_ID = "legacy";
const PASSAGE_TARGET_CHARS = 256;
const PASSAGE_MAX_CHARS = 400;
const SEARCH_STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "but", "by", "for", "from",
  "had", "has", "have", "he", "her", "hers", "him", "his", "i", "if", "in", "into",
  "is", "it", "its", "me", "my", "of", "on", "or", "our", "ours", "she", "so", "that",
  "the", "their", "them", "there", "these", "they", "this", "those", "to", "was", "we",
  "were", "what", "when", "where", "which", "who", "will", "with", "you", "your",
]);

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
    if (kind === "turn" || kind === "tool-output") this.indexPassages(id, body, sessionId);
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
    this.indexPassages(id, body, sessionId);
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

  searchPassages(
    query: string,
    limit = 5,
    sessionId = DEFAULT_CONTEXT_SESSION_ID,
  ): Array<{ id: string; passage: string; score: number }> {
    if (!Number.isInteger(limit) || limit <= 0) return [];
    const terms = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
    const searchableTerms = [...new Set(terms.filter((term) => !SEARCH_STOP_WORDS.has(term.toLowerCase())))];
    if (searchableTerms.length === 0) return [];
    const safe = searchableTerms
      .map((term) => `"${term.replaceAll('"', '""')}"`)
      .join(" OR ");
    try {
      const rows = this.db
        .prepare(
          `SELECT id, body, bm25(turn_fts) AS rank FROM turn_fts
           WHERE turn_fts MATCH ? AND session_id = ? ORDER BY rank`,
        )
        .all(safe, sessionId) as Array<{ id: string; body: string; rank: number }>;
      const exactIdentifier = /[/.\\:]/.test(query.trim()) ? query.trim().toLowerCase() : "";
      const bestByTurn = new Map<string, { id: string; passage: string; score: number }>();
      for (const row of rows) {
        const passage = row.body;
        const exactBoost = exactIdentifier && passage.toLowerCase().includes(exactIdentifier) ? 1 : 0;
        const score = -row.rank + exactBoost;
        const previous = bestByTurn.get(row.id);
        if (!previous || score > previous.score) {
          bestByTurn.set(row.id, { id: row.id, passage, score });
        }
      }
      return [...bestByTurn.values()].sort((left, right) => right.score - left.score).slice(0, limit);
    } catch {
      return [];
    }
  }

  search(
    query: string,
    limit = 5,
    sessionId = DEFAULT_CONTEXT_SESSION_ID,
  ): Array<{ id: string; body: string; score: number }> {
    return this.searchPassages(query, limit, sessionId).map(({ id, passage, score }) => ({
      id,
      body: passage,
      score,
    }));
  }

  private indexPassages(id: string, body: string, sessionId: string): void {
    const passages = splitIntoPassages(body);
    const remove = this.db.prepare("DELETE FROM turn_fts WHERE session_id = ? AND id = ?");
    const insert = this.db.prepare(
      "INSERT INTO turn_fts (session_id, id, body) VALUES (?, ?, ?)",
    );
    const index = this.db.transaction(() => {
      remove.run(sessionId, id);
      for (const passage of passages) insert.run(sessionId, id, passage);
    });
    index();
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

    this.db.exec("CREATE TABLE IF NOT EXISTS context_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const version = this.db
      .prepare("SELECT value FROM context_meta WHERE key = 'passage_index_version'")
      .get() as { value: string } | undefined;
    if (Number(version?.value ?? 0) < 2) {
      const rows = this.db
        .prepare("SELECT session_id, id, kind FROM blobs WHERE kind IN ('turn', 'tool-output')")
        .all() as Array<{ session_id: string; id: string; kind: string }>;
      const insert = this.db.prepare(
        "INSERT INTO turn_fts (session_id, id, body) VALUES (?, ?, ?)",
      );
      const reindex = this.db.transaction(() => {
        this.db.prepare("DELETE FROM turn_fts").run();
        for (const row of rows) {
          try {
            const body = readFileSync(join(this.blobsDir, row.id), "utf8");
            for (const passage of splitIntoPassages(body)) insert.run(row.session_id, row.id, passage);
          } catch {
            // An absent or unreadable cache blob is not recoverable by the search index.
          }
        }
        this.db
          .prepare("INSERT OR REPLACE INTO context_meta (key, value) VALUES ('passage_index_version', '2')")
          .run();
      });
      reindex();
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

function splitIntoPassages(body: string): string[] {
  const passages: string[] = [];
  for (const paragraph of body.split(/\n\s*\n/u)) {
    const normalized = paragraph.replace(/\s+/gu, " ").trim();
    if (!normalized) continue;
    const sentences = normalized.split(/(?<=[.!?])\s+/u);
    let current = "";
    const flush = () => {
      if (current) passages.push(current);
      current = "";
    };
    for (const rawSentence of sentences) {
      const sentence = rawSentence.trim();
      if (!sentence) continue;
      if (sentence.length > PASSAGE_MAX_CHARS) {
        flush();
        let chunk = "";
        for (const word of sentence.split(/\s+/u)) {
          if (word.length > PASSAGE_MAX_CHARS) {
            if (chunk) passages.push(chunk);
            chunk = "";
            for (let offset = 0; offset < word.length; offset += PASSAGE_MAX_CHARS) {
              passages.push(word.slice(offset, offset + PASSAGE_MAX_CHARS));
            }
          } else if (chunk && chunk.length + 1 + word.length > PASSAGE_MAX_CHARS) {
            passages.push(chunk);
            chunk = word;
          } else {
            chunk = chunk ? `${chunk} ${word}` : word;
          }
        }
        if (chunk) passages.push(chunk);
        continue;
      }
      if (current && current.length + 1 + sentence.length > PASSAGE_TARGET_CHARS) flush();
      current = current ? `${current} ${sentence}` : sentence;
    }
    flush();
  }
  return passages;
}
