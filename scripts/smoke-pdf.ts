// 冒烟测试：pdf / pdf-reading 两个技能。
// 覆盖：自造 PDF 往返（ASCII/中文/emoji/标题）、xref 流 + 对象流、未映射字形占位、
// 加密报错、拆分/合并、至少 3 份真实外部 PDF、Windows 自带 PDF 引擎（WinRT）交叉核对页数、
// pdf-reading 与 pdf 结果一致性、书签、坏输入、SKILL.md 前置元数据。
// 全程系统临时目录，结束清理。
// 运行：npx tsx scripts/smoke-pdf.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const pdfScripts = path.join(repoRoot, "skills", "pdf", "scripts");
const readerScripts = path.join(repoRoot, "skills", "pdf-reading", "scripts");
const mkpdfPath = path.join(pdfScripts, "mkpdf.mjs");
const readpdfPath = path.join(pdfScripts, "readpdf.mjs");
const pdfinfoPath = path.join(pdfScripts, "pdfinfo.mjs");
const splitpdfPath = path.join(pdfScripts, "splitpdf.mjs");
const mergepdfPath = path.join(pdfScripts, "mergepdf.mjs");
const outlinePath = path.join(readerScripts, "outline.mjs");

interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

interface ReadPdfJson {
  pageCount: number;
  pages: Array<{ index: number; width: number; height: number; text: string; unmappedGlyphs?: number }>;
  meta: Record<string, string>;
}

interface PdfInfoJson {
  version: string;
  pageCount: number;
  encrypted: boolean;
  hasForm: boolean;
  hasAttachments: boolean;
  hasOutline: boolean;
  meta: Record<string, string>;
  pages: Array<{ index: number; width: number; height: number; widthMm: number; heightMm: number }>;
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

function untag(result: CliResult): string {
  return `${result.stdout}${result.stderr}`;
}

function parseJson<T>(result: CliResult, label: string): T {
  assert.equal(result.status, 0, `${label} 应成功：${untag(result)}`);
  try {
    return JSON.parse(result.stdout) as T;
  } catch (err) {
    throw new Error(`${label} 输出不是合法 JSON：${(err as Error).message}\n${result.stdout}`);
  }
}

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "q-pdf-"));

/* ---------- Windows 自带 PDF 引擎：独立于本实现的第三方校验 ---------- */
// 为什么用 WinRT：PDF 没有 unzip 那种通用校验器，而 Windows.Data.Pdf 是系统自带的解析器，
// 能打开就说明文件结构对真实阅读器成立，不是只在自家解析器里自洽。
const WINRT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "try {",
  "  Add-Type -AssemblyName System.Runtime.WindowsRuntime",
  "  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]",
  "  function Await($op, [Type]$type) { $m = $asTaskGeneric.MakeGenericMethod($type); $task = $m.Invoke($null, @($op)); $task.Wait(-1) | Out-Null; $task.Result }",
  "  [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime] | Out-Null",
  "  [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime] | Out-Null",
  "  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($args[0])) ([Windows.Storage.StorageFile])",
  "  $doc = Await ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])",
  "  $page = $doc.GetPage(0)",
  "  $size = $page.Size",
  '  Write-Output "WINRTOK pages=$($doc.PageCount) w=$($size.Width) h=$($size.Height)"',
  "} catch {",
  '  Write-Output "NOAPI $($_.Exception.Message)"',
  "}",
].join("\r\n");

const winrtScriptPath = path.join(tmpRoot, "winrt-pdf-info.ps1");
await fs.writeFile(winrtScriptPath, WINRT_SCRIPT, "utf8");

let winrtUnavailable = false;

function winrtInfo(file: string): { pages: number; width: number; height: number } | null {
  if (process.platform !== "win32" || winrtUnavailable) return null;
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", winrtScriptPath, file],
    { encoding: "utf8", timeout: 120000 },
  );
  const out = `${String(result.stdout ?? "")}${String(result.stderr ?? "")}`;
  const match = /WINRTOK pages=(\d+) w=([\d.]+) h=([\d.]+)/.exec(out);
  if (!match) {
    if (!winrtUnavailable) console.log(`NOTE: Windows PDF 引擎不可用，后续跳过 WinRT 校验（${out.trim().slice(0, 120)}）`);
    winrtUnavailable = true;
    return null;
  }
  return { pages: Number(match[1]), width: Number(match[2]), height: Number(match[3]) };
}

async function writeText(name: string, text: string): Promise<string> {
  const file = path.join(tmpRoot, name);
  await fs.writeFile(file, text, "utf8");
  return file;
}

async function writeJson(name: string, value: unknown): Promise<string> {
  return writeText(name, JSON.stringify(value, null, 2));
}

/** 手工构造 PDF 1.5：xref 流 + 对象流（/ObjStm），用于覆盖两大现代结构。 */
function buildXrefStreamPdf(): Buffer {
  const chunks: Buffer[] = [];
  let length = 0;
  const push = (value: string | Buffer) => {
    const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value, "latin1");
    chunks.push(buffer);
    length += buffer.length;
  };

  push("%PDF-1.5\n%\xE2\xE3\xCF\xD3\n");
  const offsets = new Map<number, number>();

  const contentText = "BT /F1 18 Tf 72 700 Td (Hello from xref stream and object stream) Tj ET";
  offsets.set(5, length);
  push(`5 0 obj\n<< /Length ${contentText.length} >>\nstream\n${contentText}\nendstream\nendobj\n`);

  // 1–4 号对象压缩进 6 号对象流；头部是「对象号 相对偏移」对。
  const bodies: Array<[number, string]> = [
    [1, "<< /Type /Catalog /Pages 2 0 R >>"],
    [2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>"],
    [3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>"],
    [4, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"],
  ];
  let header = "";
  let body = "";
  for (const [num, text] of bodies) {
    header += `${num} ${body.length} `;
    body += `${text}\n`;
  }
  const first = Buffer.byteLength(header, "latin1");
  const objStm = Buffer.from(header + body, "latin1");
  offsets.set(6, length);
  push(`6 0 obj\n<< /Type /ObjStm /N 4 /First ${first} /Length ${objStm.length} >>\nstream\n`);
  push(objStm);
  push("\nendstream\nendobj\n");

  const xrefOffset = length;
  // 条目顺序 = 0,1,...,7；W [1 4 2] 表示「类型 1 字节、字段二 4 字节、字段三 2 字节」。
  const rows: Array<[number, number, number]> = [[0, 0, 65535]];
  for (let num = 1; num <= 4; num++) rows.push([2, 6, num - 1]);
  rows.push([1, offsets.get(5) ?? 0, 0]);
  rows.push([1, offsets.get(6) ?? 0, 0]);
  rows.push([1, xrefOffset, 0]);
  const table = Buffer.alloc(rows.length * 7);
  rows.forEach(([type, field2, field3], index) => {
    table[index * 7] = type;
    table.writeUInt32BE(field2, index * 7 + 1);
    table[index * 7 + 5] = (field3 >> 8) & 0xff;
    table[index * 7 + 6] = field3 & 0xff;
  });
  const compressed = deflateSync(table);
  push(`7 0 obj\n<< /Type /XRef /Size 8 /W [1 4 2] /Root 1 0 R /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`);
  push(compressed);
  push("\nendstream\nendobj\n");
  push(`startxref\n${xrefOffset}\n%%EOF\n`);
  return Buffer.concat(chunks);
}

/** 有 WinAnsi 未定义字节的简单字体 PDF，用来验证「未映射字形必须显式占位」。 */
async function buildUnmappedPdf(): Promise<string> {
  const { PdfWriter, pdfName, pdfRef } = (await import(pathToFileURL(path.join(pdfScripts, "pdf-core.mjs")).href)) as {
    PdfWriter: new () => { alloc(): number; set(num: number, value: unknown): void; build(root: number): Buffer };
    pdfName: (value: string) => unknown;
    pdfRef: (num: number) => unknown;
  };
  const writer = new PdfWriter();
  const catalog = writer.alloc();
  const pages = writer.alloc();
  const font = writer.alloc();
  const content = writer.alloc();
  const page = writer.alloc();
  writer.set(
    font,
    new Map([
      ["Type", pdfName("Font")],
      ["Subtype", pdfName("Type1")],
      ["BaseFont", pdfName("Helvetica")],
      ["Encoding", pdfName("WinAnsiEncoding")],
    ]),
  );
  const raw = Buffer.from("BT /F1 14 Tf 72 700 Td (A) Tj <81> Tj (B) Tj ET", "latin1");
  writer.set(content, { t: "stream", dict: new Map([["Length", raw.length]]), raw });
  writer.set(
    page,
    new Map([
      ["Type", pdfName("Page")],
      ["Parent", pdfRef(pages)],
      ["MediaBox", [0, 0, 595, 842]],
      ["Resources", new Map([["Font", new Map([["F1", pdfRef(font)]])]])],
      ["Contents", pdfRef(content)],
    ]),
  );
  writer.set(
    pages,
    new Map([
      ["Type", pdfName("Pages")],
      ["Kids", [pdfRef(page)]],
      ["Count", 1],
    ]),
  );
  writer.set(
    catalog,
    new Map([
      ["Type", pdfName("Catalog")],
      ["Pages", pdfRef(pages)],
    ]),
  );
  const file = path.join(tmpRoot, "unmapped.pdf");
  await fs.writeFile(file, writer.build(catalog));
  return file;
}

/** 在系统目录里收集真实 PDF；只做有限深度的扫描，避免拖慢冒烟。 */
async function collectPdfs(root: string, maxDepth: number, budget = 1500): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number, state: { left: number }): Promise<void> => {
    if (depth > maxDepth || state.left <= 0) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (state.left-- <= 0) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (/^(node_modules|\$Recycle\.Bin|System Volume Information)$/i.test(entry.name)) continue;
        await walk(full, depth + 1, state);
      } else if (/\.pdf$/i.test(entry.name) && !entry.name.startsWith("~$")) {
        found.push(full);
      }
    }
  };
  await walk(root, 0, { left: budget });
  const withSize: Array<{ file: string; size: number }> = [];
  for (const file of found) {
    try {
      const stat = await fs.stat(file);
      if (stat.size > 10 * 1024) withSize.push({ file, size: stat.size });
    } catch {
      /* 读不到就跳过 */
    }
  }
  withSize.sort((a, b) => b.size - a.size);
  return withSize.map((item) => item.file);
}

try {
  const pageSpec = {
    title: "标题 & <测试>",
    pages: [
      { text: "第一页：中文与 ASCII 混排，含 & <tag> \"quote\" 两个空格  结尾" },
      { text: "第二页 emoji 😀🚀 与符号 ± × ÷" },
      { text: "Page three, plain English." },
    ],
  };
  const specPath = await writeJson("pages.json", pageSpec);
  const madePath = path.join(tmpRoot, "made.pdf");
  {
    const result = runNode(mkpdfPath, [specPath, madePath]);
    assert.equal(result.status, 0, `mkpdf 应成功：${untag(result)}`);
  }

  /* ==================== 1) 自造 PDF 往返 + 字节头尾 ==================== */
  {
    const bytes = await fs.readFile(madePath);
    assert.equal(bytes.subarray(0, 5).toString("latin1"), "%PDF-", "文件头必须是 %PDF-");
    assert.ok(bytes.subarray(-32).toString("latin1").includes("%%EOF"), "文件尾必须包含 %%EOF");

    const parsed = parseJson<ReadPdfJson>(runNode(readpdfPath, [madePath, "--json"]), "readpdf --json");
    assert.equal(parsed.pageCount, 3, "页数应为 3");
    assert.deepStrictEqual(
      parsed.pages.map((page) => page.text),
      pageSpec.pages.map((page) => page.text),
      "三页文本应逐字往返一致",
    );
    assert.equal(parsed.meta.Title, pageSpec.title, "标题元数据应原样保留");
    assert.ok(parsed.pages.every((page) => !page.unmappedGlyphs), "自造 PDF 不应有未映射字形");

    const plain = runNode(readpdfPath, [madePath]);
    assert.equal(plain.status, 0, "纯文本模式应成功");
    assert.ok(plain.stdout.includes("--- 第 2 页 ---"), `纯文本应分页：${plain.stdout.slice(0, 200)}`);
    assert.ok(plain.stdout.includes("标题: 标题 & <测试>"), `纯文本应给出标题：${plain.stdout.slice(0, 120)}`);

    const winrt = winrtInfo(madePath);
    if (winrt) {
      assert.equal(winrt.pages, 3, `Windows 引擎应看到 3 页，实际 ${winrt.pages}`);
      // WinRT 的 Size 是 96dpi 像素；A4 595×842pt 换算后是 793.33×1122.67。
      assert.ok(Math.abs(winrt.width - 793.33) < 1, `Windows 引擎宽度应约 793pt@96dpi，实际 ${winrt.width}`);
      assert.ok(Math.abs(winrt.height - 1122.67) < 1, `Windows 引擎高度应约 1123pt@96dpi，实际 ${winrt.height}`);
      console.log(`OK 1: 自造 3 页 PDF 往返逐字一致，字节头尾正确；Windows 自带引擎打开为 3 页 ${winrt.width.toFixed(1)}×${winrt.height.toFixed(1)}@96dpi`);
    } else {
      console.log("OK 1: 自造 3 页 PDF 往返逐字一致，字节头尾正确（WinRT 校验已跳过）");
    }
  }

  /* ==================== 2) xref 流 + 对象流 ==================== */
  {
    const file = path.join(tmpRoot, "xref-stream.pdf");
    await fs.writeFile(file, buildXrefStreamPdf());
    const parsed = parseJson<ReadPdfJson>(runNode(readpdfPath, [file, "--json"]), "xref 流读取");
    assert.equal(parsed.pageCount, 1, "xref 流 PDF 应为 1 页");
    assert.ok(
      parsed.pages[0].text.includes("Hello from xref stream and object stream"),
      `对象流中的页面内容应可读：${parsed.pages[0].text}`,
    );
    const info = parseJson<PdfInfoJson>(runNode(pdfinfoPath, [file, "--json"]), "xref 流 pdfinfo");
    assert.equal(info.version, "1.5", "版本应为 1.5");
    assert.equal(info.encrypted, false, "不应误判为加密");

    const winrt = winrtInfo(file);
    if (winrt) assert.equal(winrt.pages, 1, "Windows 引擎也应看到 1 页");
    console.log("OK 2: PDF 1.5 xref 流（FlateDecode + /W 解析）与 /ObjStm 对象流均可正确读取");
  }

  /* ==================== 3) 未映射字形必须显式占位 ==================== */
  {
    const file = await buildUnmappedPdf();
    const parsed = parseJson<ReadPdfJson>(runNode(readpdfPath, [file, "--json"]), "未映射字形读取");
    assert.ok(parsed.pages[0].text.includes("<0x81>"), `应输出占位符而不是吞掉：${parsed.pages[0].text}`);
    assert.equal(parsed.pages[0].unmappedGlyphs, 1, `应统计未映射字形数量：${JSON.stringify(parsed.pages[0])}`);

    const plain = runNode(readpdfPath, [file]);
    assert.ok(plain.stdout.includes("本页有 1 个字形未能映射"), `纯文本应提示未映射：${plain.stdout}`);
    console.log("OK 3: WinAnsi 未定义字节输出 <0x81> 占位，JSON 计数 1，纯文本明确提示，不静默丢字");
  }

  /* ==================== 4) 加密 PDF 必须明确报错 ==================== */
  {
    const original = (await fs.readFile(madePath)).toString("latin1");
    const patched = original.replace("trailer\n<< /Size", "trailer\n<< /Encrypt 99 0 R /Size");
    assert.notEqual(patched, original, "应能注入 /Encrypt 构造加密样本");
    const file = path.join(tmpRoot, "encrypted.pdf");
    await fs.writeFile(file, Buffer.from(patched, "latin1"));
    const result = runNode(readpdfPath, [file]);
    assert.notEqual(result.status, 0, "加密 PDF 应失败退出");
    assert.ok(result.stderr.includes("pdf_encrypted"), `应报 pdf_encrypted：${result.stderr}`);
    console.log("OK 4: 带 /Encrypt 的 PDF 报 pdf_encrypted，不尝试解密、不返回空文本");
  }

  /* ==================== 5) 拆分 / 合并 ==================== */
  {
    const splitPath = path.join(tmpRoot, "split-2-3.pdf");
    const split = runNode(splitpdfPath, [madePath, "--pages", "2-3", "--out", splitPath]);
    assert.equal(split.status, 0, `splitpdf 应成功：${untag(split)}`);
    const splitBytes = await fs.readFile(splitPath);
    assert.equal(splitBytes.subarray(0, 5).toString("latin1"), "%PDF-", "拆分结果应是 PDF");
    assert.ok(splitBytes.subarray(-32).toString("latin1").includes("%%EOF"), "拆分结果应有 %%EOF");

    const splitJson = parseJson<ReadPdfJson>(runNode(readpdfPath, [splitPath, "--json"]), "拆分结果读取");
    assert.equal(splitJson.pageCount, 2, "拆分后应为 2 页");
    assert.deepStrictEqual(
      splitJson.pages.map((page) => page.text),
      [pageSpec.pages[1].text, pageSpec.pages[2].text],
      "拆分应保留第 2、3 页且顺序正确",
    );

    const mergedPath = path.join(tmpRoot, "merged.pdf");
    const merged = runNode(mergepdfPath, [splitPath, madePath, "--out", mergedPath]);
    assert.equal(merged.status, 0, `mergepdf 应成功：${untag(merged)}`);
    const mergedJson = parseJson<ReadPdfJson>(runNode(readpdfPath, [mergedPath, "--json"]), "合并结果读取");
    assert.equal(mergedJson.pageCount, 5, "2 页 + 3 页应为 5 页");
    assert.deepStrictEqual(
      mergedJson.pages.map((page) => page.text),
      [pageSpec.pages[1].text, pageSpec.pages[2].text, ...pageSpec.pages.map((page) => page.text)],
      "合并顺序应为「先 2-3 页，再整本 3 页」",
    );

    const winrt = winrtInfo(mergedPath);
    if (winrt) assert.equal(winrt.pages, 5, `Windows 引擎应看到 5 页，实际 ${winrt.pages}`);
    console.log("OK 5: 拆分 2-3 页得 2 页且文本一致；再与原 3 页合并得 5 页且顺序正确，两个产物均可被独立解析");
  }

  /* ==================== 6) 真实外部 PDF ==================== */
  let realEvidence: Array<{ file: string; pageCount: number; chars: number; cjk: boolean; info: PdfInfoJson }> = [];
  {
    const home = os.homedir();
    const sources = [
      path.join(process.env["ProgramFiles(x86)"] ?? "C:/Program Files (x86)", "MSI Afterburner"),
      path.join(process.env["ProgramW6432"] ?? "C:/Program Files", "RivaTuner Statistics Server"),
      path.join(process.env["SystemRoot"] ?? "C:/Windows", "System32", "drivers", "Lenovo"),
      path.join(home, "Documents"),
      path.join(home, "Desktop"),
    ];
    const candidates: string[] = [];
    for (const source of sources) {
      for (const file of await collectPdfs(source, 4)) {
        if (!candidates.includes(file)) candidates.push(file);
        if (candidates.length >= 10) break;
      }
      if (candidates.length >= 10) break;
    }
    assert.ok(candidates.length >= 3, `系统里应至少找到 3 份 PDF，实际 ${candidates.length}：${candidates.join(", ")}`);

    for (const file of candidates.slice(0, 8)) {
      const infoResult = runNode(pdfinfoPath, [file, "--json"]);
      if (infoResult.status !== 0) continue;
      const info = JSON.parse(infoResult.stdout) as PdfInfoJson;
      const textResult = runNode(readpdfPath, [file, "--pages", "1", "--json"]);
      if (textResult.status !== 0) continue;
      const parsed = JSON.parse(textResult.stdout) as ReadPdfJson;
      const text = parsed.pages[0]?.text ?? "";
      const cjk = /[\u3400-\u9fff]/.test(text);
      realEvidence.push({ file, pageCount: info.pageCount, chars: text.length, cjk, info });
      const label = path.basename(file);
      const snippet = text.replace(/\s+/g, " ").trim().slice(0, 60);
      console.log(
        `REAL ${label}: pages=${info.pageCount} chars=${text.length} unmapped=${parsed.pages[0]?.unmappedGlyphs ?? 0} cjk=${cjk ? "yes" : "no"} | ${snippet || "（无文字层，图片页）"}`,
      );
    }

    assert.ok(realEvidence.length >= 3, `至少应成功解析 3 份真实 PDF，实际 ${realEvidence.length}`);
    assert.ok(
      realEvidence.every((item) => item.pageCount > 0),
      `真实 PDF 页数应 >0：${realEvidence.map((item) => `${path.basename(item.file)}=${item.pageCount}`).join(", ")}`,
    );
    const withText = realEvidence.filter((item) => item.chars > 0);
    if (withText.length < 3) {
      console.log(`NOTE: 有文字的样本只有 ${withText.length} 份，其余为图片页（已如实标注，不视为失败）`);
    }
    assert.ok(withText.length >= 3, `至少应有 3 份真实 PDF 能抽出非空文本，实际 ${withText.length}`);

    // 真实文件里的 xref 流 / 对象流：比自造样本更能说明解析器不是只认自家产物。
    let modernReal = 0;
    for (const item of realEvidence) {
      const latin = (await fs.readFile(item.file)).toString("latin1");
      const hasXrefStream = /\/Type\s*\/XRef/.test(latin);
      const hasObjStm = latin.includes("/ObjStm");
      if (hasXrefStream && hasObjStm) {
        modernReal += 1;
        console.log(`REAL-STRUCT ${path.basename(item.file)}: xref流=yes ObjStm=yes`);
      }
    }
    if (modernReal) console.log(`     真实文件中有 ${modernReal} 份同时使用 xref 流与对象流，均读取成功`);
    else console.log("NOTE: 扫描到的真实 PDF 都是经典 xref 表，xref 流/对象流仅由自造样本覆盖");

    // 用 Windows 自带引擎交叉核对页数：两套互不相关的解析器结论必须一致。
    let crossChecked = 0;
    for (const item of realEvidence.slice(0, 2)) {
      const winrt = winrtInfo(item.file);
      if (!winrt) break;
      assert.equal(winrt.pages, item.pageCount, `${path.basename(item.file)} 页数与本实现不一致：WinRT=${winrt.pages} 本实现=${item.pageCount}`);
      crossChecked += 1;
    }
    if (crossChecked) console.log(`OK 6: ${realEvidence.length} 份真实 PDF 可解析，其中 ${crossChecked} 份页数与 Windows 自带引擎一致`);
    else console.log(`OK 6: ${realEvidence.length} 份真实 PDF 可解析（WinRT 交叉核对已跳过）`);
  }

  /* ==================== 7) 中文 PDF：手工 Type0 + 真实中文文件 ==================== */
  {
    // 1) 手工 Type0/Identity-H/bfchar ToUnicode：已在第 1 项覆盖，这里单独断言中文还原。
    const parsed = parseJson<ReadPdfJson>(runNode(readpdfPath, [madePath, "--json"]), "中文页读取");
    assert.ok(/[\u4e00-\u9fff]/.test(parsed.pages[0].text), `手工 PDF 的中文应还原：${parsed.pages[0].text}`);
    assert.ok(parsed.pages[0].text.includes("& <tag>"), "XML/HTML 特殊字符应原样保留");

    // 2) 真实中文 PDF：从已扫描到的样本里找带 CJK 的，找到就打印首行作为证据。
    const chinese = realEvidence.filter((item) => item.cjk);
    if (chinese.length) {
      for (const item of chinese.slice(0, 2)) {
        const result = runNode(readpdfPath, [item.file, "--pages", "1-2", "--json"]);
        const doc = JSON.parse(result.stdout) as ReadPdfJson;
        const first = doc.pages[0]?.text.replace(/\s+/g, " ").trim().slice(0, 50) ?? "";
        console.log(`OK 7: 真实中文 PDF ${path.basename(item.file)}（${item.pageCount} 页）首屏：${first}`);
      }
    } else {
      console.log("NOTE 7: 扫描范围内没有中文 PDF，中文还原仅由手工 Type0 样本佐证");
    }
  }

  /* ==================== 8) pdf-reading：一致性 + 书签 ==================== */
  {
    const sample = realEvidence.find((item) => item.chars > 0)?.file ?? madePath;
    const fromPdf = parseJson<ReadPdfJson>(runNode(readpdfPath, [sample, "--pages", "1", "--json"]), "pdf/readpdf");
    const fromReader = parseJson<ReadPdfJson>(
      runNode(path.join(readerScripts, "readpdf.mjs"), [sample, "--pages", "1", "--json"]),
      "pdf-reading/readpdf",
    );
    assert.deepStrictEqual(fromReader, fromPdf, "pdf-reading 与 pdf 的抽取结果必须完全一致");

    const infoA = parseJson<PdfInfoJson>(runNode(pdfinfoPath, [sample, "--json"]), "pdf/pdfinfo");
    const infoB = parseJson<PdfInfoJson>(
      runNode(path.join(readerScripts, "pdfinfo.mjs"), [sample, "--json"]),
      "pdf-reading/pdfinfo",
    );
    assert.deepStrictEqual(infoB, infoA, "pdf-reading 与 pdf 的信息输出必须完全一致");

    // 有书签的真实文件：优先已验证带 /Outlines 的样本。
    const outlined = realEvidence.find((item) => item.info.hasOutline);
    if (outlined) {
      const result = runNode(outlinePath, [outlined.file]);
      assert.equal(result.status, 0, `outline 应成功：${untag(result)}`);
      assert.ok(result.stdout.split("\n").some((line) => /^\s*- \S/.test(line)), `应输出书签树：${result.stdout.slice(0, 200)}`);
      const json = parseJson<{ outlines: Array<{ title: string; children: unknown[] }> }>(
        runNode(outlinePath, [outlined.file, "--json"]),
        "outline --json",
      );
      assert.ok(json.outlines.length > 0, "书签 JSON 应非空");
      console.log(`OK 8a: pdf-reading 的文本/信息与 pdf 完全一致；书签读取正常（${path.basename(outlined.file)} 共 ${json.outlines.length} 个一级项）`);
    } else {
      console.log("NOTE 8a: 扫描范围内没有带书签的 PDF，跳过书签正例");
    }

    const noOutline = runNode(outlinePath, [madePath]);
    assert.equal(noOutline.status, 0, "无书签也应正常退出");
    assert.ok(noOutline.stdout.includes("此文档无书签"), `无书签要明确说明：${noOutline.stdout}`);
    console.log("OK 8b: 无书签 PDF 明确输出「此文档无书签」，不返回空数组假装成功");
  }

  /* ==================== 9) 坏输入 ==================== */
  {
    const missing = runNode(readpdfPath, [path.join(tmpRoot, "does-not-exist.pdf")]);
    assert.notEqual(missing.status, 0, "文件不存在应失败");
    assert.ok(missing.stderr.includes("read_failed"), `应报 read_failed：${missing.stderr}`);

    const notPdf = await writeText("not-a.pdf", "this is plain text, not a pdf");
    const invalid = runNode(readpdfPath, [notPdf]);
    assert.notEqual(invalid.status, 0, "非 PDF 应失败");
    assert.ok(invalid.stderr.includes("pdf_invalid"), `应报 pdf_invalid：${invalid.stderr}`);

    const whole = await fs.readFile(madePath);
    const truncated = path.join(tmpRoot, "truncated.pdf");
    await fs.writeFile(truncated, whole.subarray(0, whole.length - 220));
    const cut = runNode(readpdfPath, [truncated]);
    assert.notEqual(cut.status, 0, "截断文件应失败");
    assert.ok(/pdf_missing_xref|pdf_damaged/.test(cut.stderr), `截断应报缺 xref 或损坏：${cut.stderr}`);

    const badPages = runNode(readpdfPath, [madePath, "--pages", "0-2"]);
    assert.notEqual(badPages.status, 0, "非法页码应失败");
    assert.ok(badPages.stderr.includes("invalid_pages"), `应报 invalid_pages：${badPages.stderr}`);

    const badSpec = runNode(splitpdfPath, [madePath, "--pages", "9-12", "--out", path.join(tmpRoot, "x.pdf")]);
    assert.notEqual(badSpec.status, 0, "越界拆分应失败");
    assert.ok(badSpec.stderr.includes("invalid_pages"), `拆分越界应报 invalid_pages：${badSpec.stderr}`);

    const badJson = await writeText("bad.json", "{ pages: [] }");
    const badInput = runNode(mkpdfPath, [badJson, path.join(tmpRoot, "bad.pdf")]);
    assert.notEqual(badInput.status, 0, "非法输入 JSON 应失败");
    assert.ok(badInput.stderr.includes("pdf_invalid_input"), `应报 pdf_invalid_input：${badInput.stderr}`);

    console.log("OK 9: 缺文件/非 PDF/截断/非法页码/越界拆分/坏输入 JSON 均报明确错误码");
  }

  /* ==================== 10) SKILL.md 前置元数据 ==================== */
  {
    const { parseFrontMatter, scalar, stringArray } = await import("../src/kernel/frontmatter");
    const expectations: Array<{ dir: string; name: string; triggers: string[] }> = [
      { dir: "pdf", name: "pdf", triggers: ["pdf", "PDF", "合并", "拆分", "抽取"] },
      { dir: "pdf-reading", name: "pdf-reading", triggers: ["pdf", "只读", "文本", "书签"] },
    ];
    for (const expected of expectations) {
      const file = path.join(repoRoot, "skills", expected.dir, "SKILL.md");
      const text = await fs.readFile(file, "utf8");
      const front = parseFrontMatter(text);
      assert.ok(!front.error, `${expected.dir}/SKILL.md front-matter 应合法：${JSON.stringify(front.error)}`);
      assert.equal(scalar(front.data, "name"), expected.name, `${expected.dir} 的 name 应为 ${expected.name}`);
      const description = scalar(front.data, "description") ?? "";
      assert.ok(description.length > 0 && description.length <= 200, `${expected.dir} description 应 ≤200 字，实际 ${description.length}`);
      for (const trigger of expected.triggers) {
        assert.ok(description.includes(trigger), `${expected.dir} description 应含触发词 ${trigger}`);
      }
      assert.deepEqual(stringArray(front.data, "tools"), ["read_file", "write_file", "list_files", "shell"], `${expected.dir} tools 白名单`);
      assert.ok(front.body.includes("能力边界") || front.body.includes("不适用"), `${expected.dir} 正文应写明能力边界`);
      assert.ok(front.body.split("\n").length <= 130, `${expected.dir} 正文应保持精简（≤130 行）`);
    }
    console.log("OK 10: pdf / pdf-reading 的 SKILL.md 均合法，description ≤200 且含触发词，正文含能力边界");
  }

  console.log("OK: pdf 技能（往返 / xref 流+对象流 / 占位 / 加密 / 拆分合并 / 真实文件 / 书签 / 坏输入 / 元数据）全部通过。");
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}
