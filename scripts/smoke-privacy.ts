// 冒烟测试：Local-Only 隐私锁（privacy/get | privacy/set | 阻断外网模型与 web_search）。
// 运行：npm run smoke:privacy
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { RpcServer } from "../src/kernel/rpc";
import { isProviderAllowedInLocalOnly } from "../src/kernel/routes/privacy";
import { METHODS } from "../src/protocol/index";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

async function main(): Promise<void> {
  const tmpData = await fs.mkdtemp(path.join(os.tmpdir(), "q-privacy-"));
  const saved = {
    dataDir: process.env.FUSION_DATA_DIR,
    provider: process.env.FUSION_PROVIDER,
    baseUrl: process.env.FUSION_BASE_URL,
  };
  process.env.FUSION_DATA_DIR = tmpData;

  let srv: RpcServer | undefined;
  try {
    assert(isProviderAllowedInLocalOnly("mock") === true, "mock 应在 Local-Only 下放行");
    assert(isProviderAllowedInLocalOnly("ollama") === true, "ollama 应在 Local-Only 下放行");
    assert(isProviderAllowedInLocalOnly("openai", "http://127.0.0.1:11434/v1") === true, "localhost 端点应放行");
    assert(isProviderAllowedInLocalOnly("anthropic", "https://api.anthropic.com") === false, "外网 Anthropic 应被阻断");

    const frames: any[] = [];
    srv = new RpcServer((msg) => frames.push(msg));
    let seq = 1;
    const call = async (method: string, params?: unknown) => {
      const id = seq++;
      await srv!.handle(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      return frames.find((f) => f.id === id);
    };

    const g1 = await call(METHODS.PRIVACY_GET);
    assert(g1?.result?.localOnly === false, "默认应关闭隐私锁");

    const s1 = await call(METHODS.PRIVACY_SET, { localOnly: true });
    assert(s1?.result?.localOnly === true, "privacy/set(true) 应生效");

    // 模拟外网 provider 被阻断
    process.env.FUSION_PROVIDER = "anthropic";
    process.env.FUSION_BASE_URL = "https://api.anthropic.com";
    const blockedTurn = await call(METHODS.TURN_START, { input: "hello" });
    assert(!!blockedTurn?.error, "开启隐私锁后外网模型 turn/start 应被拒绝");
    assert(String(blockedTurn.error.message).includes("local_only_privacy_lock"), "报错应含 local_only_privacy_lock");

    // 关闭隐私锁后恢复
    const s2 = await call(METHODS.PRIVACY_SET, { localOnly: false });
    assert(s2?.result?.localOnly === false, "privacy/set(false) 应恢复关闭");

    console.log("OK: smoke:privacy 全部断言通过");
  } finally {
    srv?.stop();
    if (saved.dataDir === undefined) delete process.env.FUSION_DATA_DIR;
    else process.env.FUSION_DATA_DIR = saved.dataDir;
    if (saved.provider === undefined) delete process.env.FUSION_PROVIDER;
    else process.env.FUSION_PROVIDER = saved.provider;
    if (saved.baseUrl === undefined) delete process.env.FUSION_BASE_URL;
    else process.env.FUSION_BASE_URL = saved.baseUrl;
    await fs.rm(tmpData, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
