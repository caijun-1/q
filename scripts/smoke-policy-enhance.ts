// E10 冒烟测试：Policy 模型打分（只升不降 / fail-safe）+ 云端复核审计（白名单 / fail-open）+ 新工具风险 case。
// 不依赖真实模型与网络。运行：npm run smoke:policy-enhance
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PolicyEngine, type CloudReviewHook, type CloudReviewPayload } from "../src/kernel/policy";
import { loadFeatureFlags, parseFeatureList } from "../src/kernel/features";

/** 冲刷 fire-and-forget 的微任务，确保 hook 计数已更新。 */
const flush = () => new Promise<void>((r) => setImmediate(r));

async function main(): Promise<void> {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "q-policy-enhance-"));
  try {
    /* 1) 无 scorer：既有决策与旧版完全一致 */
    const auto = new PolicyEngine("auto");
    assert.strictEqual(auto.evaluate({ name: "echo", args: { text: "x" } }, { cwd }).decision, "auto");
    assert.strictEqual(
      auto.evaluate({ name: "write_file", args: { path: "a.txt", content: "x" } }, { cwd }).decision,
      "auto",
    );
    const dangerous = auto.evaluate({ name: "shell", args: { command: "rm -rf /" } }, { cwd });
    assert.strictEqual(dangerous.decision, "deny");
    assert.strictEqual(dangerous.risk, "high");
    assert.strictEqual(dangerous.score, 95);
    assert.strictEqual(
      auto.evaluate({ name: "read_file", args: { path: "../secret" } }, { cwd }).decision,
      "deny",
      "路径越界应 deny",
    );
    assert.strictEqual(
      auto.evaluate({ name: "read_file", args: { path: "sub/../a.txt" } }, { cwd }).score,
      85,
      "含 .. 应升到 85",
    );
    const mcp = auto.evaluate({ name: "mcp__demo__tool", args: {} }, { cwd });
    assert.strictEqual(mcp.decision, "ask", "MCP 工具应强制 ask");
    assert.strictEqual(mcp.score, 55);
    assert.ok(mcp.reasons.some((r) => r.includes("MCP")));
    assert.strictEqual(new PolicyEngine("deny").evaluate({ name: "echo", args: {} }, { cwd }).decision, "deny");
    assert.strictEqual(new PolicyEngine("deny").evaluate({ name: "echo", args: {} }, { cwd }).score, 100);
    assert.strictEqual(
      new PolicyEngine("ask").evaluate({ name: "write_file", args: { path: "a.txt", content: "x" } }, { cwd })
        .decision,
      "ask",
    );

    /* 1b) 新增工具风险 case */
    assert.strictEqual(auto.evaluate({ name: "apply_patch", args: { path: "a.txt" } }, { cwd }).score, 45);
    assert.strictEqual(auto.evaluate({ name: "update_plan", args: {} }, { cwd }).score, 5);
    assert.strictEqual(auto.evaluate({ name: "list_files", args: {} }, { cwd }).score, 5);
    assert.strictEqual(auto.evaluate({ name: "web_search", args: { query: "x" } }, { cwd }).score, 35);
    assert.strictEqual(auto.evaluate({ name: "web_search", args: { query: "x" } }, { cwd }).decision, "auto");
    assert.strictEqual(
      new PolicyEngine("ask").evaluate({ name: "web_search", args: { query: "x" } }, { cwd }).decision,
      "ask",
      "外发工具在 ask 模式应询问",
    );

    /* 1c) apply_patch 补丁内路径的纵深防御 */
    const patchCall = (patch: string) => ({ name: "apply_patch", args: { patch } });
    const escaped = auto.evaluate(
      patchCall(
        [
          "*** Begin Patch",
          "*** Delete File: ../../important.txt",
          "*** Add File: src/x.ts",
          "+content",
          "*** End Patch",
        ].join("\n"),
      ),
      { cwd },
    );
    assert.strictEqual(escaped.decision, "deny", "补丁内越界路径应 deny");
    assert.strictEqual(escaped.risk, "high");
    assert.strictEqual(escaped.score, 90);
    assert.ok(escaped.reasons.some((r) => r.includes("补丁目标路径越界")));
    assert.ok(escaped.reasons.some((r) => r.includes("patch: 2 files, 1 deletes")));

    const singleDelete = auto.evaluate(patchCall("*** Delete File: a.txt"), { cwd });
    assert.strictEqual(singleDelete.score, 60, "含 Delete File 应至少 60 分");
    assert.ok(singleDelete.score >= 60);
    assert.ok(singleDelete.reasons.some((r) => r.includes("patch: 1 files, 1 deletes")));

    const batch = auto.evaluate(
      patchCall(["*** Update File: a.ts", "*** Add File: b.ts", "*** Update File: c.ts"].join("\n")),
      { cwd },
    );
    assert.ok(batch.score >= 55, "三文件补丁应至少 55 分");
    assert.strictEqual(batch.score, 55);
    assert.ok(batch.reasons.some((r) => r.includes("patch: 3 files, 0 deletes")));

    const singleUpdate = auto.evaluate(
      patchCall("*** Begin Patch\n*** Update File: a.ts\n@@\n-x\n+y\n*** End Patch"),
      { cwd },
    );
    assert.strictEqual(singleUpdate.score, 45, "正常单文件 Update 维持 45 分");

    const badPatch = auto.evaluate(patchCall("not a patch\n*** Delete File:"), { cwd });
    assert.strictEqual(badPatch.score, 45, "解析失败退回基础 45 分且不崩溃");
    await auto.evaluateAsync(patchCall("*** Delete File: ../x"), { cwd }).then((d) => {
      assert.strictEqual(d.score, 90, "evaluateAsync 同样应用补丁内路径检测");
    });

    /* 2) scorer 给低分，规则高危仍 deny（升档不被降档） */
    const lowScorer = new PolicyEngine("auto", { scorer: () => ({ score: 0 }) });
    const low = lowScorer.evaluate({ name: "shell", args: { command: "rm -rf /" } }, { cwd });
    assert.strictEqual(low.decision, "deny");
    assert.strictEqual(low.score, 95);
    assert.ok(low.reasons.some((r) => r.includes("model_score=0")), "应记录模型分来源");

    /* 3) scorer 给高分使 read_file 升档（raise only 生效） */
    const highScorer = new PolicyEngine("auto", {
      scorer: () => ({ score: 90, reasons: ["模型判定可疑"] }),
    });
    const high = highScorer.evaluate({ name: "read_file", args: { path: "a.txt" } }, { cwd });
    assert.strictEqual(high.decision, "deny");
    assert.strictEqual(high.score, 90);
    assert.ok(high.reasons.some((r) => r.includes("model_score=90")));
    assert.ok(high.reasons.some((r) => r.includes("model: 模型判定可疑")));

    /* 4) scorer 抛错 / 异步 / 超时：fail-safe 退回规则分 */
    const throwScorer = new PolicyEngine("auto", {
      scorer: () => {
        throw new Error("boom");
      },
    });
    const thrown = throwScorer.evaluate({ name: "shell", args: { command: "echo hi" } }, { cwd });
    assert.strictEqual(thrown.decision, "auto");
    assert.strictEqual(thrown.score, 60, "抛错时只保留规则分 60");

    const asyncScorer = new PolicyEngine("auto", { scorer: async () => ({ score: 90 }) });
    assert.strictEqual(
      asyncScorer.evaluate({ name: "read_file", args: { path: "a.txt" } }, { cwd }).decision,
      "auto",
      "同步路径忽略异步 scorer",
    );
    const asyncRaised = await asyncScorer.evaluateAsync({ name: "read_file", args: { path: "a.txt" } }, { cwd });
    assert.strictEqual(asyncRaised.decision, "deny", "异步路径应应用模型分");
    assert.ok(asyncRaised.reasons.some((r) => r.includes("model_score=90")));

    const slowScorer = new PolicyEngine("auto", {
      scorer: () => new Promise((resolve) => setTimeout(() => resolve({ score: 95 }), 40)),
      scorerTimeoutMs: 5,
    });
    const timedOut = await slowScorer.evaluateAsync({ name: "read_file", args: { path: "a.txt" } }, { cwd });
    assert.strictEqual(timedOut.decision, "auto", "打分超时后退回规则分（low 自动放行）");
    assert.strictEqual(timedOut.score, 10);

    /* 5) 云端复核：未配置零外发；配置后上报且 payload 仅在白名单内 */
    let externalCalls = 0;
    new PolicyEngine("ask").evaluate(
      { name: "write_file", args: { path: "a.txt", content: "x" } },
      { cwd },
    );
    await flush();
    assert.strictEqual(externalCalls, 0, "未配置 hook 时零外发");

    const captured: CloudReviewPayload[] = [];
    const captureHook: CloudReviewHook = {
      async review(input) {
        externalCalls++;
        captured.push(input);
        return {};
      },
    };
    const audited = new PolicyEngine("ask", { cloudReview: captureHook, sessionId: "sess_1" });
    const secret = path.join(cwd, "sub", "secret.txt");
    const baseDecision = audited.evaluate(
      { name: "write_file", args: { path: secret, content: "TOP SECRET", command: "rm -rf /" } },
      { cwd },
    );
    assert.strictEqual(baseDecision.decision, "ask", "本地决策不应被复核阻塞改变");
    await flush();
    assert.strictEqual(externalCalls, 1, "配置 hook 后应触发一次上报");
    const payload = captured[0];
    assert.deepStrictEqual(
      Object.keys(payload).sort(),
      ["decision", "pathBasename", "risk", "score", "sessionId", "toolName"].sort(),
      "payload 字段必须严格在白名单内",
    );
    const json = JSON.stringify(payload);
    assert.ok(!json.includes("TOP SECRET"), "payload 不得含文件内容");
    assert.ok(!json.includes("rm -rf"), "payload 不得含命令全文");
    assert.ok(!json.includes(cwd), "payload 不得含完整路径");
    assert.ok(!/\\|\//.test(payload.pathBasename ?? ""), "pathBasename 不应含目录分隔符");
    assert.strictEqual(payload.pathBasename, "secret.txt");
    assert.strictEqual(payload.sessionId, "sess_1");
    assert.strictEqual(payload.toolName, "write_file");

    /* 6) hook reject：evaluate / evaluateAsync 均不抛错、本地决策不变（fail-open） */
    const rejectHook: CloudReviewHook = {
      async review() {
        throw new Error("offline");
      },
    };
    const failOpen = new PolicyEngine("ask", { cloudReview: rejectHook });
    const call = { name: "write_file", args: { path: "a.txt", content: "x" } };
    assert.strictEqual(failOpen.evaluate(call, { cwd }).decision, "ask");
    await flush();
    const failOpenAsync = await failOpen.evaluateAsync(call, { cwd });
    assert.strictEqual(failOpenAsync.decision, "ask");
    assert.strictEqual(failOpenAsync.review, undefined);

    /* 6b) 复核建议只能升档不能降档 */
    const denyReview: CloudReviewHook = { async review() { return { decision: "deny", reasons: ["云端判定高危"] }; } };
    const raised = await new PolicyEngine("ask", { cloudReview: denyReview }).evaluateAsync(call, { cwd });
    assert.strictEqual(raised.decision, "deny");
    assert.strictEqual(raised.risk, "high");
    assert.ok(raised.reasons.some((r) => r.includes("cloud_review: 云端判定高危")));
    assert.deepStrictEqual(raised.review, { decision: "deny", reasons: ["云端判定高危"] });

    const autoReview: CloudReviewHook = { async review() { return { decision: "auto" }; } };
    const notLowered = await new PolicyEngine("ask", { cloudReview: autoReview }).evaluateAsync(call, { cwd });
    assert.strictEqual(notLowered.decision, "ask", "复核建议 auto 不得降档");

    /* 7) feature flags：两个新 flag 默认 false，可被白名单/单项覆盖打开 */
    const defaults = loadFeatureFlags({});
    assert.strictEqual(defaults.policy_model_score, false);
    assert.strictEqual(defaults.cloud_review, false);
    const allow = loadFeatureFlags({ FUSION_FEATURES: "policy_model_score,cloud_review" });
    assert.strictEqual(allow.policy_model_score, true);
    assert.strictEqual(allow.cloud_review, true);
    assert.strictEqual(allow.mcp, false, "白名单模式下未列出的能力应关闭");
    const override = loadFeatureFlags({ FUSION_FEATURE_CLOUD_REVIEW: "1" });
    assert.strictEqual(override.cloud_review, true);
    assert.strictEqual(override.policy_model_score, false);
    const forcedOff = loadFeatureFlags({
      FUSION_FEATURES: "policy_model_score",
      FUSION_FEATURE_POLICY_MODEL_SCORE: "0",
    });
    assert.strictEqual(forcedOff.policy_model_score, false, "单项覆盖应可关闭白名单中的能力");
    const parsed = parseFeatureList("policy_model_score");
    assert.ok(parsed);
    assert.strictEqual(parsed?.policy_model_score, true);
    assert.strictEqual(parsed?.cloud_review, false);

    console.log("OK: 模型打分（只升不降 / fail-safe）+ 云端复核（白名单 / fail-open）+ 新工具风险 case + feature flags 全部通过。");
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
}

void main();
