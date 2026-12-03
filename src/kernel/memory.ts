// 长期记忆存储（对齐 Hermes 的跨会话记忆）：
// 以 JSON 文件持久化，按关键词重合度检索，注入到系统提示词。
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { openWalDb, type SqliteDbLike } from "./sqlite-store";

export interface MemoryEntry {
  id: string;
  text: string;
  tags: string[];
  createdAt: number;
}

/** 内核数据目录：桌面端通过 FUSION_DATA_DIR 指向 userData。 */
export function resolveDataDir(): string {
  return process.env.FUSION_DATA_DIR || path.join(process.cwd(), ".fusion-data");
}

function loadEntries(file: string): MemoryEntry[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (e): e is MemoryEntry =>
        !!e && typeof e === "object" && typeof (e as MemoryEntry).text === "string",
    );
  } catch {
    return [];
  }
}

/** 中文按二元组切分，其它语言按词切分，用于粗略相关度排序。 */
function tokenize(input: string): string[] {
  const out = new Set<string>();
  for (const raw of input.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (!raw) continue;
    if (/[\u4e00-\u9fff]/.test(raw)) {
      for (let i = 0; i < raw.length - 1; i++) out.add(raw.slice(i, i + 2));
      if (raw.length === 1) out.add(raw);
    } else if (raw.length >= 2) {
      out.add(raw);
    }
  }
  return [...out];
}

export class MemoryStore {
  private entries: MemoryEntry[];
  private db: SqliteDbLike;

  constructor(private file: string = path.join(resolveDataDir(), "memory.json")) {
    const dbPath = path.join(path.dirname(this.file), "q.db");
    this.db = openWalDb(dbPath);
    this.entries = this.loadFromDbOrMigrate();
  }

  private loadFromDbOrMigrate(): MemoryEntry[] {
    const rows = this.db.prepare("SELECT id, text, tags_json, created_at FROM memories").all();
    if (rows.length > 0) {
      return rows.map((r) => ({
        id: String(r.id),
        text: String(r.text),
        tags: (() => {
          try {
            const arr = JSON.parse(String(r.tags_json || "[]"));
            return Array.isArray(arr) ? arr.map(String) : [];
          } catch {
            return [];
          }
        })(),
        createdAt: Number(r.created_at) || 0,
      }));
    }
    const legacy = loadEntries(this.file);
    if (legacy.length > 0) {
      const insert = this.db.prepare(
        "INSERT OR REPLACE INTO memories (id, text, tags_json, created_at) VALUES (?, ?, ?, ?)",
      );
      for (const e of legacy) {
        insert.run(e.id || `mem_${randomUUID().slice(0, 8)}`, e.text, JSON.stringify(e.tags || []), e.createdAt || Date.now());
      }
    }
    return legacy;
  }

  list(): MemoryEntry[] {
    return [...this.entries].sort((a, b) => b.createdAt - a.createdAt);
  }

  add(text: string, tags: string[] = []): MemoryEntry {
    const entry: MemoryEntry = {
      id: `mem_${randomUUID().slice(0, 8)}`,
      text: String(text).trim(),
      tags: tags.map((t) => String(t).trim()).filter(Boolean),
      createdAt: Date.now(),
    };
    if (!entry.text) throw new Error("记忆内容不能为空");
    this.entries.push(entry);
    this.persist();
    return entry;
  }

  remove(id: string): boolean {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => e.id !== id);
    const changed = this.entries.length !== before;
    if (changed) this.persist();
    return changed;
  }

  clear(): void {
    this.entries = [];
    this.persist();
  }

  /** 按相关度检索，相关度为 0 的条目不返回。 */
  retrieve(query: string, limit = 5): MemoryEntry[] {
    const tokens = tokenize(query);
    if (!tokens.length || !this.entries.length) return [];
    const scored = this.entries.map((entry) => {
      const haystack = `${entry.text} ${entry.tags.join(" ")}`.toLowerCase();
      let score = 0;
      for (const token of tokens) if (haystack.includes(token)) score += 1;
      return { entry, score };
    });
    return scored
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score || b.entry.createdAt - a.entry.createdAt)
      .slice(0, limit)
      .map((s) => s.entry);
  }

  private persist(): void {
    this.db.exec("DELETE FROM memories;");
    const insert = this.db.prepare(
      "INSERT INTO memories (id, text, tags_json, created_at) VALUES (?, ?, ?, ?)",
    );
    for (const e of this.entries) {
      insert.run(e.id, e.text, JSON.stringify(e.tags), e.createdAt);
    }
  }
}
