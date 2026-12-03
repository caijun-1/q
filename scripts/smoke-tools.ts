// 内置工具集冒烟测试：既有四工具回归 + apply_patch/update_plan/web_search/list_files。
// 全部使用临时目录，不污染工作区。运行：npm run smoke:tools
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildToolPreview,
  createDefaultToolRuntime,
  createWebSearchTool,
  type ToolContext,
  type WebSearchResult,
} from "../src/kernel/tools";

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
}

async function exists(target: string): Promise<boolean> {
  return fs
    .stat(target)
    .then(() => true)
    .catch(() => false);
}

async function main(): Promise<void> {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "q-tools-"));
  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "q-tools-outside-"));
  const ctx: ToolContext = { cwd };

  try {
    const rt = createDefaultToolRuntime();
    const names = rt.list().map((t) => t.name);
    for (const name of [
      "echo",
      "read_file",
      "write_file",
      "shell",
      "apply_patch",
      "update_plan",
      "web_search",
      "list_files",
    ]) {
      assert(names.includes(name), `默认运行时应注册 ${name}`);
    }

    // 1) 既有四工具回归
    const echo = await rt.execute({ id: "r1", name: "echo", args: { text: "hi" } }, ctx);
    assert(echo.ok && echo.content === "hi", "echo 回归失败");
    const w1 = await rt.execute({ id: "r2", name: "write_file", args: { path: "regress.txt", content: "abc" } }, ctx);
    assert(w1.ok, `write_file 回归失败：${w1.content}`);
    const r1 = await rt.execute({ id: "r3", name: "read_file", args: { path: "regress.txt" } }, ctx);
    assert(r1.ok && r1.content === "abc", "read_file 回归失败");
    const sh = await rt.execute({ id: "r4", name: "shell", args: { command: "echo hi" } }, ctx);
    assert(sh.ok && sh.content.includes("exit=0") && /hi/i.test(sh.content), `shell 回归失败：${sh.content}`);

    // 2) apply_patch：新增 + 上下文修改 + 删除
    await fs.writeFile(path.join(cwd, "old.txt"), "line1\nline2\nline3\n", "utf8");
    await fs.writeFile(path.join(cwd, "gone.txt"), "delete me\n", "utf8");
    const patch = [
      "*** Begin Patch",
      "*** Add File: new.txt",
      "+hello new",
      "+second line",
      "*** Update File: old.txt",
      "@@",
      " line1",
      "-line2",
      "+line2 changed",
      " line3",
      "*** Delete File: gone.txt",
      "*** End Patch",
    ].join("\n");
    const p1 = await rt.execute({ id: "p1", name: "apply_patch", args: { patch } }, ctx);
    assert(p1.ok && p1.content.includes("added=1 deleted=1 updated=1"), `apply_patch 应成功：${p1.content}`);
    assert((await fs.readFile(path.join(cwd, "old.txt"), "utf8")) === "line1\nline2 changed\nline3\n", "@@ 上下文修改结果错误");
    assert((await fs.readFile(path.join(cwd, "new.txt"), "utf8")) === "hello new\nsecond line\n", "Add File 内容错误");
    assert(!(await exists(path.join(cwd, "gone.txt"))), "Delete File 应移除文件");

    const preview = await buildToolPreview({ id: "pv", name: "apply_patch", args: { patch } }, ctx);
    assert(preview?.kind === "command" && preview.command?.includes("add=1 update=1 delete=1") === true, "apply_patch 预览摘要错误");

    // 3) apply_patch：越界路径被拒且磁盘无写入
    const outsideFile = path.join(outsideDir, "escape.txt");
    const escapeRel = path.relative(cwd, outsideFile).split(path.sep).join("/");
    assert(escapeRel.startsWith("../"), "测试前置：目标应位于 cwd 之外");
    const escapePatch = [
      "*** Begin Patch",
      `*** Add File: ${escapeRel}`,
      "+pwned",
      "*** End Patch",
    ].join("\n");
    const p2 = await rt.execute({ id: "p2", name: "apply_patch", args: { patch: escapePatch } }, ctx);
    assert(!p2.ok && p2.content.includes("outside workspace"), `越界补丁应被拒：${p2.content}`);
    assert(!(await exists(outsideFile)), "越界补丁不应在 cwd 之外写文件");

    // 4) apply_patch：坏补丁整批原子失败（前面的 Add 块不落盘）
    const beforeBad = await fs.readFile(path.join(cwd, "old.txt"), "utf8");
    const badPatch = [
      "*** Begin Patch",
      "*** Add File: should-not-exist.txt",
      "+bad",
      "*** Update File: old.txt",
      "@@",
      " missing-context",
      "-whatever",
      "+whatever2",
      "*** End Patch",
    ].join("\n");
    const p3 = await rt.execute({ id: "p3", name: "apply_patch", args: { patch: badPatch } }, ctx);
    assert(!p3.ok && p3.content.includes("context not found"), `上下文不匹配的补丁应失败：${p3.content}`);
    assert(!(await exists(path.join(cwd, "should-not-exist.txt"))), "坏补丁前序 Add 块不应落盘");
    assert((await fs.readFile(path.join(cwd, "old.txt"), "utf8")) === beforeBad, "坏补丁不应改动已存在文件");

    // 5) update_plan：整体替换 + 状态流转
    const u1 = await rt.execute(
      {
        id: "u1",
        name: "update_plan",
        args: {
          plan: [
            { step: "design", status: "done" },
            { step: "implement", status: "pending" },
            { step: "test", status: "pending" },
          ],
        },
      },
      ctx,
    );
    assert(u1.ok && u1.content.includes("pending=2"), `update_plan 写入失败：${u1.content}`);
    const planFile = path.join(cwd, ".q", "plan.json");
    assert(await exists(planFile), ".q/plan.json 应存在");
    const saved = JSON.parse(await fs.readFile(planFile, "utf8")) as Array<{ step: string; status: string }>;
    assert(saved.length === 3 && saved[0].status === "done", "plan.json 内容错误");
    const u2 = await rt.execute(
      { id: "u2", name: "update_plan", args: { op: "update", index: 1, status: "in_progress" } },
      ctx,
    );
    assert(u2.ok && u2.content.includes("in_progress=1"), `计划状态流转失败：${u2.content}`);
    const saved2 = JSON.parse(await fs.readFile(planFile, "utf8")) as Array<{ step: string; status: string }>;
    assert(saved2[1].status === "in_progress", "增量 update 应写入 in_progress");

    // 6) web_search：无后端 offline + 注入 searcher 后格式化
    const offline = await rt.execute({ id: "w1", name: "web_search", args: { query: "q agent" } }, ctx);
    assert(
      offline.ok && offline.content.includes("search backend unavailable (offline)") && offline.content.includes("results: 0"),
      `无后端应返回 offline 标记：${offline.content}`,
    );
    const fakeResults: WebSearchResult[] = [
      { title: "Alpha", url: "https://example.test/a", snippet: "first hit" },
      { title: "Beta", url: "https://example.test/b", snippet: "second hit" },
    ];
    let seenQuery = "";
    let seenLimit = 0;
    const searchCtx: ToolContext = {
      cwd,
      searcher: async (query, limit) => {
        seenQuery = query;
        seenLimit = limit;
        return fakeResults;
      },
    };
    const online = await rt.execute({ id: "w2", name: "web_search", args: { query: "hello", limit: 2 } }, searchCtx);
    assert(
      online.ok && online.content.includes("results=2") && online.content.includes("Alpha") && online.content.includes("https://example.test/a"),
      `注入 searcher 后应格式化结果：${online.content}`,
    );
    assert(seenQuery === "hello" && seenLimit === 2, "searcher 应收到 query 与 limit");
    const injectedTool = createWebSearchTool(async () => fakeResults);
    const injectedOut = await injectedTool.run({ query: "x", limit: 1 }, ctx);
    assert(injectedOut.includes("Alpha") && !injectedOut.includes("Beta"), "limit 应裁剪注入结果");

    // 7) list_files：默认深度、深度限制、忽略目录
    await fs.mkdir(path.join(cwd, "node_modules"), { recursive: true });
    await fs.writeFile(path.join(cwd, "node_modules", "pkg.js"), "module", "utf8");
    await fs.mkdir(path.join(cwd, "skipme"), { recursive: true });
    await fs.writeFile(path.join(cwd, "skipme", "skip.txt"), "skip", "utf8");
    await fs.mkdir(path.join(cwd, "d1", "d2", "d3"), { recursive: true });
    await fs.writeFile(path.join(cwd, "d1", "d2", "file.txt"), "x", "utf8");
    await fs.writeFile(path.join(cwd, "d1", "d2", "d3", "deep.txt"), "deep", "utf8");
    await fs.writeFile(path.join(cwd, "root.txt"), "root", "utf8");

    const l1 = await rt.execute({ id: "l1", name: "list_files", args: {} }, ctx);
    assert(l1.ok && l1.content.includes("root.txt") && l1.content.includes("d1/d2/file.txt"), `list_files 默认列举失败：${l1.content}`);
    assert(!l1.content.includes("deep.txt"), "默认 maxDepth=2 应排除更深文件");
    assert(!l1.content.includes("node_modules"), "默认应忽略 node_modules");
    const l2 = await rt.execute({ id: "l2", name: "list_files", args: { maxDepth: 4, ignore: ["skipme"] } }, ctx);
    assert(l2.ok && l2.content.includes("deep.txt"), "maxDepth=4 应能看到深层文件");
    assert(!l2.content.includes("skipme"), "自定义 ignore 应生效");
    const l3 = await rt.execute({ id: "l3", name: "list_files", args: { path: "d1", maxDepth: 0 } }, ctx);
    assert(l3.ok && l3.content.includes("d2/") && !l3.content.includes("file.txt"), "maxDepth=0 不应递归");
    const l4 = await rt.execute({ id: "l4", name: "list_files", args: { path: "../" } }, ctx);
    assert(!l4.ok && l4.content.includes("outside workspace"), `越界目录应被拒：${l4.content}`);

    console.log("OK: 8 个内置工具 + apply_patch 原子性/越界防护 + 计划状态流转 + offline 检索兜底 + 目录列举限制 全部通过。");
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  }
}

void main();
