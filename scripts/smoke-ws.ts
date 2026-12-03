// WebSocket 远程内核端到端冒烟：spawn CLI 起服务 → 手写 WS 客户端完成
// status/get、turn/start 流式闭环，并验证错误 token、越界 Origin 与超大帧防护。
// 运行：npm run smoke:ws
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { Socket } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WsFrameDecoder, WS_OPCODE } from "../src/kernel/ws-frame";
import { METHODS, NOTIFICATIONS } from "../src/protocol/index";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TOKEN = "q-smoke-token";

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    throw new Error(msg);
  }
}

/** 客户端帧必须掩码；这里按 RFC 6455 补 4 字节 mask。 */
function maskedFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const len = payload.length;
  const header = Buffer.alloc(len < 126 ? 2 : len <= 0xffff ? 4 : 10);
  header[0] = 0x80 | opcode;
  if (len < 126) {
    header[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

interface Msg {
  raw: string;
  json: Record<string, any>;
}

interface Client {
  socket: Socket;
  messages: Msg[];
  closed: boolean;
  handshake: Promise<number>;
  onClose: Promise<void>;
  send(text: string): void;
  sendRaw(frame: Buffer): void;
  waitFor(pred: (m: Msg) => boolean, timeoutMs?: number): Promise<Msg>;
  close(): void;
}

function connect(port: number, opts: { token?: string; origin?: string | null } = {}): Client {
  const socket = new Socket();
  const decoder = new WsFrameDecoder(8 * 1024 * 1024);
  const messages: Msg[] = [];
  const waiters: Array<{
    pred: (m: Msg) => boolean;
    resolve: (m: Msg) => void;
    reject: (e: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  let closed = false;
  let settled = false;
  let pending = Buffer.alloc(0);
  let resolveHandshake!: (status: number) => void;
  const handshake = new Promise<number>((r) => (resolveHandshake = r));
  let resolveClose!: () => void;
  const onClose = new Promise<void>((r) => (resolveClose = r));

  const settleClose = () => {
    if (closed) return;
    closed = true;
    for (const w of waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new Error("connection closed"));
    }
    resolveClose();
  };

  const handleFrames = (chunk: Buffer) => {
    let frames;
    try {
      frames = decoder.push(chunk);
    } catch {
      socket.destroy();
      return;
    }
    for (const f of frames) {
      if (f.opcode === WS_OPCODE.PING) {
        socket.write(maskedFrame(WS_OPCODE.PONG, f.payload));
      } else if (f.opcode === WS_OPCODE.TEXT) {
        const raw = f.payload.toString("utf8");
        let json: Record<string, any> = {};
        try {
          json = JSON.parse(raw);
        } catch {
          continue;
        }
        const msg = { raw, json };
        messages.push(msg);
        for (const w of [...waiters]) {
          if (w.pred(msg)) {
            clearTimeout(w.timer);
            waiters.splice(waiters.indexOf(w), 1);
            w.resolve(msg);
          }
        }
      }
    }
  };

  socket.on("connect", () => {
    const key = randomBytes(16).toString("base64");
    const tokenPart = opts.token === undefined ? "" : `?token=${encodeURIComponent(opts.token)}`;
    const originLine =
      opts.origin === null ? "" : `Origin: ${opts.origin ?? "http://127.0.0.1"}\r\n`;
    socket.write(
      `GET /${tokenPart} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\n` +
        `Sec-WebSocket-Version: 13\r\n` +
        originLine +
        "\r\n",
    );
  });

  socket.on("data", (chunk) => {
    if (!settled) {
      pending = Buffer.concat([pending, chunk]);
      const idx = pending.indexOf("\r\n\r\n");
      if (idx < 0) return;
      const head = pending.subarray(0, idx).toString("latin1");
      const match = /^HTTP\/1\.1 (\d{3})/.exec(head);
      const status = match ? Number(match[1]) : 0;
      settled = true;
      resolveHandshake(status);
      const rest = pending.subarray(idx + 4);
      pending = Buffer.alloc(0);
      if (status !== 101) {
        socket.destroy();
        return;
      }
      if (rest.length) handleFrames(rest);
      return;
    }
    handleFrames(chunk);
  });

  socket.on("close", settleClose);
  socket.on("error", settleClose);
  socket.connect(port, "127.0.0.1");

  return {
    socket,
    messages,
    get closed() {
      return closed;
    },
    handshake,
    onClose,
    send: (text) => socket.write(maskedFrame(WS_OPCODE.TEXT, Buffer.from(text, "utf8"))),
    sendRaw: (frame) => socket.write(frame),
    waitFor: (pred, timeoutMs = 6000) => {
      for (const m of messages) if (pred(m)) return Promise.resolve(m);
      return new Promise<Msg>((resolve, reject) => {
        const timer = setTimeout(() => {
          const i = waiters.findIndex((w) => w.timer === timer);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error("timeout waiting for message"));
        }, timeoutMs);
        waiters.push({ pred, resolve, reject, timer });
      });
    },
    close: () => {
      if (!socket.destroyed) socket.end();
      else settleClose();
    },
  };
}

function waitForListening(child: ChildProcess): Promise<{ host: string; port: number }> {
  return new Promise((resolve, reject) => {
    let out = "";
    let err = "";
    const timer = setTimeout(
      () => reject(new Error(`ws server start timeout; stderr=${err}`)),
      12000,
    );
    child.stdout?.on("data", (d: Buffer) => {
      out += d.toString();
      const match = /WS_LISTENING (\S+):(\d+)/.exec(out);
      if (match) {
        clearTimeout(timer);
        resolve({ host: match[1], port: Number(match[2]) });
      }
    });
    child.stderr?.on("data", (d: Buffer) => {
      err += d.toString();
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`ws server exited code=${code}; stderr=${err}`));
    });
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 2000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

async function main(): Promise<void> {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "app-server", "--transport", "ws", "--port", "0", "--token", TOKEN],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
  const clients: Client[] = [];
  try {
    const { port } = await waitForListening(child);
    assert(port > 0, "服务端应打印真实端口");

    // 1) status/get 请求-响应
    const c1 = connect(port, { token: TOKEN });
    clients.push(c1);
    assert((await c1.handshake) === 101, "正确 token 应握手成功");
    c1.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: METHODS.STATUS_GET }));
    const status = await c1.waitFor((m) => m.json.id === 1 && !!m.json.result);
    assert(status.json.result.provider === "mock", "status/get 应返回 provider");

    // 2) turn/start 一轮 mock echo，验证 delta / done 通知
    c1.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: METHODS.TURN_START,
        params: { input: "ws-ping" },
      }),
    );
    const started = await c1.waitFor((m) => m.json.id === 2 && !!m.json.result?.turnId);
    const turnId: string = started.json.result.turnId;
    await c1.waitFor(
      (m) => m.json.method === NOTIFICATIONS.TURN_DELTA && m.json.params?.turnId === turnId,
    );
    await c1.waitFor((m) => m.json.method === NOTIFICATIONS.TURN_DONE && m.json.params?.turnId === turnId);
    c1.close();

    // 3) 错误 token 应 401
    const c2 = connect(port, { token: "wrong-token" });
    clients.push(c2);
    assert((await c2.handshake) === 401, "错误 token 应返回 401");

    // 4) 非本机 Origin 应 403
    const c3 = connect(port, { token: TOKEN, origin: "http://evil.example" });
    clients.push(c3);
    assert((await c3.handshake) === 403, "非本机 Origin 应返回 403");

    // 5) 超大帧应关闭连接，但服务进程不崩溃
    const c4 = connect(port, { token: TOKEN });
    clients.push(c4);
    assert((await c4.handshake) === 101, "大帧测试客户端应握手成功");
    c4.sendRaw(maskedFrame(WS_OPCODE.TEXT, Buffer.alloc(1024 * 1024 + 1024, 0x78)));
    await Promise.race([
      c4.onClose,
      new Promise((_, reject) => setTimeout(() => reject(new Error("oversized frame did not close")), 4000)),
    ]);
    assert(c4.closed, "超大帧应被关闭");

    // 6) 服务仍可用（每连接独立 RpcServer，互不影响）
    const c5 = connect(port, { token: TOKEN });
    clients.push(c5);
    assert((await c5.handshake) === 101, "大帧后新连接仍应握手成功");
    c5.send(JSON.stringify({ jsonrpc: "2.0", id: 9, method: METHODS.STATUS_GET }));
    await c5.waitFor((m) => m.json.id === 9 && !!m.json.result);
    c5.close();

    console.log("OK: WebSocket 远程内核 status/get + turn 流式闭环 + 鉴权/Origin/大帧防护 全部通过。");
  } finally {
    for (const c of clients) {
      if (!c.closed) c.socket.destroy();
    }
    await stopChild(child);
  }
}

void main().catch((err: unknown) => {
  console.error(`FAIL: ${(err as Error).message}`);
  process.exitCode = 1;
});
