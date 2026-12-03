// 冒烟测试：pptx 技能（zip / mkpptx / readpptx / SKILL.md）。
// 覆盖：16:9 与 4:3 尺寸、标题页+要点页+多级项目符号往返、备注提取、unzip+.NET 外部校验、
// PowerPoint COM 真实打开（无 Office 时跳过）、外部 pptx 读取、坏输入。
// 全程系统临时目录，结束清理。
// 运行：npx tsx scripts/smoke-pptx.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const scriptsDir = path.join(repoRoot, "skills", "pptx", "scripts");
const mkpptxPath = path.join(scriptsDir, "mkpptx.mjs");
const readpptxPath = path.join(scriptsDir, "readpptx.mjs");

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

function runUnzip(args: string[]): CliResult | null {
  const result = spawnSync("unzip", args, { encoding: "utf8" });
  if (result.error) {
    if ((result.error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`unzip 启动失败: ${result.error.message}`);
  }
  return {
    status: result.status ?? -1,
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
  };
}

function untag(result: CliResult): string {
  return `${result.stdout}${result.stderr}`;
}

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "q-pptx-"));

const { writeZip, readZip } = (await import(pathToFileURL(path.join(scriptsDir, "zip.mjs")).href)) as {
  writeZip: (entries: Array<{ name: string; data: Buffer }>) => Buffer;
  readZip: (buf: Buffer) => Map<string, Buffer>;
};

async function writeInput(name: string, value: unknown): Promise<string> {
  const file = path.join(tmpRoot, name);
  await fs.writeFile(file, JSON.stringify(value, null, 2), "utf8");
  return file;
}

function build(inputPath: string, outputName: string): string {
  const output = path.join(tmpRoot, outputName);
  const result = runNode(mkpptxPath, [inputPath, output]);
  assert.equal(result.status, 0, `mkpptx 应成功：${untag(result)}`);
  return output;
}

const deck = {
  size: "16:9",
  slides: [
    { layout: "title", title: "季度总结", subtitle: "2026 Q3" },
    { layout: "bullets", title: "关键进展", items: ["收入增长 20%", "客户数破千", ["华东区超额", "华南区达标"]] },
    { layout: "bullets", title: "下一步 & 计划", items: ["扩招", "上线新版本"] },
  ],
};

try {
  /* ==================== 1) 16:9 往返 ==================== */
  const inputPath = await writeInput("deck.json", deck);
  const deckPath = build(inputPath, "deck.pptx");
  {
    const result = runNode(readpptxPath, [deckPath, "--json"]);
    assert.equal(result.status, 0, `readpptx --json 应成功：${untag(result)}`);
    const parsed = JSON.parse(result.stdout) as { size: { cx: number; cy: number }; slides: unknown[] };
    assert.deepStrictEqual(
      { cx: parsed.size.cx, cy: parsed.size.cy },
      { cx: 12192000, cy: 6858000 },
      `16:9 尺寸不符：${JSON.stringify(parsed.size)}`,
    );
    assert.deepStrictEqual(parsed.slides, deck.slides, `往返结果应与输入一致：\n${result.stdout}`);

    const text = runNode(readpptxPath, [deckPath]);
    assert.equal(text.status, 0, "纯文本模式应成功");
    assert.ok(text.stdout.includes("## 第 2 页（bullets）"), `应标注页序与版式：${text.stdout}`);
    assert.ok(text.stdout.includes("  - 华东区超额"), `二级要点应缩进：${text.stdout}`);

    console.log("OK 1: 16:9 往返一致（标题页/要点页/二级项目符号/特殊字符），纯文本大纲正确");
  }

  /* ==================== 2) 4:3 与包内尺寸断言 ==================== */
  {
    const small = await writeInput("deck43.json", {
      size: "4:3",
      slides: [{ layout: "bullets", title: "4:3 测试", items: [] }],
    });
    const smallPath = build(small, "deck43.pptx");
    const result = runNode(readpptxPath, [smallPath, "--json"]);
    assert.equal(result.status, 0, `4:3 读取应成功：${untag(result)}`);
    const parsed = JSON.parse(result.stdout) as { size: { cx: number; cy: number }; slides: unknown[] };
    assert.deepStrictEqual({ cx: parsed.size.cx, cy: parsed.size.cy }, { cx: 9144000, cy: 6858000 }, "4:3 尺寸不符");
    assert.deepStrictEqual(parsed.slides, [{ layout: "bullets", title: "4:3 测试", items: [] }]);

    const files = readZip(await fs.readFile(smallPath));
    const pres = files.get("ppt/presentation.xml")!.toString("utf8");
    assert.ok(pres.includes('<p:sldSz cx="9144000" cy="6858000" type="screen4x3"/>'), "presentation.xml 应是 4:3");
    console.log("OK 2: 4:3 尺寸 9144000×6858000，sldSz 类型 screen4x3");
  }

  /* ==================== 3) 外部校验：unzip / .NET / PowerPoint COM ==================== */
  {
    const test = runUnzip(["-t", deckPath]);
    if (!test) {
      console.log("NOTE 3a: 环境中没有 unzip，跳过 unzip -t");
    } else {
      assert.equal(test.status, 0, `unzip -t 应成功：${untag(test)}`);
      assert.ok(untag(test).includes("No errors detected"), `unzip -t 应无错误：${untag(test)}`);
      console.log("OK 3a: unzip -t 通过（No errors detected）");
    }

    if (process.platform !== "win32") {
      console.log("NOTE 3b: 非 Windows，跳过 PowerShell/.NET 与 COM 校验");
    } else {
      const zipCopy = path.join(tmpRoot, "verify.zip");
      await fs.copyFile(deckPath, zipCopy);
      const pkgDir = path.join(tmpRoot, "verify-pkg");
      const q = (value: string) => `'${value.replace(/'/g, "''")}'`;
      const parts = [
        "ppt/presentation.xml",
        "ppt/slideMasters/slideMaster1.xml",
        "ppt/slideLayouts/slideLayout1.xml",
        "ppt/theme/theme1.xml",
        "ppt/slides/slide1.xml",
        "ppt/slides/slide2.xml",
      ];
      const script = [
        "$ErrorActionPreference='Stop'",
        `Expand-Archive -LiteralPath ${q(zipCopy)} -DestinationPath ${q(pkgDir)} -Force`,
        `foreach($f in @(${parts.map((p) => q(p)).join(",")})){`,
        `  $p = Join-Path ${q(pkgDir)} $f`,
        "  $x = New-Object System.Xml.XmlDocument",
        "  $x.Load($p)",
        '  Write-Output "XMLOK $f root=$($x.DocumentElement.LocalName)"',
        "}",
      ].join("; ");
      const ps = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
        encoding: "utf8",
      });
      assert.ok(!ps.error, `PowerShell 应可运行：${ps.error?.message}`);
      assert.equal(ps.status, 0, `.NET 校验应成功：${String(ps.stderr || "")}`);
      const out = `${String(ps.stdout || "")}${String(ps.stderr || "")}`;
      const expected: Array<[string, string]> = [
        ["ppt/presentation.xml", "presentation"],
        ["ppt/slideMasters/slideMaster1.xml", "sldMaster"],
        ["ppt/slideLayouts/slideLayout1.xml", "sldLayout"],
        ["ppt/theme/theme1.xml", "theme"],
        ["ppt/slides/slide1.xml", "sld"],
        ["ppt/slides/slide2.xml", "sld"],
      ];
      for (const [part, root] of expected) {
        assert.ok(out.includes(`XMLOK ${part} root=${root}`), `${part} 应良构且根为 ${root}：${out}`);
      }
      console.log("OK 3b: Expand-Archive 解包 + .NET XmlDocument 解析 presentation/master/layout/theme/2 页全部良构");

      // 最强证据：真的让 PowerPoint 打开；没有安装 Office 时明确跳过，不伪装通过。
      const comScript = [
        "$ErrorActionPreference='Stop'",
        "$app=$null;$pres=$null",
        "try{$app=New-Object -ComObject PowerPoint.Application}catch{Write-Output 'NOAPP';exit 0}",
        "try{",
        "  try{$app.DisplayAlerts=1}catch{}",
        `  $pres=$app.Presentations.Open(${q(deckPath)},$true,$false,$false)`,
        "  $n=$pres.Slides.Count",
        "  $w=$pres.PageSetup.SlideWidth",
        "  $h=$pres.PageSetup.SlideHeight",
        "  $hasTitle=$pres.Slides.Item(1).Shapes.Item(1).HasTextFrame",
        '  Write-Output "PPTOK slides=$n w=$w h=$h hasTitle=$hasTitle"',
        "}finally{",
        "  if($pres){try{$pres.Close()}catch{}}",
        "  if($app){try{$app.Quit()}catch{}}",
        "}",
      ].join("; ");
      const com = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", comScript], {
        encoding: "utf8",
        timeout: 120000,
      });
      const comOut = `${String(com.stdout || "")}${String(com.stderr || "")}`;
      if (com.error || comOut.includes("NOAPP")) {
        console.log(`NOTE 3c: PowerPoint COM 不可用，跳过真实打开验证（${com.error?.message ?? "未安装 Office"}）`);
      } else {
        assert.equal(com.status, 0, `PowerPoint 应能打开：${comOut}`);
        assert.ok(comOut.includes("PPTOK slides=3 w=960 h=540"), `PowerPoint 打开结果不符：${comOut}`);
        console.log("OK 3c: PowerPoint COM 真实打开成功（3 页 / 960×540pt）");
      }
    }
  }

  /* ==================== 4) 备注提取（外部包结构） ==================== */
  {
    const original = readZip(await fs.readFile(deckPath));
    const entries = [...original.entries()].map(([name, data]) => ({ name, data }));
    const relPath = "ppt/slides/_rels/slide1.xml.rels";
    const relIndex = entries.findIndex((entry) => entry.name === relPath);
    assert.ok(relIndex >= 0, "应能定位 slide1 的关系文件");
    const relXml = entries[relIndex].data
      .toString("utf8")
      .replace(
        "</Relationships>",
        '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>',
      );
    entries[relIndex] = { name: relPath, data: Buffer.from(relXml, "utf8") };
    const notesXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
      'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree>' +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
      '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes 1"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>' +
      '<p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN"/><a:t>演讲者备注</a:t></a:r></a:p></p:txBody></p:sp>' +
      "</p:spTree></p:cSld></p:sld>";
    entries.push({ name: "ppt/notesSlides/notesSlide1.xml", data: Buffer.from(notesXml, "utf8") });

    const withNotes = path.join(tmpRoot, "with-notes.pptx");
    await fs.writeFile(withNotes, writeZip(entries));
    const result = runNode(readpptxPath, [withNotes, "--json"]);
    assert.equal(result.status, 0, `带备注的包应可读：${untag(result)}`);
    const parsed = JSON.parse(result.stdout) as { slides: Array<{ notes?: string }> };
    assert.equal(parsed.slides[0].notes, "演讲者备注", `应读出备注：${result.stdout}`);

    const text = runNode(readpptxPath, [withNotes]);
    assert.ok(text.stdout.includes("备注: 演讲者备注"), `纯文本应包含备注：${text.stdout}`);
    console.log("OK 4: 从 notesSlide 关系读取备注页文本（“演讲者备注”）");
  }

  /* ==================== 5) 读取真实外部 pptx ==================== */
  {
    const home = os.homedir();
    const roots = [
      path.join(home, "AppData", "Roaming", "Microsoft", "Templates"),
      path.join(home, "AppData", "Roaming", "Microsoft", "PowerPoint"),
      path.join(home, "AppData", "Local", "Microsoft", "Office"),
      path.join(home, "Documents"),
    ];
    const candidates: string[] = [];
    async function scan(dir: string, depth: number, budget: { left: number }): Promise<void> {
      if (depth > 5 || budget.left <= 0 || candidates.length >= 3) return;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (budget.left-- <= 0 || candidates.length >= 3) return;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await scan(full, depth + 1, budget);
        else if (/\.(pptx|potx)$/i.test(entry.name) && !entry.name.startsWith("~$")) candidates.push(full);
      }
    }
    for (const root of roots) {
      await scan(root, 0, { left: 3000 });
      if (candidates.length) break;
    }

    let tested = false;
    for (const candidate of candidates) {
      const result = runNode(readpptxPath, [candidate, "--json"]);
      if (result.status !== 0) continue;
      const parsed = JSON.parse(result.stdout) as { slides?: Array<{ title?: string; items?: unknown[] }> };
      if (!Array.isArray(parsed.slides) || !parsed.slides.length) continue;
      assert.ok(parsed.slides.every((slide) => typeof slide === "object"), "外部 pptx 应解析出 slides");
      console.log(`OK 5: 读取外部 pptx 成功（${candidate}，${parsed.slides.length} 页）`);
      tested = true;
      break;
    }
    if (!tested) console.log("NOTE 5: 未在 AppData/Documents 找到可读的 .pptx/.potx，跳过外部文件读取");
  }

  /* ==================== 6) 坏输入 ==================== */
  {
    const notZip = path.join(tmpRoot, "not-zip.pptx");
    await fs.writeFile(notZip, "plain text, not a zip", "utf8");
    const bad = runNode(readpptxPath, [notZip]);
    assert.notEqual(bad.status, 0, "非 ZIP 应失败退出");
    assert.ok(/ZIP/.test(bad.stderr), `非 ZIP 应报清晰错误：${bad.stderr}`);

    const noPres = path.join(tmpRoot, "no-pres.pptx");
    await fs.writeFile(noPres, writeZip([{ name: "ppt/other.xml", data: Buffer.from("<a/>", "utf8") }]));
    const missing = runNode(readpptxPath, [noPres]);
    assert.notEqual(missing.status, 0, "缺 presentation 应失败退出");
    assert.ok(missing.stderr.includes("ppt/presentation.xml"), `应指出缺少 presentation.xml：${missing.stderr}`);

    const badLayout = await writeInput("bad-layout.json", { slides: [{ layout: "gallery", title: "x" }] });
    const badLayoutOut = path.join(tmpRoot, "bad-layout.pptx");
    const layoutResult = runNode(mkpptxPath, [badLayout, badLayoutOut]);
    assert.notEqual(layoutResult.status, 0, "未知 layout 应失败");
    assert.ok(layoutResult.stderr.includes("未知 layout"), `应报未知 layout：${layoutResult.stderr}`);

    const badSize = await writeInput("bad-size.json", { size: "21:9", slides: [{ layout: "title", title: "x" }] });
    const sizeResult = runNode(mkpptxPath, [badSize, path.join(tmpRoot, "bad-size.pptx")]);
    assert.notEqual(sizeResult.status, 0, "未知 size 应失败");
    assert.ok(sizeResult.stderr.includes("size"), `应报 size 非法：${sizeResult.stderr}`);

    const empty = await writeInput("empty.json", { slides: [] });
    const emptyResult = runNode(mkpptxPath, [empty, path.join(tmpRoot, "empty.pptx")]);
    assert.notEqual(emptyResult.status, 0, "空 slides 应失败");

    console.log("OK 6: 非 ZIP / 缺 presentation.xml / 未知 layout / 未知 size / 空 slides 均报清晰错误");
  }

  /* ==================== 7) SKILL.md ==================== */
  {
    const { parseFrontMatter, scalar, stringArray } = await import("../src/kernel/frontmatter");
    const text = await fs.readFile(path.join(repoRoot, "skills", "pptx", "SKILL.md"), "utf8");
    const front = parseFrontMatter(text);
    assert.ok(!front.error, `SKILL.md front-matter 应合法：${JSON.stringify(front.error)}`);
    assert.equal(scalar(front.data, "name"), "pptx", "name 应为 pptx");
    const description = scalar(front.data, "description") ?? "";
    assert.ok(description.length > 0 && description.length <= 200, `description 应 ≤200 字，实际 ${description.length}`);
    for (const trigger of ["pptx", "ppt", "幻灯片", "演示", "模板"]) {
      assert.ok(description.includes(trigger), `description 应包含触发词 ${trigger}`);
    }
    assert.deepEqual(stringArray(front.data, "tools"), ["read_file", "write_file", "list_files", "shell"], "tools 白名单");
    assert.ok(front.body.includes("mkpptx.mjs") && front.body.includes("readpptx.mjs"), "正文应给出脚本用法");

    console.log("OK 7: SKILL.md front-matter 合法、description ≤200 且含 pptx/ppt/幻灯片/演示/模板、tools 正确");
  }

  console.log("OK: pptx 技能（ZIP / 生成 / 读取 / 往返 / unzip+.NET+PowerPoint 校验 / 备注 / 错误处理）全部通过。");
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}
