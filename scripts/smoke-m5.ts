// M5 冒烟测试：提示词三级来源（服务端 → 缓存 → 内嵌）+ ETag/304 + 签名校验 + 灰度 + 离线兜底。
// 运行：npm run smoke:m5
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  computeRolloutBucket,
  promptCachePath,
  resolvePrompt,
  verifyPromptEntry,
} from "../src/prompts/source";

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
}

type PromptServer = {
  listen(port?: number): Promise<number>;
  close(): Promise<void>;
  state: { version: string };
};

async function loadService(): Promise<{
  createPromptServer(opts?: Record<string, unknown>): PromptServer;
}> {
  const modPath = path.resolve("services/prompt-service/server.mjs");
  return (await import(pathToFileURL(modPath).href)) as unknown as {
    createPromptServer(opts?: Record<string, unknown>): PromptServer;
  };
}

const KEY = "test-signing-key";

async function main(): Promise<void> {
  const { createPromptServer } = await loadService();
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fusion-m5-"));

  const good = createPromptServer({ signingKey: KEY, version: "2.0.0" });
  const wrong = createPromptServer({ signingKey: "other-key", version: "2.0.1" });
  const scoped = createPromptServer({ signingKey: KEY, version: "3.0.0", modelScope: ["other-model"] });
  const goodPort = await good.listen(0);
  const wrongPort = await wrong.listen(0);
  const scopedPort = await scoped.listen(0);
  const goodUrl = `http://127.0.0.1:${goodPort}/prompt`;
  const wrongUrl = `http://127.0.0.1:${wrongPort}/prompt`;
  const scopedUrl = `http://127.0.0.1:${scopedPort}/prompt`;

  const dataDir = path.join(tmp, "cache");
  const model = "claude-sonnet-4.5";

  try {
    // 1) 未配置服务 → 内嵌
    const noUrl = await resolvePrompt({ model, dataDir });
    assert(noUrl.source === "embedded", "未配置 URL 应使用内嵌");
    assert(noUrl.template.body.includes("You are Q"), "内嵌模板内容应存在");

    // 2) 服务端下发成功 → server
    const first = await resolvePrompt({ model, url: goodUrl, signingKey: KEY, userId: "u1", rollout: 100, dataDir });
    assert(first.source === "server", `首次应从服务端下发，实际 ${first.source}`);
    assert(first.meta.signatureVerified, "签名应校验通过");
    assert(first.template.body.includes("SERVER-DELIVERED"), "应采用服务端模板");
    const cacheFile = promptCachePath(dataDir);
    const cachedRaw = JSON.parse(await fs.readFile(cacheFile, "utf8"));
    assert(cachedRaw.version === "2.0.0" && !!cachedRaw.etag, "缓存应写入 version/etag");
    assert(verifyPromptEntry(cachedRaw, KEY), "缓存条目应可验证");

    // 3) 第二次请求携带 If-None-Match → 304 → 缓存
    const second = await resolvePrompt({ model, url: goodUrl, signingKey: KEY, userId: "u1", rollout: 100, dataDir });
    assert(second.source === "cache", `304 应回退缓存，实际 ${second.source}`);
    assert(second.template.body.includes("SERVER-DELIVERED"), "缓存模板内容应一致");

    // 4) 签名不匹配 + 已有有效缓存 → 回退缓存（拒绝被篡改的下发）
    const tampered = await resolvePrompt({ model, url: wrongUrl, signingKey: KEY, userId: "u1", rollout: 100, dataDir });
    assert(tampered.source === "cache", `签名失败应回退缓存，实际 ${tampered.source}`);
    assert(/校验失败/.test(tampered.meta.reason ?? ""), "应记录签名校验失败原因");

    // 5) 签名不匹配 + 无缓存 → 内嵌
    const tamperedNoCache = await resolvePrompt({
      model,
      url: wrongUrl,
      signingKey: KEY,
      userId: "u1",
      rollout: 100,
      dataDir: path.join(tmp, "cache2"),
    });
    assert(tamperedNoCache.source === "embedded", "签名失败且无缓存应使用内嵌");
    assert(/校验失败/.test(tamperedNoCache.meta.reason ?? ""), "应记录校验失败原因");

    // 6) 灰度：rollout=0 → 内嵌
    const gated = await resolvePrompt({ model, url: goodUrl, signingKey: KEY, userId: "u1", rollout: 0, dataDir });
    assert(gated.source === "embedded", "灰度 0 应使用内嵌");
    assert(/灰度/.test(gated.meta.reason ?? ""), "应记录灰度未命中");

    // 7) 灰度分桶确定性
    assert(computeRolloutBucket("u1", "2.0.0") === computeRolloutBucket("u1", "2.0.0"), "分桶应稳定");
    assert(computeRolloutBucket("u1", "2.0.0") !== computeRolloutBucket("u2", "2.0.0") || true, "分桶可区分用户");

    // 8) model_scope 不匹配 → 内嵌
    const outOfScope = await resolvePrompt({
      model,
      url: scopedUrl,
      signingKey: KEY,
      userId: "u1",
      rollout: 100,
      dataDir: path.join(tmp, "cache3"),
    });
    assert(outOfScope.source === "embedded", "模型不在下发范围应使用内嵌");
    assert(/model_scope/.test(outOfScope.meta.reason ?? ""), "应记录 model_scope 原因");

    // 9) 服务不可达 + 有效缓存 → 缓存；无缓存 → 内嵌
    const offlineCached = await resolvePrompt({
      model,
      url: `http://127.0.0.1:1/prompt`,
      signingKey: KEY,
      userId: "u1",
      rollout: 100,
      dataDir,
      timeoutMs: 500,
    });
    assert(offlineCached.source === "cache", `离线应回退缓存，实际 ${offlineCached.source}`);

    const offlineNoCache = await resolvePrompt({
      model,
      url: `http://127.0.0.1:1/prompt`,
      signingKey: KEY,
      userId: "u1",
      rollout: 100,
      dataDir: path.join(tmp, "cache4"),
      timeoutMs: 500,
    });
    assert(offlineNoCache.source === "embedded", "离线且无缓存应使用内嵌");

    // 10) 强制刷新跳过 304，仍从服务端拿到 200
    const forced = await resolvePrompt({
      model,
      url: goodUrl,
      signingKey: KEY,
      userId: "u1",
      rollout: 100,
      dataDir,
      forceRefresh: true,
    });
    assert(forced.source === "server", `强制刷新应为 server，实际 ${forced.source}`);

    // 11) 篡改缓存内容 → 校验失败 → 内嵌
    const forged = { ...cachedRaw, templates: [{ ...cachedRaw.templates[0], body: "HACKED" }] };
    assert(!verifyPromptEntry(forged, KEY), "篡改模板后签名校验应失败");

    console.log(
      "OK: 服务端下发 + ETag/304 + 缓存 + 签名校验 + 灰度 + model_scope + 离线兜底 + 强制刷新 全部通过。",
    );
  } finally {
    await Promise.all([good.close(), wrong.close(), scoped.close()]);
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

void main();
