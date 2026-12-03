// 冒烟测试：失败提示文案（src/kernel/messages.ts）+ 三处落地改造。
// 覆盖：错误码枚举全覆盖、文案质量硬断言（长度/禁用词/英文纯 ASCII）、部分失败三形态、
// 审批三要素、apply_patch 原子失败说明、market/validate 汇总。
// 运行：npx tsx scripts/smoke-messages.ts
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  ERROR_HINTS,
  MARKET_ERROR_CODES,
  describeApproval,
  formatPartialFailure,
  hintFor,
} from "../src/kernel/messages";
import { createDefaultToolRuntime, ToolRuntime } from "../src/kernel/tools";
import { MarketStore } from "../src/kernel/market";
import { PluginHost } from "../src/kernel/plugins";
import { PATH_GUARD_CODE } from "../src/kernel/path-guard";
import type { GitErrorCode } from "../src/kernel/git";

/** 文案里明确不允许出现的敷衍说法。 */
const BANNED_PHRASES = ["请重试", "出错了", "未知错误"];

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "q-messages-"));

try {
  /* ==================== 1) 错误码覆盖完整性 ==================== */
  {
    // MarketErrorCode 有运行时清单，遍历即可；数组本身受 `satisfies` 约束，协议加码会编译失败
    for (const code of MARKET_ERROR_CODES) {
      assert.ok(hintFor(code), `MarketErrorCode.${code} 没有对应文案`);
    }

    // git 的联合类型没有运行时数组，这里手写一份并用类型标注锁住拼写
    const gitCodes: readonly GitErrorCode[] = [
      "git_unavailable",
      "not_a_git_repo",
      "git_forbidden_subcommand",
      "git_timeout",
      "git_failed",
    ];
    for (const code of gitCodes) assert.ok(hintFor(code), `GitErrorCode.${code} 没有对应文案`);

    // path guard 的 code 表本身是运行时常量，直接取值遍历，避免手抄
    for (const code of Object.values(PATH_GUARD_CODE)) {
      assert.ok(hintFor(code), `路径守卫 ${code} 没有对应文案`);
    }

    // 审批 / 计划 / 技能 / front-matter 这几族没有导出枚举，按代码里出现的字面量逐个断言
    const extraCodes = [
      "dirty_worktree_requires_approval",
      "approval_unavailable",
      "plan_mode_readonly",
      "skill_parse_error",
      "skill_missing_field",
      "skill_tool_not_allowed",
      "subagent_tool_not_allowed",
      "frontmatter_missing",
      "frontmatter_invalid",
      "submit_plan_invalid",
      "submit_plan_rejected",
    ];
    for (const code of extraCodes) assert.ok(hintFor(code), `${code} 没有对应文案`);

    // 带后缀的真实形态：技能错误是 `skill_missing_field: description`
    const suffixed = hintFor("skill_missing_field: description");
    assert.equal(suffixed, ERROR_HINTS.skill_missing_field, "冒号后的细节应回退到前缀文案");
    assert.equal(
      hintFor("skill_tool_not_allowed (write_file 不在白名单)"),
      ERROR_HINTS.skill_tool_not_allowed,
      "带括号说明的理由也应命中前缀",
    );

    // 不认识的码必须返回 undefined，让调用方回退原 message；不能让拼错的码被"猜"到
    for (const unknown of [undefined, "", "   ", "nope_unknown_code", "git_failed_v2"]) {
      assert.equal(hintFor(unknown), undefined, `未知 code 不应命中：${String(unknown)}`);
    }

    console.log(
      `OK 1: ${MARKET_ERROR_CODES.length} 个 MarketErrorCode + git/path/审批/技能共 ${extraCodes.length} 条全部有文案`,
    );
  }

  /* ==================== 2) 文案质量硬断言 ==================== */
  {
    const entries = Object.entries(ERROR_HINTS);
    assert.ok(entries.length >= 35, `文案条数偏少：${entries.length}`);

    for (const [code, hint] of entries) {
      // 15 字以下基本等于「失败了，请重试」，达不到「给出下一步」的要求
      assert.ok(hint.zh.length >= 15, `${code} 的中文建议太短（${hint.zh.length} 字）：${hint.zh}`);
      for (const banned of BANNED_PHRASES) {
        assert.ok(!hint.zh.includes(banned), `${code} 的文案出现敷衍说法「${banned}」：${hint.zh}`);
      }
      // 英文必须是英文：只允许可打印 ASCII，混入中文说明 i18n 没覆盖到
      assert.match(hint.en, /^[\x20-\x7E]+$/, `${code} 的英文不是纯 ASCII：${hint.en}`);
      assert.ok(hint.en.length >= 20, `${code} 的英文太短：${hint.en}`);
      // 不可撤销必须把后果写进中文，否则用户会以为点一下就能回去
      if (!hint.reversible) {
        assert.match(hint.zh, /不可|无法|不能/, `${code} 标了不可撤销但没说后果：${hint.zh}`);
      }
      // 可撤销的条目也要给出动作词（改/换/核对/提交…），只陈述现象等于没给下一步
      assert.match(
        hint.zh,
        /改|换|用|先|补|删|清|提交|回退|检|核对|确认|定|读|跑|看|给|升级|安装|打开|轮换|拆|移|写|停|启动/,
        `${code} 的文案没有可执行动作：${hint.zh}`,
      );
    }

    const reversibleFalse = entries.filter(([, hint]) => !hint.reversible).map(([code]) => code);
    assert.ok(reversibleFalse.length >= 6, `不可撤销条目太少，说明 reversible 标得随意：${reversibleFalse.length}`);

    console.log(`OK 2: ${entries.length} 条文案均 ≥15 字、无敷衍词、英文纯 ASCII，${reversibleFalse.length} 条标为不可撤销`);
  }

  /* ==================== 3) 部分失败：三种形态 ==================== */
  {
    // ① 全成功
    const allOk = formatPartialFailure({ done: ["a.txt", "b.txt", "c.txt"], failed: [], skipped: [] });
    assert.ok(allOk.zh.includes("已完成 3 项"), `全成功的中文不对：${allOk.zh}`);
    assert.ok(allOk.zh.includes("全部完成"), `全成功应给出确定结论：${allOk.zh}`);
    assert.ok(!allOk.zh.includes("未处理 0 项"), "全成功时不应出现「未处理 0 项」这种噪音");
    assert.ok(allOk.en.includes("3 completed"), `全成功的英文不对：${allOk.en}`);
    assert.ok(!allOk.en.includes("0 not processed"), "全成功时英文也不应报 0 失败");
    // 英文不能混入中文顿号：格式化函数给两种语言用的是不同分隔符
    assert.ok(!allOk.en.includes("、"), `英文句子混入了中文顿号：${allOk.en}`);

    // ② 全失败
    const allFail = formatPartialFailure({
      done: [],
      failed: [
        { name: "d.txt", reason: "路径越界" },
        { name: "e.txt", reason: "文件不存在" },
      ],
      skipped: [],
    });
    assert.ok(allFail.zh.includes("没有任何条目完成"), `全失败应先说结论：${allFail.zh}`);
    assert.ok(allFail.zh.includes("未处理 2 项"), `全失败应报数量：${allFail.zh}`);
    assert.ok(allFail.zh.includes("d.txt（路径越界）"), `全失败应带原因：${allFail.zh}`);
    assert.ok(allFail.en.includes("Nothing in this batch was completed"), `全失败英文：${allFail.en}`);
    assert.ok(allFail.en.includes("2 not processed"), `全失败英文数量：${allFail.en}`);

    // ③ 部分失败（带 skipped）：数量必须与数组长度严格一致
    const partial = formatPartialFailure({
      done: ["a.txt"],
      failed: [{ name: "d.txt", reason: "路径越界" }],
      skipped: ["e.txt", "f.txt", "g.txt", "h.txt"],
    });
    assert.ok(partial.zh.includes("已完成 1 项"), `部分失败中文：${partial.zh}`);
    assert.ok(partial.zh.includes("未处理 1 项"), `部分失败中文：${partial.zh}`);
    assert.ok(partial.zh.includes("其余 4 项未执行，等你确认"), `部分失败应说明未执行数量：${partial.zh}`);
    assert.ok(partial.en.includes("1 completed") && partial.en.includes("1 not processed"), `部分失败英文：${partial.en}`);
    assert.ok(partial.en.includes("4 remaining"), `部分失败英文未执行数量：${partial.en}`);

    // 数量校验不能只靠 includes：把三个数字都抽出来对一遍，防止「3 项说成 2 项」
    const numbers = /已完成 (\d+) 项.*未处理 (\d+) 项.*其余 (\d+) 项/s.exec(partial.zh);
    assert.ok(numbers, `中文没按顺序给出三个数量：${partial.zh}`);
    assert.deepEqual(
      [Number(numbers![1]), Number(numbers![2]), Number(numbers![3])],
      [1, 1, 4],
      "三个数量必须分别等于 done / failed / skipped 的长度",
    );

    console.log(`OK 3: 全成功/全失败/部分失败三形态数量正确 — ${partial.zh}`);
  }

  /* ==================== 4) 审批三要素 ==================== */
  {
    const writeCopy = describeApproval({ tool: "write_file", args: { path: "src/a.ts" } });
    assert.ok(writeCopy.scope.includes("src/a.ts"), `scope 应指出具体路径：${writeCopy.scope}`);
    assert.equal(writeCopy.reversible, false, "write_file 覆盖后不可撤销");
    assert.ok(writeCopy.consequence.includes("无法恢复"), `write_file 后果要说清：${writeCopy.consequence}`);
    assert.ok(writeCopy.undoHint, "不可撤销时也要说明为什么");

    const patchCopy = describeApproval({
      tool: "apply_patch",
      args: {
        patch: ["*** Begin Patch", "*** Update File: a.ts", "@@", " x", "*** Update File: b.ts", "@@", " y", "*** End Patch"].join("\n"),
      },
    });
    assert.ok(patchCopy.scope.includes("2 个文件"), `apply_patch 的 scope 应数出文件数：${patchCopy.scope}`);
    assert.equal(patchCopy.reversible, true, "apply_patch 可用 git 回退");
    assert.ok(patchCopy.undoHint?.includes("git"), "可撤销时要给出撤销方式");

    const shellCopy = describeApproval({ tool: "shell", args: { command: "rm -rf build" }, reason: "用户要求清理产物" });
    assert.ok(shellCopy.scope.length > 0 && shellCopy.consequence.includes("rm -rf build"), `shell 应回显命令：${shellCopy.consequence}`);
    assert.equal(shellCopy.reversible, false, "shell 副作用不可撤销");
    assert.ok(shellCopy.consequence.includes("用户要求清理产物"), "reason 应出现在后果描述里");

    const commitCopy = describeApproval({ tool: "git_commit", args: { message: "fix: 修正文案" } });
    assert.ok(commitCopy.consequence.includes("fix: 修正文案"), `git_commit 应回显提交信息：${commitCopy.consequence}`);
    assert.equal(commitCopy.reversible, true, "本地提交可 reset");

    const mcpCopy = describeApproval({ tool: "mcp__github__create_issue", args: { title: "x" } });
    assert.ok(mcpCopy.scope.includes("mcp__github__create_issue"), `mcp 应写明工具名：${mcpCopy.scope}`);
    assert.equal(mcpCopy.reversible, false, "外部请求不可撤回");

    const fallback = describeApproval({ tool: "custom_tool", args: { a: 1 } });
    assert.ok(fallback.scope.includes("custom_tool") && fallback.consequence.length > 0, "未知工具也必须有兜底文案");
    assert.equal(fallback.reversible, false, "未知工具默认不可撤销");

    for (const copy of [writeCopy, patchCopy, shellCopy, commitCopy, mcpCopy, fallback]) {
      assert.ok(copy.scope.trim().length > 0, "scope 不能为空");
      assert.ok(copy.consequence.trim().length > 0, "consequence 不能为空");
    }

    console.log("OK 4: 六类工具的 scope/consequence 均非空，write_file 与 shell 标为不可撤销");
  }

  /* ==================== 5) apply_patch 失败：说清第几条 + 磁盘无变化 ==================== */
  {
    const cwd = path.join(tmpRoot, "patch-ws");
    await fs.mkdir(cwd, { recursive: true });
    await fs.writeFile(path.join(cwd, "target.txt"), "alpha\nbeta\n", "utf8");
    await fs.writeFile(path.join(cwd, "old2.txt"), "to be deleted\n", "utf8");

    const runtime = createDefaultToolRuntime();
    const patch = [
      "*** Begin Patch",
      "*** Add File: ok1.txt",
      "+one",
      "*** Update File: target.txt",
      "@@",
      " gamma",
      "-delta",
      "+epsilon",
      "*** Add File: ok3.txt",
      "+three",
      "*** Delete File: old2.txt",
      "*** End Patch",
    ].join("\n");

    const result = await runtime.execute({ id: "bad-patch", name: "apply_patch", args: { patch } }, { cwd });
    assert.equal(result.ok, false, "上下文匹配不上时必须失败");

    const text = result.content;
    assert.ok(text.includes("第 2 条"), `失败消息应指出第几条指令：${text}`);
    assert.ok(text.includes("Update File: target.txt"), `失败消息应指出指令与文件：${text}`);
    assert.ok(text.includes("未执行"), `失败消息应说明其余指令没执行：${text}`);
    assert.ok(text.includes("无变化"), `失败消息应明确磁盘没动：${text}`);
    assert.ok(text.includes("其余 3 条"), `4 条指令失败在第 2 条时，其余应为 3 条：${text}`);
    // 原始错误要保留，方便客户端按 code 分流（path-guard 依赖这一点）
    assert.ok(text.includes("context not found"), `原始错误文本被吃掉了：${text}`);

    // 原子性：失败后一条都不该落盘
    assert.equal(await fs.stat(path.join(cwd, "ok1.txt")).catch(() => undefined), undefined, "失败时不应创建 ok1.txt");
    assert.equal(await fs.stat(path.join(cwd, "ok3.txt")).catch(() => undefined), undefined, "失败时不应创建 ok3.txt");
    assert.equal(await fs.readFile(path.join(cwd, "target.txt"), "utf8"), "alpha\nbeta\n", "失败时 target.txt 不应改动");

    console.log(`OK 5: apply_patch 失败说明 — ${text.split("\n")[0]}`);
  }

  /* ==================== 6) market/validate 汇总 ==================== */
  {
    const dataDir = path.join(tmpRoot, "data");
    const indexDir = path.join(tmpRoot, "index-with-bad");
    await fs.mkdir(indexDir, { recursive: true });
    const goodA = { id: "good-a", type: "skill", version: "1.0.0", source: { kind: "local-dir", path: "." } };
    const goodB = { id: "good-b", type: "skill", version: "1.0.0", source: { kind: "local-dir", path: "." } };
    const bad = { id: "bad-type", type: "widget", version: "1.0.0", source: { kind: "local-dir", path: "." } };
    await fs.writeFile(
      path.join(indexDir, "index.json"),
      `${JSON.stringify({ items: [goodA, goodB, bad] }, null, 2)}\n`,
      "utf8",
    );

    const store = new MarketStore({
      dataDir,
      plugins: new PluginHost(new ToolRuntime()),
      reloadMcp: async () => {},
    });
    const report = await store.validate(indexDir);

    assert.equal(report.summary.ok, 2, `通过的条目应为 2，实际 ${report.summary.ok}`);
    assert.equal(report.summary.failed, 1, `有问题的条目应为 1，实际 ${report.summary.failed}`);
    assert.equal(report.ok, false, "有坏条目时 ok 应为 false");
    // 原有字段必须保持原样，只在旁边加 summary
    assert.equal(report.items.length, 2, "items 仍是校验通过的条目");
    assert.equal(report.errors.length, 1, "errors 仍是逐条错误");
    assert.equal(report.errors[0].code, "invalid_type", "错误码不应被改动");
    assert.equal(report.errors[0].itemId, "bad-type", "错误应带上条目 id");

    // 单条目录（全部通过）时 failed 必须是 0，不能沿用失败的默认值
    const singleDir = path.join(tmpRoot, "single-good");
    await fs.mkdir(singleDir, { recursive: true });
    await fs.writeFile(
      path.join(singleDir, "SKILL.md"),
      "---\nname: solo\ndescription: 单条自检\n---\n正文\n",
      "utf8",
    );
    const single = await store.validate(singleDir);
    assert.equal(single.summary.ok, 1, `单条目录应通过 1 条：${JSON.stringify(single.errors)}`);
    assert.equal(single.summary.failed, 0, "单条全通过时 failed 应为 0");

    console.log("OK 6: market/validate 汇总 summary={ok:2,failed:1}，errors/items 结构未变");
  }

  /* ==================== 7) 坏技能条目带 hint ==================== */
  {
    const { SkillRegistry } = await import("../src/kernel/skills");
    const skillsData = path.join(tmpRoot, "skills-data");
    const badDir = path.join(skillsData, "skills", "broken-skill");
    await fs.mkdir(badDir, { recursive: true });
    // 缺 description：会被判 skill_missing_field 整条跳过，但必须能从 list() 里看见原因
    await fs.writeFile(path.join(badDir, "SKILL.md"), "---\nname: broken-skill\n---\n正文\n", "utf8");

    const registry = new SkillRegistry({ dataDir: skillsData });
    await registry.init();
    const broken = registry.list().find((entry) => entry.manifest.id === "broken-skill");
    assert.ok(broken, "坏技能也要出现在清单里（不然用户不知道它被跳过）");
    assert.ok(broken!.error?.startsWith("skill_missing_field"), `error 字段应保留原始 code：${broken!.error}`);
    assert.ok(broken!.hint && broken!.hint.length >= 15, `坏条目应带人话建议：${broken!.hint}`);
    assert.ok(broken!.hint!.includes("description"), `建议应指出缺的是 description：${broken!.hint}`);

    console.log(`OK 7: 坏技能可见且带 hint — ${broken!.hint}`);
  }

  console.log("OK: 失败提示文案（覆盖/质量/部分失败/审批/apply_patch/validate）全部通过。");
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}
