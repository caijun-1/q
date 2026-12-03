// 冒烟测试：并行多 Agent 扇出（subagent/fanout）与多任务指挥台态势查询（mission/list）。
// 运行：npm run smoke:mission
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { RpcServer } from "../src/kernel/rpc";
import { METHODS, NOTIFICATIONS } from "../src/protocol/index";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

async function main(): Promise<void> {
  const tmpData = await fs.mkdtemp(path.join(os.tmpdir(), "q-mission-data-"));
  const tmpWork = await fs.mkdtemp(path.join(os.tmpdir(), "q-mission-work-"));
  const savedData = process.env.FUSION_DATA_DIR;
  const savedProvider = process.env.FUSION_PROVIDER;
  process.env.FUSION_DATA_DIR = tmpData;
  process.env.FUSION_PROVIDER = "mock";
  let srv: RpcServer | undefined;

  try {
    const frames: any[] = [];
    srv = new RpcServer((msg) => frames.push(msg));
    let seq = 1;
    const call = async (method: string, params?: unknown) => {
      const id = seq++;
      await srv!.handle(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      return frames.find((f) => f.id === id);
    };

    // 并行派发 3 个隔离子代理任务（maxConcurrency = 2）
    const fanoutRes = await call(METHODS.SUBAGENT_FANOUT, {
      cwd: tmpWork,
      maxConcurrency: 2,
      tasks: [
        { task: "子任务 A：分析目录结构" },
        { task: "子任务 B：检查配置文件" },
        { task: "子任务 C：汇总核心结论" },
      ],
    });
    assert(!fanoutRes?.error, `subagent/fanout 不应报错: ${fanoutRes?.error?.message || ""}`);
    const results = fanoutRes.result?.results || [];
    assert(results.length === 3, `应返回 3 个并行子任务结果（实际 ${results.length}）`);
    assert(results.every((r: any) => r.status === "done"), "Mock 下 3 个子任务均应为 done");

    // 验证 subagent/update 通知触发（running + done）
    const updates = frames.filter((f) => f.method === NOTIFICATIONS.SUBAGENT_UPDATE);
    assert(updates.length >= 6, `应发出至少 6 条 subagent/update 通知（实际 ${updates.length}）`);

    // 验证 mission/list 返回 3 条任务态势
    const listRes = await call(METHODS.MISSION_LIST);
    assert(!listRes?.error, "mission/list 不应报错");
    assert(listRes.result?.tasks?.length === 3, "mission/list 应包含 3 条任务");

    console.log("OK: smoke:mission 全部断言通过");
  } finally {
    srv?.stop();
    if (savedData === undefined) delete process.env.FUSION_DATA_DIR;
    else process.env.FUSION_DATA_DIR = savedData;
    if (savedProvider === undefined) delete process.env.FUSION_PROVIDER;
    else process.env.FUSION_PROVIDER = savedProvider;
    await fs.rm(tmpData, { recursive: true, force: true });
    await fs.rm(tmpWork, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
