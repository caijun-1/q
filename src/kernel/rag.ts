// 本地混合知识库引擎（Local Hybrid RAG，v1.5）：
//   - 基于 SQLite WAL（q.db）持久化分块与倒排词表，100% 本地离线可运行；
//   - 支持英文标识符（含 camelCase/snake_case 拆分）+ 中文二元组混合分词；
//   - 采用 BM25 相关性评分 + 文件路径加权 + mtime 增量跳过。
import fs from "node:fs";
import path from "node:path";
import type { RagHitDTO, RagIndexResult, RagStatsResult } from "../protocol/index";
import { openWalDb, type SqliteDbLike } from "./sqlite-store";

const IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  ".fusion-data",
  ".workbuddy",
  ".next",
  "build",
  "coverage",
]);

const TEXT_EXTS = new Set([
  ".md",
  ".txt",
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".cjs",
  ".py",
  ".json",
  ".html",
  ".css",
  ".yml",
  ".yaml",
  ".toml",
]);

const MAX_FILE_BYTES = 512 * 1024;
const CHUNK_LINES = 40;
const CHUNK_STRIDE = 30;
const MAX_STRUCT_CHUNK_LINES = 65;

export interface RagChunk {
  startLine: number;
  endLine: number;
  content: string;
}

/** 结构感知分块：代码按函数/类边界、Markdown 按标题树切分，超长块自动滑窗细分。 */
export function chunkStructured(text: string, ext: string): RagChunk[] {
  const lines = text.split(/\r?\n/);
  const out: RagChunk[] = [];
  const pushWindow = (from: number, to: number) => {
    for (let i = from; i < to; i += CHUNK_STRIDE) {
      const slice = lines.slice(i, Math.min(to, i + CHUNK_LINES));
      const content = slice.join("\n").trim();
      if (content) out.push({ startLine: i + 1, endLine: i + slice.length, content });
      if (i + CHUNK_LINES >= to) break;
    }
  };

  const isMd = ext === ".md";
  const isCode = [".ts", ".tsx", ".js", ".mjs", ".cjs", ".py"].includes(ext);
  if (!isMd && !isCode) {
    pushWindow(0, lines.length);
    return out;
  }

  const boundaryRe = isMd
    ? /^#{1,3}\s+\S/
    : /^(?:export\s+(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|const|enum)\b|(?:async\s+)?function\b|class\b|(?:async\s+)?def\b)/;

  const starts: number[] = [0];
  for (let i = 1; i < lines.length; i++) {
    if (boundaryRe.test(lines[i]) && i - starts[starts.length - 1] >= 6) {
      starts.push(i);
    }
  }
  starts.push(lines.length);

  for (let s = 0; s < starts.length - 1; s++) {
    const from = starts[s];
    const to = starts[s + 1];
    if (to - from > MAX_STRUCT_CHUNK_LINES) {
      pushWindow(from, to);
    } else {
      const content = lines.slice(from, to).join("\n").trim();
      if (content) out.push({ startLine: from + 1, endLine: to, content });
    }
  }
  return out;
}

/** 混合分词：英文按标识符/camelCase 拆词，中文按单字+二元组切分。 */
export function tokenizeHybrid(text: string): string[] {
  const out: string[] = [];
  // 先拆分 camelCase，如 getUserInfo -> get User Info
  const expanded = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  for (const raw of expanded.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (!raw) continue;
    if (/[\u4e00-\u9fff]/.test(raw)) {
      for (let i = 0; i < raw.length; i++) {
        out.push(raw[i]);
        if (i < raw.length - 1) out.push(raw.slice(i, i + 2));
      }
    } else if (raw.length >= 2) {
      out.push(raw);
    }
  }
  return out;
}

function collectFiles(dir: string, root: string, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith(".") && e.name !== ".q") continue;
    if (IGNORE_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      collectFiles(full, root, out);
    } else if (e.isFile()) {
      const ext = path.extname(e.name).toLowerCase();
      if (!TEXT_EXTS.has(ext)) continue;
      try {
        const st = fs.statSync(full);
        if (st.size <= MAX_FILE_BYTES) out.push(full);
      } catch {}
    }
  }
  return out;
}

export class LocalRagEngine {
  private db: SqliteDbLike;

  constructor(dataDir: string) {
    this.db = openWalDb(path.join(dataDir, "q.db"));
  }

  indexDirectory(workspaceDir: string): RagIndexResult {
    const ws = path.resolve(workspaceDir);
    const files = collectFiles(ws, ws);
    let indexedFiles = 0;
    let skippedFiles = 0;

    const existingStmt = this.db.prepare(
      "SELECT MAX(mtime) AS mtime FROM rag_chunks WHERE workspace = ? AND file_path = ?",
    );
    const delTermsStmt = this.db.prepare(
      "DELETE FROM rag_terms WHERE chunk_id IN (SELECT id FROM rag_chunks WHERE workspace = ? AND file_path = ?)",
    );
    const delChunksStmt = this.db.prepare(
      "DELETE FROM rag_chunks WHERE workspace = ? AND file_path = ?",
    );
    const insChunkStmt = this.db.prepare(
      "INSERT INTO rag_chunks (workspace, file_path, start_line, end_line, content, mtime, token_len) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id",
    );
    const insTermStmt = this.db.prepare(
      "INSERT INTO rag_terms (term, chunk_id, tf) VALUES (?, ?, ?)",
    );

    this.db.exec("BEGIN;");
    try {
      for (const abs of files) {
        const rel = path.relative(ws, abs).replace(/\\/g, "/");
        let mtime = 0;
        let text = "";
        try {
          const st = fs.statSync(abs);
          mtime = Math.floor(st.mtimeMs);
          const prev = existingStmt.get(ws, rel);
          if (prev && Number(prev.mtime) === mtime) {
            skippedFiles++;
            continue;
          }
          text = fs.readFileSync(abs, "utf8");
        } catch {
          continue;
        }

        delTermsStmt.run(ws, rel);
        delChunksStmt.run(ws, rel);

        const ext = path.extname(abs).toLowerCase();
        const chunks = chunkStructured(text, ext);
        for (const ch of chunks) {
          const tokens = tokenizeHybrid(`${rel} ${ch.content}`);
          if (!tokens.length) continue;

          const row = insChunkStmt.get(ws, rel, ch.startLine, ch.endLine, ch.content, mtime, tokens.length);
          const chunkId = Number(row?.id);
          if (!chunkId) continue;

          const tfMap = new Map<string, number>();
          for (const t of tokens) tfMap.set(t, (tfMap.get(t) ?? 0) + 1);
          for (const [term, tf] of tfMap) {
            insTermStmt.run(term, chunkId, tf);
          }
        }
        indexedFiles++;
      }
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }

    const totalChunks = this.stats(ws).chunks;
    return { workspace: ws, indexedFiles, skippedFiles, totalChunks };
  }

  search(query: string, workspaceDir?: string, limit = 6): RagHitDTO[] {
    const qTerms = Array.from(new Set(tokenizeHybrid(query)));
    if (!qTerms.length) return [];

    const ws = workspaceDir ? path.resolve(workspaceDir) : undefined;
    const totalRow = ws
      ? this.db.prepare("SELECT COUNT(*) AS cnt, AVG(token_len) AS avg_dl FROM rag_chunks WHERE workspace = ?").get(ws)
      : this.db.prepare("SELECT COUNT(*) AS cnt, AVG(token_len) AS avg_dl FROM rag_chunks").get();

    const N = Number(totalRow?.cnt) || 0;
    if (N === 0) return [];
    const avgdl = Number(totalRow?.avg_dl) || 100;
    const k1 = 1.5;
    const b = 0.75;

    const scores = new Map<number, { score: number; filePath: string; startLine: number; endLine: number; content: string }>();
    const placeholders = qTerms.map(() => "?").join(",");
    const sql = ws
      ? `SELECT t.term, t.tf, c.id, c.file_path, c.start_line, c.end_line, c.content, c.token_len
         FROM rag_terms t JOIN rag_chunks c ON t.chunk_id = c.id
         WHERE c.workspace = ? AND t.term IN (${placeholders})`
      : `SELECT t.term, t.tf, c.id, c.file_path, c.start_line, c.end_line, c.content, c.token_len
         FROM rag_terms t JOIN rag_chunks c ON t.chunk_id = c.id
         WHERE t.term IN (${placeholders})`;

    const rows = ws ? this.db.prepare(sql).all(ws, ...qTerms) : this.db.prepare(sql).all(...qTerms);
    const dfMap = new Map<string, number>();
    for (const r of rows) {
      const term = String(r.term);
      dfMap.set(term, (dfMap.get(term) ?? 0) + 1);
    }

    for (const r of rows) {
      const term = String(r.term);
      const tf = Number(r.tf) || 1;
      const dl = Number(r.token_len) || avgdl;
      const df = dfMap.get(term) ?? 1;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      const bm25 = idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * dl) / avgdl)));

      const cid = Number(r.id);
      const prev = scores.get(cid);
      if (prev) {
        prev.score += bm25;
      } else {
        scores.set(cid, {
          score: bm25,
          filePath: String(r.file_path),
          startLine: Number(r.start_line),
          endLine: Number(r.end_line),
          content: String(r.content),
        });
      }
    }

    const items = [...scores.entries()].map(([cid, it]) => {
      const pathLower = it.filePath.toLowerCase();
      const contentLower = it.content.toLowerCase();
      const pathHits = qTerms.filter((t) => pathLower.includes(t)).length;
      const exactHit = contentLower.includes(query.trim().toLowerCase()) ? 2 : 0;
      return { cid, ...it, pathScore: pathHits + exactHit };
    });

    const bm25Order = [...items].sort((a, b) => b.score - a.score);
    const pathOrder = [...items].sort((a, b) => b.pathScore - a.pathScore || b.score - a.score);
    const rrf = new Map<number, number>();
    bm25Order.forEach((it, idx) => rrf.set(it.cid, (rrf.get(it.cid) ?? 0) + 1 / (60 + idx + 1)));
    pathOrder.forEach((it, idx) => {
      if (it.pathScore > 0) rrf.set(it.cid, (rrf.get(it.cid) ?? 0) + 0.7 / (60 + idx + 1));
    });

    return items
      .sort((a, b) => (rrf.get(b.cid) ?? 0) - (rrf.get(a.cid) ?? 0))
      .slice(0, Math.max(1, limit))
      .map((item) => ({
        filePath: item.filePath,
        startLine: item.startLine,
        endLine: item.endLine,
        score: Number(((rrf.get(item.cid) ?? 0) * 100).toFixed(3)),
        snippet: item.content.slice(0, 600),
      }));
  }

  stats(workspaceDir?: string): RagStatsResult {
    const ws = workspaceDir ? path.resolve(workspaceDir) : undefined;
    const row = ws
      ? this.db.prepare("SELECT COUNT(DISTINCT file_path) AS files, COUNT(*) AS chunks FROM rag_chunks WHERE workspace = ?").get(ws)
      : this.db.prepare("SELECT COUNT(DISTINCT file_path) AS files, COUNT(*) AS chunks FROM rag_chunks").get();
    return {
      files: Number(row?.files) || 0,
      chunks: Number(row?.chunks) || 0,
    };
  }

  clear(workspaceDir?: string): void {
    const ws = workspaceDir ? path.resolve(workspaceDir) : undefined;
    if (ws) {
      this.db.prepare("DELETE FROM rag_terms WHERE chunk_id IN (SELECT id FROM rag_chunks WHERE workspace = ?)").run(ws);
      this.db.prepare("DELETE FROM rag_chunks WHERE workspace = ?").run(ws);
    } else {
      this.db.exec("DELETE FROM rag_terms; DELETE FROM rag_chunks;");
    }
  }
}
