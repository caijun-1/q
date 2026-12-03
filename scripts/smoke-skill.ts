// 冒烟测试：技能库（P0-4）。
//   - front-matter 解析：好/坏、行内数组、引号、注释、未闭合、行语法错误
//   - 注册表：三来源扫描、单条坏不拖垮、list/get、DTO（enabled/error/bodyChars/tools/model/tags）
//   - 清单注入：≤2000 字、单条 ≤200 字、只含「启用且解析成功」的技能
//   - skill_use + 白名单守卫：激活后白名单内放行 / 白名单外拒绝（tool_result 含 skill_tool_not_allowed）
//   - U1 单轮激活：下一轮 turn 自动失效
//   - 市场接线：market/install 后 skill/list 出现且 enabled=false；enable 后进清单；disable 后离开清单
// 全程使用 os.tmpdir + FUSION_DATA_DIR 隔离，不联网，不污染仓库根。
// 运行：npm run smoke:skill
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "q-skill-"));
const dataDir = path.join(tmpRoot, "data");
const wsRoot = path.join(tmpRoot, "ws");
const wsSkills = path.join(wsRoot, ".q", "skills");
process.env.FUSION_DATA_DIR = dataDir;
await fs.mkdir(wsSkills, { recursive: true });
await fs.mkdir(dataDir, { recursive: true });

const { parseFrontMatter, scalar, stringArray } = await import("../src/kernel/frontmatter");
const {
  SkillRegistry,
  SkillSession,
  createSkillUseTool,
  getSharedSkillSession,
  toSkillDTO,
  SKILL_CATALOG_MAX_CHARS,
  SKILL_DESCRIPTION_MAX_CHARS,
} = await import("../src/kernel/skills");
const { getSharedMarketStore } = await import("../src/kernel/market");
const { RpcServer } = await import("../src/kernel/rpc");
const { METHODS } = await import("../src/protocol/index");
const { ToolRuntime } = await import("../src/kernel/tools");
const { marketItemsDir } = await import("../src/kernel/paths");

/* ---------------- fixture ---------------- */

async function writeSkill(dir: string, id: string, text: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "SKILL.md"), text, "utf8");
}

function skillText(opts: {
  id?: string;
  name?: string;
  description?: string;
  tools?: string;
  version?: string;
  tags?: string;
  body?: string;
}): string {
  const lines = ["---"];
  if (opts.id !== undefined) lines.push(`id: ${opts.id}`);
  if (opts.name !== undefined) lines.push(`name: ${opts.name}`);
  if (opts.version !== undefined) lines.push(`version: ${opts.version}`);
  if (opts.description !== undefined) lines.push(`description: ${opts.description}`);
  if (opts.tools !== undefined) lines.push(`tools: ${opts.tools}`);
  if (opts.tags !== undefined) lines.push(`tags: ${opts.tags}`);
  lines.push("---", "", opts.body ?? "# 正文", "");
  return lines.join("\n");
}

try {
  /* ==================== 1) front-matter 解析 ==================== */
  {
    const good = parseFrontMatter(
      skillText({
        id: "pdf-extract",
        name: "PDF 提取",
        version: "1.0.0",
        description: "从 PDF 提取正文与表格，输出 Markdown",
        tools: "[read_file, write_file]",
        tags: "[pdf, doc]",
        body: "## 步骤\n1. 读取",
      }),
    );
    assert(!good.error, `好 front-matter 不应报错：${JSON.stringify(good.error)}`);
    assert(scalar(good.data, "id") === "pdf-extract", "id 应解析");
    assert(scalar(good.data, "name") === "PDF 提取", "name 应解析");
    assert(stringArray(good.data, "tools")?.join(",") === "read_file,write_file", "行内数组应解析");
    assert(stringArray(good.data, "tags")?.join(",") === "pdf,doc", "tags 数组应解析");
    assert(good.body.startsWith("## 步骤"), `body 应为 front-matter 之后的正文：${JSON.stringify(good.body)}`);

    // 引号 + 注释 + 逗号分隔的标量数组
    const quoted = parseFrontMatter(
      ['---', 'name: "带引号的名字"   # 行尾注释', "tools: read_file, list_files", "tags: 'a'", "---", "body"].join("\n"),
    );
    assert(!quoted.error, "引号/注释不应报错");
    assert(scalar(quoted.data, "name") === "带引号的名字", "引号应被去掉（注释也应剔除）");
    assert(stringArray(quoted.data, "tools")?.join(",") === "read_file,list_files", "逗号分隔应兼容");
    assert(stringArray(quoted.data, "tags")?.join(",") === "a", "单引号应被去掉");

    // 没有 front-matter
    const missing = parseFrontMatter("# 只有正文");
    assert(missing.error?.code === "frontmatter_missing", "缺 front-matter 应报 frontmatter_missing");
    assert(missing.body === "# 只有正文", "缺 front-matter 时 body 应为全文");

    // 未闭合
    const unclosed = parseFrontMatter(["---", "name: x", "body without close"].join("\n"));
    assert(unclosed.error?.code === "frontmatter_invalid", "未闭合应报 frontmatter_invalid");

    // 行语法错误：尽力解析，且带行号
    const invalid = parseFrontMatter(["---", "name: ok", "这不是键值对", "description: d", "---", "b"].join("\n"));
    assert(invalid.error?.code === "frontmatter_invalid", "非法行应报 frontmatter_invalid");
    assert(invalid.error?.line === 3, `应带行号 3，实际 ${invalid.error?.line}`);
    assert(scalar(invalid.data, "name") === "ok" && scalar(invalid.data, "description") === "d", "非法行不应影响其它键的解析");
    console.log("OK 1: front-matter 好/坏解析（数组 / 引号 / 注释 / 缺包裹 / 未闭合 / 行错误+行号）");
  }

  /* ==================== 2) 注册表：三来源 + 单条坏不拖垮 ==================== */
  await writeSkill(
    path.join(wsSkills, "pdf-extract"),
    "pdf-extract",
    skillText({
      id: "pdf-extract",
      name: "PDF 提取",
      version: "1.0.0",
      description: "从 PDF 提取正文与表格，输出 Markdown",
      tools: "[read_file, echo]",
      tags: "[pdf, doc]",
      body: "PDF-BODY-MARKER\n先 read_file 再总结。",
    }),
  );
  await writeSkill(
    path.join(wsSkills, "commit-helper"),
    "commit-helper",
    skillText({ id: "commit-helper", name: "提交助手", description: "按团队规范写 commit message" }),
  );
  await writeSkill(
    path.join(wsSkills, "broken-no-desc"),
    "broken-no-desc",
    skillText({ id: "broken-no-desc", name: "缺描述" }),
  );
  await writeSkill(
    path.join(wsSkills, "broken-front"),
    "broken-front",
    ["---", "name: 未闭合", "", "# body"].join("\n"),
  );
  // data 目录来源
  await writeSkill(
    path.join(dataDir, "skills", "data-skill"),
    "data-skill",
    skillText({ id: "data-skill", name: "数据目录技能", description: "放在 dataDir/skills 下" }),
  );

  const registry = new SkillRegistry({
    dataDir,
    itemsDir: marketItemsDir(dataDir),
    workspaceSkillsDir: () => wsSkills,
  });
  await registry.init();
  {
    const all = registry.list();
    assert(all.length === 5, `应扫到 5 个技能，实际 ${all.length}：${all.map((e) => e.manifest.id).join(",")}`);
    const ids = all.map((e) => e.manifest.id).sort();
    assert(
      JSON.stringify(ids) === JSON.stringify(["broken-front", "broken-no-desc", "commit-helper", "data-skill", "pdf-extract"]),
      `id 集合不符：${ids.join(",")}`,
    );
    const noDesc = registry.get("broken-no-desc");
    assert(!!noDesc?.error && noDesc!.error.includes("skill_missing_field"), `缺 description 应标 skill_missing_field：${noDesc?.error}`);
    const badFront = registry.get("broken-front");
    assert(!!badFront?.error && badFront!.error.includes("skill_parse_error"), `坏 front-matter 应标 skill_parse_error：${badFront?.error}`);

    // DTO 字段
    const dto = toSkillDTO(registry.get("pdf-extract")!);
    assert(dto.id === "pdf-extract" && dto.version === "1.0.0", "DTO id/version");
    assert(dto.tools.join(",") === "read_file,echo", `DTO tools 应为白名单：${dto.tools.join(",")}`);
    assert(dto.tags.join(",") === "pdf,doc", "DTO tags");
    assert(dto.model === "inherit", "DTO model 缺省 inherit");
    assert(dto.enabled === true && dto.source === "workspace", "DTO enabled/source");
    assert(dto.bodyChars > 0, "DTO bodyChars");
    // 缺省白名单（未声明 tools）
    const defaults = toSkillDTO(registry.get("commit-helper")!);
    assert(defaults.tools.length >= 4 && defaults.tools.includes("read_file"), "未声明 tools 应回落到只读默认集合");

    // get 返回正文
    assert(registry.get("pdf-extract")!.body.includes("PDF-BODY-MARKER"), "get 应返回正文");
    assert(registry.get("nope") === undefined, "不存在的技能应返回 undefined");
    assert(registry.list({ includeDisabled: false }).every((e) => e.enabled), "includeDisabled=false 只返回启用项");
    console.log("OK 2: 三来源扫描 / 坏条目标 error 不拖垮 / list / get / DTO 字段");
  }

  /* ==================== 3) 清单注入：字数上限 + 只含启用项 ==================== */
  {
    const section = registry.promptSection();
    assert(!!section && section.id === "skill_catalog", "应生成 skill_catalog 段");
    const body = section!.body;
    assert(body.length <= SKILL_CATALOG_MAX_CHARS, `清单应 ≤${SKILL_CATALOG_MAX_CHARS} 字，实际 ${body.length}`);
    assert(body.includes("pdf-extract") && body.includes("commit-helper"), "清单应含启用技能");
    assert(!body.includes("broken-no-desc") && !body.includes("broken-front"), "坏条目不应注入");
    for (const line of body.split("\n").filter((l) => l.startsWith("- ") && !l.includes("未列出"))) {
      assert(line.length <= SKILL_DESCRIPTION_MAX_CHARS + 60, `单条过长（${line.length}）：${line.slice(0, 60)}…`);
    }
    // 超长描述应被截断到 ≤200 字
    const longDesc = "很长的描述".repeat(120);
    await writeSkill(
      path.join(wsSkills, "long-desc"),
      "long-desc",
      skillText({ id: "long-desc", name: "长描述", description: longDesc }),
    );
    const reg2 = new SkillRegistry({ dataDir, workspaceSkillsDir: () => wsSkills });
    await reg2.init();
    const line2 = reg2
      .promptSection()!
      .body.split("\n")
      .find((l) => l.includes("long-desc"))!;
    assert(line2.length <= SKILL_DESCRIPTION_MAX_CHARS + 60, `长描述应被截断：${line2.length}`);
    assert(line2.includes("…"), "截断应带省略号");

    // 大量技能 → 总长仍 ≤2000 且提示省略
    for (let i = 0; i < 20; i++) {
      await writeSkill(
        path.join(wsSkills, `bulk-${i}`),
        `bulk-${i}`,
        skillText({ id: `bulk-${i}`, name: `批量 ${i}`, description: "批量技能描述".repeat(12) }),
      );
    }
    const reg3 = new SkillRegistry({ dataDir, workspaceSkillsDir: () => wsSkills });
    await reg3.init();
    const bulk = reg3.promptSection()!.body;
    assert(bulk.length <= SKILL_CATALOG_MAX_CHARS, `批量注入应 ≤${SKILL_CATALOG_MAX_CHARS}，实际 ${bulk.length}`);
    assert(bulk.includes("未列出"), "超出预算时应提示还有未列出的技能");
    await fs.rm(path.join(wsSkills, "long-desc"), { recursive: true, force: true });
    for (let i = 0; i < 20; i++) {
      await fs.rm(path.join(wsSkills, `bulk-${i}`), { recursive: true, force: true });
    }
    console.log("OK 3: 清单注入只含启用项 / 总长 ≤2000 / 单条截断 / 超预算提示");
  }

  /* ==================== 4) RPC + skill_use + 白名单守卫（含单轮失效） ==================== */
  const frames: Array<Record<string, unknown>> = [];
  const scripts: Array<Array<{ name: string; args: Record<string, unknown> }>> = [
    // 第 1 轮 step0：激活技能 → echo（白名单内）→ shell（白名单外）
    [
      { name: "skill_use", args: { id: "pdf-extract" } },
      { name: "echo", args: { text: "whitelist-hit" } },
      { name: "shell", args: { command: "echo should-not-run" } },
    ],
    [], // 第 1 轮 step1：结束
    // 第 2 轮 step0：skill_use 失效后 shell 应放行
    [{ name: "shell", args: { command: "echo second-turn-ok" } }],
    [],
    // 第 3 轮 step0：不存在的技能
    [{ name: "skill_use", args: { id: "no-such-skill" } }],
    [],
  ];
  const scripted = {
    name: "scripted",
    index: 0,
    async *streamTurn(): AsyncGenerator<{ type: string; text?: string; call?: unknown; stopReason?: string }> {
      const step = scripts[this.index++] ?? [];
      if (!step.length) {
        yield { type: "done", stopReason: "end_turn" };
        return;
      }
      yield { type: "delta", text: "step" };
      for (const [i, call] of step.entries()) {
        yield { type: "tool_call", call: { id: `call_${this.index}_${i}`, name: call.name, args: call.args } };
      }
      yield { type: "done", stopReason: "tool_use" };
    },
  };
  const server = new RpcServer(
    (msg) => frames.push(msg as Record<string, unknown>),
    () => scripted as unknown as import("../src/kernel/provider").Provider,
  );
  type RuntimeProbe = { has(name: string): boolean };
  const tools = (server as unknown as { createTools(depth: number): RuntimeProbe }).createTools(0);
  {
    assert(tools.has("skill_use"), "depth=0 应注册 skill_use（registerToolSource 接缝）");
    const subTools = (server as unknown as { createTools(depth: number): RuntimeProbe }).createTools(1);
    assert(!subTools.has("skill_use"), "depth=1 不应注册 skill_use");

    const call = async (id: number, method: string, params?: unknown) => {
      await server.handle(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      return frames.find((f) => f.id === id) as { result?: Record<string, unknown>; error?: { code: number; message: string } } | undefined;
    };

    // 第 1 轮
    const started = await call(1, METHODS.TURN_START, { input: "用 pdf 技能", cwd: wsRoot, approvalPolicy: "auto" });
    assert(!!started?.result?.turnId, `turn/start 应返回 turnId：${JSON.stringify(started?.error)}`);
    const turnId = started!.result!.turnId as string;
    await new Promise((r) => setTimeout(r, 250));

    const results = frames
      .filter((f) => f.method === "turn/tool_result")
      .map((f) => (f.params as { turnId: string; result: { name: string; ok: boolean; content: string } }).result);
    const byName = (name: string) => results.find((r) => r.name === name);
    assert(!!byName("skill_use"), `应有 skill_use 结果：${JSON.stringify(results.map((r) => r.name))}`);
    assert(byName("skill_use")!.ok && byName("skill_use")!.content.includes("PDF-BODY-MARKER"), "skill_use 应返回技能正文");
    assert(byName("skill_use")!.content.includes("本轮激活"), "skill_use 应提示已激活");
    assert(byName("echo")!.ok, "白名单内工具应放行（echo 在 pdf-extract 白名单）");
    const shell1 = byName("shell");
    assert(!!shell1 && !shell1.ok && shell1.content.includes("skill_tool_not_allowed"), `白名单外工具应被拒：${JSON.stringify(shell1)}`);
    assert(!shell1!.content.includes("should-not-run"), "被拒调用不应真的执行");

    // 第 2 轮：激活态应已失效（prompt 段提供者在 turn 开始时 reset）
    const started2 = await call(2, METHODS.TURN_START, { sessionId: started!.result!.sessionId, input: "第二轮", cwd: wsRoot });
    assert(!!started2?.result?.turnId, "第二轮应开始");
    const turnId2 = started2!.result!.turnId as string;
    await new Promise((r) => setTimeout(r, 250));
    const shell2 = frames
      .filter((f) => f.method === "turn/tool_result")
      .map((f) => f.params as { turnId: string; result: { name: string; ok: boolean; content: string } })
      .filter((p) => p.turnId === turnId2 && p.result.name === "shell")
      .map((p) => p.result)[0];
    assert(!!shell2 && shell2.ok && shell2.content.includes("second-turn-ok"), `下一轮 shell 应放行（单轮激活）：${JSON.stringify(shell2)}`);

    // 第 3 轮：不存在的技能 → ok:false 且带 skill_not_found
    const started3 = await call(3, METHODS.TURN_START, { sessionId: started!.result!.sessionId, input: "第三个", cwd: wsRoot });
    const turnId3 = started3!.result!.turnId as string;
    await new Promise((r) => setTimeout(r, 250));
    const use3 = frames
      .filter((f) => f.method === "turn/tool_result")
      .map((f) => f.params as { turnId: string; result: { name: string; ok: boolean; content: string } })
      .filter((p) => p.turnId === turnId3 && p.result.name === "skill_use")
      .map((p) => p.result)[0];
    assert(!!use3 && !use3.ok && use3.content.includes("skill_not_found"), `不存在的技能应 skill_not_found：${JSON.stringify(use3)}`);

    // turn/done 只发一次
    const doneCount = frames.filter((f) => f.method === "turn/done" && (f.params as { turnId: string }).turnId === turnId).length;
    assert(doneCount === 1, `第 1 轮 turn/done 应只发一次，实际 ${doneCount}`);
    console.log("OK 4: skill_use 取正文 / 白名单内放行 / 白名单外拒（skill_tool_not_allowed、未执行）/ 单轮激活失效 / skill_not_found");
  }

  /* ==================== 5) 市场接线：install → enabled=false → enable → disable ==================== */
  {
    const skillSrc = path.join(tmpRoot, "src-market-skill");
    await writeSkill(
      skillSrc,
      "market-skill",
      skillText({
        id: "market-skill",
        name: "市场技能",
        version: "0.3.0",
        description: "从市场安装的技能",
        tools: "[read_file]",
        body: "MARKET-BODY",
      }),
    );

    const call = async (id: number, method: string, params?: unknown) => {
      await server.handle(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      return frames.find((f) => f.id === id) as { result?: unknown } | undefined;
    };
    const install = (await call(10, METHODS.MARKET_INSTALL, { path: skillSrc }))!.result as {
      ok: boolean;
      item?: { enabled: boolean };
    };
    assert(install?.ok === true, `market/install 应成功：${JSON.stringify(install)}`);
    assert(install.item!.enabled === false, "安装后应为未启用（install≠enable）");

    // 安装触发 store.setSkillReloader → registry.reload()，skill/list 应立刻出现
    const list1 = (await call(11, METHODS.SKILL_LIST, {}))!.result as Array<{ id: string; enabled: boolean; source: string }>;
    const installed = list1.find((s) => s.id === "market-skill");
    assert(!!installed, `skill/list 应包含已安装技能：${JSON.stringify(list1.map((s) => s.id))}`);
    assert(installed!.enabled === false && installed!.source === "market", "已安装但未启用应 enabled=false、source=market");

    // 通过 RPC 注册表断言清单（与守卫/工具共享同一实例）
    const shared = getSharedSkillSession()!;
    const beforeEnable = shared.registryRef.promptSection()?.body ?? "";
    assert(!beforeEnable.includes("market-skill"), "未启用技能不应进清单");

    const enable = (await call(12, METHODS.MARKET_SET, { id: "market-skill", enabled: true }))!.result as { ok: boolean };
    assert(enable?.ok === true, "market/set 启用应成功");
    const afterEnable = shared.registryRef.promptSection()?.body ?? "";
    assert(afterEnable.includes("market-skill"), `启用后应进清单：${afterEnable}`);

    const set = (await call(13, METHODS.SKILL_GET, { id: "market-skill" }))!.result as {
      skill: { enabled: boolean; version: string; error?: string };
      body: string;
    };
    assert(set.skill.enabled === true && set.skill.version === "0.3.0", `skill/get 应返回启用态与版本：${JSON.stringify(set.skill)}`);
    assert(set.body.includes("MARKET-BODY"), "skill/get 应返回正文");

    const disable = (await call(14, METHODS.MARKET_SET, { id: "market-skill", enabled: false }))!.result as { ok: boolean };
    assert(disable?.ok === true, "market/set 停用应成功");
    const afterDisable = shared.registryRef.promptSection()?.body ?? "";
    assert(!afterDisable.includes("market-skill"), "停用后应离开清单");
    const list2 = (await call(15, METHODS.SKILL_LIST, { includeDisabled: false }))!.result as Array<{ id: string }>;
    assert(!list2.some((s) => s.id === "market-skill"), "includeDisabled=false 时不应返回停用技能");
    const list3 = (await call(16, METHODS.SKILL_LIST, {}))!.result as Array<{ id: string; enabled: boolean }>;
    assert(list3.some((s) => s.id === "market-skill" && !s.enabled), "缺省应返回停用技能（含 enabled=false，便于 UI 管理）");

    // 停用后 skill_use 应被拒（skill_disabled）
    const session = new SkillSession(shared.registryRef);
    let disabledError = "";
    try {
      session.use("market-skill");
    } catch (err) {
      disabledError = (err as Error).message;
    }
    assert(disabledError.includes("skill_disabled"), `停用技能 skill_use 应报 skill_disabled：${disabledError}`);

    // 空 id
    const emptyGet = (await call(17, METHODS.SKILL_GET, { id: "  " }))!.result as { skill: { error?: string } };
    assert(emptyGet.skill.error === "invalid_params", "空 id 应返回 invalid_params");

    // 技能目录确实落在 market/items（T02 的安装落位）
    assert(
      await fs
        .stat(path.join(marketItemsDir(dataDir), "market-skill", "SKILL.md"))
        .then(() => true)
        .catch(() => false),
      "SKILL.md 应落在 market/items/<id>/",
    );
    console.log("OK 5: market/install → enabled=false → enable 进清单 → disable 离清单 + skill_disabled + skill/get 正文");
  }

  /* ==================== 6) 工具级单测（不经 RPC 的守卫语义） ==================== */
  {
    const tool = createSkillUseTool(new SkillSession(registry));
    const out = await tool.run({ id: "pdf-extract" }, { cwd: wsRoot });
    assert(out.includes("PDF-BODY-MARKER") && out.includes("white-list") === false, "工具应返回正文");
    let missing = "";
    try {
      await tool.run({ id: "" }, { cwd: wsRoot });
    } catch (err) {
      missing = (err as Error).message;
    }
    assert(missing.includes("id required"), "缺 id 应报错（由 ToolRuntime 转 ok:false）");
    console.log("OK 6: skill_use 工具直调（正文 / 参数校验）");
  }

  server.stop();
  console.log("OK: 技能库（front-matter / 注册表 / 清单注入 ≤2000 / skill_use / 白名单守卫 / 单轮激活 / 市场接线）全部通过。");
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}
