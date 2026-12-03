// 项目上下文：自动读取 AGENTS.md / Q.md，并提供轻量的项目关键词检索工具。
// 与 Codex 的 AGENTS.md、Claude Code 的 CLAUDE.md 对齐：无需额外配置即可获得项目规则。
import { promises as fs } from "node:fs";
import path from "node:path";
import type { Tool } from "./tools";

/** 项目说明文件名（按优先级）。 */
const INSTRUCTION_FILES = ["AGENTS.md", "Q.md", "CLAUDE.md"];
const MAX_INSTRUCTIONS_CHARS = 8000;
const MAX_FILES = 800;
const MAX_FILE_BYTES = 512 * 1024;
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".svn",
  ".hg",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".nuxt",
  ".cache",
  "release",
  "target",
  "vendor",
]);

/**
 * 从工作目录向上收集项目说明（最多向上 3 层），命中即合并返回。
 * 同时支持 AGENTS.md / Q.md / CLAUDE.md；总长度有上限。
 */
export async function readProjectInstructions(cwd: string): Promise<string> {
  const parts: string[] = [];
  let dir = path.resolve(cwd);
  for (let depth = 0; depth < 4; depth++) {
    for (const name of INSTRUCTION_FILES) {
      try {
        const text = (await fs.readFile(path.join(dir, name), "utf8")).trim();
        if (text) parts.push(`<!-- ${name} @ ${dir} -->\n${text}`);
      } catch {
        /* 文件不存在时忽略 */
      }
    }
    // 找到任一说明文件后不再向上查找，避免把上层无关规则带进来。
    if (parts.length) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (!parts.length) return "";
  let text = parts.join("\n\n");
  if (text.length > MAX_INSTRUCTIONS_CHARS) text = `${text.slice(0, MAX_INSTRUCTIONS_CHARS)}\n…（项目说明已截断）`;
  return `项目说明（自动读取，请遵循）：\n${text}`;
}

interface SearchHit {
  file: string;
  line: number;
  text: string;
}

/** 递归遍历工作区，跳过依赖/产物目录，收集可检索的文本文件。 */
async function collectFiles(root: string, out: string[], budget = { count: 0 }): Promise<void> {
  if (budget.count >= MAX_FILES) return;
  let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }> = [];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (budget.count >= MAX_FILES) return;
    if (entry.name.startsWith(".") && entry.name !== ".env.example") continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await collectFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
    budget.count++;
  }
}

function lineHit(file: string, text: string, query: string, limit: number): SearchHit[] {
  const hits: SearchHit[] = [];
  const lower = query.toLowerCase();
  const lines = text.split("\n");
  for (let i = 0; i < lines.length && hits.length < limit; i++) {
    const idx = lines[i].toLowerCase().indexOf(lower);
    if (idx === -1) continue;
    const start = Math.max(0, idx - 40);
    hits.push({ file, line: i + 1, text: lines[i].slice(start, start + 160).trim() });
  }
  return hits;
}

/** 项目关键词检索：源码级 grep，离线可用，结果带 文件:行号。 */
export const searchProjectTool: Tool = {
  name: "search_project",
  description: "在当前工作区按关键词检索文件内容与文件名，返回 文件:行号 及片段（跳过依赖与构建产物）。",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "要检索的关键词（不区分大小写）" },
      limit: { type: "number", description: "最多返回条数，默认 30，最大 80" },
    },
    required: ["query"],
  },
  async run(args, ctx) {
    const query = String(args.query ?? "").trim();
    if (!query) throw new Error("query required");
    const limit = Math.max(1, Math.min(80, Number(args.limit) || 30));
    const files: string[] = [];
    await collectFiles(ctx.cwd, files);
    const hits: SearchHit[] = [];
    for (const file of files) {
      if (hits.length >= limit) break;
      let stat;
      try {
        stat = await fs.stat(file);
      } catch {
        continue;
      }
      if (stat.size > MAX_FILE_BYTES) continue;
      let text: string;
      try {
        text = await fs.readFile(file, "utf8");
      } catch {
        continue;
      }
      // 文件名命中优先展示。
      if (path.basename(file).toLowerCase().includes(query.toLowerCase())) {
        hits.push({ file: path.relative(ctx.cwd, file), line: 1, text: "（文件名匹配）" });
      }
      const remaining = limit - hits.length;
      if (remaining <= 0) break;
      for (const hit of lineHit(path.relative(ctx.cwd, file), text, query, remaining)) {
        hits.push(hit);
      }
    }
    if (!hits.length) return `未找到与「${query}」匹配的内容（已扫描 ${files.length} 个文件）`;
    const body = hits.map((h) => `${h.file}:${h.line}: ${h.text}`).join("\n");
    return `匹配 ${hits.length} 条（扫描 ${files.length} 个文件）：\n${body}`;
  },
};
