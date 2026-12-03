// 冒烟测试：T14 内置技能 bootstrap + 技能自检（skill doctor）。
//
// 覆盖：
//   1) 端到端加载：bootstrap → RpcServer 的 skill/list **真的**返回七个内置技能且 error 为空
//      （这是本任务的核心：证明技能真的被加载了，而不是直接调脚本自欺欺人）
//   2) 幂等：连续两次 bootstrap，第二次 installed=0 / skipped=7
//   3) 不覆盖用户改动：改过 SKILL.md 后再 bootstrap，改动仍在
//   4) 防自复制：dataDir 落在源目录内部 / 等于源目录 → 返回空且一个目录都不建
//   5) 补偿：删掉一个技能目录 → 只补回那一个
//   6) doctor 正例：七个内置技能全 ok
//   7) doctor 负例：引用缺失脚本 / 脚本语法错 / 缺 description → 各自 ok=false 且 problems 指对
//   8) CLI：`tsx src/cli.ts skill doctor` 能出表格；有问题退出码 1，健康退出码 0
// 全程 os.tmpdir + FUSION_DATA_DIR 隔离，不联网、不污染仓库根。运行：npm run smoke:builtin-skills
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  BUILTIN_SKILLS_ENV,
  bootstrapBuiltinSkills,
  formatBootstrapSummary,
  resolveBuiltinSkillsDir,
} from "../src/kernel/builtin-skills";
import { diagnoseSkills, formatDoctorTable, extractScriptRefs } from "../src/kernel/skill-doctor";
import { SKILL_MD, SkillRegistry } from "../src/kernel/skills";
import { createDefaultToolRuntime } from "../src/kernel/tools";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 仓库自带的七个技能（顺序仅用于展示，断言按集合比）。 */
const EXPECTED = ["docx", "draft-design-system", "frontend-design", "pdf", "pdf-reading", "pptx", "xlsx"];

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

/** 造一个最小可用的 SKILL.md。 */
function skillText(fields: { name?: string; description?: string; body?: string }): string {
  const lines = ["---"];
  if (fields.name !== undefined) lines.push(`name: ${fields.name}`);
  if (fields.description !== undefined) lines.push(`description: ${fields.description}`);
  lines.push("version: 1.0.0", "---", "");
  if (fields.body) lines.push(fields.body);
  return `${lines.join("\n")}\n`;
}

async function writeSkill(dir: string, text: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, SKILL_MD), text, "utf8");
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

/** 跑一次 CLI，返回 { code, stdout, stderr }。 */
async function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
      cwd: ROOT,
      env,
      windowsHide: true,
      timeout: 60000,
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (err) {
    const error = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    return { code: typeof error.code === "number" ? error.code : 1, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "q-builtin-skills-"));

async function main(): Promise<void> {
  // 源目录探测：四条候选路径里至少 project-root/skills 应命中。
  const sourceDir = resolveBuiltinSkillsDir();
  assert(!!sourceDir, `应能定位内置技能源目录（候选含 ${BUILTIN_SKILLS_ENV} / cwd/skills / 模块上溯两级/skills）`);
  console.log(`  sourceDir = ${sourceDir}`);

  // ---------- 1) 端到端加载：bootstrap → skill/list 真的出现七个技能 ----------
  const dataA = path.join(tmpRoot, "dataA");
  const boot1 = await bootstrapBuiltinSkills(dataA, { sourceDir });
  assert(
    boot1.installed.sort().join(",") === [...EXPECTED].sort().join(","),
    `首次 bootstrap 应装上七个技能：installed=${boot1.installed.join(",")}`,
  );
  assert(boot1.skipped.length === 0, `首次 bootstrap 不应有 skipped：${boot1.skipped.join(",")}`);
  // 脚本与模板必须一起落地（只复制 SKILL.md 的技能是残废的）
  assert(await exists(path.join(dataA, "skills", "docx", "scripts", "mkdocx.mjs")), "docx 的 scripts 应一起复制");
  assert(
    await exists(path.join(dataA, "skills", "draft-design-system", "templates", "tokens.json")),
    "draft-design-system 的 templates 应一起复制",
  );

  // 真链路：起 RpcServer 调 skill/list（这是「技能被加载了」的唯一可信证据）
  process.env.FUSION_DATA_DIR = dataA;
  const { RpcServer } = await import("../src/kernel/rpc");
  const frames: Array<Record<string, any>> = [];
  const server = new RpcServer((msg) => frames.push(msg as Record<string, any>));
  let skillList: Array<Record<string, any>> = [];
  try {
    const { METHODS } = await import("../src/protocol/index");
    await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: METHODS.SKILL_LIST, params: {} }));
    const frame = frames.find((f) => f.id === 1);
    assert(frame && frame.result, `skill/list 应返回结果：${JSON.stringify(frame)}`);
    skillList = (frame as Record<string, any>).result as Array<Record<string, any>>;
  } finally {
    server.stop();
  }
  console.log(`  skill/list 返回 ${skillList.length} 个技能：`);
  for (const skill of skillList) {
    console.log(`    - ${skill.id} [${skill.source}] enabled=${skill.enabled} error=${skill.error ?? "-"}`);
  }
  for (const id of EXPECTED) {
    const found = skillList.find((s) => s.id === id);
    assert(!!found, `skill/list 应包含内置技能 ${id}（实际：${skillList.map((s) => s.id).join(",")}）`);
    assert(found!.error === undefined, `${id} 解析不应有 error：${found!.error}`);
    assert(found!.source === "data", `${id} 来源应为 data（实际 ${found!.source}）`);
    assert(found!.bodyChars > 0, `${id} 正文不应为空`);
  }

  // ---------- 2) 幂等 ----------
  const boot2 = await bootstrapBuiltinSkills(dataA, { sourceDir });
  assert(boot2.installed.length === 0, `二次 bootstrap 不应再装：${boot2.installed.join(",")}`);
  assert(boot2.skipped.length === EXPECTED.length, `二次 bootstrap 应全部 skipped=${EXPECTED.length}（实际 ${boot2.skipped.length}）`);
  console.log(`  ${formatBootstrapSummary(boot2)}`);

  // ---------- 3) 不覆盖用户改动 ----------
  const docxSkill = path.join(dataA, "skills", "docx", SKILL_MD);
  const original = await fs.readFile(docxSkill, "utf8");
  const marker = "MARKER-USER-EDIT-不要覆盖这一行";
  await fs.writeFile(docxSkill, `${original}\n${marker}\n`, "utf8");
  const boot3 = await bootstrapBuiltinSkills(dataA, { sourceDir });
  const afterEdit = await fs.readFile(docxSkill, "utf8");
  assert(afterEdit.includes(marker), "bootstrap 不应覆盖用户改过的 SKILL.md");
  assert(boot3.installed.length === 0, "已存在目录不应被重装");

  // ---------- 4) 防自复制 ----------
  const nestedData = path.join(sourceDir!, "tmp-nested-data");
  const nested = await bootstrapBuiltinSkills(nestedData, { sourceDir });
  assert(
    nested.installed.length === 0 && nested.skipped.length === 0,
    `dataDir 落在源目录内部时应返回空结果：${JSON.stringify(nested)}`,
  );
  assert(!(await exists(path.join(nestedData, "skills"))), "防自复制：不得在源目录内部创建 skills 目录");
  const sameAsSource = await bootstrapBuiltinSkills(sourceDir!, { sourceDir });
  assert(
    sameAsSource.installed.length === 0 && sameAsSource.skipped.length === 0,
    `dataDir 等于源目录时应返回空结果：${JSON.stringify(sameAsSource)}`,
  );

  // ---------- 5) 补偿：删一个只补一个 ----------
  const dataB = path.join(tmpRoot, "dataB");
  await bootstrapBuiltinSkills(dataB, { sourceDir });
  await fs.rm(path.join(dataB, "skills", "xlsx"), { recursive: true, force: true });
  const bootFill = await bootstrapBuiltinSkills(dataB, { sourceDir });
  assert(
    bootFill.installed.join(",") === "xlsx",
    `只应补回被删掉的 xlsx：installed=${bootFill.installed.join(",")}`,
  );
  assert(bootFill.skipped.length === EXPECTED.length - 1, `其余应 skipped：${bootFill.skipped.join(",")}`);

  // ---------- 6) doctor 正例：五个内置技能全 ok ----------
  const tools = createDefaultToolRuntime().list().map((tool) => tool.name);
  const goodRegistry = new SkillRegistry({ dataDir: dataA, workspaceSkillsDir: () => undefined });
  await goodRegistry.init();
  const good = await diagnoseSkills(goodRegistry, tools);
  console.log("  正例表格：");
  console.log(formatDoctorTable(good));
  assert(good.entries.length >= EXPECTED.length, `应扫到至少 ${EXPECTED.length} 个技能（实际 ${good.entries.length}）`);
  for (const id of EXPECTED) {
    const entry = good.entries.find((e) => e.id === id);
    assert(!!entry, `doctor 应包含 ${id}`);
    assert(entry!.ok, `${id} 应健康：${entry!.problems.join("；")}`);
    assert(entry!.problems.length === 0, `${id} problems 应为空`);
    assert(entry!.checks.hasSkillMd, `${id} hasSkillMd 应为 true`);
  }
  assert(good.ok, `内置技能整体应 ok：${JSON.stringify(good.entries.filter((e) => !e.ok))}`);
  // docx 有 scripts/，frontend-design 没有
  assert(good.entries.find((e) => e.id === "docx")!.checks.hasScripts, "docx 应有 scripts 目录");
  assert(!good.entries.find((e) => e.id === "frontend-design")!.checks.hasScripts, "frontend-design 无 scripts 目录");

  // ---------- 7) doctor 负例：三类坏技能 ----------
  const dataC = path.join(tmpRoot, "dataC");
  const badRoot = path.join(dataC, "skills");
  // (a) 正文引用了不存在的脚本
  await writeSkill(
    path.join(badRoot, "bad-script"),
    skillText({
      name: "坏脚本引用",
      description: "正文提到一个不存在的脚本",
      body: "运行 `node scripts/nope.mjs` 即可。",
    }),
  );
  // (b) scripts/x.mjs 语法错
  await writeSkill(
    path.join(badRoot, "bad-syntax"),
    skillText({
      name: "语法错",
      description: "脚本本身有语法错",
      body: "运行 `node scripts/x.mjs`。",
    }),
  );
  await fs.mkdir(path.join(badRoot, "bad-syntax", "scripts"), { recursive: true });
  await fs.writeFile(path.join(badRoot, "bad-syntax", "scripts", "x.mjs"), "export const = ;\n", "utf8");
  // (c) front-matter 缺 description
  await writeSkill(path.join(badRoot, "bad-desc"), skillText({ name: "缺描述", body: "没有 description。" }));
  // 对照：健康技能
  await writeSkill(
    path.join(badRoot, "ok-skill"),
    skillText({ name: "健康技能", description: "一切正常", body: "无需脚本。" }),
  );

  const badRegistry = new SkillRegistry({ dataDir: dataC, workspaceSkillsDir: () => undefined });
  await badRegistry.init();
  const bad = await diagnoseSkills(badRegistry, tools);
  console.log("  负例表格：");
  console.log(formatDoctorTable(bad));
  assert(!bad.ok, "存在坏技能时整体应为 ok=false");

  const badScript = bad.entries.find((e) => e.id === "bad-script")!;
  assert(!badScript.ok, "引用缺失脚本的技能应 ok=false");
  assert(
    badScript.problems.some((p) => p.includes("script_missing") && p.includes("scripts/nope.mjs")),
    `应报 script_missing: scripts/nope.mjs（实际 ${badScript.problems.join("；")}）`,
  );
  assert(
    badScript.checks.referencedMissing.includes("scripts/nope.mjs"),
    `referencedMissing 应含 scripts/nope.mjs（实际 ${JSON.stringify(badScript.checks.referencedMissing)}）`,
  );

  const badSyntax = bad.entries.find((e) => e.id === "bad-syntax")!;
  assert(!badSyntax.ok, "脚本语法错的技能应 ok=false");
  assert(
    badSyntax.problems.some((p) => p.startsWith("syntax_error: scripts/x.mjs")),
    `应报 syntax_error: scripts/x.mjs（实际 ${badSyntax.problems.join("；")}）`,
  );

  const badDesc = bad.entries.find((e) => e.id === "bad-desc")!;
  assert(!badDesc.ok, "缺 description 的技能应 ok=false");
  assert(
    badDesc.problems.some((p) => p.includes("description")),
    `应报 description 相关问题（实际 ${badDesc.problems.join("；")}）`,
  );

  const okSkill = bad.entries.find((e) => e.id === "ok-skill")!;
  assert(okSkill.ok, `健康技能不应被误报：${okSkill.problems.join("；")}`);

  // 白名单引用不存在的工具
  const ghostRegistry = new SkillRegistry({ dataDir: path.join(tmpRoot, "dataD"), workspaceSkillsDir: () => undefined });
  await writeSkill(
    path.join(tmpRoot, "dataD", "skills", "ghost-tool"),
    skillText({
      name: "幽灵工具",
      description: "白名单引用了不存在的工具",
      body: "body",
    }).replace("version: 1.0.0", "version: 1.0.0\ntools: [no_such_tool]"),
  );
  await ghostRegistry.init();
  const ghost = await diagnoseSkills(ghostRegistry, tools);
  const ghostEntry = ghost.entries.find((e) => e.id === "ghost-tool")!;
  assert(!ghostEntry.ok, "引用不存在工具的技能应 ok=false");
  assert(
    ghostEntry.problems.some((p) => p.includes("unknown_tool: no_such_tool")),
    `应报 unknown_tool（实际 ${ghostEntry.problems.join("；")}）`,
  );

  // 正文脚本抽取本身
  assert(
    extractScriptRefs("a `scripts/x.mjs` b scripts/y.mjs c scripts/z.txt").join(",") ===
      "scripts/x.mjs,scripts/y.mjs",
    "应只抽取 .mjs/.cjs/.js 的 scripts 路径且去重",
  );

  // ---------- 8) CLI ----------
  const baseEnv = { ...process.env, FUSION_DATA_DIR: dataB };
  const healthy = await runCli(["skill", "doctor"], baseEnv);
  console.log("  CLI 正例输出：");
  console.log(healthy.stdout.trim());
  assert(healthy.code === 0, `全部健康时 CLI 退出码应为 0（实际 ${healthy.code}）\n${healthy.stderr}`);
  assert(healthy.stdout.includes("ok"), "CLI 应打印 ok 行");
  for (const id of EXPECTED) assert(healthy.stdout.includes(id), `CLI 表格应含 ${id}`);

  // 负例用 FUSION_FEATURE_BUILTINSKILLSBOOTSTRAP=0 关掉 bootstrap：
  // 一是让表格只含坏技能便于阅读，二是顺带证明这个开关真的能关掉内置技能落地。
  const broken = await runCli(["skill", "doctor"], {
    ...process.env,
    FUSION_DATA_DIR: dataC,
    FUSION_FEATURE_BUILTINSKILLSBOOTSTRAP: "0",
  });
  console.log("  CLI 负例输出（已关闭 bootstrap）：");
  console.log(broken.stdout.trim());
  assert(broken.code === 1, `有坏技能时 CLI 退出码应为 1（实际 ${broken.code}）`);
  assert(broken.stdout.includes("FAIL"), "CLI 应打印 FAIL 行");
  assert(broken.stdout.includes("bad-script"), "CLI 表格应含坏技能 id");
  assert(broken.stdout.includes("scripts/nope.mjs"), "CLI 应指出缺失的脚本");
  // 开关关闭后内置技能不应被落地（dataC 里本来就没有它们）
  assert(!broken.stdout.includes("docx"), `关闭 bootstrap 后不应出现内置技能：${broken.stdout}`);

  // ---------- 9) 不可用：诊断工具不许谎报健康 ----------
  // 这一组守的是「0 个技能，0 个问题」这个假象：拿不到注册表时必须说「我不知道」，
  // 而不是给一份看起来很健康的空表。三处都要守住：诊断函数、渲染、CLI 退出码。
  const noRegistry = await diagnoseSkills(null);
  assert(!noRegistry.ok, "无注册表时 ok 必须为 false（空表不等于健康）");
  assert(
    typeof noRegistry.unavailable === "string" && noRegistry.unavailable.length > 0,
    `无注册表时 unavailable 必须非空（实际 ${JSON.stringify(noRegistry.unavailable)}）`,
  );
  assert(
    (noRegistry.unavailable ?? "").includes("技能注册表不可用"),
    `unavailable 应带统一前缀（实际 ${noRegistry.unavailable}）`,
  );
  const undefinedRegistry = await diagnoseSkills(undefined, tools, "技能库已关闭");
  assert(
    !undefinedRegistry.ok && (undefinedRegistry.unavailable ?? "").includes("技能库已关闭"),
    `自定义原因应透传到 unavailable（实际 ${undefinedRegistry.unavailable}）`,
  );
  const unavailableTable = formatDoctorTable(noRegistry);
  assert(
    unavailableTable.includes(noRegistry.unavailable ?? "\u0000"),
    `表格应打印不可用原因（实际 ${unavailableTable}）`,
  );

  // CLI 三档退出码的第 2 档：关掉 skills flag → 无法判断 → 退出码 2，且不得出现健康口吻的措辞。
  const unavailable = await runCli(["skill", "doctor"], { ...baseEnv, FUSION_FEATURE_SKILLS: "0" });
  console.log("  CLI 不可用输出（FUSION_FEATURE_SKILLS=0）：");
  console.log(unavailable.stdout.trim());
  assert(unavailable.code === 2, `不可用时 CLI 退出码应为 2（实际 ${unavailable.code}）\n${unavailable.stderr}`);
  assert(unavailable.stdout.includes("不可用"), "CLI 应明确打印「不可用」");
  assert(
    !unavailable.stdout.includes("0 个有问题"),
    `不可用时绝不能打印「0 个有问题」（实际输出：${unavailable.stdout.trim()}）`,
  );
  assert(
    !unavailable.stdout.includes("(没有技能)"),
    `不可用时不能退化成「(没有技能)」（实际输出：${unavailable.stdout.trim()}）`,
  );

  console.log(
    "OK: 内置技能 bootstrap（端到端 skill/list 加载 / 幂等 / 不覆盖用户改动 / 防自复制 / 补偿）" +
      " + skill doctor（正例全绿 / 三类负例定位准确 / CLI 表格与退出码 / 不可用不谎报健康）全部通过。",
  );
}

try {
  await main();
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true });
}
