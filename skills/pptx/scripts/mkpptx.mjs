#!/usr/bin/env node
// 为什么手写 PresentationML：pptx 没有「纯文本模式」，PowerPoint 对部件缺失比 Word/Excel 严格，
// 这里按 ECMA-376 最小合法集拼包：presentation + master + layout + theme + props + 每页 slide。
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { writeZip } from "./zip.mjs";

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const CT = "application/vnd.openxmlformats-officedocument";

function esc(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** 尺寸用 EMU：16:9 = 12192000×6858000，4:3 = 9144000×6858000（PowerPoint 标准值）。 */
function slideSize(name) {
  if (name === "4:3") return { cx: 9144000, cy: 6858000, type: "screen4x3" };
  if (name === undefined || name === "16:9") return { cx: 12192000, cy: 6858000, type: "screen16x9" };
  throw new Error(`size 只支持 "16:9" 或 "4:3"，收到 ${JSON.stringify(name)}`);
}

/** 版式位置按画布比例算，16:9 与 4:3 共用一套视觉留白。 */
function geometry(size) {
  const left = Math.round(size.cx * 0.06875);
  const width = Math.round(size.cx * 0.8625);
  return {
    title: { x: left, y: Math.round(size.cy * 0.0667), cx: width, cy: Math.round(size.cy * 0.1667) },
    body: { x: left, y: Math.round(size.cy * 0.2667), cx: width, cy: Math.round(size.cy * 0.6) },
    coverTitle: { x: left, y: Math.round(size.cy * 0.2667), cx: width, cy: Math.round(size.cy * 0.2667) },
    coverSubtitle: { x: left, y: Math.round(size.cy * 0.5833), cx: width, cy: Math.round(size.cy * 0.1667) },
  };
}

function runXml(text, { size = 2400, bold = false } = {}) {
  return (
    `<a:r><a:rPr lang="zh-CN" sz="${size}"${bold ? ' b="1"' : ""} dirty="0">` +
    '<a:solidFill><a:schemeClr val="tx1"/></a:solidFill>' +
    '<a:latin typeface="Arial"/><a:ea typeface="微软雅黑"/></a:rPr>' +
    `<a:t xml:space="preserve">${esc(text)}</a:t></a:r>`
  );
}

/** 段内换行必须落成 <a:br/>，否则多行标题会被压成一行。 */
function runsXml(text, props) {
  return String(text ?? "")
    .split("\n")
    .map((line, index) => `${index > 0 ? "<a:br/>" : ""}${line ? runXml(line, props) : ""}`)
    .join("");
}

function plainParagraph(text, props, align) {
  const pPr = align ? `<a:pPr algn="${align}"/>` : "<a:pPr/>";
  return `<a:p>${pPr}${runsXml(text, props)}</a:p>`;
}

function bulletParagraph(text, level, size) {
  const margin = 342900 * (level + 1);
  const char = level === 0 ? "•" : "–";
  return (
    `<a:p><a:pPr marL="${margin}" indent="-342900">` +
    `<a:buFont typeface="Arial"/><a:buChar char="${char}"/></a:pPr>` +
    `${runsXml(text, { size })}</a:p>`
  );
}

function shapeXml(id, name, placeholder, box, bodyXml, anchor) {
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${esc(name)}"/>` +
    '<p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>' +
    `<p:nvPr>${placeholder}</p:nvPr></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${box.x}" y="${box.y}"/><a:ext cx="${box.cx}" cy="${box.cy}"/></a:xfrm>` +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>' +
    `<p:txBody><a:bodyPr wrap="square" lIns="91440" tIns="45720" rIns="91440" bIns="45720" anchor="${anchor}">` +
    `<a:noAutofit/></a:bodyPr><a:lstStyle/>${bodyXml}</p:txBody></p:sp>`
  );
}

/** 输入 items 支持字符串（一级）与字符串数组（二级），其它类型直接报错而不是静默丢内容。 */
function normalizeItems(items) {
  const result = [];
  for (const item of items ?? []) {
    if (typeof item === "string") {
      result.push({ text: item, level: 0 });
    } else if (Array.isArray(item)) {
      for (const sub of item) {
        if (typeof sub !== "string") throw new Error("嵌套列表项必须是字符串");
        result.push({ text: sub, level: 1 });
      }
    } else {
      throw new Error(`items 只支持字符串或字符串数组，收到 ${JSON.stringify(item)}`);
    }
  }
  return result;
}

function buildSlideXml(slide, size, index) {
  const geo = geometry(size);
  const shapes = [];
  let id = 2;
  const layout = slide.layout ?? "bullets";

  if (layout === "title") {
    if (typeof slide.title === "string" && slide.title.length) {
      shapes.push(
        shapeXml(
          id++,
          "Title 1",
          '<p:ph type="ctrTitle"/>',
          geo.coverTitle,
          plainParagraph(slide.title, { size: 4000, bold: true }, "ctr"),
          "ctr",
        ),
      );
    }
    if (typeof slide.subtitle === "string" && slide.subtitle.length) {
      shapes.push(
        shapeXml(
          id++,
          "Subtitle 2",
          '<p:ph type="subTitle" idx="1"/>',
          geo.coverSubtitle,
          plainParagraph(slide.subtitle, { size: 2000 }, "ctr"),
          "ctr",
        ),
      );
    }
  } else if (layout === "bullets") {
    if (typeof slide.title === "string" && slide.title.length) {
      shapes.push(
        shapeXml(id++, "Title 1", '<p:ph type="title"/>', geo.title, plainParagraph(slide.title, { size: 3600, bold: true }, "l"), "ctr"),
      );
    }
    const items = normalizeItems(slide.items);
    if (items.length) {
      const body = items
        .map((item) => bulletParagraph(item.text, item.level, item.level === 0 ? 2400 : 2000))
        .join("");
      shapes.push(shapeXml(id++, "Content 2", '<p:ph idx="1"/>', geo.body, body, "t"));
    }
  } else {
    throw new Error(`未知 layout: ${JSON.stringify(layout)}（只支持 "title" 与 "bullets"）`);
  }

  return (
    `${XML_HEAD}\n<p:sld xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}">` +
    `<p:cSld name="Slide ${index}"><p:spTree>` +
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
    shapes.join("") +
    "</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>"
  );
}

/* ---------------- 母版 / 版式 / 主题 ---------------- */

function masterXml(size) {
  const geo = geometry(size);
  return (
    `${XML_HEAD}\n<p:sldMaster xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}">` +
    '<p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>' +
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
    "</p:spTree></p:cSld>" +
    '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" ' +
    'accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
    '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/><p:sldLayoutId id="2147483650" r:id="rId2"/></p:sldLayoutIdLst>' +
    '<p:txStyles><p:titleStyle><a:lvl1pPr><a:defRPr sz="4000" b="1"/></a:lvl1pPr></p:titleStyle>' +
    '<p:bodyStyle><a:lvl1pPr><a:defRPr sz="2400"/></a:lvl1pPr></p:bodyStyle>' +
    '<p:otherStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:otherStyle></p:txStyles>' +
    "</p:sldMaster>"
  );
}

function layoutXml(kind, size) {
  const geo = geometry(size);
  const titlePlaceholder =
    kind === "title"
      ? `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>` +
        '<p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr>' +
        `<p:spPr><a:xfrm><a:off x="${geo.coverTitle.x}" y="${geo.coverTitle.y}"/>` +
        `<a:ext cx="${geo.coverTitle.cx}" cy="${geo.coverTitle.cy}"/></a:xfrm></p:spPr>` +
        '<p:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/><a:p/></p:txBody></p:sp>' +
        `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Subtitle 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>` +
        '<p:nvPr><p:ph type="subTitle" idx="1"/></p:nvPr></p:nvSpPr>' +
        `<p:spPr><a:xfrm><a:off x="${geo.coverSubtitle.x}" y="${geo.coverSubtitle.y}"/>` +
        `<a:ext cx="${geo.coverSubtitle.cx}" cy="${geo.coverSubtitle.cy}"/></a:xfrm></p:spPr>` +
        '<p:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/><a:p/></p:txBody></p:sp>'
      : `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>` +
        '<p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>' +
        `<p:spPr><a:xfrm><a:off x="${geo.title.x}" y="${geo.title.y}"/>` +
        `<a:ext cx="${geo.title.cx}" cy="${geo.title.cy}"/></a:xfrm></p:spPr>` +
        '<p:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/><a:p/></p:txBody></p:sp>' +
        `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Content 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>` +
        '<p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr>' +
        `<p:spPr><a:xfrm><a:off x="${geo.body.x}" y="${geo.body.y}"/>` +
        `<a:ext cx="${geo.body.cx}" cy="${geo.body.cy}"/></a:xfrm></p:spPr>` +
        '<p:txBody><a:bodyPr anchor="t"/><a:lstStyle/><a:p/></p:txBody></p:sp>';

  return (
    `${XML_HEAD}\n<p:sldLayout xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}" ` +
    `type="${kind === "title" ? "title" : "obj"}" preserve="1">` +
    `<p:cSld name="${kind === "title" ? "Title Slide" : "Title and Content"}"><p:spTree>` +
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
    titlePlaceholder +
    "</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>"
  );
}

/** 主题必须完整：clrScheme 12 色、fontScheme、fmtScheme 各 3 组，缺项 PowerPoint 会判包损坏。 */
function themeXml() {
  const solid = (val) => `<a:solidFill><a:schemeClr val="${val}"/></a:solidFill>`;
  const fillStyles =
    '<a:fillStyleLst>' +
    solid("phClr") +
    `<a:solidFill><a:schemeClr val="phClr"><a:tint val="50000"/><a:satMod val="300000"/></a:schemeClr></a:solidFill>` +
    `<a:solidFill><a:schemeClr val="phClr"><a:shade val="50000"/><a:satMod val="200000"/></a:schemeClr></a:solidFill>` +
    "</a:fillStyleLst>";
  const lnStyle = (width) =>
    `<a:ln w="${width}" cap="flat" cmpd="sng" algn="ctr">${solid("phClr")}<a:prstDash val="solid"/></a:ln>`;
  const lnStyles = `<a:lnStyleLst>${lnStyle(6350)}${lnStyle(12700)}${lnStyle(19050)}</a:lnStyleLst>`;
  const effects =
    "<a:effectStyleLst>" +
    "<a:effectStyle><a:effectLst/></a:effectStyle>" +
    "<a:effectStyle><a:effectLst/></a:effectStyle>" +
    "<a:effectStyle><a:effectLst/></a:effectStyle>" +
    "</a:effectStyleLst>";
  const bgFills =
    "<a:bgFillStyleLst>" + solid("phClr") + solid("phClr") + solid("phClr") + "</a:bgFillStyleLst>";

  return (
    `${XML_HEAD}\n<a:theme xmlns:a="${NS_A}" name="Office Theme"><a:themeElements>` +
    '<a:clrScheme name="Office">' +
    '<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>' +
    '<a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>' +
    '<a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>' +
    '<a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2>' +
    '<a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4>' +
    '<a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6>' +
    '<a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink>' +
    "</a:clrScheme>" +
    '<a:fontScheme name="Office">' +
    '<a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface="微软雅黑"/><a:cs typeface=""/></a:majorFont>' +
    '<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface="微软雅黑"/><a:cs typeface=""/></a:minorFont>' +
    "</a:fontScheme>" +
    `<a:fmtScheme name="Office">${fillStyles}${lnStyles}${effects}${bgFills}</a:fmtScheme>` +
    "</a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>"
  );
}

const PRES_PROPS =
  `${XML_HEAD}\n<p:presentationPr xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"/>`;

const VIEW_PROPS =
  `${XML_HEAD}\n<p:viewPr xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}">` +
  '<p:normalViewPr><p:restoredLeft sz="15620"/><p:restoredTop sz="94660"/></p:normalViewPr>' +
  '<p:slideViewPr><p:cSldViewPr><p:cViewPr varScale="1"><p:scale><a:sx n="100" d="100"/><a:sy n="100" d="100"/></p:scale>' +
  '<p:origin x="0" y="0"/></p:cViewPr><p:guideLst/></p:cSldViewPr></p:slideViewPr>' +
  '<p:gridSpacing cx="72008" cy="72008"/></p:viewPr>';

const TABLE_STYLES =
  `${XML_HEAD}\n<a:tblStyleLst xmlns:a="${NS_A}" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`;

/** 输入 JSON → pptx Buffer。 */
export function buildPptx(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("输入必须是 JSON 对象");
  if (!Array.isArray(input.slides) || input.slides.length === 0) throw new Error("输入缺少非空 slides 数组");

  const size = slideSize(input.size);
  const slideCount = input.slides.length;

  // rId 分配：1=母版，2..n+1=各页，随后 theme/presProps/viewProps/tableStyles。
  const masterRid = "rId1";
  const slideRid = (index) => `rId${index + 2}`;
  const themeRid = `rId${slideCount + 2}`;
  const presPropsRid = `rId${slideCount + 3}`;
  const viewPropsRid = `rId${slideCount + 4}`;
  const tableStylesRid = `rId${slideCount + 5}`;

  const presentationXml =
    `${XML_HEAD}\n<p:presentation xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}" saveSubsetFonts="1">` +
    `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="${masterRid}"/></p:sldMasterIdLst>` +
    "<p:sldIdLst>" +
    input.slides.map((_, index) => `<p:sldId id="${256 + index}" r:id="${slideRid(index)}"/>`).join("") +
    "</p:sldIdLst>" +
    `<p:sldSz cx="${size.cx}" cy="${size.cy}" type="${size.type}"/>` +
    '<p:notesSz cx="6858000" cy="9144000"/>' +
    "</p:presentation>";

  const presentationRels =
    `${XML_HEAD}\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="${masterRid}" Type="${REL}/slideMaster" Target="slideMasters/slideMaster1.xml"/>` +
    input.slides
      .map(
        (_, index) =>
          `<Relationship Id="${slideRid(index)}" Type="${REL}/slide" Target="slides/slide${index + 1}.xml"/>`,
      )
      .join("") +
    `<Relationship Id="${themeRid}" Type="${REL}/theme" Target="theme/theme1.xml"/>` +
    `<Relationship Id="${presPropsRid}" Type="${REL}/presProps" Target="presProps.xml"/>` +
    `<Relationship Id="${viewPropsRid}" Type="${REL}/viewProps" Target="viewProps.xml"/>` +
    `<Relationship Id="${tableStylesRid}" Type="${REL}/tableStyles" Target="tableStyles.xml"/>` +
    "</Relationships>";

  const masterRels =
    `${XML_HEAD}\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="${REL}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>` +
    `<Relationship Id="rId2" Type="${REL}/slideLayout" Target="../slideLayouts/slideLayout2.xml"/>` +
    `<Relationship Id="rId3" Type="${REL}/theme" Target="../theme/theme1.xml"/>` +
    "</Relationships>";

  const layoutRels =
    `${XML_HEAD}\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="${REL}/slideMaster" Target="../slideMasters/slideMaster1.xml"/>` +
    "</Relationships>";

  const contentTypes =
    `${XML_HEAD}\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    `<Override PartName="/ppt/presentation.xml" ContentType="${CT}.presentationml.presentation.main+xml"/>` +
    `<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="${CT}.presentationml.slideMaster+xml"/>` +
    `<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="${CT}.presentationml.slideLayout+xml"/>` +
    `<Override PartName="/ppt/slideLayouts/slideLayout2.xml" ContentType="${CT}.presentationml.slideLayout+xml"/>` +
    `<Override PartName="/ppt/theme/theme1.xml" ContentType="${CT}.theme+xml"/>` +
    `<Override PartName="/ppt/presProps.xml" ContentType="${CT}.presentationml.presProps+xml"/>` +
    `<Override PartName="/ppt/viewProps.xml" ContentType="${CT}.presentationml.viewProps+xml"/>` +
    `<Override PartName="/ppt/tableStyles.xml" ContentType="${CT}.presentationml.tableStyles+xml"/>` +
    input.slides
      .map(
        (_, index) =>
          `<Override PartName="/ppt/slides/slide${index + 1}.xml" ContentType="${CT}.presentationml.slide+xml"/>`,
      )
      .join("") +
    "</Types>";

  const rootRels =
    `${XML_HEAD}\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="${REL}/officeDocument" Target="ppt/presentation.xml"/>` +
    "</Relationships>";

  const entries = [
    { name: "[Content_Types].xml", data: Buffer.from(contentTypes, "utf8") },
    { name: "_rels/.rels", data: Buffer.from(rootRels, "utf8") },
    { name: "ppt/presentation.xml", data: Buffer.from(presentationXml, "utf8") },
    { name: "ppt/_rels/presentation.xml.rels", data: Buffer.from(presentationRels, "utf8") },
    { name: "ppt/slideMasters/slideMaster1.xml", data: Buffer.from(masterXml(size), "utf8") },
    { name: "ppt/slideMasters/_rels/slideMaster1.xml.rels", data: Buffer.from(masterRels, "utf8") },
    { name: "ppt/slideLayouts/slideLayout1.xml", data: Buffer.from(layoutXml("title", size), "utf8") },
    { name: "ppt/slideLayouts/slideLayout2.xml", data: Buffer.from(layoutXml("obj", size), "utf8") },
    { name: "ppt/slideLayouts/_rels/slideLayout1.xml.rels", data: Buffer.from(layoutRels, "utf8") },
    { name: "ppt/slideLayouts/_rels/slideLayout2.xml.rels", data: Buffer.from(layoutRels, "utf8") },
    { name: "ppt/theme/theme1.xml", data: Buffer.from(themeXml(), "utf8") },
    { name: "ppt/presProps.xml", data: Buffer.from(PRES_PROPS, "utf8") },
    { name: "ppt/viewProps.xml", data: Buffer.from(VIEW_PROPS, "utf8") },
    { name: "ppt/tableStyles.xml", data: Buffer.from(TABLE_STYLES, "utf8") },
  ];

  input.slides.forEach((slide, index) => {
    const layoutFile = (slide.layout ?? "bullets") === "title" ? "slideLayout1.xml" : "slideLayout2.xml";
    entries.push({
      name: `ppt/slides/slide${index + 1}.xml`,
      data: Buffer.from(buildSlideXml(slide, size, index + 1), "utf8"),
    });
    entries.push({
      name: `ppt/slides/_rels/slide${index + 1}.xml.rels`,
      data: Buffer.from(
        `${XML_HEAD}\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
          `<Relationship Id="rId1" Type="${REL}/slideLayout" Target="../slideLayouts/${layoutFile}"/>` +
          "</Relationships>",
        "utf8",
      ),
    });
  });

  return writeZip(entries);
}

function main() {
  const [, , inputPath, outputPath] = process.argv;
  if (!inputPath || !outputPath) {
    console.error("用法: node mkpptx.mjs <input.json> <output.pptx>");
    process.exit(2);
  }
  let input;
  try {
    input = JSON.parse(fs.readFileSync(inputPath, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new Error(`读取/解析输入 JSON 失败: ${err.message}`);
  }
  const buffer = buildPptx(input);
  fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
  fs.writeFileSync(outputPath, buffer);
  process.stdout.write(`已生成 ${outputPath}（${buffer.length} 字节，${input.slides.length} 页）\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(`mkpptx 失败: ${err.message}`);
    process.exit(1);
  }
}
