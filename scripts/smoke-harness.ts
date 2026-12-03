// 冒烟测试：全球主流外部驱动探测 + 自定义 CLI/ACP 注册 + turn/start 流式归一化 + 隐私锁联动。
// 运行：npm run smoke:harness
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { RpcServer } from "../src/kernel/rpc";
import { METHODS, NOTIFICATIONS } from "../src/protocol/index";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

async function waitFor(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function main(): Promise<void> {
  const tmpData = await fs.mkdtemp(path.join(os.tmpdir(), "q-harness-data-"));
  const tmpWork = await fs.mkdtemp(path.join(os.tmpdir(), "q-harness-work-"));
  const saved = process.env.FUSION_DATA_DIR;
  process.env.FUSION_DATA_DIR = tmpData;
  let srv: RpcServer | undefined;

  try {
    // 准备两个轻量桩脚本：1) NDJSON CLI 桩；2) 标准 ACP (JSON-RPC) 桩
    const cliStub = path.join(tmpWork, "stub-cli.mjs");
    await fs.writeFile(
      cliStub,
      `
const prompt = process.argv.slice(2).join(" ");
if (prompt === "--version") { console.log("stub-cli 1.0.0"); process.exit(0); }
console.log(JSON.stringify({ type: "thinking", session_id: "ext_sess_99" }));
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "来自外部CLI:" + prompt }] } }));
console.log(JSON.stringify({ event: "done" }));
`,
      "utf8",
    );

    const acpStub = path.join(tmpWork, "stub-acp.mjs");
    await fs.writeFile(
      acpStub,
      `
import readline from "node:readline";
if (process.argv.includes("--version")) { console.log("stub-acp 1.0.0"); process.exit(0); }
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
  } else if (msg.method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_1" } }));
  } else if (msg.method === "session/prompt") {
    console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_thought_chunk" } } }));
    console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "ACP回复:" + msg.params.prompt[0].text } } } }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));
    process.exit(0);
  }
});
`,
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

    // 1. 列出内置 9 大全球平台
    const listRes = await call(METHODS.HARNESS_LIST);
    assert(!listRes?.error, "harness/list 不应报错");
    const ids = new Set((listRes.result?.harnesses || []).map((h: any) => h.id));
    for (const expected of ["codex", "claude", "antigravity", "gemini", "opencode", "goose", "aider", "copilot", "dsh", "trae", "workbuddy", "kimi"]) {
      assert(ids.has(expected), `应包含内置驱动 ${expected}`);
    }

    // 2. 注册自定义 CLI 与 ACP 驱动
    const regCli = await call(METHODS.HARNESS_REGISTER, {
      id: "stub-cli",
      name: "Stub CLI",
      vendor: "Test",
      transport: "cli-ndjson",
      command: process.execPath,
      args: [cliStub, "{{prompt}}"],
    });
    assert(!regCli?.error && regCli.result.installed === true, "自定义 CLI 驱动注册与探测应成功");

    const regAcp = await call(METHODS.HARNESS_REGISTER, {
      id: "stub-acp",
      name: "Stub ACP",
      vendor: "Test",
      transport: "acp",
      command: process.execPath,
      args: [acpStub],
    });
    assert(!regAcp?.error && regAcp.result.installed === true, "自定义 ACP 驱动注册与探测应成功");

    // 3. 通过 stub-cli 运行 turn/start
    const t1 = await call(METHODS.TURN_START, { input: "你好CLI", harness: "stub-cli", cwd: tmpWork });
    assert(!t1?.error && !!t1.result?.turnId, "stub-cli turn/start 应返回 turnId");
    await waitFor(() => frames.some((f) => f.method === NOTIFICATIONS.TURN_DONE && f.params?.turnId === t1.result.turnId));
    const cliDeltas = frames
      .filter((f) => f.method === NOTIFICATIONS.TURN_DELTA && f.params?.turnId === t1.result.turnId)
      .map((f) => f.params.text)
      .join("");
    assert(cliDeltas.includes("来自外部CLI:你好CLI"), `CLI 增量应包含预期文本（实际: ${cliDeltas}）`);

    // 4. 通过 stub-acp 运行 turn/start（验证完整 ACP 握手与流式输出）
    const t2 = await call(METHODS.TURN_START, { input: "你好ACP", harness: "stub-acp", cwd: tmpWork });
    assert(!t2?.error && !!t2.result?.turnId, "stub-acp turn/start 应返回 turnId");
    await waitFor(() => frames.some((f) => f.method === NOTIFICATIONS.TURN_DONE && f.params?.turnId === t2.result.turnId));
    const acpDeltas = frames
      .filter((f) => f.method === NOTIFICATIONS.TURN_DELTA && f.params?.turnId === t2.result.turnId)
      .map((f) => f.params.text)
      .join("");
    assert(acpDeltas.includes("ACP回复:你好ACP"), `ACP 增量应包含预期文本（实际: ${acpDeltas}）`);

    // 5. 开启 Local-Only 隐私锁后，外部驱动应被阻断
    await call(METHODS.PRIVACY_SET, { localOnly: true });
    const blocked = await call(METHODS.TURN_START, { input: "禁止外网", harness: "stub-cli", cwd: tmpWork });
    assert(!!blocked?.error && String(blocked.error.message).includes("local_only_privacy_lock"), "隐私锁开启后应阻断外部驱动");
    await call(METHODS.PRIVACY_SET, { localOnly: false });

    // 6. 移除自定义驱动
    const rm1 = await call(METHODS.HARNESS_REMOVE, { id: "stub-cli" });
    const rm2 = await call(METHODS.HARNESS_REMOVE, { id: "stub-acp" });
    assert(rm1?.result?.removed === true && rm2?.result?.removed === true, "自定义驱动移除应成功");

    console.log("OK: smoke:harness 全部断言通过");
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
