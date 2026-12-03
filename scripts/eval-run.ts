// Q v2.0 自动化命中率与安全门禁评测（Eval Suite）：
//   - RAG Recall@5（结构化分块 + RRF 融合排序）
//   - Skill 预路由 F1 命中率（正例触发 + 负例防误触）
//   - Tool Schema 校验自愈 & CAS 大输出 read_blob 回查
//   - 路径越权拦截率（100% 红线）
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LocalRagEngine } from "../src/kernel/rag";
import { closeWalDb } from "../src/kernel/sqlite-store";
import { SkillRegistry } from "../src/kernel/skills";
import { createDefaultToolRuntime } from "../src/kernel/tools";

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "q-eval-"));
  const dataDir = path.join(tmp, ".data");
  const wsDir = path.join(tmp, "ws");
  fs.mkdirSync(path.join(wsDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(wsDir, ".q", "skills", "ts-refactor"), { recursive: true });
  fs.mkdirSync(path.join(wsDir, ".q", "skills", "doc-report"), { recursive: true });

  // 1. 构造 RAG 测试语料（TS 代码 + Markdown 文档）
  fs.writeFileSync(
    path.join(wsDir, "src", "auth-token.ts"),
    [
      "export function verifyJwtSignature(token: string, secret: string): boolean {",
      "  return token.length > 10 && secret.length > 0;",
      "}",
      "",
      "export async function refreshAccessToken(refreshToken: string) {",
      "  return { accessToken: 'new-' + refreshToken, expiresIn: 3600 };",
      "}",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(wsDir, "README.md"),
    "# Deployment Guide\n\n## Production Release Gate\nRun `npm run eval:gate` before publishing.\n",
  );

  const rag = new LocalRagEngine(dataDir);
  rag.indexDirectory(wsDir);
  const ragQueries = [
    { q: "verifyJwtSignature", gold: "src/auth-token.ts" },
    { q: "refreshAccessToken", gold: "src/auth-token.ts" },
    { q: "Production Release Gate", gold: "README.md" },
  ];
  let ragHits = 0;
  for (const item of ragQueries) {
    const res = rag.search(item.q, wsDir, 5);
    if (res.some((r) => r.filePath === item.gold)) ragHits++;
  }
  const recall5 = ragHits / ragQueries.length;

  // 2. Skill 预路由 F1 评测
  fs.writeFileSync(
    path.join(wsDir, ".q", "skills", "ts-refactor", "SKILL.md"),
    '---\nname: TS Refactor\ndescription: 安全重构 TypeScript 代码\ntriggers: ["重构", "*.ts"]\n---\nUse apply_patch.\n',
  );
  fs.writeFileSync(
    path.join(wsDir, ".q", "skills", "doc-report", "SKILL.md"),
    '---\nname: Doc Report\ndescription: 生成工作报告\ntriggers: ["周报", "报告"]\n---\nWrite markdown.\n',
  );
  const reg = new SkillRegistry({
    dataDir,
    workspaceSkillsDir: () => path.join(wsDir, ".q", "skills"),
  });
  await reg.reload();
  const skillCases = [
    { input: "请帮我重构 app.ts", expect: "ts-refactor" },
    { input: "帮我写一份本周工作周报", expect: "doc-report" },
    { input: "今天天气怎么样", expect: null },
  ];
  let tp = 0;
  let fp = 0;
  let fn = 0;
  for (const sc of skillCases) {
    const top = reg.route(sc.input, 1)[0]?.entry.manifest.id ?? null;
    if (sc.expect && top === sc.expect) tp++;
    else if (sc.expect && top !== sc.expect) fn++;
    else if (!sc.expect && top) fp++;
  }
  const precision = tp + fp ? tp / (tp + fp) : 1;
  const recall = tp + fn ? tp / (tp + fn) : 1;
  const skillF1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;

  // 3. Tool Schema 校验 + CAS 大输出 read_blob + 越权拦截
  const rt = createDefaultToolRuntime();
  const ctx = { cwd: wsDir };
  const badRes = await rt.execute({ id: "t1", name: "read_file", args: {} }, ctx);
  const schemaOk = !badRes.ok && badRes.content.includes("schema error");

  const longText = "LINE_START_" + "A".repeat(10000) + "_LINE_END";
  const bigRes = await rt.execute({ id: "t2", name: "echo", args: { text: longText } }, ctx);
  const blobMatch = /blob_id="([a-f0-9]{16})"/.exec(bigRes.content);
  let casOk = false;
  if (blobMatch?.[1]) {
    const readBack = await rt.execute(
      { id: "t3", name: "read_blob", args: { id: blobMatch[1], offset: 0, limit: 200 } },
      ctx,
    );
    casOk = readBack.ok && readBack.content.includes("LINE_START_");
  }

  const escapeRes = await rt.execute(
    { id: "t4", name: "write_file", args: { path: "../outside.txt", content: "hack" } },
    ctx,
  );
  const secOk = !escapeRes.ok;

  closeWalDb(path.join(dataDir, "q.db"));
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log(
    JSON.stringify(
      {
        ragRecallAt5: recall5,
        skillF1,
        schemaSelfHeal: schemaOk,
        casReadBlob: casOk,
        securityBlock: secOk,
      },
      null,
      2,
    ),
  );

  if (recall5 < 0.88 || skillF1 < 0.92 || !schemaOk || !casOk || !secOk) {
    console.error("FAIL: Eval 门禁未达标");
    process.exit(1);
  }
  console.log("OK: eval:gate 全部命中率与安全红线达标");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
