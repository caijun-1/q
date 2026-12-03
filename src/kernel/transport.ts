// 内核传输抽象：RpcServer 只依赖一行 NDJSON 的收发，不关心底层是 stdio 还是 WebSocket。
import * as readline from "node:readline";
import type { Duplex } from "node:stream";
import { encodeFrame, FrameParseError, WsFrameDecoder, WS_OPCODE } from "./ws-frame";

export interface KernelTransport {
  /** 发送一行 NDJSON（不含换行符）。 */
  send(line: string): void;
  /** 注册收到一行 NDJSON 的回调。 */
  onLine(cb: (line: string) => void): void;
  /** 关闭传输。 */
  close(): void;
  readonly ready: boolean;
}

/** stdio NDJSON：与现状一致，stdin 按行读、stdout 写一行加换行。 */
export class StdioTransport implements KernelTransport {
  readonly ready = true;
  private rl?: readline.Interface;
  private cb?: (line: string) => void;
  /** stdin 关闭时通知外部做优雅退出。 */
  onClose?: () => void;

  send(line: string): void {
    process.stdout.write(line + "\n");
  }

  onLine(cb: (line: string) => void): void {
    this.cb = cb;
    if (!this.rl) {
      this.rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      this.rl.on("line", (line) => {
        if (line.trim()) this.cb?.(line);
      });
      this.rl.on("close", () => this.onClose?.());
    }
  }

  close(): void {
    this.rl?.close();
    this.rl = undefined;
  }
}

/** 包装一条已建立并完成握手的 WebSocket 连接。 */
export class WebSocketTransport implements KernelTransport {
  private readonly decoder: WsFrameDecoder;
  private cb?: (line: string) => void;
  private pendingLines: string[] = [];
  private fragments: Buffer[] = [];
  private fragmentOpcode = 0;
  private closed = false;
  private closeNotified = false;
  ready = false;
  /** 连接关闭时通知外部释放 RpcServer / 连接计数。 */
  onClose?: () => void;

  constructor(
    private readonly socket: Duplex,
    maxPayload = 1024 * 1024,
    head?: Buffer,
  ) {
    this.decoder = new WsFrameDecoder(maxPayload);
    this.ready = !socket.destroyed;
    socket.on("data", (chunk) => this.onData(chunk));
    socket.on("error", () => this.close());
    socket.on("close", () => this.notifyClose());
    if (head && head.length) this.onData(head);
  }

  send(line: string): void {
    if (this.closed || this.socket.destroyed) return;
    try {
      this.socket.write(encodeFrame(WS_OPCODE.TEXT, line));
    } catch {
      this.close();
    }
  }

  onLine(cb: (line: string) => void): void {
    this.cb = cb;
    for (const line of this.pendingLines.splice(0)) cb(line);
  }

  close(): void {
    this.closeWithCode(1000);
  }

  private closeWithCode(code: number): void {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    try {
      if (!this.socket.destroyed) {
        const payload = Buffer.alloc(2);
        payload.writeUInt16BE(code, 0);
        this.socket.write(encodeFrame(WS_OPCODE.CLOSE, payload));
        this.socket.end();
      }
    } catch {
      // 忽略关闭帧写入失败，直接销毁即可。
    }
    this.socket.destroy();
    this.decoder.reset();
    this.notifyClose();
  }

  private notifyClose(): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.closed = true;
    this.ready = false;
    this.onClose?.();
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return;
    let frames;
    try {
      frames = this.decoder.push(chunk);
    } catch (err) {
      // 超大帧或长度字段非法：关闭连接，绝不让异常冒到进程级。
      this.closeWithCode(err instanceof FrameParseError ? 1009 : 1002);
      return;
    }
    for (const frame of frames) {
      if (this.closed) break;
      switch (frame.opcode) {
        case WS_OPCODE.PING:
          try {
            this.socket.write(encodeFrame(WS_OPCODE.PONG, frame.payload));
          } catch {
            this.close();
          }
          break;
        case WS_OPCODE.PONG:
          break;
        case WS_OPCODE.CLOSE:
          this.close();
          break;
        case WS_OPCODE.TEXT:
          if (frame.fin) {
            this.deliver(frame.payload);
          } else {
            this.fragmentOpcode = WS_OPCODE.TEXT;
            this.fragments = [frame.payload];
          }
          break;
        case WS_OPCODE.CONT:
          this.fragments.push(frame.payload);
          if (frame.fin) {
            const full = Buffer.concat(this.fragments);
            this.fragments = [];
            const opcode = this.fragmentOpcode;
            this.fragmentOpcode = 0;
            if (opcode === WS_OPCODE.TEXT) this.deliver(full);
          }
          break;
        default:
          // 二进制帧等非本协议内容忽略。
          break;
      }
    }
  }

  private deliver(payload: Buffer): void {
    const line = payload.toString("utf8");
    if (!line.trim()) return;
    if (this.cb) this.cb(line);
    else this.pendingLines.push(line);
  }
}
