// 冒烟测试：xlsx 技能（zip / mkxlsx / readxlsx / SKILL.md）。
// 重点：多表/公式/空值/>26 列往返一致；unzip -t + PowerShell Expand-Archive + .NET XmlDocument 双重外部校验。
// 全程系统临时目录，结束清理，不在仓库根留下 .xlsx。
// 运行：npx tsx scripts/smoke-xlsx.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const scriptsDir = path.join(repoRoot, "skills", "xlsx", "scripts");
const mkxlsxPath = path.join(scriptsDir, "mkxlsx.mjs");
const readxlsxPath = path.join(scriptsDir, "readxlsx.mjs");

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

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "q-xlsx-"));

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
  const result = runNode(mkxlsxPath, [inputPath, output]);
  assert.equal(result.status, 0, `mkxlsx 应成功：${untag(result)}`);
  return output;
}

try {
  /* ==================== 1) 往返一致：多表 / 中文 / 数字 / 公式 / 空值 / >26 列 ==================== */
  const wideHeader = Array.from({ length: 30 }, (_, i) => `列${i + 1}`);
  const wideRow = Array.from({ length: 30 }, (_, i) => i + 1);
  const doc = {
    sheets: [
      {
        name: "销售",
        columns: [{ width: 12 }, { width: 18 }, { width: 10 }],
        rows: [
          ["产品", "金额", "单价"],
          ["苹果", 1200, 3.5],
          ["香蕉", 800, 2.0],
          ["苹果", 50, 1.0],
          ["合计", { formula: "SUM(B2:B4)", value: 2050 }, null],
          [`中文 & < > " '`, -0.5, 1000000],
        ],
      },
      {
        name: "明细",
        columns: [{ width: 8 }],
        rows: [wideHeader, wideRow],
      },
    ],
  };
  const inputPath = await writeInput("roundtrip.json", doc);
  const bookPath = build(inputPath, "roundtrip.xlsx");
  {
    const result = runNode(readxlsxPath, [bookPath, "--json"]);
    assert.equal(result.status, 0, `readxlsx --json 应成功：${untag(result)}`);
    const expected = { sheets: doc.sheets.map((sheet) => ({ name: sheet.name, rows: sheet.rows })) };
    assert.deepStrictEqual(JSON.parse(result.stdout), expected, `往返结果应与输入一致：\n${result.stdout}`);

    // 单表过滤
    const one = runNode(readxlsxPath, [bookPath, "--sheet", "明细", "--json"]);
    assert.equal(one.status, 0, `--sheet 应成功：${untag(one)}`);
    const filtered = JSON.parse(one.stdout) as { sheets: Array<{ name: string }> };
    assert.equal(filtered.sheets.length, 1, "--sheet 只应返回一个工作表");
    assert.equal(filtered.sheets[0].name, "明细", "--sheet 应命中指定工作表");

    // 默认文本模式：表标题 + 制表符
    const text = runNode(readxlsxPath, [bookPath]);
    assert.equal(text.status, 0, "纯文本模式应成功");
    assert.ok(text.stdout.includes("## 销售") && text.stdout.includes("## 明细"), `文本应含表名：${text.stdout}`);
    assert.ok(text.stdout.includes("产品\t金额\t单价"), `文本应用制表符分隔：${text.stdout}`);

    console.log("OK 1: 往返一致（2 表 / 中文 / 整数小数 / 公式缓存值 / null / 30 列 AD / --sheet 过滤）");
  }

  /* ==================== 2) 包内部件与格式断言 ==================== */
  {
    const files = readZip(await fs.readFile(bookPath));
    for (const name of [
      "[Content_Types].xml",
      "_rels/.rels",
      "xl/workbook.xml",
      "xl/_rels/workbook.xml.rels",
      "xl/styles.xml",
      "xl/sharedStrings.xml",
      "xl/worksheets/sheet1.xml",
      "xl/worksheets/sheet2.xml",
    ]) {
      assert.ok(files.has(name), `包内应包含 ${name}`);
    }

    const sheet1 = files.get("xl/worksheets/sheet1.xml")!.toString("utf8");
    const sheet2 = files.get("xl/worksheets/sheet2.xml")!.toString("utf8");
    const styles = files.get("xl/styles.xml")!.toString("utf8");
    const sst = files.get("xl/sharedStrings.xml")!.toString("utf8");

    assert.ok(sheet1.includes('<c r="A1" s="1"'), "表头单元格应指向加粗样式 s=1");
    assert.ok(styles.includes("<b/>"), "styles.xml 应定义加粗字体");
    assert.ok(/<fills count="3">[\s\S]*gray125/.test(styles), "fills 必须含 none 与 gray125（Excel 硬约束）");
    assert.ok(styles.includes('<cellXfs count="2">'), "cellXfs 应有 2 个 xf");
    assert.ok(sheet1.includes("<f>SUM(B2:B4)</f><v>2050</v>"), "公式应同时写 <f> 与缓存 <v>");
    assert.ok(sheet1.includes("<v>1200</v>") && !sheet1.includes("1200.0"), "整数不应变成 1200.0");
    assert.ok(sheet1.includes('xml:space="preserve"') === false, "普通字符串走 sharedStrings，不在 sheet 内联");
    assert.ok(sst.includes('xml:space="preserve"'), "共享字符串应保留空格");
    const counts = /count="(\d+)" uniqueCount="(\d+)"/.exec(sst);
    assert.ok(counts, `sst 应有 count/uniqueCount：${sst.slice(0, 120)}`);
    assert.ok(Number(counts![1]) > Number(counts![2]), "重复文本应去重（count > uniqueCount）");
    assert.ok(sheet2.includes('<dimension ref="A1:AD2"/>'), `30 列应进位到 AD：${sheet2.slice(0, 200)}`);
    assert.ok(sheet2.includes('r="AD1"'), "第 30 列表头引用应为 AD1");

    console.log("OK 2: 部件齐全；表头 s=1 加粗、fills 合规、公式带缓存、整数无 .0、共享字符串去重、30 列进位 AD");
  }

  /* ==================== 3) 系统级外部校验：unzip + PowerShell Expand-Archive + .NET XML ==================== */
  {
    const list = runUnzip(["-t", bookPath]);
    if (!list) {
      console.log("NOTE 3a: 环境中没有 unzip，跳过 unzip -t");
    } else {
      assert.equal(list.status, 0, `unzip -t 应成功：${untag(list)}`);
      assert.ok(untag(list).includes("No errors detected"), `unzip -t 应输出 No errors detected：${untag(list)}`);
      console.log("OK 3a: unzip -t 通过（No errors detected）");
    }

    // 刻意不走 unzip：用 Windows 自带 Expand-Archive 解包，再用 .NET XmlDocument 判良构。
    if (process.platform !== "win32") {
      console.log("NOTE 3b: 非 Windows，跳过 PowerShell/.NET 校验");
    } else {
      const zipCopy = path.join(tmpRoot, "verify.zip");
      await fs.copyFile(bookPath, zipCopy);
      const pkgDir = path.join(tmpRoot, "verify-pkg");
      const q = (value: string) => `'${value.replace(/'/g, "''")}'`;
      const script = [
        "$ErrorActionPreference='Stop'",
        `Expand-Archive -LiteralPath ${q(zipCopy)} -DestinationPath ${q(pkgDir)} -Force`,
        "foreach($f in @('xl/workbook.xml','xl/worksheets/sheet1.xml','xl/styles.xml')){",
        `  $p = Join-Path ${q(pkgDir)} $f`,
        "  $x = New-Object System.Xml.XmlDocument",
        "  $x.Load($p)",
        '  Write-Output "XMLOK $f root=$($x.DocumentElement.Name)"',
        "}",
      ].join("; ");
      const ps = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
        encoding: "utf8",
      });
      assert.ok(!ps.error, `PowerShell 应可运行：${ps.error?.message}`);
      assert.equal(ps.status, 0, `.NET 校验应成功：${String(ps.stderr || "")}`);
      const out = `${String(ps.stdout || "")}${String(ps.stderr || "")}`;
      assert.ok(out.includes("XMLOK xl/workbook.xml root=workbook"), `workbook.xml 应良构：${out}`);
      assert.ok(
        out.includes("XMLOK xl/worksheets/sheet1.xml root=worksheet"),
        `sheet1.xml 应良构：${out}`,
      );
      assert.ok(out.includes("XMLOK xl/styles.xml root=styleSheet"), `styles.xml 应良构：${out}`);
      console.log("OK 3b: Expand-Archive 解包 + .NET XmlDocument 解析 workbook/sheet1/styles 全部良构");
    }
  }

  /* ==================== 4) 读取真实外部 xlsx ==================== */
  {
    const home = os.homedir();
    const roots = [
      path.join(home, "AppData", "Roaming", "Microsoft", "Templates"),
      path.join(home, "AppData", "Roaming", "Microsoft", "Excel"),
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
        else if (/\.xlsx$/i.test(entry.name) && !entry.name.startsWith("~$")) candidates.push(full);
      }
    }
    for (const root of roots) {
      await scan(root, 0, { left: 3000 });
      if (candidates.length) break;
    }

    let tested = false;
    for (const candidate of candidates) {
      const result = runNode(readxlsxPath, [candidate, "--json"]);
      if (result.status !== 0) continue;
      const parsed = JSON.parse(result.stdout) as { sheets?: Array<{ name: string; rows: unknown[][] }> };
      if (!Array.isArray(parsed.sheets) || !parsed.sheets.length) continue;
      assert.ok(parsed.sheets.every((sheet) => Array.isArray(sheet.rows)), "外部 xlsx 每个工作表都应有 rows 数组");
      const hasContent = parsed.sheets.some((sheet) =>
        sheet.rows.some((row) => row.some((cell) => cell !== null && cell !== "")),
      );
      assert.ok(hasContent, "外部 xlsx 应读出非空内容");
      console.log(`OK 4: 读取外部 xlsx 成功（${candidate}，${parsed.sheets.length} 个工作表）`);
      tested = true;
      break;
    }
    if (!tested) console.log("NOTE 4: 未在 AppData/Documents 找到可读的 .xlsx，跳过外部文档读取");
  }

  /* ==================== 5) 坏输入 ==================== */
  {
    const notZip = path.join(tmpRoot, "not-zip.xlsx");
    await fs.writeFile(notZip, "plain text, not a zip", "utf8");
    const bad = runNode(readxlsxPath, [notZip]);
    assert.notEqual(bad.status, 0, "非 ZIP 应失败退出");
    assert.ok(/ZIP/.test(bad.stderr), `非 ZIP 应报清晰错误：${bad.stderr}`);

    const noWorkbook = path.join(tmpRoot, "no-workbook.xlsx");
    await fs.writeFile(noWorkbook, writeZip([{ name: "xl/other.xml", data: Buffer.from("<a/>", "utf8") }]));
    const missing = runNode(readxlsxPath, [noWorkbook]);
    assert.notEqual(missing.status, 0, "缺 workbook.xml 应失败退出");
    assert.ok(missing.stderr.includes("xl/workbook.xml"), `应指出缺少 workbook.xml：${missing.stderr}`);

    const unknownSheet = runNode(readxlsxPath, [bookPath, "--sheet", "不存在"]);
    assert.notEqual(unknownSheet.status, 0, "不存在的 --sheet 应失败");
    assert.ok(unknownSheet.stderr.includes("sheet_not_found"), `应报 sheet_not_found：${unknownSheet.stderr}`);

    const badWidth = await writeInput("bad-width.json", { sheets: [{ name: "x", columns: [{ width: 0 }], rows: [[]] }] });
    const badWidthOut = path.join(tmpRoot, "bad-width.xlsx");
    const widthResult = runNode(mkxlsxPath, [badWidth, badWidthOut]);
    assert.notEqual(widthResult.status, 0, "width=0 应失败");
    assert.ok(widthResult.stderr.includes("width"), `应指出列宽非法：${widthResult.stderr}`);

    console.log("OK 5: 非 ZIP / 缺 workbook.xml / sheet 不存在 / 列宽非法 均报清晰错误");
  }

  /* ==================== 6) SKILL.md 可被项目解析器接受 ==================== */
  {
    const { parseFrontMatter, scalar, stringArray } = await import("../src/kernel/frontmatter");
    const text = await fs.readFile(path.join(repoRoot, "skills", "xlsx", "SKILL.md"), "utf8");
    const front = parseFrontMatter(text);
    assert.ok(!front.error, `SKILL.md front-matter 应合法：${JSON.stringify(front.error)}`);
    assert.equal(scalar(front.data, "name"), "xlsx", "name 应为 xlsx");
    const description = scalar(front.data, "description") ?? "";
    assert.ok(description.length > 0 && description.length <= 200, `description 应 ≤200 字，实际 ${description.length}`);
    for (const trigger of ["xlsx", "xls", "csv", "表格", "工作表"]) {
      assert.ok(description.includes(trigger), `description 应包含触发词 ${trigger}`);
    }
    assert.deepEqual(stringArray(front.data, "tools"), ["read_file", "write_file", "list_files", "shell"], "tools 白名单");
    assert.ok(front.body.includes("mkxlsx.mjs") && front.body.includes("readxlsx.mjs"), "正文应给出脚本用法");

    console.log("OK 6: SKILL.md front-matter 合法、description ≤200 且含 xlsx/xls/csv/表格/工作表、tools 正确");
  }

  console.log("OK: xlsx 技能（ZIP / 生成 / 读取 / 往返 / unzip+.NET 外部校验 / 错误处理）全部通过。");
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}
