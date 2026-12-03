// 本地 SQLite (WAL) 持久化底座（v1.0）：
//   - 使用 Node 22+ 内置 node:sqlite（DatabaseSync），零原生编译依赖；
//   - 开启 PRAGMA journal_mode = WAL; synchronous = NORMAL; 消除断电写坏风险；
//   - 统一承载长期记忆等高频持久化数据。
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export interface SqliteDbLike {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    all(...params: unknown[]): Record<string, unknown>[];
    get(...params: unknown[]): Record<string, unknown> | undefined;
  };
  close(): void;
}

const dbCache = new Map<string, SqliteDbLike>();

export function openWalDb(dbPath: string): SqliteDbLike {
  const abs = path.resolve(dbPath);
  const cached = dbCache.get(abs);
  if (cached) return cached;

  fs.mkdirSync(path.dirname(abs), { recursive: true });
  // 通过 createRequire 加载 node:sqlite，避免静态 ESM 类型检查在不同 TS 配置下报错。
  const { DatabaseSync } = require("node:sqlite") as {
    DatabaseSync: new (filename: string) => SqliteDbLike;
  };
  const db = new DatabaseSync(abs);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS rag_chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace TEXT NOT NULL,
      file_path TEXT NOT NULL,
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      content TEXT NOT NULL,
      mtime INTEGER NOT NULL,
      token_len INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_rag_chunks_ws_file ON rag_chunks(workspace, file_path);
    CREATE TABLE IF NOT EXISTS rag_terms (
      term TEXT NOT NULL,
      chunk_id INTEGER NOT NULL,
      tf INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_rag_terms_term ON rag_terms(term);
    CREATE INDEX IF NOT EXISTS idx_rag_terms_chunk ON rag_terms(chunk_id);
    CREATE TABLE IF NOT EXISTS harness_sessions (
      q_session_id TEXT NOT NULL,
      harness_id TEXT NOT NULL,
      external_session_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (q_session_id, harness_id)
    );
    CREATE TABLE IF NOT EXISTS token_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      day TEXT NOT NULL,
      hour INTEGER NOT NULL,
      session_id TEXT NOT NULL,
      conv_title TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_token_usage_day ON token_usage(day);
    CREATE INDEX IF NOT EXISTS idx_token_usage_model ON token_usage(model, day);
  `);
  dbCache.set(abs, db);
  return db;
}

export function closeWalDb(dbPath: string): void {
  const abs = path.resolve(dbPath);
  const db = dbCache.get(abs);
  if (db) {
    db.close();
    dbCache.delete(abs);
  }
}

/** 以只读方式打开第三方应用（如 Trae CN / WorkBuddy）的 SQLite 数据库，不创建或修改文件。 */
export function openReadOnlyDb(dbPath: string): SqliteDbLike | null {
  try {
    if (!fs.existsSync(dbPath)) return null;
    const { DatabaseSync } = require("node:sqlite") as {
      DatabaseSync: new (filename: string, options?: { readOnly?: boolean }) => SqliteDbLike;
    };
    return new DatabaseSync(path.resolve(dbPath), { readOnly: true });
  } catch {
    return null;
  }
}
