// 冒烟测试：本地混合知识库 RAG（rag/index | rag/search | rag/stats | rag/clear + 增量跳过）。
// 运行：npm run smoke:rag
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { RpcServer } from "../src/kernel/rpc";
import { METHODS } from "../src/protocol/index";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

async function main(): Promise<void> {
  const tmpData = await fs.mkdtemp(path.join(os.tmpdir(), "q-rag-data-"));
  const tmpWork = await fs.mkdtemp(path.join(os.tmpdir(), "q-rag-work-"));
  const saved = process.env.FUSION_DATA_DIR;
  process.env.FUSION_DATA_DIR = tmpData;
  let srv: RpcServer | undefined;

  try {
    await fs.writeFile(
      path.join(tmpWork, "architecture.md"),
      "# Q 桌面端架构\n\nQ 采用独立本地 JSON-RPC 内核与 SQLite WAL 持久化底座。\n支持时光倒流 Checkpoint 与安全沙箱。",
      "utf8",
    );
    await fs.writeFile(
      path.join(tmpWork, "auth.ts"),
      "export function verifyTokenSignature(token: string) { return token.startsWith('q_'); }\n",
      "utf8",
    );

    const frames: any[] = [];
    srv = new RpcServer((msg) => frames.push(msg));
    let seq = 1;
    const call = async (method: string, params?: unknown) => {
      const id = seq++;
      await srv!.handle(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      return frames.find((f) => f.id === id);
    };

    // 1. 首次索引
    const idx1 = await call(METHODS.RAG_INDEX, { workspace: tmpWork });
    assert(!idx1?.error, "rag/index 不应报错");
    assert(idx1.result.indexedFiles === 2, `应索引 2 个文件（实际 ${idx1.result.indexedFiles}）`);
    assert(idx1.result.totalChunks >= 2, "分块数应 >= 2");

    // 2. 再次索引未改动目录，应全部跳过
    const idx2 = await call(METHODS.RAG_INDEX, { workspace: tmpWork });
    assert(idx2.result.indexedFiles === 0 && idx2.result.skippedFiles === 2, "未改动文件应增量跳过");

    // 3. 中文检索 + 英文 camelCase 检索
    const sZh = await call(METHODS.RAG_SEARCH, { query: "时光倒流 持久化", workspace: tmpWork });
    assert(sZh?.result?.hits?.length > 0, "中文检索应命中 architecture.md");
    assert(sZh.result.hits[0].filePath === "architecture.md", "首位命中应为 architecture.md");

    const sEn = await call(METHODS.RAG_SEARCH, { query: "verifyTokenSignature", workspace: tmpWork });
    assert(sEn?.result?.hits?.length > 0 && sEn.result.hits[0].filePath === "auth.ts", "英文 camelCase 检索应命中 auth.ts");

    // 4. stats 与 clear
    const st = await call(METHODS.RAG_STATS, { workspace: tmpWork });
    assert(st.result.files === 2 && st.result.chunks >= 2, "rag/stats 应返回 2 文件");

    const clr = await call(METHODS.RAG_CLEAR, { workspace: tmpWork });
    assert(clr.result.cleared === true, "rag/clear 应成功");
    const stAfter = await call(METHODS.RAG_STATS, { workspace: tmpWork });
    assert(stAfter.result.files === 0 && stAfter.result.chunks === 0, "清空后 stats 应归零");

    console.log("OK: smoke:rag 全部断言通过");
  } finally {
    srv?.stop();
    if (saved === undefined) delete process.env.FUSION_DATA_DIR;
    else process.env.FUSION_DATA_DIR = saved;
    await fs.rm(tmpData, { recursive: true, force: true });
    await fs.rm(tmpWork, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
