// 冒烟测试：design 技能（frontend-design / draft-design-system）。
// 覆盖：两个 SKILL.md 能被项目解析器接受、tokens2css 的命名与单位、嵌套拍平、
// validate-tokens 的正例与四类反例（含错误路径）、阴影复合值、模板完整性。
// 全程在系统临时目录写中间文件，结束清理。
// 运行：npx tsx scripts/smoke-design-skill.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const frontendSkill = path.join(repoRoot, "skills", "frontend-design", "SKILL.md");
const systemSkillDir = path.join(repoRoot, "skills", "draft-design-system");
const systemSkill = path.join(systemSkillDir, "SKILL.md");
const templatesDir = path.join(systemSkillDir, "templates");
const systemScripts = path.join(systemSkillDir, "scripts");
const tokensPath = path.join(templatesDir, "tokens.json");
const tokens2css = path.join(systemScripts, "tokens2css.mjs");
const validateTokens = path.join(systemScripts, "validate-tokens.mjs");

interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

function runNode(script: string, args: string[]): CliResult {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  if (result.error) throw new Error(`无法启动 node: ${result.error.message}`);
  return {
    status: result.status ?? -1,
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
  };
}

/** 报错信息统一从两个流里找，避免因为输出走 stderr 而漏判。 */
function output(result: CliResult): string {
  return `${result.stdout}${result.stderr}`;
}

/** 读 JSON 再写回，用于构造反例（深拷贝走 JSON，避免共享引用）。 */
async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "q-design-"));

try {
  const { parseFrontMatter, scalar, stringArray } = await import("../src/kernel/frontmatter");

  /* ==================== 1) 两个 SKILL.md 能被项目解析器接受 ==================== */
  {
    const expected: Array<{ file: string; name: string; tools: string[]; triggers: string[] }> = [
      {
        file: frontendSkill,
        name: "frontend-design",
        tools: ["read_file", "write_file", "list_files", "shell"],
        triggers: ["界面", "配色", "字体", "反模式"],
      },
      {
        file: systemSkill,
        name: "draft-design-system",
        tools: ["read_file", "write_file", "list_files", "shell"],
        triggers: ["设计系统", "token", "组件", "动效"],
      },
    ];

    for (const item of expected) {
      const text = await fs.readFile(item.file, "utf8");
      const front = parseFrontMatter(text);

      // error 为 undefined 是硬要求：有 error 时技能会被判 skill_parse_error 整条跳过
      assert.equal(front.error, undefined, `${item.name} 的 front-matter 应无错误：${JSON.stringify(front.error)}`);
      assert.equal(scalar(front.data, "name"), item.name, `name 必须与目录名一致（${item.name}）`);

      const description = scalar(front.data, "description") ?? "";
      assert.ok(description.length > 0, `${item.name} 必须写 description`);
      assert.ok(
        description.length <= 200,
        `${item.name} 的 description 必须 ≤200 字，实际 ${description.length}（超长会被列表页截断）`,
      );
      for (const trigger of item.triggers) {
        assert.ok(description.includes(trigger), `${item.name} 的 description 应含触发词「${trigger}」`);
      }

      // tools 必须真的是行内数组，否则会被 loaders 当成标量字符串
      assert.ok(Array.isArray(front.data.tools), `${item.name} 的 tools 必须是行内数组`);
      assert.deepEqual(stringArray(front.data, "tools"), item.tools, `${item.name} 的 tools 白名单`);
      assert.equal(scalar(front.data, "version"), "1.0.0", `${item.name} 的 version`);
      assert.ok(front.body.trim().length > 0, `${item.name} 的正文不能为空`);
    }

    // frontend-design 有 100 行上限：超了说明在写 CSS 教程而不是判断标准
    const frontendLines = (await fs.readFile(frontendSkill, "utf8")).split(/\r?\n/).length;
    assert.ok(frontendLines <= 100, `frontend-design/SKILL.md 必须 ≤100 行，实际 ${frontendLines}`);
    const frontendBody = (await fs.readFile(frontendSkill, "utf8")).replace(/\r\n/g, "\n");
    for (const section of ["反模式", "不适用场景", "交付前自查"]) {
      assert.ok(frontendBody.includes(section), `frontend-design 正文应包含「${section}」`);
    }

    console.log("OK 1: 两个 SKILL.md front-matter 合法，name/description/tools 均符合技能加载器要求");
  }

  /* ==================== 2) tokens2css：真实模板的完整转换 ==================== */
  let templateCss = "";
  {
    const cssFile = path.join(tmpRoot, "tokens.css");
    const result = runNode(tokens2css, [tokensPath, "--out", cssFile]);
    assert.equal(result.status, 0, `tokens2css 应成功：${output(result)}`);

    templateCss = await fs.readFile(cssFile, "utf8");

    // 三个冒烟锚点：品牌色、间距序列、字号序列
    for (const anchor of ["--color-brand-primary:", "--space-4:", "--font-size-500:"]) {
      assert.ok(templateCss.includes(anchor), `生成的 CSS 应包含 ${anchor}`);
    }

    // 数字补单位：space.4 = 16 → 16px；fontSize.500 = 16 → 16px；duration 补 ms
    assert.ok(templateCss.includes("--space-4: 16px;"), "space.4 应输出 16px");
    assert.ok(templateCss.includes("--font-size-500: 16px;"), "fontSize.500 应输出 16px");
    assert.ok(/--motion-duration-fast: 140ms;/.test(templateCss), "duration 应补 ms 单位");

    // 无单位分组不能误补 px，否则行高会从 1.5 变成 1.5px
    assert.ok(/--line-height-normal: 1\.5;/.test(templateCss), "lineHeight 必须保持无单位");
    assert.ok(/--z-index-modal: 1300;/.test(templateCss), "zIndex 必须是无单位整数");

    // camelCase → kebab-case：primaryHover / focusRing / onPrimary 都要拆开
    assert.ok(templateCss.includes("--color-brand-primary-hover:"), "primaryHover 应转成 primary-hover");
    assert.ok(templateCss.includes("--shadow-focus-ring:"), "focusRing 应转成 focus-ring");
    assert.ok(templateCss.includes("--color-brand-on-primary:"), "onPrimary 应转成 on-primary");

    // 字符串值原样透传（字体栈里的引号不能丢）
    assert.ok(
      templateCss.includes('--font-family-sans: "Inter", "Noto Sans SC"'),
      "字体栈应原样透传，包括引号",
    );

    // 结构完整性：花括号成对、每条声明有分号、没有空值与 undefined
    assert.ok(templateCss.includes(":root {") && templateCss.trimEnd().endsWith("}"), "应以 :root 块输出并正确闭合");
    assert.equal(
      (templateCss.match(/\{/g) ?? []).length,
      (templateCss.match(/\}/g) ?? []).length,
      "花括号必须成对",
    );
    assert.equal(/--[\w-]+:\s*;/.exec(templateCss), null, "不允许出现空值变量（--x: ;）");
    assert.ok(!templateCss.includes("undefined"), "输出里不应出现 undefined");
    assert.ok(!templateCss.includes("NaN"), "输出里不应出现 NaN");
    assert.ok(!/--[\w-]+:\s*[^;]*;;/.test(templateCss), "不应出现重复分号");

    // 每条变量声明都以分号结尾
    const declarations = templateCss
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith("--"));
    assert.ok(declarations.length >= 60, `应有足量变量（实际 ${declarations.length} 条）`);
    for (const line of declarations) {
      assert.ok(/;\s*(?:\/\*.*\*\/)?$/.test(line), `声明必须以分号结尾：${line}`);
    }

    console.log(`OK 2: tokens2css 生成 ${declarations.length} 个变量，单位/kebab/透传/无空值 均正确`);
  }

  /* ==================== 3) --json 映射表 + 嵌套三层拍平 ==================== */
  {
    const jsonResult = runNode(tokens2css, [tokensPath, "--json"]);
    assert.equal(jsonResult.status, 0, `--json 应成功：${output(jsonResult)}`);
    const mapping = JSON.parse(jsonResult.stdout) as Record<string, string>;
    assert.equal(mapping["--color-brand-primary"], "#2f5cff", "--json 应给出扁平映射表");
    assert.equal(mapping["--space-4"], "16px", "--json 里也应带单位");
    assert.ok(!("--meta" in mapping) && !Object.keys(mapping).some((key) => key.startsWith("--$")),
      "$meta 这类元信息不应生成变量");

    // 深三层：color.brand.primary（对象叶子）与 camera 风格的 camelCase 三层
    const nested = {
      color: {
        brand: {
          primary: { value: "#123456", description: "三层嵌套" },
          primaryHover: { value: "#0f2a80", description: "三层 + camelCase" },
        },
      },
      fontSize: {
        base: { compact: { value: 13, description: "三层数字，按 fontSize 补 px" } },
      },
    };
    const nestedFile = path.join(tmpRoot, "nested.json");
    await writeJson(nestedFile, nested);

    const nestedResult = runNode(tokens2css, [nestedFile]);
    assert.equal(nestedResult.status, 0, `嵌套 tokens 应成功：${output(nestedResult)}`);
    const nestedCss = nestedResult.stdout;

    // 变量名必须是完整路径拼接，缺任何一段都说明递归时丢了层级
    assert.ok(nestedCss.includes("--color-brand-primary: #123456;"), "三层路径应拼成 --color-brand-primary");
    assert.ok(nestedCss.includes("--color-brand-primary-hover: #0f2a80;"), "三层 + camelCase 应完整拼接");
    assert.ok(nestedCss.includes("--font-size-base-compact: 13px;"), "第二层是 camelCase 时，叶子补单位仍按 fontSize 分组");

    console.log("OK 3: --json 映射表正确，三层嵌套与 camelCase 路径完整拼接");
  }

  /* ==================== 4) validate-tokens：正例 + 四类反例 ==================== */
  {
    const okResult = runNode(validateTokens, [tokensPath]);
    assert.equal(okResult.status, 0, `合法 tokens 应通过：${output(okResult)}`);
    assert.ok(okResult.stdout.includes("校验通过"), "通过时应给出明确结论");

    const base = JSON.parse(await fs.readFile(tokensPath, "utf8")) as Record<string, any>;

    /** 每个反例：改一处 → 必须退出 1，且报错里出现预期路径（只改脚本不算修好）。 */
    const cases: Array<{ name: string; mutate: (tokens: Record<string, any>) => void; expectPath: string; label: string }> = [
      {
        name: "missing-color",
        label: "缺 color 分组",
        mutate: (tokens) => {
          delete tokens.color;
        },
        expectPath: "color",
      },
      {
        name: "bad-color",
        label: "非法颜色 #GGGGGG",
        mutate: (tokens) => {
          tokens.color.brand.primary = { value: "#GGGGGG", description: "写错的十六进制" };
        },
        expectPath: "color.brand.primary.value",
      },
      {
        name: "bad-easing",
        label: "非法缓动 swing",
        mutate: (tokens) => {
          tokens.motion.easing.standard = "swing";
        },
        expectPath: "motion.easing.standard",
      },
      {
        name: "bad-zindex",
        label: "zIndex 传字符串",
        mutate: (tokens) => {
          tokens.zIndex.modal = "1300";
        },
        expectPath: "zIndex.modal",
      },
    ];

    for (const testCase of cases) {
      const tokens = JSON.parse(JSON.stringify(base));
      testCase.mutate(tokens);
      const file = path.join(tmpRoot, `${testCase.name}.json`);
      await writeJson(file, tokens);

      const result = runNode(validateTokens, [file]);
      const text = output(result);
      assert.equal(result.status, 1, `${testCase.label} 应以退出码 1 失败，实际 ${result.status}：${text}`);
      assert.ok(text.includes(testCase.expectPath), `${testCase.label} 的报错应指出路径 ${testCase.expectPath}：${text}`);
      // 错误必须是"原因 + 位置"，不能只有 invalid 这种没法行动的词
      assert.ok(/不是合法|缺少|必须是|要求|为空/.test(text), `${testCase.label} 的报错应说明原因：${text}`);
    }

    // 坏 JSON 也要走退出码 1，不能抛未捕获异常
    const brokenFile = path.join(tmpRoot, "broken.json");
    await fs.writeFile(brokenFile, "{ \"color\": ", "utf8");
    const broken = runNode(validateTokens, [brokenFile]);
    assert.equal(broken.status, 1, "JSON 语法错误应以退出码 1 结束");
    assert.ok(output(broken).includes(brokenFile), "应指出是哪个文件解析失败");

    console.log("OK 4: 合法 tokens 退出 0；缺组/坏颜色/坏缓动/字符串 zIndex 均退出 1 且报出具体路径");
  }

  /* ==================== 5) 阴影复合值展开成合法 box-shadow ==================== */
  {
    const shadowLine = templateCss
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.startsWith("--shadow-sm:"));

    assert.ok(shadowLine, "应生成 --shadow-sm");
    // 四段长度 + 颜色，缺 px 或颜色都不是合法的 box-shadow
    assert.ok(/--shadow-sm: 0px 2px 6px 0px rgba\(16, 24, 40, 0\.08\);/.test(shadowLine!), `阴影应展开成完整语法：${shadowLine}`);
    assert.ok(/\d+px/.test(shadowLine!), "阴影必须带 px 偏移");
    assert.ok(/rgba?\(|#[0-9a-f]{3,8}/i.test(shadowLine!), "阴影必须带具体颜色");

    // 多层阴影用逗号拼接，不能变成 "0px 0px[object Object]"
    const layered = {
      shadow: {
        layered: [
          { offsetX: 0, offsetY: 1, blur: 2, spread: 0, color: "rgba(0, 0, 0, 0.08)" },
          { offsetX: 0, offsetY: 8, blur: 24, spread: -4, color: "rgba(0, 0, 0, 0.16)" },
        ],
      },
    };
    const layeredFile = path.join(tmpRoot, "layered-shadow.json");
    await writeJson(layeredFile, layered);
    const layeredResult = runNode(tokens2css, [layeredFile]);
    assert.equal(layeredResult.status, 0, `多层阴影应成功：${output(layeredResult)}`);
    assert.ok(
      layeredResult.stdout.includes(
        "--shadow-layered: 0px 1px 2px 0px rgba(0, 0, 0, 0.08), 0px 8px 24px -4px rgba(0, 0, 0, 0.16);",
      ),
      `多层阴影应按顺序用逗号拼接：${layeredResult.stdout}`,
    );

    // 缺 color 的阴影必须报错，而不是靠浏览器默认值
    const badShadow = path.join(tmpRoot, "bad-shadow.json");
    await writeJson(badShadow, { shadow: { broken: { offsetX: 0, offsetY: 1, blur: 2 } } });
    const badShadowResult = runNode(tokens2css, [badShadow]);
    assert.equal(badShadowResult.status, 1, "缺 color 的阴影应失败");
    assert.ok(output(badShadowResult).includes("shadow.broken"), "应指出是哪条阴影缺 color");

    console.log("OK 5: 阴影展开为合法 box-shadow（含 px 与颜色），多层逗号拼接，缺 color 会失败");
  }

  /* ==================== 6) 模板完整性 ==================== */
  {
    const expectedFiles = ["brand-book.md", "tokens.json", "typography.md", "components.md", "motion.md"];
    for (const name of expectedFiles) {
      const file = path.join(templatesDir, name);
      const stat = await fs.stat(file).catch(() => undefined);
      assert.ok(stat?.isFile(), `模板 ${name} 必须存在`);
      assert.ok((stat?.size ?? 0) > 200, `模板 ${name} 不能是空壳（实际 ${stat?.size ?? 0} 字节）`);
    }

    const brandBook = await fs.readFile(path.join(templatesDir, "brand-book.md"), "utf8");
    for (const heading of ["## 定位", "## 人格", "## 语调", "## 视觉原则", "## 禁忌"]) {
      assert.ok(brandBook.includes(heading), `品牌书应包含「${heading}」一节`);
    }

    const components = await fs.readFile(path.join(templatesDir, "components.md"), "utf8");
    const states = ["default", "hover", "focus", "active", "disabled", "loading", "error", "empty"];
    const headerLine = components
      .split(/\r?\n/)
      .find((line) => line.trimStart().startsWith("|") && states.every((state) => line.includes(state)));
    assert.ok(headerLine, "components.md 应有一行表格同时列出八个状态（状态矩阵的表头）");
    assert.ok(headerLine!.startsWith("|"), "状态矩阵应是表格，便于逐格填写");
    for (const state of states) {
      assert.ok(headerLine!.includes(state), `状态矩阵缺少 ${state}`);
    }

    const typography = await fs.readFile(path.join(templatesDir, "typography.md"), "utf8");
    for (const part of ["fontFamily", "fontSize", "lineHeight"]) {
      assert.ok(typography.includes(part), `typography.md 应引用 token 名 ${part}，避免另立一套数值`);
    }

    const motion = await fs.readFile(path.join(templatesDir, "motion.md"), "utf8");
    for (const part of ["duration", "easing", "reduced-motion"]) {
      assert.ok(motion.includes(part), `motion.md 应覆盖 ${part}`);
    }

    console.log("OK 6: 五个模板齐全且非空，品牌书含定位/禁忌，组件矩阵八状态完整");
  }

  console.log("OK: design 技能（frontend-design / draft-design-system）全部通过。");
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}
