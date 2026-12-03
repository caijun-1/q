// 最小 RFC 6455 帧编解码：仅覆盖本内核需要的文本帧、控制帧与握手计算。
// 服务端发送未掩码帧；客户端帧必须掩码，解码时按 4 字节 key 还原。
import { createHash } from "node:crypto";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export const WS_OPCODE = {
  CONT: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
} as const;

export interface WsFrame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
}

/** 由客户端 Sec-WebSocket-Key 计算 Sec-WebSocket-Accept。 */
export function websocketAccept(key: string): string {
  return createHash("sha1").update(key + WS_GUID).digest("base64");
}

/** 构造服务端帧（不掩码）。payload 为 string 时按 UTF-8 编码。 */
export function encodeFrame(
  opcode: number,
  payload: Buffer | string = Buffer.alloc(0),
  fin = true,
): Buffer {
  const data = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const len = data.length;
  const first = (fin ? 0x80 : 0) | (opcode & 0x0f);
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([first, len]);
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = first;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = first;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

/** 帧长度超过上限（或长度字段非法）时抛出，由调用方关闭连接。 */
export class FrameParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FrameParseError";
  }
}

/** 增量解码器：push 收到的数据块，返回当前可完整解析的帧，未完成的字节留在内部。 */
export class WsFrameDecoder {
  private buf: Buffer = Buffer.alloc(0);

  constructor(private readonly maxPayload: number) {}

  push(chunk: Buffer): WsFrame[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const frames: WsFrame[] = [];
    for (;;) {
      if (this.buf.length < 2) break;
      const first = this.buf[0];
      const second = this.buf[1];
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let len = second & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buf.length < offset + 2) break;
        len = this.buf.readUInt16BE(offset);
        offset += 2;
      } else if (len === 127) {
        if (this.buf.length < offset + 8) break;
        const wide = this.buf.readBigUInt64BE(offset);
        if (wide > BigInt(this.maxPayload)) throw new FrameParseError("frame too large");
        len = Number(wide);
        offset += 8;
      }
      if (len > this.maxPayload) throw new FrameParseError("frame too large");
      let mask: Buffer | undefined;
      if (masked) {
        if (this.buf.length < offset + 4) break;
        mask = this.buf.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this.buf.length < offset + len) break;
      const payload = Buffer.from(this.buf.subarray(offset, offset + len));
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      this.buf = this.buf.subarray(offset + len);
      frames.push({ fin, opcode, payload });
    }
    return frames;
  }

  /** 丢弃尚未解析完的字节（连接关闭时调用）。 */
  reset(): void {
    this.buf = Buffer.alloc(0);
  }
}
