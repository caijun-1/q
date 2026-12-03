// PDF 解析/生成核心：零依赖（只用 node:zlib）。
// 刻意把「解析」和「写回」分开：readpdf/pdfinfo 只读，splitpdf/mergepdf 用 PdfWriter 重建 xref。
// 能力边界见各技能 SKILL.md：不做加密、不做 OCR、不猜未带 ToUnicode 的 CJK 字形。
import { deflateRawSync, inflateRawSync, inflateSync } from "node:zlib";

export class PdfError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = "PdfError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new PdfError(code, message);
}

export function pdfName(value) {
  return { t: "name", v: value };
}

export function pdfRef(num, gen = 0) {
  return { t: "ref", num, gen };
}

export function pdfString(text) {
  return { t: "str", bytes: Buffer.from(text, "latin1") };
}

/* ---------------- 词法 / 对象解析 ---------------- */

const isWhite = (code) => code === 0 || code === 9 || code === 10 || code === 12 || code === 13 || code === 32;
const isDelimiter = (ch) => "()<>[]{}/%".includes(ch);
const isRegular = (ch) => !isWhite(ch.charCodeAt(0)) && !isDelimiter(ch);

class Lexer {
  constructor(text, pos = 0) {
    this.text = text;
    this.pos = pos;
  }

  skipSpace() {
    const text = this.text;
    while (this.pos < text.length) {
      const code = text.charCodeAt(this.pos);
      if (isWhite(code)) {
        this.pos += 1;
      } else if (text[this.pos] === "%") {
        while (this.pos < text.length && text[this.pos] !== "\n" && text[this.pos] !== "\r") this.pos += 1;
      } else {
        break;
      }
    }
  }

  peek() {
    return this.text[this.pos];
  }

  /** 关键字必须后接分隔符/空白，避免 "R" 命中 "Resources"。 */
  matchKeyword(word) {
    this.skipSpace();
    if (!this.text.startsWith(word, this.pos)) return false;
    const next = this.text[this.pos + word.length];
    if (next !== undefined && isRegular(next)) return false;
    this.pos += word.length;
    return true;
  }

  readWord() {
    this.skipSpace();
    const start = this.pos;
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      if (!isRegular(ch)) break;
      this.pos += 1;
    }
    return this.text.slice(start, this.pos);
  }

  readNumber() {
    this.skipSpace();
    const m = /^[+-]?(?:\d+\.\d*|\.\d+|\d+)/.exec(this.text.slice(this.pos, this.pos + 64));
    if (!m) fail("pdf_damaged", `位置 ${this.pos} 处应为数字`);
    this.pos += m[0].length;
    return Number(m[0]);
  }

  /** 数字后若是 "gen R" 则组装成间接引用。 */
  readNumberOrRef() {
    const start = this.pos;
    const value = this.readNumber();
    if (/^\d+$/.test(this.text.slice(start, this.pos))) {
      const save = this.pos;
      this.skipSpace();
      const m = /^(\d+)\s+R(?![A-Za-z0-9])/.exec(this.text.slice(this.pos, this.pos + 64));
      if (m) {
        this.pos += m[0].length;
        return { t: "ref", num: value, gen: Number(m[1]) };
      }
      this.pos = save;
    }
    return value;
  }

  readLiteralString() {
    const text = this.text;
    this.pos += 1; // (
    let depth = 1;
    const bytes = [];
    while (this.pos < text.length) {
      const ch = text[this.pos];
      this.pos += 1;
      if (ch === "\\") {
        const esc = text[this.pos];
        this.pos += 1;
        if (esc === "n") bytes.push(10);
        else if (esc === "r") bytes.push(13);
        else if (esc === "t") bytes.push(9);
        else if (esc === "b") bytes.push(8);
        else if (esc === "f") bytes.push(12);
        else if (esc === "(" || esc === ")" || esc === "\\") bytes.push(esc.charCodeAt(0));
        else if (esc === "\r") {
          if (text[this.pos] === "\n") this.pos += 1;
        } else if (esc === "\n") {
          // 续行
        } else if (/[0-7]/.test(esc)) {
          let octal = esc;
          while (octal.length < 3 && /[0-7]/.test(text[this.pos])) {
            octal += text[this.pos];
            this.pos += 1;
          }
          bytes.push(parseInt(octal, 8) & 0xff);
        } else if (esc !== undefined) {
          bytes.push(esc.charCodeAt(0) & 0xff);
        }
      } else if (ch === "(") {
        depth += 1;
        bytes.push(0x28);
      } else if (ch === ")") {
        depth -= 1;
        if (depth === 0) break;
        bytes.push(0x29);
      } else if (ch === "\r") {
        // 字符串里的裸 CR/CRLF 归一成 LF
        if (text[this.pos] === "\n") this.pos += 1;
        bytes.push(10);
      } else {
        bytes.push(ch.charCodeAt(0) & 0xff);
      }
    }
    return { t: "str", bytes: Buffer.from(bytes) };
  }

  readHexString() {
    this.pos += 1; // <
    let hex = "";
    while (this.pos < this.text.length && this.text[this.pos] !== ">") {
      const ch = this.text[this.pos];
      if (!isWhite(ch.charCodeAt(0))) hex += ch;
      this.pos += 1;
    }
    this.pos += 1; // >
    if (hex.length % 2) hex += "0";
    return { t: "str", bytes: Buffer.from(hex, "hex") };
  }

  parseValue(depth = 0) {
    if (depth > 64) fail("pdf_damaged", "对象嵌套过深");
    this.skipSpace();
    const text = this.text;
    if (this.pos >= text.length) fail("pdf_damaged", "对象意外结束");
    const ch = text[this.pos];

    if (ch === "/") {
      this.pos += 1;
      let name = "";
      while (this.pos < text.length) {
        const cur = text[this.pos];
        if (!isRegular(cur)) break;
        if (cur === "#" && /^[0-9a-fA-F]{2}$/.test(text.slice(this.pos + 1, this.pos + 3))) {
          name += String.fromCharCode(parseInt(text.slice(this.pos + 1, this.pos + 3), 16));
          this.pos += 3;
        } else {
          name += cur;
          this.pos += 1;
        }
      }
      return { t: "name", v: name };
    }
    if (ch === "(") return this.readLiteralString();
    if (ch === "<") {
      if (text[this.pos + 1] === "<") {
        this.pos += 2;
        const map = new Map();
        while (true) {
          this.skipSpace();
          if (text.startsWith(">>", this.pos)) {
            this.pos += 2;
            break;
          }
          if (this.pos >= text.length) fail("pdf_damaged", "字典未闭合");
          const key = this.parseValue(depth + 1);
          if (!key || key.t !== "name") fail("pdf_damaged", "字典键必须是名字");
          const value = this.parseValue(depth + 1);
          map.set(key.v, value);
        }
        return map;
      }
      return this.readHexString();
    }
    if (ch === "[") {
      this.pos += 1;
      const arr = [];
      while (true) {
        this.skipSpace();
        if (text[this.pos] === "]") {
          this.pos += 1;
          break;
        }
        if (this.pos >= text.length) fail("pdf_damaged", "数组未闭合");
        arr.push(this.parseValue(depth + 1));
      }
      return arr;
    }
    if (ch === "+" || ch === "-" || ch === "." || (ch >= "0" && ch <= "9")) return this.readNumberOrRef();
    if (ch === "]" || ch === ">" || ch === "}") {
      this.pos += 1;
      return { t: "kw", v: ch };
    }
    if (ch === "{") {
      this.pos += 1;
      return { t: "kw", v: "{" };
    }

    const word = this.readWord();
    if (!word) {
      this.pos += 1;
      return { t: "kw", v: ch };
    }
    if (word === "true") return true;
    if (word === "false") return false;
    if (word === "null") return null;
    return { t: "kw", v: word };
  }
}

const isDict = (value) => value instanceof Map;
const nameValue = (value) => (value && value.t === "name" ? value.v : undefined);

/* ---------------- 文档 ---------------- */

function ascii85(data) {
  const text = data.toString("latin1").replace(/\s+/g, "");
  if (!text.startsWith("<~")) return data;
  const body = text.slice(2).split("~>")[0];
  const out = [];
  let group = [];
  for (const ch of body) {
    if (ch === "z" && group.length === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    const code = ch.charCodeAt(0) - 33;
    if (code < 0 || code > 84) continue;
    group.push(code);
    if (group.length === 5) {
      let value = 0;
      for (const item of group) value = value * 85 + item;
      out.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
      group = [];
    }
  }
  if (group.length) {
    const need = 5 - group.length;
    while (group.length < 5) group.push(84);
    let value = 0;
    for (const item of group) value = value * 85 + item;
    const bytes = [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
    out.push(...bytes.slice(0, 4 - need));
  }
  return Buffer.from(out);
}

function asciiHex(data) {
  const text = data.toString("latin1").replace(/\s+/g, "").split(">")[0];
  return Buffer.from(text.length % 2 ? `${text}0` : text, "hex");
}

/** PNG 预测器（10-15）反解；TIFF（2）用于少数 xref。 */
function applyPredictor(data, parms, doc) {
  const getNum = (key, def) => {
    if (!parms || !(parms instanceof Map)) return def;
    const raw = parms.get(key);
    const value = raw && raw.t === "ref" ? doc.resolve(raw) : raw;
    return typeof value === "number" ? value : def;
  };
  const predictor = getNum("Predictor", 1);
  if (!predictor || predictor === 1) return data;
  const colors = getNum("Colors", 1);
  const bpc = getNum("BitsPerComponent", 8);
  const columns = getNum("Columns", 1);
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  const rowLen = Math.ceil((colors * bpc * columns) / 8);

  if (predictor === 2) {
    const rows = Math.floor(data.length / rowLen);
    const out = Buffer.from(data);
    for (let r = 0; r < rows; r++) {
      const start = r * rowLen;
      for (let i = bpp; i < rowLen; i++) {
        out[start + i] = (out[start + i] + out[start + i - bpp]) & 0xff;
      }
    }
    return out;
  }

  if (predictor < 10) return data;
  const rows = Math.floor(data.length / (rowLen + 1));
  const out = Buffer.alloc(rows * rowLen);
  let prev = Buffer.alloc(rowLen);
  for (let r = 0; r < rows; r++) {
    const filter = data[r * (rowLen + 1)];
    const row = data.subarray(r * (rowLen + 1) + 1, (r + 1) * (rowLen + 1));
    const current = Buffer.alloc(rowLen);
    for (let i = 0; i < rowLen; i++) {
      const raw = row[i];
      const left = i >= bpp ? current[i - bpp] : 0;
      const up = prev[i];
      const upLeft = i >= bpp ? prev[i - bpp] : 0;
      if (filter === 0) current[i] = raw;
      else if (filter === 1) current[i] = (raw + left) & 0xff;
      else if (filter === 2) current[i] = (raw + up) & 0xff;
      else if (filter === 3) current[i] = (raw + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        current[i] = (raw + pred) & 0xff;
      } else current[i] = raw;
    }
    current.copy(out, r * rowLen);
    prev = current;
  }
  return out;
}

export class PdfDocument {
  constructor(buffer, version, label) {
    this.buffer = buffer;
    this.text = buffer.toString("latin1");
    this.version = version;
    this.label = label;
    this.xref = new Map();
    this.objects = new Map();
    this.objStmCache = new Map();
    this.trailers = [];
    this.trailer = new Map();
    this.catalog = null;
    this.encrypted = false;
    this.fontCache = new WeakMap();
    this._pages = null;
  }

  load() {
    const startIndex = this.text.lastIndexOf("startxref");
    if (startIndex < 0) fail("pdf_missing_xref", `${this.label} 缺少 startxref（文件可能被截断）`);
    const lexer = new Lexer(this.text, startIndex + "startxref".length);
    const offset = lexer.readNumber();
    if (!Number.isFinite(offset) || offset <= 0 || offset >= this.text.length) {
      fail("pdf_missing_xref", `${this.label} 的 startxref 偏移无效（${offset}）`);
    }
    this.readXref(offset);
    if (!this.xref.size) fail("pdf_missing_xref", `${this.label} 的交叉引用表为空`);

    for (const trailer of this.trailers) {
      for (const [key, value] of trailer) if (!this.trailer.has(key)) this.trailer.set(key, value);
    }
    this.encrypted = this.trailer.has("Encrypt");

    const root = this.resolve(this.trailer.get("Root"));
    this.catalog = isDict(root) ? root : null;
    if (!this.encrypted && !this.catalog) fail("pdf_invalid", `${this.label} 找不到文档目录 /Root`);
    return this;
  }

  readXref(offset) {
    const visited = new Set();
    const queue = [offset];
    let guard = 0;
    while (queue.length && guard++ < 128) {
      const current = queue.shift();
      if (!Number.isFinite(current) || visited.has(current) || current < 0 || current >= this.text.length) continue;
      visited.add(current);
      const section = this.parseXrefSection(current);
      // 新版本先处理：先到先得，旧版本不覆盖。
      for (const [num, entry] of section.entries) if (!this.xref.has(num)) this.xref.set(num, entry);
      this.trailers.push(section.trailer);

      const hybrid = section.trailer.get("XRefStm");
      if (typeof hybrid === "number" && !visited.has(hybrid)) queue.push(hybrid);
      const prev = section.trailer.get("Prev");
      if (typeof prev === "number") queue.push(prev);
    }
  }

  parseXrefSection(offset) {
    const lexer = new Lexer(this.text, offset);
    lexer.skipSpace();
    if (lexer.matchKeyword("xref")) {
      const entries = new Map();
      while (true) {
        lexer.skipSpace();
        if (lexer.matchKeyword("trailer")) {
          const trailer = lexer.parseValue();
          return { entries, trailer: isDict(trailer) ? trailer : new Map() };
        }
        if (lexer.pos >= this.text.length) fail("pdf_damaged", "xref 表未找到 trailer");
        const start = lexer.readNumber();
        const count = lexer.readNumber();
        if (!Number.isInteger(start) || !Number.isInteger(count) || count < 0) {
          fail("pdf_damaged", "xref 子段头非法");
        }
        for (let i = 0; i < count; i++) {
          const entryOffset = lexer.readNumber();
          const gen = lexer.readNumber();
          const typeWord = lexer.parseValue();
          const type = typeWord && typeWord.t === "kw" ? typeWord.v : "";
          if (type === "f") continue;
          if (type !== "n") fail("pdf_damaged", `xref 条目类型非法（${type}）`);
          if (entryOffset > 0) entries.set(start + i, { type: 1, offset: entryOffset, gen });
        }
      }
    }

    const obj = this.parseIndirect(offset);
    const stream = obj.value;
    if (!stream || stream.t !== "stream") fail("pdf_damaged", "startxref 指向的对象不是 xref 流");
    const dict = stream.dict;
    const data = this.decodeStream(stream);
    const widths = this.resolve(dict.get("W"));
    if (!Array.isArray(widths) || widths.length < 3) fail("pdf_damaged", "xref 流缺少 /W");
    const w = widths.map((item) => this.resolve(item)).map((item) => (typeof item === "number" ? item : 0));
    const size = this.resolve(dict.get("Size"));
    const index = this.resolve(dict.get("Index"));
    const segments = Array.isArray(index) ? index.map((item) => this.resolve(item)) : [0, typeof size === "number" ? size : 0];
    const entries = new Map();
    const rowLen = w.reduce((sum, item) => sum + item, 0);
    if (rowLen <= 0) fail("pdf_damaged", "xref 流 /W 无效");

    let pos = 0;
    for (let seg = 0; seg + 1 < segments.length; seg += 2) {
      const start = segments[seg];
      const count = segments[seg + 1];
      for (let i = 0; i < count; i++) {
        if (pos + rowLen > data.length) break;
        const fields = [];
        for (const width of w) {
          let value = 0;
          for (let b = 0; b < width; b++) value = value * 256 + data[pos++];
          fields.push(value);
        }
        const type = w[0] === 0 ? 1 : fields[0];
        const num = start + i;
        if (type === 0) continue;
        if (type === 1) entries.set(num, { type: 1, offset: fields[1], gen: fields[2] });
        else if (type === 2) entries.set(num, { type: 2, objStm: fields[1], index: fields[2] });
      }
    }
    return { entries, trailer: dict };
  }

  parseIndirect(offset) {
    const lexer = new Lexer(this.text, offset);
    const num = lexer.readNumber();
    const gen = lexer.readNumber();
    const keyword = lexer.parseValue();
    if (!keyword || keyword.t !== "kw" || keyword.v !== "obj") fail("pdf_damaged", `偏移 ${offset} 处不是间接对象`);
    const value = lexer.parseValue();
    lexer.skipSpace();
    if (isDict(value) && lexer.matchKeyword("stream")) {
      let dataStart = lexer.pos;
      if (this.text[dataStart] === "\r") dataStart += 1;
      if (this.text[dataStart] === "\n") dataStart += 1;
      const lengthRaw = value.get("Length");
      let length;
      if (typeof lengthRaw === "number") length = lengthRaw;
      else if (lengthRaw && lengthRaw.t === "ref") {
        try {
          const target = this.getObject(lengthRaw.num);
          length = typeof target?.value === "number" ? target.value : undefined;
        } catch {
          length = undefined;
        }
      }
      let dataEnd;
      if (typeof length === "number" && length >= 0 && dataStart + length <= this.text.length) {
        dataEnd = dataStart + length;
      } else {
        const idx = this.text.indexOf("endstream", dataStart);
        dataEnd = idx >= 0 ? idx : this.text.length;
        while (dataEnd > dataStart && (this.text[dataEnd - 1] === "\n" || this.text[dataEnd - 1] === "\r")) dataEnd -= 1;
      }
      return {
        num,
        gen,
        value: { t: "stream", dict: value, raw: Buffer.from(this.text.slice(dataStart, dataEnd), "latin1") },
      };
    }
    return { num, gen, value };
  }

  getObject(num) {
    if (this.objects.has(num)) return this.objects.get(num);
    const entry = this.xref.get(num);
    if (!entry) {
      this.objects.set(num, null);
      return null;
    }
    let obj = null;
    if (entry.type === 1) {
      try {
        obj = this.parseIndirect(entry.offset);
      } catch {
        obj = null;
      }
      if (obj && obj.num !== num) {
        // 少数文件的 xref 偏移略偏；按「对象头在附近」再找一次，找不到就认 null。
        const probe = this.text.lastIndexOf(`${num} 0 obj`, entry.offset + 200);
        if (probe >= 0 && Math.abs(probe - entry.offset) < 2000) {
          try {
            obj = this.parseIndirect(probe);
          } catch {
            obj = null;
          }
        }
      }
    } else if (entry.type === 2) {
      const table = this.loadObjectStream(entry.objStm);
      const relative = table.offsets.get(num);
      if (relative !== undefined) {
        const lexer = new Lexer(table.text, table.first + relative);
        try {
          obj = { num, gen: 0, value: lexer.parseValue() };
        } catch {
          obj = null;
        }
      }
    }
    this.objects.set(num, obj);
    return obj;
  }

  loadObjectStream(stmNum) {
    if (this.objStmCache.has(stmNum)) return this.objStmCache.get(stmNum);
    const holder = this.getObject(stmNum);
    if (!holder || holder.value?.t !== "stream") fail("pdf_damaged", `对象流 ${stmNum} 不存在`);
    const stream = holder.value;
    const data = this.decodeStream(stream);
    const text = data.toString("latin1");
    const count = this.resolve(stream.dict.get("N"));
    const first = this.resolve(stream.dict.get("First"));
    if (typeof count !== "number" || typeof first !== "number") fail("pdf_damaged", `对象流 ${stmNum} 缺少 /N 或 /First`);
    const lexer = new Lexer(text, 0);
    const offsets = new Map();
    for (let i = 0; i < count; i++) {
      const num = lexer.readNumber();
      const off = lexer.readNumber();
      offsets.set(num, off);
    }
    const table = { text, first, offsets };
    this.objStmCache.set(stmNum, table);
    return table;
  }

  resolve(value, depth = 0) {
    if (value && value.t === "ref") {
      if (depth > 32) return null;
      const obj = this.getObject(value.num);
      return obj ? this.resolve(obj.value, depth + 1) : null;
    }
    return value;
  }

  decodeStream(stream) {
    let data = stream.raw;
    const filterRaw = this.resolve(stream.dict.get("Filter"));
    const parmsRaw = this.resolve(stream.dict.get("DecodeParms") ?? stream.dict.get("DP"));
    const filters = Array.isArray(filterRaw) ? filterRaw : filterRaw ? [filterRaw] : [];
    const parmsList = Array.isArray(parmsRaw) ? parmsRaw : [parmsRaw];

    filters.forEach((filter, index) => {
      const resolvedFilter = this.resolve(filter);
      const name = nameValue(resolvedFilter);
      const parms = this.resolve(parmsList[index]);
      if (name === "FlateDecode" || name === "Fl") {
        try {
          data = inflateSync(data);
        } catch {
          data = inflateRawSync(data);
        }
        data = applyPredictor(data, parms, this);
      } else if (name === "ASCIIHexDecode" || name === "AHx") {
        data = asciiHex(data);
      } else if (name === "ASCII85Decode" || name === "A85") {
        data = ascii85(data);
      } else {
        fail("unsupported_filter", `${name || "未知"}（本实现只支持 FlateDecode / ASCIIHexDecode / ASCII85Decode）`);
      }
    });
    return data;
  }

  pages() {
    if (this._pages) return this._pages;
    if (!this.catalog) fail("pdf_invalid", `${this.label} 缺少文档目录`);
    const out = [];
    const seen = new Set();
    const walk = (node, inheritedResources, inheritedMediaBox) => {
      const dict = this.resolve(node);
      if (!isDict(dict) || seen.has(dict)) return;
      seen.add(dict);
      const resources = dict.has("Resources") ? dict.get("Resources") : inheritedResources;
      const mediaBox = dict.has("MediaBox") ? dict.get("MediaBox") : inheritedMediaBox;
      const type = nameValue(this.resolve(dict.get("Type")));
      const kids = this.resolve(dict.get("Kids"));
      if (type === "Pages" && Array.isArray(kids)) {
        for (const kid of kids) walk(kid, resources, mediaBox);
        return;
      }
      if (type && type !== "Page") return;
      out.push({
        index: out.length + 1,
        ref: node && node.t === "ref" ? node : null,
        dict,
        resources,
        mediaBox,
      });
    };
    walk(this.catalog.get("Pages"), undefined, undefined);
    if (!out.length) fail("pdf_invalid", `${this.label} 的页面树为空`);
    this._pages = out;
    return out;
  }

  pageSize(page) {
    const box = this.resolve(page.mediaBox);
    if (!Array.isArray(box) || box.length < 4) return { width: 612, height: 792 };
    const [x0, y0, x1, y1] = box.map((item) => this.resolve(item)).map((item) => (typeof item === "number" ? item : 0));
    return { width: Math.abs(x1 - x0) || 612, height: Math.abs(y1 - y0) || 792 };
  }

  info() {
    const raw = this.resolve(this.trailer.get("Info"));
    if (!isDict(raw)) return {};
    const meta = {};
    for (const key of ["Title", "Author", "Subject", "Keywords", "Creator", "Producer", "CreationDate", "ModDate"]) {
      const value = this.resolve(raw.get(key));
      if (value) meta[key] = decodeTextString(value);
    }
    return meta;
  }

  hasForm() {
    return !!this.catalog && this.catalog.has("AcroForm");
  }

  hasAttachments() {
    if (!this.catalog) return false;
    if (this.catalog.has("AF")) return true;
    const names = this.resolve(this.catalog.get("Names"));
    return isDict(names) && names.has("EmbeddedFiles");
  }

  hasOutline() {
    if (!this.catalog) return false;
    const outlines = this.resolve(this.catalog.get("Outlines"));
    return isDict(outlines) && (outlines.has("First") || (this.resolve(outlines.get("Count")) ?? 0) > 0);
  }

  /** 书签树；没有 /Outlines 时返回空数组，由 CLI 决定怎么提示。 */
  outline() {
    if (!this.catalog) return [];
    const root = this.resolve(this.catalog.get("Outlines"));
    if (!isDict(root)) return [];
    // seen 必须跨递归共享：PDF 书签允许 /Next 与 /First 交叉引用（甚至成环），
    // 只在单层内去重会让子层重新访问父节点，形成无限递归直到爆栈。
    const seen = new Set();
    const walk = (firstRef, depth) => {
      // 每层各自持有自己的数组，否则父子共享同一个数组会构造出自引用结构。
      const items = [];
      if (depth > 32) return items; // 深度上限：异常文档的兜底，正常书签不超过十几层
      let current = this.resolve(firstRef);
      let guard = 0;
      while (isDict(current) && guard++ < 5000 && !seen.has(current)) {
        seen.add(current);
        const titleRaw = this.resolve(current.get("Title"));
        const title = titleRaw ? decodeTextString(titleRaw) : "";
        const children = this.resolve(current.get("First"));
        const item = { title, children: [] };
        if (children) item.children = walk(children, depth + 1);
        items.push(item);
        current = this.resolve(current.get("Next"));
      }
      return items;
    };
    return walk(root.get("First"), 0);
  }
}

/* ---------------- 文本解码 ---------------- */

export function openPdf(buffer, label = "<buffer>") {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);
  // 头可能被前导垃圾字节影响，但规范要求 %PDF- 出现在前 1KB 内。
  const head = buffer.subarray(0, 1024).toString("latin1");
  const match = /%PDF-(\d+\.\d+)/.exec(head);
  if (!match) fail("pdf_invalid", `${label} 不是 PDF（缺少 %PDF- 文件头）`);
  return new PdfDocument(buffer, match[1], label).load();
}

function decodeTextString(value) {
  if (!value || value.t !== "str") return "";
  const bytes = value.bytes;
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return utf16be(bytes.subarray(2));
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return bytes.subarray(3).toString("utf8");
  }
  return bytes.toString("latin1");
}

function utf16be(bytes) {
  let out = "";
  for (let i = 0; i + 1 < bytes.length; i += 2) out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
  if (bytes.length % 2) out += String.fromCharCode(bytes[bytes.length - 1]);
  return out;
}

const WIN_ANSI_HIGH = {
  0x80: "€", 0x82: "‚", 0x83: "ƒ", 0x84: "„", 0x85: "…", 0x86: "†", 0x87: "‡", 0x88: "ˆ",
  0x89: "‰", 0x8a: "Š", 0x8b: "‹", 0x8c: "Œ", 0x8e: "Ž", 0x91: "‘", 0x92: "’", 0x93: "“",
  0x94: "”", 0x95: "•", 0x96: "–", 0x97: "—", 0x98: "˜", 0x99: "™", 0x9a: "š", 0x9b: "›",
  0x9c: "œ", 0x9e: "ž", 0x9f: "Ÿ",
};

// MacRoman 0x80-0xFF（标准表；长度在这里校验，表错了宁可不映射也不输出错字）。
const MAC_ROMAN_HIGH =
  "ÄÅÇÉÑÖÜáàâäãåçéèêëíìîïñóòôöõúùûü†°¢£§•¶ß®©™´¨≠ÆØ∞±≤≥¥µ∂∑∏π∫ªºΩæø¿¡¬√ƒ≈∆«»… ÀÃÕŒœ–—“”‘’÷◊ÿŸ⁄€‹›ﬁﬂ‡·‚„‰ÂÊÁËÈÍÎÏÌÓÔÒÚÛÙıˆ˜¯˘˙˚¸˝˛ˇ";

function simpleEncodingMap(baseName) {
  const table = new Map();
  for (let code = 0x20; code <= 0x7e; code++) table.set(code, String.fromCharCode(code));
  if (baseName === "WinAnsiEncoding") {
    for (let code = 0xa0; code <= 0xff; code++) table.set(code, String.fromCharCode(code));
    for (const [code, ch] of Object.entries(WIN_ANSI_HIGH)) table.set(Number(code), ch);
  } else if (baseName === "MacRomanEncoding") {
    if (MAC_ROMAN_HIGH.length === 128) {
      for (let i = 0; i < 128; i++) table.set(0x80 + i, MAC_ROMAN_HIGH[i]);
    }
  } else {
    // StandardEncoding：可打印 ASCII 之外只补几个常见引号
    table.set(0x27, "’");
    table.set(0x60, "‘");
  }
  return table;
}

const GLYPH_NAMES = {
  space: " ", exclam: "!", quotedbl: '"', numbersign: "#", dollar: "$", percent: "%", ampersand: "&",
  quotesingle: "'", parenleft: "(", parenright: ")", asterisk: "*", plus: "+", comma: ",", hyphen: "-",
  period: ".", slash: "/", zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6",
  seven: "7", eight: "8", nine: "9", colon: ":", semicolon: ";", less: "<", equal: "=", greater: ">",
  question: "?", at: "@", bracketleft: "[", backslash: "\\", bracketright: "]", asciicircum: "^",
  underscore: "_", grave: "`", braceleft: "{", bar: "|", braceright: "}", asciitilde: "~",
  quoteleft: "‘", quoteright: "’", quotedblleft: "“", quotedblright: "”", quotesinglbase: "‚",
  quotedblbase: "„", endash: "–", emdash: "—", bullet: "•", ellipsis: "…", nbspace: " ",
  periodcentered: "·", fi: "ﬁ", fl: "ﬂ", multiply: "×", divide: "÷", degree: "°", copyright: "©",
  registered: "®", trademark: "™", section: "§", paragraph: "¶", dagger: "†", daggerdbl: "‡",
  Euro: "€", sterling: "£", yen: "¥", cent: "¢", Aacute: "Á", aacute: "á", eacute: "é", iacute: "í",
  oacute: "ó", uacute: "ú", Adieresis: "Ä", Odieresis: "Ö", Udieresis: "Ü", adieresis: "ä",
  odieresis: "ö", udieresis: "ü", germandbls: "ß", ccedilla: "ç", Ccedilla: "Ç", ntilde: "ñ",
  Ntilde: "Ñ",
};

for (let code = 65; code <= 90; code++) GLYPH_NAMES[String.fromCharCode(code)] = String.fromCharCode(code);
for (let code = 97; code <= 122; code++) GLYPH_NAMES[String.fromCharCode(code)] = String.fromCharCode(code);

function glyphToUnicode(name) {
  if (!name) return null;
  if (name.length === 1) return name;
  if (GLYPH_NAMES[name]) return GLYPH_NAMES[name];
  const uni = /^uni([0-9A-Fa-f]{4,6})$/.exec(name);
  if (uni) {
    const code = parseInt(uni[1], 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : null;
  }
  const u = /^u([0-9A-Fa-f]{4,6})$/.exec(name);
  if (u) {
    const code = parseInt(u[1], 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : null;
  }
  return null;
}

/* ---------------- CMap / 字体 ---------------- */

function hexToUtf16(hex) {
  const clean = hex.replace(/\s+/g, "");
  if (!clean) return null;
  const bytes = Buffer.from(clean.length % 2 ? `${clean}0` : clean, "hex");
  return utf16be(bytes);
}

function hexValueToUtf16(value, byteLength) {
  const hex = Math.max(0, value).toString(16).padStart(byteLength * 2, "0");
  return hexToUtf16(hex.slice(-byteLength * 2));
}

export function parseToUnicode(text) {
  const map = new Map();
  const sections = /beginbfchar([\s\S]*?)endbfchar/g;
  let section;
  while ((section = sections.exec(text))) {
    const pair = /<([0-9a-fA-F\s]+)>\s*<([0-9a-fA-F\s]+)>/g;
    let match;
    while ((match = pair.exec(section[1]))) {
      const code = parseInt(match[1].replace(/\s+/g, ""), 16);
      const dst = hexToUtf16(match[2]);
      if (Number.isFinite(code) && dst !== null) map.set(code, dst);
    }
  }

  const ranges = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((section = ranges.exec(text))) {
    const entry = /<([0-9a-fA-F\s]+)>\s*<([0-9a-fA-F\s]+)>\s*(?:<([0-9a-fA-F\s]+)>|\[([^\]]*)\])/g;
    let match;
    while ((match = entry.exec(section[1]))) {
      const low = parseInt(match[1].replace(/\s+/g, ""), 16);
      const high = parseInt(match[2].replace(/\s+/g, ""), 16);
      if (!Number.isFinite(low) || !Number.isFinite(high) || high < low) continue;
      if (match[3] !== undefined) {
        const startHex = match[3].replace(/\s+/g, "");
        const start = parseInt(startHex, 16);
        const byteLength = Math.max(1, startHex.length / 2);
        for (let code = low; code <= high && code - low < 65536; code++) {
          map.set(code, hexValueToUtf16(start + (code - low), byteLength));
        }
      } else {
        const items = [...match[4].matchAll(/<([0-9a-fA-F\s]+)>/g)];
        items.forEach((item, index) => {
          const dst = hexToUtf16(item[1]);
          if (dst !== null) map.set(low + index, dst);
        });
      }
    }
  }
  return map;
}

function loadFont(doc, fontRef) {
  const dict = doc.resolve(fontRef);
  if (!isDict(dict)) return null;
  if (doc.fontCache.has(dict)) return doc.fontCache.get(dict);

  const subtype = nameValue(doc.resolve(dict.get("Subtype")));
  const toUnicodeStream = doc.resolve(dict.get("ToUnicode"));
  let cmap = null;
  if (toUnicodeStream && toUnicodeStream.t === "stream") {
    try {
      cmap = parseToUnicode(doc.decodeStream(toUnicodeStream).toString("latin1"));
    } catch {
      cmap = null;
    }
  }

  let font;
  if (subtype === "Type0") {
    font = { kind: "type0", cmap };
  } else {
    const encoding = doc.resolve(dict.get("Encoding"));
    let base = "StandardEncoding";
    let differences = null;
    if (encoding && encoding.t === "name") {
      base = encoding.v;
    } else if (isDict(encoding)) {
      const baseName = doc.resolve(encoding.get("BaseEncoding"));
      if (baseName && baseName.t === "name") base = baseName.v;
      const diff = doc.resolve(encoding.get("Differences"));
      if (Array.isArray(diff)) {
        differences = new Map();
        let code = 0;
        for (const item of diff) {
          const value = doc.resolve(item);
          if (typeof value === "number") code = value;
          else if (value && value.t === "name") {
            differences.set(code, value.v);
            code += 1;
          }
        }
      }
    }
    font = { kind: "simple", cmap, base, differences, table: simpleEncodingMap(base) };
  }
  doc.fontCache.set(dict, font);
  return font;
}

function decodeShow(font, bytes, counters) {
  let out = "";
  if (!font) {
    return bytes.toString("latin1");
  }
  if (font.kind === "type0") {
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      const code = (bytes[i] << 8) | bytes[i + 1];
      const mapped = font.cmap ? font.cmap.get(code) : undefined;
      if (mapped !== undefined) out += mapped;
      else {
        out += `<CID:${code}>`;
        counters.unmappedGlyphs += 1;
      }
    }
    if (bytes.length % 2) {
      out += `<CID:${bytes[bytes.length - 1]}>`;
      counters.unmappedGlyphs += 1;
    }
    return out;
  }

  for (const byte of bytes) {
    const mapped = font.cmap ? font.cmap.get(byte) : undefined;
    if (mapped !== undefined) {
      out += mapped;
      continue;
    }
    const glyph = font.differences ? font.differences.get(byte) : undefined;
    if (glyph) {
      const ch = glyphToUnicode(glyph);
      if (ch !== null) out += ch;
      else {
        out += `<0x${byte.toString(16).padStart(2, "0")}>`;
        counters.unmappedGlyphs += 1;
      }
      continue;
    }
    const fallback = font.table ? font.table.get(byte) : undefined;
    if (fallback !== undefined) out += fallback;
    else {
      out += `<0x${byte.toString(16).padStart(2, "0")}>`;
      counters.unmappedGlyphs += 1;
    }
  }
  return out;
}

/* ---------------- 内容流 ---------------- */

function nextLine(state) {
  state.pendingBreak = state.pendingBreak === "\n" ? "\n" : "\n";
}

function pendingSpace(state) {
  if (state.pendingBreak !== "\n") state.pendingBreak = " ";
}

/** 粗估文本推进宽度，用来判断两个 Tm 定位的 run 之间是否真的有词间空隙。 */
function estimateAdvance(text, fontSize) {
  const size = fontSize > 0 ? fontSize : 12;
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code === 32) width += size * 0.25;
    else if (code >= 0x2e80 && code <= 0x9fff) width += size;
    else if (code >= 0x3000 && code <= 0x303f) width += size;
    else if (code >= 0xf900 && code <= 0xfaff) width += size;
    else if (code >= 0xff00 && code <= 0xffef) width += size;
    else width += size * 0.5;
  }
  return width;
}

const isCjk = (ch) => {
  if (!ch) return false;
  const code = ch.codePointAt(0);
  return (code >= 0x2e80 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xff00 && code <= 0xffef);
};

function emitPending(state, out, nextText) {
  if (!state.pendingBreak || !out.length) {
    state.pendingBreak = "";
    return;
  }
  const last = out[out.length - 1];
  if (state.pendingBreak === "\n") {
    if (!last.endsWith("\n")) out.push("\n");
  } else if (!/[\s\u00a0]$/.test(last)) {
    // 中文排版没有词间空格：两侧都是 CJK 时不要凭坐标空隙硬插空格。
    const lastChar = last[last.length - 1];
    const nextChar = nextText ? nextText[0] : "";
    if (!(isCjk(lastChar) && isCjk(nextChar))) out.push(" ");
  }
  state.pendingBreak = "";
}

function runContent(doc, data, resources, out, counters, state, depth, visitedForms) {
  const text = data.toString("latin1");
  const lexer = new Lexer(text, 0);
  const operands = [];

  const show = (bytes) => {
    if (!bytes || !bytes.length) return;
    const decoded = decodeShow(state.font, bytes, counters);
    emitPending(state, out, decoded);
    out.push(decoded);
    if (state.expectedX !== null) state.expectedX += estimateAdvance(decoded, state.fontSize);
  };

  const fontFromResources = (name) => {
    const resourcesDict = resources ? doc.resolve(resources) : null;
    if (!isDict(resourcesDict)) return null;
    const fontDict = doc.resolve(resourcesDict.get("Font"));
    if (!isDict(fontDict)) return null;
    const ref = fontDict.get(name);
    return ref ? loadFont(doc, ref) : null;
  };

  while (true) {
    lexer.skipSpace();
    if (lexer.pos >= text.length) break;
    let value;
    try {
      value = lexer.parseValue();
    } catch {
      break; // 内容流局部损坏时保留已抽取文本，不让整页失败
    }
    if (!value || value.t !== "kw") {
      if (operands.length < 64) operands.push(value);
      continue;
    }

    const op = value.v;
    switch (op) {
      case "BT":
        state.pendingBreak = "";
        state.lastY = null;
        state.expectedX = null;
        break;
      case "ET":
        break;
      case "Tf": {
        const name = nameValue(operands[operands.length - 2]);
        const size = operands[operands.length - 1];
        state.font = name !== undefined ? fontFromResources(name) : null;
        if (typeof size === "number") state.fontSize = size;
        break;
      }
      case "Td":
      case "TD": {
        const tx = operands[operands.length - 2];
        const ty = operands[operands.length - 1];
        if (op === "TD" && typeof ty === "number") state.leading = -ty;
        if (typeof ty === "number" && Math.abs(ty) > 0.01) nextLine(state);
        else if (typeof tx === "number" && tx > state.fontSize * 0.5) pendingSpace(state);
        if (typeof tx === "number" && state.expectedX !== null) state.expectedX += tx;
        break;
      }
      case "Tm": {
        if (operands.length >= 6) {
          const x = operands[operands.length - 2];
          const y = operands[operands.length - 1];
          if (typeof y === "number") {
            if (state.lastY !== null && Math.abs(y - state.lastY) > 0.5) nextLine(state);
            else if (
              state.expectedX !== null &&
              typeof x === "number" &&
              x - state.expectedX > state.fontSize * 0.5
            ) {
              pendingSpace(state);
            }
            state.lastY = y;
          }
          if (typeof x === "number") state.expectedX = x;
        }
        break;
      }
      case "T*":
        nextLine(state);
        break;
      case "TL": {
        const leading = operands[operands.length - 1];
        if (typeof leading === "number") state.leading = leading;
        break;
      }
      case "Tj": {
        const bytes = operands[operands.length - 1];
        if (bytes && bytes.t === "str") show(bytes.bytes);
        break;
      }
      case "'": {
        nextLine(state);
        const bytes = operands[operands.length - 1];
        if (bytes && bytes.t === "str") show(bytes.bytes);
        break;
      }
      case '"': {
        nextLine(state);
        const bytes = operands[operands.length - 1];
        if (bytes && bytes.t === "str") show(bytes.bytes);
        break;
      }
      case "TJ": {
        const arr = operands[operands.length - 1];
        if (Array.isArray(arr)) {
          for (const item of arr) {
            if (item && item.t === "str") show(item.bytes);
            else if (typeof item === "number" && item <= -100) pendingSpace(state);
          }
        }
        break;
      }
      case "Do": {
        const name = nameValue(operands[operands.length - 1]);
        if (name === undefined || depth >= 4 || !resources) break;
        const resourcesDict = doc.resolve(resources);
        if (!isDict(resourcesDict)) break;
        const xobjects = doc.resolve(resourcesDict.get("XObject"));
        if (!isDict(xobjects)) break;
        const ref = xobjects.get(name);
        const form = doc.resolve(ref);
        if (!form || form.t !== "stream") break;
        if (nameValue(doc.resolve(form.dict.get("Subtype"))) !== "Form") break;
        const key = ref && ref.t === "ref" ? ref.num : form;
        if (visitedForms.has(key)) break;
        visitedForms.add(key);
        try {
          const formData = doc.decodeStream(form);
          const formResources = form.dict.has("Resources") ? form.dict.get("Resources") : resources;
          runContent(doc, formData, formResources, out, counters, { ...state }, depth + 1, visitedForms);
        } catch (error) {
          if (error instanceof PdfError) throw error;
        }
        break;
      }
      case "BI": {
        // 内联图片的二进制数据必须整体跳过，否则后续操作符解析会错位。
        const rest = text.slice(lexer.pos);
        const id = /\bID[\x00\t\n\f\r ]/.exec(rest);
        if (!id) {
          lexer.pos = text.length;
          break;
        }
        let dataStart = lexer.pos + id.index + id[0].length;
        // ID 后恰好一个空白字节属于分隔符
        if (text[dataStart - 1] === "\r" && text[dataStart] === "\n") dataStart += 1;
        const end = /\sEI(?=[\s]|$)/.exec(text.slice(dataStart));
        lexer.pos = end ? dataStart + end.index + end[0].length : text.length;
        break;
      }
      default:
        break;
    }
    operands.length = 0;
  }
}

/** 页面文本：按内容流顺序抽取，保留换行；未映射字形计入 unmappedGlyphs。 */
export function extractPageText(doc, page) {
  const contentsRaw = doc.resolve(page.dict.get("Contents"));
  const items = Array.isArray(contentsRaw) ? contentsRaw : contentsRaw ? [contentsRaw] : [];
  const chunks = [];
  for (const item of items) {
    const stream = doc.resolve(item);
    if (stream && stream.t === "stream") chunks.push(doc.decodeStream(stream));
  }
  const data = Buffer.concat(chunks.length ? chunks : [Buffer.alloc(0)]);
  const out = [];
  const counters = { unmappedGlyphs: 0 };
  const state = {
    font: null,
    fontSize: 0,
    leading: 0,
    pendingBreak: "",
    lastY: null,
    expectedX: null,
  };
  if (data.length) runContent(doc, data, page.resources, out, counters, state, 0, new Set());
  const text = out.join("").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return { text, unmappedGlyphs: counters.unmappedGlyphs };
}

/* ---------------- 写出（split/merge/mkpdf 共用） ---------------- */

function encodeName(name) {
  let out = "/";
  for (const ch of name) {
    const code = ch.charCodeAt(0);
    if (code >= 0x21 && code <= 0x7e && !"()<>[]{}/%#".includes(ch)) out += ch;
    else out += `#${code.toString(16).padStart(2, "0").toUpperCase()}`;
  }
  return out;
}

export function serializeValue(value) {
  if (value === null || value === undefined) return "null";
  if (value === true) return "true";
  if (value === false) return "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "0";
  if (typeof value === "string") return `(${value.replace(/[\\()]/g, "\\$&")})`;
  if (Array.isArray(value)) return `[${value.map((item) => serializeValue(item)).join(" ")}]`;
  if (value instanceof Map) {
    const parts = [];
    for (const [key, item] of value) {
      if (item === undefined) continue;
      parts.push(`${encodeName(key)} ${serializeValue(item)}`);
    }
    return `<< ${parts.join(" ")} >>`;
  }
  if (value.t === "name") return encodeName(value.v);
  if (value.t === "ref") return `${value.num} ${value.gen ?? 0} R`;
  if (value.t === "str") return `<${value.bytes.toString("hex")}>`;
  if (value.t === "stream") {
    const dict = new Map(value.dict);
    dict.set("Length", value.raw.length);
    return `${serializeValue(dict)}\nstream\n${value.raw.toString("latin1")}\nendstream`;
  }
  return "null";
}

export class PdfWriter {
  constructor() {
    this.objects = new Map();
    this.next = 1;
  }

  alloc() {
    return this.next++;
  }

  set(num, value) {
    this.objects.set(num, value);
  }

  build(rootNum, infoNum) {
    const chunks = [];
    let length = 0;
    const push = (buffer) => {
      chunks.push(buffer);
      length += buffer.length;
    };
    push(Buffer.from("%PDF-1.7\n%\xE2\xE3\xCF\xD3\n", "latin1"));

    const nums = [...this.objects.keys()].sort((a, b) => a - b);
    const offsets = new Map();
    for (const num of nums) {
      const value = this.objects.get(num);
      offsets.set(num, length);
      const body =
        value && value.t === "stream"
          ? serializeValue(value)
          : serializeValue(value);
      push(Buffer.from(`${num} 0 obj\n`, "latin1"));
      push(Buffer.from(body, "latin1"));
      push(Buffer.from("\nendobj\n", "latin1"));
    }

    const maxNum = Math.max(rootNum, ...nums, 0);
    const xrefStart = length;
    push(Buffer.from(`xref\n0 ${maxNum + 1}\n`, "latin1"));
    push(Buffer.from("0000000000 65535 f \n", "latin1"));
    for (let num = 1; num <= maxNum; num++) {
      const offset = offsets.get(num);
      push(Buffer.from(offset === undefined ? "0000000000 65535 f \n" : `${String(offset).padStart(10, "0")} 00000 n \n`, "latin1"));
    }
    push(
      Buffer.from(
        `trailer\n<< /Size ${maxNum + 1} /Root ${rootNum} 0 R${infoNum ? ` /Info ${infoNum} 0 R` : ""} >>\nstartxref\n${xrefStart}\n%%EOF\n`,
        "latin1",
      ),
    );
    return Buffer.concat(chunks);
  }
}

/** 把源文档里的引用对象按需复制进 writer，并重写引用编号。 */
export function createImporter(doc, writer) {
  const map = new Map();

  const copyRef = (ref) => {
    if (map.has(ref.num)) return pdfRef(map.get(ref.num));
    const source = doc.getObject(ref.num);
    if (!source) return undefined;
    const num = writer.alloc();
    map.set(ref.num, num);
    const copied = copyValue(source.value);
    writer.set(num, copied);
    return pdfRef(num);
  };

  const copyValue = (value) => {
    if (Array.isArray(value)) {
      return value.map((item) => copyValue(item)).filter((item) => item !== undefined);
    }
    if (value instanceof Map) {
      const out = new Map();
      for (const [key, item] of value) {
        if (key === "Parent" && value.get("Type") && nameValue(doc.resolve(value.get("Type"))) === "Page") continue;
        const copied = copyValue(item);
        if (copied !== undefined) out.set(key, copied);
      }
      return out;
    }
    if (value && value.t === "ref") return copyRef(value);
    if (value && value.t === "stream") {
      return { t: "stream", dict: copyValue(value.dict), raw: Buffer.from(value.raw) };
    }
    return value;
  };

  /** 页面单独处理：丢掉 /Parent（稍后指向新 Pages）与 /Annots（避免悬空引用）。 */
  const copyPage = (page, parentRef) => {
    const sourceNum = page.ref ? page.ref.num : null;
    const num = writer.alloc();
    if (sourceNum !== null) map.set(sourceNum, num);
    const clone = new Map();
    for (const [key, value] of page.dict) {
      if (key === "Parent" || key === "Annots") continue;
      const copied = copyValue(value);
      if (copied !== undefined) clone.set(key, copied);
    }
    // MediaBox/Resources 常定义在父 Pages 节点上；抽页后必须落到页面自身，否则新文档丢尺寸/字体。
    if (!clone.has("Resources") && page.resources !== undefined) {
      const copied = copyValue(page.resources);
      if (copied !== undefined) clone.set("Resources", copied);
    }
    if (!clone.has("MediaBox") && page.mediaBox !== undefined) {
      const copied = copyValue(page.mediaBox);
      if (copied !== undefined) clone.set("MediaBox", copied);
    }
    clone.set("Parent", parentRef);
    writer.set(num, clone);
    return pdfRef(num);
  };

  return { copyPage, copyValue, copyRef };
}
