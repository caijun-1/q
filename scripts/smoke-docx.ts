// 冒烟测试：docx 技能（zip / mkdocx / readdocx / SKILL.md）。
// 覆盖：往返一致、中文与特殊字符、系统 unzip 外部校验、读真实外部 docx（找不到则跳过）、坏输入报错。
// 全程在系统临时目录操作，结束清理，不在仓库根留下任何 .docx。
// 运行：npx tsx scripts/smoke-docx.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const scriptsDir = path.join(repoRoot, "skills", "docx", "scripts");
const mkdocxPath = path.join(scriptsDir, "mkdocx.mjs");
const readdocxPath = path.join(scriptsDir, "readdocx.mjs");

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

/** unzip 在部分 Windows 环境可能不在 PATH；返回 null 表示跳过而不是测试失败。 */
function runUnzip(args: string[]): CliResult | null {
  const result = spawnSync("unzip", args, { encoding: "utf8" });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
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

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "q-docx-"));

// 直接 import .mjs 会被 tsc 当成无声明模块；用动态 URL 导入拿到运行时实现，保持 typecheck 干净。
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
  const result = runNode(mkdocxPath, [inputPath, output]);
  assert.equal(result.status, 0, `mkdocx 应成功：${untag(result)}`);
  return output;
}

try {
  /* ==================== 1) 往返一致 ==================== */
  {
    const doc = {
      title: "季度总结",
      blocks: [
        { type: "heading", level: 1, text: "第一部分" },
        { type: "paragraph", text: "这是正文段落。" },
        { type: "list", ordered: true, items: ["第一步", "第二步"] },
        { type: "list", ordered: false, items: ["要点甲", "要点乙"] },
        { type: "table", header: ["名称", "数量"], rows: [["苹果", "3"], ["香蕉", "5"]] },
        { type: "code", text: "const x = 1;\nconsole.log(x);" },
        { type: "pagebreak" },
        { type: "heading", level: 2, text: "第二部分" },
        { type: "paragraph", text: "结尾。" },
      ],
    };
    const inputPath = await writeInput("roundtrip.json", doc);
    const docxPath = build(inputPath, "roundtrip.docx");

    const result = runNode(readdocxPath, [docxPath, "--json"]);
    assert.equal(result.status, 0, `readdocx --json 应成功：${untag(result)}`);
    const parsed = JSON.parse(result.stdout) as unknown;
    assert.deepStrictEqual(parsed, doc, `往返结果应与输入完全一致：\n${JSON.stringify(parsed, null, 2)}`);

    console.log("OK 1: 往返一致（标题/段落/有序列表/无序列表/表格/多行代码/分页/二级标题）");
  }

  /* ==================== 2) 中文与特殊字符 ==================== */
  {
    const doc = {
      blocks: [
        { type: "paragraph", text: `中文 & < > " ' 连续   空格 😀` },
        { type: "heading", level: 2, text: "标题 & 符号 <test>" },
        { type: "table", header: ["A&B", "<C>"], rows: [["引号 \"x\"", "空格   保留"]] },
      ],
    };
    const inputPath = await writeInput("unicode.json", doc);
    const docxPath = build(inputPath, "unicode.docx");

    const result = runNode(readdocxPath, [docxPath, "--json"]);
    assert.equal(result.status, 0, `readdocx 应成功：${untag(result)}`);
    assert.deepStrictEqual(JSON.parse(result.stdout), doc, "中文/特殊字符/连续空格/emoji 往返不应损坏");

    const plain = runNode(readdocxPath, [docxPath]);
    assert.equal(plain.status, 0, "纯文本模式应成功");
    assert.ok(plain.stdout.includes("连续   空格 😀"), `纯文本应保留连续空格与 emoji：${plain.stdout}`);
    assert.ok(plain.stdout.includes("| A&B | <C> |"), `表格应以 | 分隔：${plain.stdout}`);

    console.log("OK 2: 中文 / & < > \" ' / 连续空格 / emoji 往返不丢不坏，纯文本表格用 | 分隔");
  }

  /* ==================== 3) 系统 unzip 外部校验 ==================== */
  {
    const doc = { title: "校验", blocks: [{ type: "paragraph", text: "内容" }] };
    const inputPath = await writeInput("verify.json", doc);
    const docxPath = build(inputPath, "verify.docx");

    const list = runUnzip(["-l", docxPath]);
    if (!list) {
      console.log("NOTE 3: 环境中没有 unzip，跳过系统 ZIP 外部校验");
    } else {
      assert.equal(list.status, 0, `unzip -l 应成功：${untag(list)}`);
      for (const name of ["[Content_Types].xml", "word/document.xml", "word/styles.xml", "_rels/.rels"]) {
        assert.ok(list.stdout.includes(name), `unzip -l 应包含 ${name}：\n${list.stdout}`);
      }
      const test = runUnzip(["-t", docxPath]);
      assert.ok(test, "unzip -t 应可运行");
      assert.equal(test!.status, 0, `unzip -t 应成功：${untag(test!)}`);
      assert.ok(untag(test!).includes("No errors detected"), `unzip -t 应输出 No errors detected：${untag(test!)}`);
      console.log("OK 3: unzip -l 识别全部部件，unzip -t 校验通过（No errors detected）");
    }
  }

  /* ==================== 4) 读取真实外部 docx ==================== */
  {
    const home = os.homedir();
    const roots = [
      path.join(home, "AppData", "Roaming", "Microsoft", "Templates"),
      path.join(home, "AppData", "Roaming", "Microsoft", "Office"),
      path.join(home, "AppData", "Local", "Microsoft", "Office"),
      path.join(home, "Documents"),
    ];

    /** 有界扫描，优先命中 Office 模板目录；避免全盘遍历拖慢冒烟。 */
    async function findCandidates(dir: string, depth: number, budget: { left: number }, out: string[]): Promise<void> {
      if (depth > 5 || budget.left <= 0 || out.length >= 3) return;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (budget.left-- <= 0 || out.length >= 3) return;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await findCandidates(full, depth + 1, budget, out);
        } else if (/\.(docx|dotx|dotm)$/i.test(entry.name) && !entry.name.startsWith("~$")) {
          out.push(full);
        }
      }
    }

    const candidates: string[] = [];
    for (const root of roots) {
      await findCandidates(root, 0, { left: 3000 }, candidates);
      if (candidates.length) break;
    }

    let tested = 0;
    for (const candidate of candidates) {
      const result = runNode(readdocxPath, [candidate, "--json"]);
      if (result.status !== 0) continue; // 外部模板可能加密或结构特殊，换下一个
      const parsed = JSON.parse(result.stdout) as { blocks?: unknown };
      const plain = runNode(readdocxPath, [candidate]);
      if (plain.status !== 0 || !plain.stdout.trim()) continue;
      assert.ok(Array.isArray(parsed.blocks), "外部 docx 应解析出 blocks 数组");
      console.log(`OK 4: 读取外部 docx 成功（${candidate}，${parsed.blocks!.length} 个块）`);
      tested += 1;
      break;
    }
    if (!tested) {
      console.log("NOTE 4: 未在 AppData/Documents 找到可读的 .docx/.dotx，跳过外部文档读取");
    }
  }

  /* ==================== 4b) 读取「外部风格」的 docx ==================== */
  {
    // 模拟别的工具产出的文档：非 w 前缀、内容控件、超链接、嵌套表格、styleId="2" 的标题、
    // bullet 编号。这些正是只按自己生成逻辑写读取器时最容易漏掉的结构。
    const ns = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
    const documentXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
      `<ns0:document xmlns:ns0="${ns}" xmlns:rel="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><ns0:body>` +
      '<ns0:p><ns0:pPr><ns0:pStyle ns0:val="2"/></ns0:pPr><ns0:r><ns0:t>外部二级标题</ns0:t></ns0:r></ns0:p>' +
      "<ns0:sdt><ns0:sdtPr/><ns0:sdtContent>" +
      '<ns0:p><ns0:r><ns0:t>内容控件里的段落</ns0:t></ns0:r></ns0:p>' +
      "</ns0:sdtContent></ns0:sdt>" +
      '<ns0:p><ns0:hyperlink rel:id="rId9"><ns0:r><ns0:t>超链接文本</ns0:t></ns0:r></ns0:hyperlink></ns0:p>' +
      '<ns0:tbl><ns0:tblPr/><ns0:tblGrid><ns0:gridCol ns0:w="4000"/><ns0:gridCol ns0:w="4000"/></ns0:tblGrid>' +
      "<ns0:tr><ns0:tc><ns0:p><ns0:r><ns0:t>外A</ns0:t></ns0:r></ns0:p></ns0:tc>" +
      "<ns0:tc><ns0:p><ns0:r><ns0:t>外B</ns0:t></ns0:r></ns0:p></ns0:tc></ns0:tr>" +
      "<ns0:tr><ns0:tc><ns0:p><ns0:r><ns0:t>内1</ns0:t></ns0:r></ns0:p>" +
      "<ns0:tbl><ns0:tr><ns0:tc><ns0:p><ns0:r><ns0:t>嵌套</ns0:t></ns0:r></ns0:p></ns0:tc></ns0:tr></ns0:tbl></ns0:tc>" +
      "<ns0:tc><ns0:p/></ns0:tc></ns0:tr></ns0:tbl>" +
      '<ns0:p><ns0:pPr><ns0:numPr><ns0:ilvl ns0:val="0"/><ns0:numId ns0:val="7"/></ns0:numPr></ns0:pPr>' +
      "<ns0:r><ns0:t>条目一</ns0:t></ns0:r></ns0:p>" +
      '<ns0:p><ns0:pPr><ns0:numPr><ns0:ilvl ns0:val="0"/><ns0:numId ns0:val="7"/></ns0:numPr></ns0:pPr>' +
      "<ns0:r><ns0:t>条目二</ns0:t></ns0:r></ns0:p>" +
      '<ns0:p><ns0:r><ns0:br ns0:type="page"/></ns0:r></ns0:p>' +
      "</ns0:body></ns0:document>";

    const stylesXml =
      `<?xml version="1.0" encoding="UTF-8"?>\n<w:styles xmlns:w="${ns}">` +
      '<w:style w:type="paragraph" w:styleId="2"><w:name w:val="heading 2"/></w:style></w:styles>';
    const numberingXml =
      `<?xml version="1.0" encoding="UTF-8"?>\n<w:numbering xmlns:w="${ns}">` +
      '<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/>' +
      '<w:numFmt w:val="bullet"/><w:lvlText w:val="•"/></w:lvl></w:abstractNum>' +
      '<w:num w:numId="7"><w:abstractNumId w:val="0"/></w:num></w:numbering>';
    const contentTypes =
      `<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/></Types>';

    const foreignDocx = path.join(tmpRoot, "foreign.docx");
    await fs.writeFile(
      foreignDocx,
      writeZip([
        { name: "[Content_Types].xml", data: Buffer.from(contentTypes, "utf8") },
        { name: "word/document.xml", data: Buffer.from(documentXml, "utf8") },
        { name: "word/styles.xml", data: Buffer.from(stylesXml, "utf8") },
        { name: "word/numbering.xml", data: Buffer.from(numberingXml, "utf8") },
      ]),
    );

    const result = runNode(readdocxPath, [foreignDocx, "--json"]);
    assert.equal(result.status, 0, `读取外部风格 docx 应成功：${untag(result)}`);
    assert.deepStrictEqual(
      JSON.parse(result.stdout),
      {
        blocks: [
          { type: "heading", level: 2, text: "外部二级标题" },
          { type: "paragraph", text: "内容控件里的段落" },
          { type: "paragraph", text: "超链接文本" },
          { type: "table", header: ["外A", "外B"], rows: [["内1\n嵌套", ""]] },
          { type: "list", ordered: false, items: ["条目一", "条目二"] },
          { type: "pagebreak" },
        ],
      },
      `外部结构解析结果不符：\n${result.stdout}`,
    );

    console.log("OK 4b: 读外部风格 docx（非 w 前缀 / sdt / 超链接 / 嵌套表格 / styleId 映射 / bullet 编号）");
  }

  /* ==================== 5) 坏输入 ==================== */
  {
    // 5.1 非 ZIP
    const notZip = path.join(tmpRoot, "not-zip.docx");
    await fs.writeFile(notZip, "this is plain text, not a zip file", "utf8");
    const bad = runNode(readdocxPath, [notZip]);
    assert.notEqual(bad.status, 0, "非 ZIP 文件应失败退出");
    assert.ok(/ZIP/.test(bad.stderr), `非 ZIP 应报清晰错误：${bad.stderr}`);

    // 5.2 ZIP 里没有 word/document.xml
    const noDoc = path.join(tmpRoot, "no-document.docx");
    await fs.writeFile(noDoc, writeZip([{ name: "hello.txt", data: Buffer.from("hi", "utf8") }]));
    const missing = runNode(readdocxPath, [noDoc]);
    assert.notEqual(missing.status, 0, "缺少 document.xml 应失败退出");
    assert.ok(missing.stderr.includes("word/document.xml"), `应指出缺少 word/document.xml：${missing.stderr}`);

    // 5.3 不认识的压缩方法
    const unsupported = Buffer.from(writeZip([{ name: "a.txt", data: Buffer.from("abc", "utf8") }]));
    const localSig = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
    const centralSig = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
    const localAt = unsupported.indexOf(localSig);
    const centralAt = unsupported.indexOf(centralSig);
    assert.ok(localAt >= 0 && centralAt >= 0, "应能在自产 ZIP 中定位本地头与中央目录");
    unsupported.writeUInt16LE(99, localAt + 8);
    unsupported.writeUInt16LE(99, centralAt + 10);
    let methodError = "";
    try {
      readZip(unsupported);
    } catch (err) {
      methodError = (err as Error).message;
    }
    assert.ok(methodError.includes("不支持的压缩方法"), `未知压缩方法应抛清晰错误：${methodError}`);

    // 5.4 未知块类型应立即失败，不产出半成品
    const unknownInput = await writeInput("unknown.json", { blocks: [{ type: "video", text: "x" }] });
    const unknownDocx = path.join(tmpRoot, "unknown.docx");
    const unknown = runNode(mkdocxPath, [unknownInput, unknownDocx]);
    assert.notEqual(unknown.status, 0, "未知 block 类型应失败退出");
    assert.ok(unknown.stderr.includes("未知 block 类型"), `应报未知块类型：${unknown.stderr}`);
    assert.ok(!(await fs.stat(unknownDocx).catch(() => undefined)), "失败时不应留下输出文件");

    // 5.5 自产 ZIP 应能被 readZip 原样读回
    const roundtrip = writeZip([
      { name: "x/一.txt", data: Buffer.from("中文内容", "utf8") },
      { name: "y/empty.bin", data: Buffer.alloc(0) },
    ]);
    const files = readZip(roundtrip);
    assert.equal(files.get("x/一.txt")?.toString("utf8"), "中文内容", "ZIP 读写应保留中文条目名与内容");
    assert.equal(files.get("y/empty.bin")?.length, 0, "空文件应能读写");

    console.log("OK 5: 非 ZIP / 缺 document.xml / 未知压缩方法 均报清晰错误；ZIP 自往返保留中文名");
  }

  /* ==================== 6) SKILL.md 可被项目解析器接受 ==================== */
  {
    const { parseFrontMatter, scalar, stringArray } = await import("../src/kernel/frontmatter");
    const text = await fs.readFile(path.join(repoRoot, "skills", "docx", "SKILL.md"), "utf8");
    const front = parseFrontMatter(text);
    assert.ok(!front.error, `SKILL.md front-matter 应合法：${JSON.stringify(front.error)}`);
    assert.equal(scalar(front.data, "name"), "docx", "name 应为 docx");
    const description = scalar(front.data, "description") ?? "";
    assert.ok(description.length > 0 && description.length <= 200, `description 应 ≤200 字，实际 ${description.length}`);
    for (const trigger of ["Word", ".docx", ".dotx", "文档", "读取", "编辑", "模板"]) {
      assert.ok(description.includes(trigger), `description 应包含触发词 ${trigger}`);
    }
    assert.deepEqual(stringArray(front.data, "tools"), ["read_file", "write_file", "list_files", "shell"], "tools 白名单");
    assert.ok(front.body.includes("mkdocx.mjs") && front.body.includes("readdocx.mjs"), "正文应给出脚本用法");

    console.log("OK 6: SKILL.md front-matter 合法、description ≤200 且含触发词、tools 正确");
  }

  console.log("OK: docx 技能（ZIP 自实现 / 生成 / 读取 / 往返 / 外部校验 / 错误处理）全部通过。");
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}
