// 最小提示词下发服务（M5）：GET /prompt
//   - 返回带 version / model_scope / templates 的载荷
//   - 服务端计算 sha256 + HMAC 签名，客户端校验后才采用
//   - 支持 If-None-Match / ETag → 304
// 独立运行：PORT=8080 FUSION_PROMPT_SIGNING_KEY=<非默认密钥> node services/prompt-service/server.mjs
// 安全门槛：未配置签名密钥或仍为 dev-secret 时拒绝签发（见 resolveSigningKey）。
import http from "node:http";
import { createHash, createHmac } from "node:crypto";
import { pathToFileURL } from "node:url";

export const SERVER_TEMPLATES = [
  {
    id: "claude-style",
    version: "2.0.0",
    models: ["claude-sonnet-4.5", "claude-opus-4.5", "claude-haiku-4.5"],
    changelog: "服务端下发 v2：更强调先做事后解释。",
    body: `[SERVER-DELIVERED v2] You are Q, a helpful agent working inside {{folderSelected}}.
Be concise and precise. Prefer doing the work over describing it.
Running as {{modelName}} on {{os}} ({{currentTimezone}}).`,
  },
  {
    id: "codex-style",
    version: "2.0.0",
    models: ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol", "gpt-5.6-sol"],
    changelog: "服务端下发 v2：工程型 agent 风格。",
    body: `[SERVER-DELIVERED v2] You are Q, an engineering agent based on {{modelName}}.
Workspace: {{cwd}}. Read before editing, keep changes minimal, verify before reporting.`,
  },
  {
    id: "default",
    version: "2.0.0",
    models: ["*"],
    changelog: "服务端下发 v2 兜底模板。",
    body: `[SERVER-DELIVERED v2] You are Q, a general-purpose agent running as {{modelName}} in {{folderSelected}}.`,
  },
];

export function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

export function signPayload(payload, signingKey) {
  const canonical = stableStringify({
    version: payload.version,
    model_scope: payload.model_scope,
    templates: payload.templates,
  });
  const sha256 = createHash("sha256").update(canonical).digest("hex");
  const signature = createHmac("sha256", signingKey).update(sha256).digest("hex");
  return { sha256, signature };
}

const INSECURE_DEFAULT_KEY = "dev-secret";

/**
 * 签名密钥安全门槛：未配置或仍为默认值时拒绝签发。
 * 显式传入 opts.signingKey（测试/本地假服务）与环境变量 FUSION_PROMPT_SIGNING_KEY 都必须是非默认值。
 */
function resolveSigningKey(opts) {
  const key = opts.signingKey ?? process.env.FUSION_PROMPT_SIGNING_KEY;
  if (!key || key === INSECURE_DEFAULT_KEY) {
    throw new Error(
      '[prompt-service] 拒绝以不安全密钥签发：签名密钥未配置或仍为默认值 "dev-secret"。请显式设置 FUSION_PROMPT_SIGNING_KEY（或传入 opts.signingKey）为非默认随机密钥。',
    );
  }
  return key;
}

/**
 * @param {{
 *   signingKey?: string,
 *   version?: string,
 *   templates?: any[],
 *   modelScope?: string[],
 * }} [opts]
 */
export function createPromptServer(opts = {}) {
  const signingKey = resolveSigningKey(opts);
  const state = {
    version: opts.version || "2.0.0",
    templates: opts.templates || SERVER_TEMPLATES,
    modelScope: opts.modelScope || ["*"],
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://localhost");
    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    if (url.pathname !== "/prompt" && url.pathname !== "/") {
      res.writeHead(404);
      res.end();
      return;
    }

    const payload = {
      version: url.searchParams.get("version") || state.version,
      model_scope: state.modelScope,
      templates: state.templates,
    };
    const { sha256, signature } = signPayload(payload, signingKey);
    const etag = `"v${payload.version}-${sha256.slice(0, 12)}"`;

    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, { ETag: etag });
      res.end();
      return;
    }

    const body = { ...payload, etag, sha256, signature };
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      ETag: etag,
    });
    res.end(JSON.stringify(body));
  });

  return {
    server,
    state,
    listen(port = 0) {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => resolve(server.address().port));
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

// 直接运行：node services/prompt-service/server.mjs
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 8080);
  try {
    const svc = createPromptServer();
    svc.listen(port)
      .then((p) => {
        console.log(`[prompt-service] listening on http://127.0.0.1:${p}/prompt (version ${svc.state.version})`);
      })
      .catch((err) => {
        console.error(`[prompt-service] 启动失败: ${err.message}`);
        process.exitCode = 1;
      });
  } catch (err) {
    console.error(`[prompt-service] 启动失败: ${err.message}`);
    process.exitCode = 1;
  }
}
