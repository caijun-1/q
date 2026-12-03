#!/usr/bin/env node
// 为什么自己解析：读外部 pptx 只需要「每页的标题/正文/备注」这层文本语义，
// 但占位符类型、分组形状、表格、备注页的结构各不相同，必须宽容处理且不能崩。
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readZip } from "./zip.mjs";

/* ---------------- 极简 XML 解析 ---------------- */

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, body) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return ENTITIES[body] ?? match;
  });
}

function findTagEnd(text, from) {
  let quote = "";
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return text.length;
}

/**
 * 同时保留去前缀的本地名和完整限定名：PresentationML 里 <p:sldId id="256" r:id="rId2"/>
 * 两个属性本地名都叫 id，只留本地名会丢 r:id。
 */
function parseAttrs(text) {
  const attrs = {};
  const re = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(text))) {
    const rawKey = m[1].toLowerCase();
    const key = rawKey.includes(":") ? rawKey.slice(rawKey.lastIndexOf(":") + 1) : rawKey;
    const value = decodeEntities(m[3] !== undefined ? m[3] : (m[4] ?? ""));
    attrs[key] = value;
    if (rawKey !== key) attrs[rawKey] = value;
  }
  return attrs;
}

function localName(raw) {
  const idx = raw.lastIndexOf(":");
  return (idx < 0 ? raw : raw.slice(idx + 1)).toLowerCase();
}

function parseXml(xml) {
  const root = { name: "#root", attrs: {}, children: [] };
  const stack = [root];
  let i = 0;
  const pushText = (value, decode = true) => {
    if (value) stack[stack.length - 1].children.push(decode ? decodeEntities(value) : value);
  };

  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) {
      pushText(xml.slice(i));
      break;
    }
    if (lt > i) pushText(xml.slice(i, lt));

    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      i = end < 0 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      const raw = end < 0 ? xml.slice(lt + 9) : xml.slice(lt + 9, end);
      pushText(raw, false);
      i = end < 0 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      i = end < 0 ? xml.length : end + 2;
      continue;
    }
    if (xml.startsWith("<!", lt)) {
      const end = xml.indexOf(">", lt + 2);
      i = end < 0 ? xml.length : end + 1;
      continue;
    }

    const gt = findTagEnd(xml, lt + 1);
    let inner = xml.slice(lt + 1, gt);
    i = gt + 1;
    if (inner.startsWith("/")) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const selfClosing = inner.endsWith("/");
    if (selfClosing) inner = inner.slice(0, -1);
    const boundary = inner.search(/[\s/]/);
    const rawTag = boundary < 0 ? inner : inner.slice(0, boundary);
    const attrText = boundary < 0 ? "" : inner.slice(boundary);
    if (!rawTag) continue;

    const el = { name: localName(rawTag), attrs: parseAttrs(attrText), children: [] };
    stack[stack.length - 1].children.push(el);
    if (!selfClosing) stack.push(el);
  }
  return root;
}

const isEl = (node) => typeof node !== "string" && !!node && typeof node.name === "string";

function childEls(node, name) {
  return node.children.filter((child) => isEl(child) && child.name === name);
}

function firstEl(node, name) {
  return isEl(node) ? node.children.find((child) => isEl(child) && child.name === name) : undefined;
}

function findEl(node, name) {
  if (!isEl(node)) return undefined;
  if (node.name === name) return node;
  for (const child of node.children) {
    if (isEl(child)) {
      const hit = findEl(child, name);
      if (hit) return hit;
    }
  }
  return undefined;
}

function textOf(node) {
  if (typeof node === "string") return node;
  return node.children.map(textOf).join("");
}

/* ---------------- 包解析 ---------------- */

function readRels(parts, relPath) {
  const map = new Map();
  const raw = parts.get(relPath);
  if (!raw) return map;
  const relationships = findEl(parseXml(raw.toString("utf8")), "relationships");
  if (!relationships) return map;
  for (const rel of childEls(relationships, "relationship")) {
    if (rel.attrs.id && rel.attrs.target) map.set(rel.attrs.id, { type: rel.attrs.type, target: rel.attrs.target });
  }
  return map;
}

/** rels 的 Target 相对于源部件所在目录；绝对路径（/ppt/...）也要兼容。 */
function resolvePart(baseDir, target) {
  if (target.startsWith("/")) return target.slice(1);
  return path.posix.normalize(path.posix.join(baseDir, target));
}

/* ---------------- 文本抽取 ---------------- */

/** 段落文本：a:t 拼接、a:br 转换行；a:fld（页码等域）也取其可见文本。 */
function readParagraph(p) {
  let text = "";
  const walk = (node) => {
    if (!isEl(node)) return;
    if (node.name === "t") {
      text += node.children.filter((child) => typeof child === "string").join("");
      return;
    }
    if (node.name === "br") {
      text += "\n";
      return;
    }
    for (const child of node.children) walk(child);
  };
  for (const child of p.children) walk(child);

  const pPr = firstEl(p, "ppr");
  let level = Number(pPr?.attrs.lvl ?? 0);
  if (!Number.isInteger(level) || level < 0) level = 0;
  const margin = Number(pPr?.attrs.marl ?? 0);
  // 有的生成器只写 marL 不写 lvl，用缩进兜底判断二级。
  if (Number.isFinite(margin) && margin >= 600000) level = Math.max(level, 1);

  return { text, level };
}

function readSp(sp) {
  const ph = findEl(sp, "ph");
  const name = findEl(sp, "cnvpr")?.attrs.name ?? "";
  const txBody = firstEl(sp, "txbody");
  const paragraphs = txBody
    ? childEls(txBody, "p").map(readParagraph).filter((item) => item.text !== "")
    : [];
  return {
    phType: (ph?.attrs.type ?? "").toLowerCase(),
    phIdx: ph?.attrs.idx,
    name,
    paragraphs,
  };
}

/** 表格不是 p:sp，但幻灯片表格里的文字也算正文，按行摊平成段落。 */
function readTableFrame(frame) {
  const paragraphs = [];
  const walkTables = (node) => {
    if (!isEl(node)) return;
    if (node.name === "tbl") {
      for (const tr of childEls(node, "tr")) {
        const cells = childEls(tr, "tc").map((tc) => {
          const texts = [];
          const walk = (n) => {
            if (!isEl(n)) return;
            if (n.name === "p") {
              texts.push(readParagraph(n).text);
              return;
            }
            for (const c of n.children) walk(c);
          };
          walk(tc);
          return texts.filter(Boolean).join("\n");
        });
        const line = cells.filter((cell) => cell !== "").join(" | ");
        if (line) paragraphs.push({ text: line, level: 0 });
      }
      return;
    }
    for (const child of node.children) walkTables(child);
  };
  walkTables(frame);
  return { phType: "", phIdx: undefined, name: findEl(frame, "cnvpr")?.attrs.name ?? "", paragraphs };
}

function collectShapes(node, out) {
  for (const child of node.children) {
    if (!isEl(child)) continue;
    if (child.name === "sp") out.push(readSp(child));
    else if (child.name === "graphicframe") out.push(readTableFrame(child));
    else if (child.name === "grpsp") collectShapes(child, out);
  }
}

function readLayoutType(parts, slideRelPath, slidePartPath) {
  const rels = readRels(parts, slideRelPath);
  for (const rel of rels.values()) {
    if (!rel.type.endsWith("/slideLayout")) continue;
    const layoutPath = resolvePart(path.posix.dirname(slidePartPath), rel.target);
    const raw = parts.get(layoutPath);
    if (!raw) continue;
    const layout = findEl(parseXml(raw.toString("utf8")), "sldlayout");
    return (layout?.attrs.type ?? "").toLowerCase();
  }
  return "";
}

function readNotes(parts, slideRelPath, slidePartPath) {
  const rels = readRels(parts, slideRelPath);
  for (const rel of rels.values()) {
    if (!rel.type.endsWith("/notesSlide")) continue;
    const notesPath = resolvePart(path.posix.dirname(slidePartPath), rel.target);
    const raw = parts.get(notesPath);
    if (!raw) continue;
    const sld = findEl(parseXml(raw.toString("utf8")), "sld");
    const spTree = sld ? findEl(sld, "sptree") : undefined;
    if (!spTree) continue;
    const shapes = [];
    collectShapes(spTree, shapes);
    const body = shapes.find((shape) => shape.phType === "body") ?? shapes.find((shape) => shape.paragraphs.length);
    if (body) return body.paragraphs.map((item) => item.text).join("\n");
  }
  return "";
}

function readPresentation(parts) {
  const raw = parts.get("ppt/presentation.xml");
  if (!raw) {
    throw new Error("pptx_missing_presentation: 包内没有 ppt/presentation.xml（可能是 .ppt 旧格式或文件已损坏）");
  }
  const presentation = findEl(parseXml(raw.toString("utf8")), "presentation");
  if (!presentation) throw new Error("ppt/presentation.xml 结构异常：找不到 <p:presentation>");

  const sizeEl = firstEl(presentation, "sldsz");
  const size = { cx: Number(sizeEl?.attrs.cx ?? 0), cy: Number(sizeEl?.attrs.cy ?? 0) };
  const rels = readRels(parts, "ppt/_rels/presentation.xml.rels");
  const idList = firstEl(presentation, "sldidlst");
  const slideRids = idList
    ? childEls(idList, "sldid").map((el) => el.attrs["r:id"] ?? el.attrs.id).filter(Boolean)
    : [];

  const slides = [];
  for (const rid of slideRids) {
    const rel = rels.get(rid);
    if (!rel) continue;
    const slidePart = resolvePart("ppt", rel.target);
    const slideRaw = parts.get(slidePart);
    if (!slideRaw) continue;
    const slidePathNoExt = slidePart.replace(/\.xml$/i, ".xml");
    const relPath = path.posix.join(path.posix.dirname(slidePart), "_rels", `${path.posix.basename(slidePart)}.rels`);

    const sld = findEl(parseXml(slideRaw.toString("utf8")), "sld");
    const spTree = sld ? findEl(sld, "sptree") : undefined;
    const shapes = [];
    if (spTree) collectShapes(spTree, shapes);

    const layoutType = readLayoutType(parts, relPath, slidePathNoExt);
    const layout = layoutType === "title" ? "title" : "bullets";

    const titleShape = shapes.find((shape) => shape.phType === "title" || shape.phType === "ctrtitle");
    const subtitleShape = shapes.find((shape) => shape.phType === "subtitle");
    // 没有占位符的外部文件：退化为按形状名识别标题，避免整页文字都塞进 items。
    const namedTitle = titleShape ? undefined : shapes.find((shape) => /title/i.test(shape.name));
    const titleSource = titleShape ?? namedTitle;
    const bodyShapes = shapes.filter(
      (shape) => shape !== titleSource && shape !== subtitleShape,
    );
    const joined = (shape) => shape.paragraphs.map((item) => item.text).join("\n");

    let title = titleSource ? joined(titleSource) : "";

    const items = [];
    let group;
    for (const shape of bodyShapes) {
      for (const paragraph of shape.paragraphs) {
        if (paragraph.level === 0) {
          group = undefined;
          items.push(paragraph.text);
        } else {
          if (!group) {
            group = [];
            items.push(group);
          }
          group.push(paragraph.text);
        }
      }
    }

    const notes = readNotes(parts, relPath, slidePathNoExt);
    const slide =
      layout === "title"
        ? {
            layout,
            title,
            ...(subtitleShape && joined(subtitleShape) ? { subtitle: joined(subtitleShape) } : {}),
            ...(items.length ? { items } : {}),
          }
        : { layout, title, items };
    if (notes) slide.notes = notes;
    slides.push(slide);
  }

  return { size, slides };
}

function toPlainText(doc) {
  const ratio = doc.size.cx && doc.size.cy ? `${doc.size.cx}x${doc.size.cy}` : "未知尺寸";
  const chunks = [`# 演示文稿（${ratio}）`];
  doc.slides.forEach((slide, index) => {
    chunks.push("", `## 第 ${index + 1} 页（${slide.layout}）`);
    if (slide.title) chunks.push(`# ${slide.title}`);
    if (slide.subtitle) chunks.push(slide.subtitle);
    for (const item of slide.items ?? []) {
      if (typeof item === "string") chunks.push(`- ${item}`);
      else for (const sub of item) chunks.push(`  - ${sub}`);
    }
    if (slide.notes) chunks.push(`备注: ${slide.notes}`);
  });
  return chunks.join("\n");
}

/** 供测试/其它脚本调用：pptx Buffer → {size:{cx,cy}, slides:[...]}。 */
export function readPptxBuffer(buffer) {
  return readPresentation(readZip(buffer));
}

function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const file = args.find((arg) => !arg.startsWith("--"));
  if (!file) {
    console.error("用法: node readpptx.mjs <file.pptx> [--json]");
    process.exit(2);
  }

  let buffer;
  try {
    buffer = fs.readFileSync(file);
  } catch (err) {
    throw new Error(`无法读取文件 ${file}: ${err.message}`);
  }

  const doc = readPptxBuffer(buffer);
  process.stdout.write(asJson ? `${JSON.stringify(doc, null, 2)}\n` : `${toPlainText(doc)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(`readpptx 失败: ${err.message}`);
    process.exit(1);
  }
}
