// 冒烟测试：SQLite (WAL) 持久化底座 + legacy memory.json 自动迁移 + dist/cli.mjs 预编译内核直跑。
// 运行：npm run smoke:sqlite
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemoryStore } from "../src/kernel/memory";
import { closeWalDb, openWalDb } from "../src/kernel/sqlite-store";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

async function main(): Promise<void> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "q-sqlite-"));
  const legacyFile = path.join(tmpDir, "memory.json");
  const dbPath = path.join(tmpDir, "q.db");

  try {
    // 1. 写入旧版 memory.json，验证首次打开自动迁移进 q.db
    await fs.writeFile(
      legacyFile,
      JSON.stringify([{ id: "mem_legacy1", text: "用户偏好简体中文回答", tags: ["偏好"], createdAt: 1000 }]),
      "utf8",
    );
    const store1 = new MemoryStore(legacyFile);
    const list1 = store1.list();
    assert(list1.length === 1 && list1[0].id === "mem_legacy1", "应自动迁移旧版 memory.json 到 SQLite");

    // 2. 验证 WAL 模式开启
    const db = openWalDb(dbPath);
    const modeRow = db.prepare("PRAGMA journal_mode;").get();
    const mode = String(modeRow?.journal_mode || "").toLowerCase();
    assert(mode === "wal", `SQLite 应启用 WAL 模式（实际 ${mode}）`);

    // 3. 新增与检索持久化
    const added = store1.add("Q 桌面端采用暖纸极简视觉", ["设计", "UI"]);
    const hits = store1.retrieve("暖纸视觉", 3);
    assert(hits.some((h) => h.id === added.id), "retrieve 应命中新增记忆");

    closeWalDb(dbPath);
    const store2 = new MemoryStore(legacyFile);
    assert(store2.list().length === 2, "重新打开 q.db 后 2 条记忆应完整保留");

    store2.remove(added.id);
    assert(store2.list().length === 1, "remove 后应剩 1 条");
    store2.clear();
    assert(store2.list().length === 0, "clear 后应清空");
    closeWalDb(dbPath);

    // 4. 若 dist/cli.mjs 已预编译，验证脱离 tsx 直接秒起
    const prebuilt = path.resolve("dist/cli.mjs");
    let hasPrebuilt = false;
    try {
      await fs.access(prebuilt);
      hasPrebuilt = true;
    } catch {}
    if (hasPrebuilt) {
      const out = execFileSync(process.execPath, [prebuilt, "debug", "models"], { encoding: "utf8" });
      const parsed = JSON.parse(out);
      assert(Array.isArray(parsed?.models) && parsed.models.length > 0, "dist/cli.mjs debug models 应正常输出模型目录");
    }

    console.log("OK: smoke:sqlite 全部断言通过");
  } finally {
    closeWalDb(dbPath);
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
