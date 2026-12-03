// 冒烟测试：Turn 级 Checkpoint 时光倒流（captureBeforeWrite / list / diff / restore / redo）。
// 运行：npm run smoke:checkpoint
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { RpcServer } from "../src/kernel/rpc";
import { METHODS, NOTIFICATIONS } from "../src/protocol/index";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

async function main(): Promise<void> {
  const tmpData = await fs.mkdtemp(path.join(os.tmpdir(), "q-cp-data-"));
  const tmpWork = await fs.mkdtemp(path.join(os.tmpdir(), "q-cp-work-"));
  const savedData = process.env.FUSION_DATA_DIR;
  process.env.FUSION_DATA_DIR = tmpData;

  const frames: any[] = [];
  let srv: RpcServer | undefined;
  try {
    const existingFile = path.join(tmpWork, "hello.txt");
    const newFile = path.join(tmpWork, "created.txt");
    await fs.writeFile(existingFile, "line1\nline2\n", "utf8");

    srv = new RpcServer((msg) => frames.push(msg));

    let seq = 1;
    const call = async (method: string, params?: unknown) => {
      const id = seq++;
      await srv!.handle(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      return frames.find((f) => f.id === id);
    };

    // 1. 直接通过 CheckpointManager 模拟同一 turn 两次写入，验证只保留最初快照
    const { CheckpointManager } = await import("../src/kernel/checkpoint");
    const mgr = new CheckpointManager(tmpData);
    const cp1 = mgr.captureBeforeWrite({
      sessionId: "sess-1",
      turnId: "turn-1",
      cwd: tmpWork,
      prompt: "修改 hello.txt 并新建 created.txt",
      absPaths: [existingFile, newFile],
    });
    assert(!!cp1 && cp1.checkpointId.startsWith("cp_"), "应生成首个 checkpoint");
    assert(cp1!.files.length === 2, "应记录 2 个文件");

    // 模拟工具执行修改 hello.txt 与新建 created.txt
    await fs.writeFile(existingFile, "line1\nline2-edited\nline3\n", "utf8");
    await fs.writeFile(newFile, "brand new\n", "utf8");

    // 同 turn 再次写入 hello.txt 时，不应覆盖最初快照
    const cp1Second = mgr.captureBeforeWrite({
      sessionId: "sess-1",
      turnId: "turn-1",
      cwd: tmpWork,
      absPaths: [existingFile],
    });
    assert(cp1Second === undefined, "同 turn 重复写入不应新建 checkpoint");

    // 2. 通过 RPC 查询 checkpoint/list 与 checkpoint/diff
    const listRes = await call(METHODS.CHECKPOINT_LIST, { sessionId: "sess-1" });
    assert(!listRes?.error, "checkpoint/list 不应报错");
    assert(listRes.result.checkpoints.length === 1, "应列出 1 条 checkpoint");

    const cpId = listRes.result.checkpoints[0].checkpointId;
    const diffRes = await call(METHODS.CHECKPOINT_DIFF, { checkpointId: cpId });
    assert(!diffRes?.error, "checkpoint/diff 不应报错");
    assert(diffRes.result.files.length === 2, "diff 应包含 2 个文件");
    const modDiff = diffRes.result.files.find((f: any) => f.path === "hello.txt");
    const addDiff = diffRes.result.files.find((f: any) => f.path === "created.txt");
    assert(modDiff?.status === "modified" && modDiff.added > 0, "hello.txt 应为 modified");
    assert(addDiff?.status === "created" && addDiff.added === 2, "created.txt 应为 created");

    // 3. 回滚至 checkpoint，并验证 redo 反向快照可再恢复
    const restoreRes = await call(METHODS.CHECKPOINT_RESTORE, { checkpointId: cpId });
    assert(!restoreRes?.error && restoreRes.result.restored === true, "checkpoint/restore 应成功");
    assert(!!restoreRes.result.redoCheckpointId, "应生成 redoCheckpointId");
    assert((await fs.readFile(existingFile, "utf8")) === "line1\nline2\n", "hello.txt 应恢复原状");
    let createdExists = true;
    try {
      await fs.access(newFile);
    } catch {
      createdExists = false;
    }
    assert(!createdExists, "新建的 created.txt 应在回滚后被移除");

    // 4. 用 redoCheckpointId 撤销回滚
    const redoRes = await call(METHODS.CHECKPOINT_RESTORE, {
      checkpointId: restoreRes.result.redoCheckpointId,
    });
    assert(!redoRes?.error && redoRes.result.restored === true, "Redo 回滚应成功");
    assert((await fs.readFile(existingFile, "utf8")) === "line1\nline2-edited\nline3\n", "hello.txt 应恢复为修改后内容");
    assert((await fs.readFile(newFile, "utf8")) === "brand new\n", "created.txt 应恢复存在");

    assert(typeof NOTIFICATIONS.CHECKPOINT_CREATED === "string", "CHECKPOINT_CREATED 通知常量应存在");
    console.log("OK: smoke:checkpoint 全部断言通过");
  } finally {
    srv?.stop();
    if (savedData === undefined) delete process.env.FUSION_DATA_DIR;
    else process.env.FUSION_DATA_DIR = savedData;
    await fs.rm(tmpData, { recursive: true, force: true });
    await fs.rm(tmpWork, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
