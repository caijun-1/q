// 冒烟测试：deep-research 五阶段流水线（src/kernel/research.ts）。
// 端到端跑本地 http server + 真实 skills/docx 脚本，不打桩 mkdocx——
// 因为「报告能不能被 Word 读回来」是整个流程唯一无法靠单测保证的部分。
// 运行：npx tsx scripts/smoke-research.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import {
  markdownToBlocks,
  renderSynthesis,
  runResearch,
  verifyClaimText,
  type DocBlock,
  type ResearchClaim,
  type ResearchDeps,
} from "../src/kernel/research";

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const mkdocxPath = path.join(repoRoot, "skills", "docx", "scripts", "mkdocx.mjs");
const readdocxPath = path.join(repoRoot, "skills", "docx", "scripts", "readdocx.mjs");

/* ---------------- 假网页（内容刻意设计） ---------------- */

// /a 提供可直接核对的事实（含数字，verify 应命中）
const PAGE_A = `<!doctype html><html><head><title>2024 年跨境电商市场观察</title></head><body>
<h1>2024 年跨境电商市场观察</h1>
<p>2024 年该市场达到 120 亿美元，同比增长 18%。</p>
<p>头部三家平台合计占据 46% 的份额。</p>
</body></html>`;

// /b 提供无出处断言（question 阶段应识别为信号缺口）
const PAGE_B = `<!doctype html><html><head><title>明年走势预测</title></head><body>
<h1>明年走势预测</h1>
<p>据估计明年会翻倍，多家机构看好这一赛道。</p>
<p>该赛道目前仍处于早期阶段，用户复购率不到三成。</p>
</body></html>`;

// /c 提供与主流口径相反的内容（synthesize 应把它放进「争议与局限」）
const PAGE_C = `<!doctype html><html><head><title>不同口径下的规模测算</title></head><body>
<h1>不同口径下的规模测算</h1>
<p>然而，另一份报告认为增速会明显放缓，2025 年可能回落至 6%。</p>
<p>不同统计口径导致规模差异较大，这是本次测算的主要局限。</p>
</body></html>`;

/** 极简 HTML → 文本。只处理这三张页面用到的标签，够用即可。 */
function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<\/(p|h[1-6]|div|li|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\r/g, "")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

function titleOf(html: string): string | undefined {
  const match = /<title>([\s\S]*?)<\/title>/i.exec(html);
  return match ? htmlToText(match[1]).trim() || undefined : undefined;
}

const server = http.createServer((req, res) => {
  const url = (req.url ?? "/").split("?")[0];
  const pages: Record<string, string> = { "/a": PAGE_A, "/b": PAGE_B, "/c": PAGE_C };
  if (url === "/boom") {
    res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
    res.end("boom");
    return;
  }
  const page = pages[url];
  if (!page) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found");
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(page);
});

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "q-research-"));

/** 真实调用 mkdocx：这条链路不允许 mock，否则「.docx 是交付物」就落不了地。 */
async function writeDocxWithSkills(blocks: DocBlock[], outPath: string): Promise<string> {
  const blocksFile = path.join(tmpRoot, `blocks-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  await fs.writeFile(blocksFile, JSON.stringify({ blocks }, null, 2), "utf8");
  await execFileAsync(process.execPath, [mkdocxPath, blocksFile, outPath]);
  return path.resolve(outPath);
}

/** 用 readdocx 读回纯文本，验证 docx 真的是个能打开的包，而不是只写了个文件。 */
async function readDocxText(file: string): Promise<string> {
  const { stdout } = await execFileAsync(process.execPath, [readdocxPath, file], { maxBuffer: 8 * 1024 * 1024 });
  return String(stdout);
}

/** 顺着 Markdown 的某个二级标题取一节内容（到下一个二级标题或结尾为止）。 */
function markdownSection(markdown: string, heading: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const start = lines.findIndex((line) => line.trim() === `## ${heading}`);
  if (start < 0) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith("## "));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n");
}

function countBullets(section: string): number {
  return section.split("\n").filter((line) => line.trim().startsWith("- ")).length;
}

try {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object", "http server 应已监听端口");
  const base = `http://127.0.0.1:${address.port}`;

  // 固定步进时钟：让 stages 的时间戳可预测、可排序，避免两次调用拿到同一毫秒
  let tick = 0;
  const clock = (): string => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString();

  const baseDeps: ResearchDeps = {
    async search() {
      return [{ url: `${base}/a` }, { url: `${base}/b` }, { url: `${base}/c` }];
    },
    async fetch(url: string) {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const html = await response.text();
      return { text: htmlToText(html), title: titleOf(html) };
    },
    writeDocx: writeDocxWithSkills,
    now: clock,
  };

  const question = "2024 年跨境电商市场规模与增速如何？";

  /* ==================== 1) 五阶段 + 产物落盘 ==================== */
  const result = await runResearch(
    // 三个页面都在 127.0.0.1 上，演示环境放宽同域上限；生产默认仍是 2
    { question, outDir: path.join(tmpRoot, "run-main"), maxPerHost: 3 },
    baseDeps,
  );
  {
    assert.deepEqual(
      result.stages.map((stage) => stage.name),
      ["discover", "question", "verify", "synthesize", "render"],
      "五个阶段应按固定顺序全部出现",
    );

    for (const stage of result.stages) {
      assert.ok(path.isAbsolute(stage.artifact), `${stage.name} 的 artifact 应是绝对路径：${stage.artifact}`);
      const stat = await fs.stat(stage.artifact).catch(() => undefined);
      assert.ok(stat?.isFile(), `${stage.name} 的 artifact 必须真实存在：${stage.artifact}`);
      assert.ok((stat?.size ?? 0) > 0, `${stage.name} 的 artifact 不能是空文件`);
      assert.ok(stage.startedAt <= stage.endedAt, `${stage.name} 的时间区间应有效`);
    }

    assert.ok(result.runId.startsWith("rs_") && result.runId.length === 11, `runId 应形如 rs_<8hex>：${result.runId}`);
    assert.equal(result.sources.length, 3, "三个页面都应被抓取到");
    assert.ok(result.sources.every((source) => /^s\d+$/.test(source.id)), "来源 id 应连续编号");

    // 中间产物结构可读，不是随便写了个文件
    const discover = JSON.parse(await fs.readFile(result.stages[0].artifact, "utf8")) as {
      queries: string[];
      sources: Array<{ id: string; chars: number }>;
    };
    assert.ok(discover.queries.length >= 3 && discover.queries.length <= 5, "检索式应为 3–5 条互补式子");
    assert.equal(discover.sources.length, 3, "discover.json 应记录全部来源");
    assert.ok(discover.sources.every((source) => source.chars > 0), "discover.json 应记录正文长度");

    const questions = JSON.parse(await fs.readFile(result.stages[1].artifact, "utf8")) as {
      questions: Array<{ question: string; reason: string }>;
    };
    assert.ok(
      questions.questions.some((item) => item.question.includes("据估计") || item.reason.includes("无出处")),
      "question 阶段应把「据估计」识别为无出处断言",
    );

    const evidence = JSON.parse(await fs.readFile(result.stages[2].artifact, "utf8")) as {
      claims: ResearchClaim[];
      stats: { verified: number; unverified: number };
    };
    assert.equal(evidence.claims.length, result.claims.length, "evidence.json 与返回值应一致");
    assert.equal(evidence.stats.verified + evidence.stats.unverified, result.claims.length, "统计应自洽");

    console.log("OK 1: 五阶段齐全，五个 artifact 全部落盘且可解析");
  }

  /* ==================== 2) .docx 是真交付物（readdocx 往返） ==================== */
  {
    assert.ok(result.reportPath, "render 成功时 reportPath 必须有值");
    const docx = await fs.stat(result.reportPath!);
    assert.ok(docx.size > 1000, `report.docx 体积不合理：${docx.size} 字节`);
    assert.ok(result.reportPath!.endsWith("report.docx"), "文件名应固定为 report.docx");

    const text = await readDocxText(result.reportPath!);
    assert.ok(text.includes("跨境电商"), `读回的文本应包含问题关键词：${text.slice(0, 200)}`);
    assert.ok(/\[\^s\d+\]/.test(text), "读回的文本应包含 [^sN] 形式的引用编号");
    assert.ok(text.includes("参考来源"), "应有参考来源一节");
    assert.ok(text.includes("未经核实的说法"), "应有未核实一节（即使为空也要留位）");

    // Markdown → blocks 的转换要经得起检查：标题、表格都在
    const blocks = markdownToBlocks(await fs.readFile(result.stages[3].artifact, "utf8"));
    assert.ok(blocks.some((block) => block.type === "heading" && block.level === 1), "应有一个一级标题");
    assert.ok(blocks.some((block) => block.type === "table"), "参考来源应渲染成表格");
    assert.ok(blocks.some((block) => block.type === "list"), "摘要/争议应渲染成列表");

    console.log(`OK 2: report.docx ${docx.size} 字节，readdocx 读回含问题关键词与 [^sN] 引用`);
  }

  /* ==================== 3) 引用不变式（不允许自相矛盾） ==================== */
  {
    assert.ok(result.claims.length >= 3, `应抽出多条结论，实际 ${result.claims.length}`);

    for (const claim of result.claims) {
      if (claim.verified) {
        assert.ok(claim.sourceIds.length > 0, `verified=true 的结论必须有来源：${claim.text}`);
        assert.ok(claim.evidence && claim.evidence.length > 0, `verified=true 的结论必须有证据片段：${claim.text}`);
        const source = result.sources.find((item) => claim.sourceIds.includes(item.id));
        assert.ok(source, `引用的来源必须存在：${claim.sourceIds.join(",")}`);
        assert.ok(
          claim.evidence!.includes(claim.evidence!.slice(0, 10)),
          "证据片段应来自来源原文（非空且可截断）",
        );
      } else {
        assert.deepEqual(claim.sourceIds, [], `verified=false 的结论不能挂来源（否则就是伪引用）：${claim.text}`);
      }
    }

    // 被引用的来源必须真的含有证据片段，防止「证据」是另起的句子
    for (const claim of result.claims.filter((item) => item.verified)) {
      const hit = result.sources.some((source) => source.text.includes(claim.evidence ?? ""));
      assert.ok(hit, `证据应能在来源正文中原样找到：${claim.evidence}`);
    }

    console.log(`OK 3: ${result.claims.length} 条结论全部满足「有来源⇔已核实」，无自相矛盾`);
  }

  /* ==================== 4) 伪造引用识别 + 未核实一节的数量一致 ==================== */
  {
    const forged = verifyClaimText("该市场达到 999 亿美元", result.sources);
    assert.equal(forged.verified, false, "来源里没有的 999 亿美元必须判为未核实");
    assert.deepEqual(forged.sourceIds, [], "未核实的结论不能带 sourceId");

    // 反向对照：真实句子必须核对通过，否则说明核对逻辑永远判 false
    const real = verifyClaimText("2024 年该市场达到 120 亿美元", result.sources);
    assert.equal(real.verified, true, "来源里存在的句子应核对通过");
    assert.ok(real.sourceIds.length > 0 && real.evidence?.includes("120 亿美元"), "应给出命中来源与证据");

    // 端到端：报告里「未经核实的说法」的条目数必须等于 unverifiedCount
    const md = await fs.readFile(result.stages[3].artifact, "utf8");
    const unverifiedSection = markdownSection(md, "未经核实的说法");
    assert.ok(unverifiedSection.length > 0, "报告必须有「未经核实的说法」一节");
    assert.equal(
      countBullets(unverifiedSection),
      result.unverifiedCount,
      `未核实条目数应等于 unverifiedCount（报告 ${countBullets(unverifiedSection)}，字段 ${result.unverifiedCount}）`,
    );

    // 规则抽取的结论都来自来源原文，所以端到端这里通常为 0；
    // 用纯函数补一个「确实有未核实条目」的场景，证明计数不是恒等于 0。
    const mixedClaims: ResearchClaim[] = [
      {
        id: "c1",
        text: "2024 年该市场达到 120 亿美元",
        sourceIds: ["s1"],
        verified: true,
        evidence: "2024 年该市场达到 120 亿美元，同比增长 18%。",
      },
      { id: "c2", text: "该市场达到 999 亿美元", sourceIds: [], verified: false },
    ];
    const mixed = renderSynthesis({
      question,
      runId: "rs_deadbeef",
      generatedAt: "2026-01-01T00:00:00.000Z",
      sources: result.sources,
      claims: mixedClaims,
      tensions: [{ sourceId: "s3", text: "另一份报告认为增速会明显放缓。" }],
    });
    const mixedSection = markdownSection(mixed, "未经核实的说法");
    assert.equal(countBullets(mixedSection), 1, "一条未核实结论应产生一条条目");
    assert.ok(mixedSection.includes("999 亿美元"), "未核实条目应原样引用该说法");
    assert.ok(mixed.includes("[^s1]") && mixed.includes("[^s3]"), "已核实结论与争议都应带引用");
    assert.ok(mixed.includes("## 争议与局限"), "报告应有争议与局限一节");

    console.log("OK 4: 伪造数字被判 unverified，「未经核实的说法」条目数与 unverifiedCount 一致");
  }

  /* ==================== 5) 单条抓取失败：降级但不中断 ==================== */
  {
    const degradedDeps: ResearchDeps = {
      ...baseDeps,
      async search() {
        return [{ url: `${base}/a` }, { url: `${base}/boom` }];
      },
    };

    const degraded = await runResearch({ question, outDir: path.join(tmpRoot, "run-degraded") }, degradedDeps);
    assert.equal(degraded.stages.length, 5, "抓取失败不应少跑阶段");
    assert.equal(degraded.sources.length, 1, "只有 /a 能抓成功");
    assert.ok(
      degraded.warnings.some((warning) => warning.includes("/boom") && warning.includes("失败")),
      `应有针对 /boom 的 warning：${JSON.stringify(degraded.warnings)}`,
    );
    assert.ok(degraded.reportPath, "降级后仍应产出 docx");
    assert.ok(degraded.claims.length > 0, "抓到的唯一来源仍应产出结论");

    console.log(`OK 5: 单条抓取 500 → 1 条 warning，仍产出 ${degraded.claims.length} 条结论与 docx`);
  }

  /* ==================== 6) render 阶段失败：不抛，保留 synthesis.md ==================== */
  {
    const failingDeps: ResearchDeps = {
      ...baseDeps,
      async writeDocx() {
        throw new Error("模拟磁盘写满");
      },
    };

    const failed = await runResearch({ question, outDir: path.join(tmpRoot, "run-render-fail"), maxPerHost: 3 }, failingDeps);
    assert.equal(failed.reportPath, undefined, "render 失败时 reportPath 必须为空");
    const renderStage = failed.stages.find((stage) => stage.name === "render");
    assert.ok(renderStage, "render 阶段仍应出现在 stages 里");
    assert.ok(renderStage!.artifact.endsWith("synthesis.md"), "render 失败时 artifact 应回退到 synthesis.md");
    const synthesisStat = await fs.stat(path.join(path.dirname(renderStage!.artifact), "synthesis.md"));
    assert.ok(synthesisStat.size > 0, "synthesis.md 必须仍然存在且有内容");
    assert.ok(
      failed.warnings.some((warning) => warning.includes("docx")),
      `应记录 docx 失败原因：${JSON.stringify(failed.warnings)}`,
    );

    console.log("OK 6: writeDocx 抛错 → 不抛出、reportPath 为空、synthesis.md 保留、有 warning");
  }

  /* ==================== 7) discover 全失败：明确报错而不是产出空报告 ==================== */
  {
    const deadDeps: ResearchDeps = {
      ...baseDeps,
      async search() {
        return [];
      },
    };
    await assert.rejects(
      () => runResearch({ question, outDir: path.join(tmpRoot, "run-dead") }, deadDeps),
      (error: unknown) => {
        assert.ok(error instanceof Error, "应抛出 Error");
        assert.ok(String(error.message).includes("discover"), `错误信息应说明 discover 阶段：${String(error)}`);
        return true;
      },
      "没有来源时必须失败，不能产出空报告",
    );

    console.log("OK 7: 无任何来源时抛错，不产出空报告");
  }

  console.log("OK: deep-research 五阶段流水线（产物/引用不变式/降级）全部通过。");
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}
