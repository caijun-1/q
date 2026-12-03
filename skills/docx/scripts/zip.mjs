// 本文件为技能自包含副本，修改需同步 skills/{docx,xlsx,pptx}/scripts/zip.mjs
// 为什么自己实现：.docx 本质是 ZIP 容器，但项目要求零外部依赖，
// 而 node:zlib 已提供 deflate/inflate 原语，差的只是 ZIP 这层封装。
// 只覆盖文档场景：deflate/store 读取、统一 deflate 写出、UTF-8 文件名、无 ZIP64。
import { deflateRawSync, inflateRawSync } from "node:zlib";

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const FLAG_UTF8 = 0x0800;
// ZIP 规范：0xFFFFFFFF / 0xFFFF 是 ZIP64 的占位值；本实现不处理 ZIP64。
const ZIP64_MARK32 = 0xffffffff;
const ZIP64_MARK16 = 0xffff;

/** CRC32 查表（多项式 0xEDB88320）。ZIP 的校验字段就是它，必须与 Info-ZIP 一致。 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** 计算 CRC32（返回无符号 32 位整数）。 */
export function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * 从 ZIP 中解出全部文件：Map<name, Buffer>。
 * 目录条目（名字以 / 结尾）直接跳过，读文档时用不到。
 */
export function readZip(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (buf.length < 22) throw new Error("不是有效的 ZIP 文件（长度不足 22 字节）");
  const eocd = findEocd(buf);
  const total = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset === ZIP64_MARK32 || total === ZIP64_MARK16) {
    throw new Error("不支持 ZIP64 格式的 ZIP（超出本实现范围）");
  }
  if (cdOffset + cdSize > buf.length || cdOffset > buf.length) {
    throw new Error("ZIP 结构损坏：中央目录偏移越界");
  }

  const files = new Map();
  let p = cdOffset;
  for (let i = 0; i < total; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CENTRAL_SIG) {
      throw new Error("ZIP 结构损坏：中央目录条目签名不匹配");
    }
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    if (compSize === ZIP64_MARK32 || uncompSize === ZIP64_MARK32 || localOffset === ZIP64_MARK32) {
      throw new Error("不支持 ZIP64 格式的 ZIP 条目");
    }
    // 外部工具可能不置 UTF-8 位（bit 11），但现代文档文件名基本都是 UTF-8/ASCII，按 UTF-8 兜底。
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue;

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== LOCAL_SIG) {
      throw new Error(`ZIP 结构损坏：条目 ${name} 的本地头无效`);
    }
    // 本地头的 name/extra 长度可能与中央目录不同（尤其带 data descriptor 时），只能用本地头算数据起点。
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) throw new Error(`ZIP 结构损坏：条目 ${name} 的数据越界`);

    const raw = buf.subarray(dataStart, dataEnd);
    if (method === 0) files.set(name, Buffer.from(raw));
    else if (method === 8) {
      try {
        files.set(name, inflateRawSync(raw));
      } catch (err) {
        throw new Error(`条目 ${name} 解压失败：${(err && err.message) || err}`);
      }
    } else {
      throw new Error(`不支持的压缩方法 ${method}（条目 ${name}）；本实现只支持 store(0) 与 deflate(8)`);
    }
  }
  return files;
}

/** 从尾部向前找 EOCD；注释最长 65535 字节，所以最多回看 22+65535。 */
function findEocd(buf) {
  const min = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) !== EOCD_SIG) continue;
    // 签名可能恰好出现在注释里；用注释长度做一次自洽校验，避免误判。
    const commentLen = buf.readUInt16LE(i + 20);
    if (i + 22 + commentLen <= buf.length) return i;
  }
  throw new Error("不是有效的 ZIP 文件（找不到 EOCD 结束标记）");
}

/**
 * 生成 ZIP：entries 为 Array<{name, data}>（顺序即写入顺序，调用方应先放 [Content_Types].xml）。
 * 统一 deflate；小文件压缩率低也无所谓，兼容性优先。
 */
export function writeZip(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error("writeZip: entries 必须是非空数组");
  }
  const { time, date } = dosDateTime(new Date());
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const entry of entries) {
    if (!entry || typeof entry.name !== "string" || entry.name.length === 0) {
      throw new Error("writeZip: 每个条目都必须有非空 name");
    }
    const nameBuf = Buffer.from(entry.name, "utf8");
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? "");
    if (data.length > ZIP64_MARK32) throw new Error(`writeZip: 条目 ${entry.name} 超过 4GB，本实现不支持`);
    const compressed = deflateRawSync(data);
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIG, 0);
    local.writeUInt16LE(20, 4); // 解压所需版本 2.0
    local.writeUInt16LE(FLAG_UTF8, 6); // 文件名 UTF-8，不写 data descriptor（大小/CRC 已知）
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL_SIG, 0);
    central.writeUInt16LE(20, 4); // version made by：MS-DOS/FAT，保证各平台 unzip 都能读
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(FLAG_UTF8, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += 30 + nameBuf.length + compressed.length;
  }

  const cdSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4); // 当前磁盘号
  eocd.writeUInt16LE(0, 6); // 中央目录所在磁盘号
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, ...centrals, eocd]);
}

/** DOS 时间戳精度只有 2 秒且从 1980 年起算，直接换算即可。 */
function dosDateTime(d) {
  const year = Math.max(1980, d.getFullYear());
  return {
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
  };
}
