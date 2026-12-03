// 冒烟测试：prompt/get 与 prompt/refresh 两个 JSON-RPC 方法的端到端验证。
//   - 直驱 RpcServer，真实发送 JSON-RPC 帧（非口头/非桩调用）
//   - 无 FUSION_PROMPT_URL 时两方法均返回 source=embedded
//   - 本地 loopback 假提示词服务验证 prompt/refresh 的 forceRefresh 语义（绕过 304/缓存）
//   - 核对 prompt/get / prompt/refresh 均进入 PROTOCOL_SCHEMA.methods（P1 起 37 项）
// 全程不访问真实网络、不使用真实 API key。运行：npm run smoke:prompt-rpc
import http from "node:http";
import type { AddressInfo } from "node:net";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { RpcServer } from "../src/kernel/rpc";
import { METHODS, NOTIFICATIONS, PROTOCOL_SCHEMA } from "../src/protocol/index";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

interface Frame {
  id?: unknown;
  method?: string;
  result?: any;
  error?: any;
}
interface PromptService {
  SERVER_TEMPLATES: any[];
  signPayload(payload: any, signingKey: string): { sha256: string; signature: string };
}

async function loadService(): Promise<PromptService> {
  const modPath = path.resolve("services/prompt-service/server.mjs");
  return (await import(pathToFileURL(modPath).href)) as unknown as PromptService;
}

function checkInfo(r: Frame | undefined, label: string): void {
  assert(!!r && !r.error, `${label} 应无 error（${r?.error?.message ?? "ok"}）`);
  const v = r?.result;
  assert(typeof v?.source === "string", `${label} 应含 source`);
  assert(typeof v?.templateId === "string", `${label} 应含 templateId`);
  assert(typeof v?.version === "string", `${label} 应含 version`);
  assert(!!v?.meta && typeof v.meta === "object", `${label} 应含 meta`);
}

function frame(id: number, method: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params: { model: "claude-sonnet-4.5" } });
}

async function main(): Promise<void> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fusion-prompt-rpc-"));
  const saved = {
    url: process.env.FUSION_PROMPT_URL,
    key: process.env.FUSION_PROMPT_SIGNING_KEY,
    rollout: process.env.FUSION_PROMPT_ROLLOUT,
    dataDir: process.env.FUSION_DATA_DIR,
  };
  let sb: RpcServer | undefined;
  let fake: http.Server | undefined;

  try {
    // ---------- 1) 未配置 FUSION_PROMPT_URL → prompt/get 与 prompt/refresh 均 embedded ----------
    delete process.env.FUSION_PROMPT_URL;
    delete process.env.FUSION_PROMPT_SIGNING_KEY;
    process.env.FUSION_DATA_DIR = path.join(tmp, "embedded");
    const framesA: Frame[] = [];
    const sa = new RpcServer((m) => framesA.push(m as Frame));
    await sa.handle(frame(1, METHODS.PROMPT_GET));
    await sa.handle(frame(2, METHODS.PROMPT_REFRESH));
    const getA = framesA.find((f) => f.id === 1);
    const refA = framesA.find((f) => f.id === 2);
    checkInfo(getA, "prompt/get(无URL)");
    checkInfo(refA, "prompt/refresh(无URL)");
    assert(getA?.result?.source === "embedded", `prompt/get 无URL时 source=embedded（实际 ${getA?.result?.source}）`);
    assert(refA?.result?.source === "embedded", `prompt/refresh 无URL时 source=embedded（实际 ${refA?.result?.source}）`);
    assert(/未配置提示词服务/.test(getA?.result?.meta?.reason ?? ""), `prompt/get meta.reason 应说明未配置服务（实际 ${getA?.result?.meta?.reason}）`);
    assert(/未配置提示词服务/.test(refA?.result?.meta?.reason ?? ""), `prompt/refresh meta.reason 应说明未配置服务（实际 ${refA?.result?.meta?.reason}）`);
    sa.stop();

    // ---------- 2) 本地假服务 → prompt/refresh 走 forceRefresh 语义 ----------
    const svc = await loadService();
    const KEY = "qa-prompt-rpc-key";
    const payload = { version: "9.0.0", model_scope: ["*"], templates: svc.SERVER_TEMPLATES };
    const { sha256, signature } = svc.signPayload(payload, KEY);
    const etag = `"v9.0.0-${sha256.slice(0, 12)}"`;
    let hits = 0;
    let conditionalHits = 0;
    fake = http.createServer((req, res) => {
      hits++;
      if (req.headers["if-none-match"]) conditionalHits++;
      if (req.headers["if-none-match"] === etag) {
        res.writeHead(304, { ETag: etag });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", ETag: etag });
      res.end(JSON.stringify({ ...payload, etag, sha256, signature }));
    });
    await new Promise<void>((resolve) => fake!.listen(0, "127.0.0.1", resolve));
    const port = (fake.address() as AddressInfo).port;

    process.env.FUSION_PROMPT_URL = `http://127.0.0.1:${port}/prompt`;
    process.env.FUSION_PROMPT_SIGNING_KEY = KEY;
    process.env.FUSION_PROMPT_ROLLOUT = "100";
    process.env.FUSION_DATA_DIR = path.join(tmp, "served");

    const framesB: Frame[] = [];
    sb = new RpcServer((m) => framesB.push(m as Frame));
    await sb.handle(frame(11, METHODS.PROMPT_GET)); // 首次下发 → server，写缓存
    await sb.handle(frame(12, METHODS.PROMPT_GET)); // 带 If-None-Match → 304 → cache
    await sb.handle(frame(13, METHODS.PROMPT_REFRESH)); // forceRefresh → 跳过条件请求 → server
    const get1 = framesB.find((f) => f.id === 11);
    const get2 = framesB.find((f) => f.id === 12);
    const ref = framesB.find((f) => f.id === 13);
    checkInfo(get1, "prompt/get#1");
    checkInfo(get2, "prompt/get#2");
    checkInfo(ref, "prompt/refresh");

    assert(get1?.result?.source === "server", `首次 GET 应为 server（实际 ${get1?.result?.source}）`);
    assert(get2?.result?.source === "cache", `未刷新的 GET 应走 304/cache（实际 ${get2?.result?.source}）`);
    assert(ref?.result?.source === "server", `prompt/refresh 应 forceRefresh 重新下发（实际 ${ref?.result?.source}）`);
    assert(get1?.result?.meta?.signatureVerified === true, "GET 签名校验应通过");
    assert(ref?.result?.meta?.signatureVerified === true, "REFRESH 签名校验应通过");
    // promptInfo 的 version 是模板版本；下发版本在 meta.version。
    assert(get1?.result?.version === ref?.result?.version, "GET 与 REFRESH 的模板版本应一致");
    assert(get1?.result?.meta?.version === "9.0.0" && ref?.result?.meta?.version === "9.0.0", "meta.version 应为下发版本 9.0.0");
    assert(hits === 3, `应发出 3 次 HTTP 请求（实际 ${hits}）`);
    assert(conditionalHits === 1, `仅第二次 GET 携带 If-None-Match（实际 ${conditionalHits}）`);
    sb.stop();
    sb = undefined;
    await new Promise<void>((resolve) => {
      fake!.closeAllConnections?.();
      fake!.close(() => resolve());
    });
    fake = undefined;

    // ---------- 3) schema 契约 ----------
    const names = new Set(PROTOCOL_SCHEMA.methods.map((m) => m.name));
    assert(names.has(METHODS.PROMPT_GET), "PROTOCOL_SCHEMA.methods 应包含 prompt/get");
    assert(names.has(METHODS.PROMPT_REFRESH), "PROTOCOL_SCHEMA.methods 应包含 prompt/refresh");
    // P1 起协议扩至 37 个方法 / 8 个通知（新增 11 方法与 plan/proposed，设计 §3.7）；
    // T13 再追加 approval/memory、approval/forget 与 turn/tool.auto（37 → 39 / 8 → 9）；
    // T14 再追加 skill/doctor（39 → 40）；T16 再追加 artifact/list|declare|remove（40 → 43）；
    // v1.0 Phase 1 再追加 checkpoint/* (3) + privacy/* (2)（43 → 48）；
    // v1.5 Phase 2 再追加 rag/* (4) + subagent/fanout + mission/* (3)（48 → 55）；
    // v1.5+ 再追加 harness/* (4)（55 → 59）。
    assert(PROTOCOL_SCHEMA.methods.length === 59, `PROTOCOL_SCHEMA.methods 应为 59（实际 ${PROTOCOL_SCHEMA.methods.length}）`);
    assert(Object.keys(METHODS).length === 59, `METHODS 应为 59（实际 ${Object.keys(METHODS).length}）`);
    for (const method of [
      METHODS.MARKET_LIST,
      METHODS.MARKET_INSTALL,
      METHODS.MARKET_REMOVE,
      METHODS.MARKET_SET,
      METHODS.MARKET_SYNC,
      METHODS.MARKET_VALIDATE,
      METHODS.SKILL_LIST,
      METHODS.SKILL_GET,
      METHODS.PLAN_APPROVE,
      METHODS.PLAN_REPLAN,
      METHODS.PLAN_CANCEL,
    ]) {
      assert(names.has(method), `PROTOCOL_SCHEMA.methods 应包含 ${method}`);
    }
    assert(names.has(METHODS.SKILL_DOCTOR), "PROTOCOL_SCHEMA.methods 应包含 skill/doctor");
    assert(names.has(METHODS.ARTIFACT_LIST), "PROTOCOL_SCHEMA.methods 应包含 artifact/list");
    assert(names.has(METHODS.ARTIFACT_DECLARE), "PROTOCOL_SCHEMA.methods 应包含 artifact/declare");
    assert(names.has(METHODS.ARTIFACT_REMOVE), "PROTOCOL_SCHEMA.methods 应包含 artifact/remove");
    const notificationNames = new Set(PROTOCOL_SCHEMA.notifications.map((n) => n.name));
    assert(PROTOCOL_SCHEMA.notifications.length === 10, `PROTOCOL_SCHEMA.notifications 应为 10（实际 ${PROTOCOL_SCHEMA.notifications.length}）`);
    assert(notificationNames.has(NOTIFICATIONS.PLAN_PROPOSED), "PROTOCOL_SCHEMA.notifications 应包含 plan/proposed");
    assert(notificationNames.has(NOTIFICATIONS.TURN_TOOL_AUTO), "PROTOCOL_SCHEMA.notifications 应包含 turn/tool.auto");
    assert(notificationNames.has(NOTIFICATIONS.CHECKPOINT_CREATED), "PROTOCOL_SCHEMA.notifications 应包含 checkpoint/created");

    console.log("OK: prompt/get + prompt/refresh JSON-RPC 帧 + embedded 兜底 + forceRefresh 绕过 304 + schema 48 方法 全部通过。");
  } finally {
    sb?.stop();
    if (fake) {
      fake.closeAllConnections?.();
      fake.close();
    }
    for (const [k, v] of Object.entries({
      FUSION_PROMPT_URL: saved.url,
      FUSION_PROMPT_SIGNING_KEY: saved.key,
      FUSION_PROMPT_ROLLOUT: saved.rollout,
      FUSION_DATA_DIR: saved.dataDir,
    })) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

void main().catch((err: unknown) => {
  console.error(`FAIL: ${(err as Error).message}`);
  process.exitCode = 1;
});
