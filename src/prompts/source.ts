// 提示词三级来源（蓝图 §7.1 / §8）：
//   服务端下发(带版本/ETag/签名) → 本地缓存(上次成功版本) → 内嵌默认(按模型选变体)
// 关键约束：校验 sha256 + HMAC 签名后才采用下发内容；任何失败都退化为内嵌，功能不受影响。
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { PromptTemplate } from "./types";
import { prefixScore, resolveTemplate } from "./templates";

export type PromptSourceKind = "server" | "cache" | "embedded";

/** 服务端下发的提示词载荷（签名覆盖 version + model_scope + templates）。 */
export interface PromptPayload {
  version: string;
  /** 该载荷适用的模型 slug；"*" 表示全部。 */
  model_scope: string[];
  templates: PromptTemplate[];
}

/** 本地缓存条目，字段对齐蓝图 §8。 */
export interface PromptCacheEntry extends PromptPayload {
  etag: string;
  sha256: string;
  signature: string;
  fetched_at: string;
}

/** 一次来源解析的可观测元数据。 */
export interface PromptSourceMeta {
  version: string;
  etag?: string;
  sha256?: string;
  signatureVerified: boolean;
  /** 灰度分桶结果（0-99）。 */
  rolloutBucket?: number;
  cachePath?: string;
  /** 退化原因（source 非 server 时解释为什么）。 */
  reason?: string;
}

export interface PromptResolution {
  template: PromptTemplate;
  source: PromptSourceKind;
  meta: PromptSourceMeta;
}

export interface ResolvePromptOptions {
  model: string;
  /** 灰度主体标识，缺省 "anonymous"。 */
  userId?: string;
  /** 服务地址；缺省读 FUSION_PROMPT_URL。 */
  url?: string;
  /** 签名密钥；缺省读 FUSION_PROMPT_SIGNING_KEY。 */
  signingKey?: string;
  /** 灰度放量百分比 0-100；缺省读 FUSION_PROMPT_ROLLOUT（无则 100）。 */
  rollout?: number;
  /** 数据目录；缺省读 FUSION_DATA_DIR，否则 <cwd>/.fusion。 */
  dataDir?: string;
  /** 强制刷新：跳过 If-None-Match，要求服务端返回 200。 */
  forceRefresh?: boolean;
  timeoutMs?: number;
  /** 测试注入。 */
  fetchImpl?: typeof fetch;
}

export const DEFAULT_DATA_DIR = path.join(process.cwd(), ".fusion");
export const CACHE_FILE_NAME = "prompt-cache.json";

/* ---------------- 规范化 / 签名 ---------------- */

/** 稳定序列化：对象键排序，保证服务端与客户端计算同一摘要。 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

export function computePromptSha256(payload: PromptPayload): string {
  const canonical = stableStringify({
    version: payload.version,
    model_scope: payload.model_scope,
    templates: payload.templates,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export function computePromptSignature(sha256: string, signingKey: string): string {
  return createHmac("sha256", signingKey).update(sha256).digest("hex");
}

/** 校验载荷：版本/模板结构完整 + sha256 一致 + HMAC 签名一致。 */
export function verifyPromptEntry(entry: unknown, signingKey: string): entry is PromptCacheEntry {
  if (!entry || typeof entry !== "object") return false;
  const e = entry as Partial<PromptCacheEntry>;
  if (typeof e.version !== "string") return false;
  if (!Array.isArray(e.model_scope) || !Array.isArray(e.templates)) return false;
  if (typeof e.sha256 !== "string" || typeof e.signature !== "string") return false;
  if (computePromptSha256(e as PromptPayload) !== e.sha256) return false;

  const expected = computePromptSignature(e.sha256, signingKey);
  const actual = Buffer.from(e.signature, "utf8");
  const want = Buffer.from(expected, "utf8");
  if (actual.length !== want.length) return false;
  return timingSafeEqual(actual, want);
}

/** 灰度分桶：sha256(userId + version) % 100。 */
export function computeRolloutBucket(userId: string, version: string): number {
  const digest = createHash("sha256").update(`${userId}:${version}`).digest();
  return digest.readUInt32BE(0) % 100;
}

/** 按模型 slug 在下发模板集合中选择（精确 → 最长前缀 → "*" → 首个）。
 *  与 templates.resolveTemplate 共用 prefixScore，避免两处规则漂移。 */
export function pickTemplate(templates: PromptTemplate[], model: string): PromptTemplate | undefined {
  const exact = templates.find((t) => t.models.some((m) => m !== "*" && m === model));
  if (exact) return exact;
  let best: PromptTemplate | undefined;
  let bestScore = -1;
  for (const t of templates) {
    if (t.id === "default") continue;
    for (const m of t.models) {
      const score = prefixScore(model, m);
      if (score !== undefined && score > bestScore) {
        best = t;
        bestScore = score;
      }
    }
  }
  if (best) return best;
  return templates.find((t) => t.models.includes("*")) ?? templates[0];
}

/* ---------------- 缓存读写 ---------------- */

export function promptCachePath(dataDir: string): string {
  return path.join(dataDir, CACHE_FILE_NAME);
}

async function readCache(file: string): Promise<PromptCacheEntry | undefined> {
  try {
    const raw = await fs.readFile(file, "utf8");
    return JSON.parse(raw) as PromptCacheEntry;
  } catch {
    return undefined;
  }
}

async function writeCache(file: string, entry: PromptCacheEntry): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(entry, null, 2), "utf8");
}

/* ---------------- 来源解析 ---------------- */

function parseRollout(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(100, Math.max(0, Math.floor(n)));
}

/** 解析本次 turn 实际使用的提示词模板。 */
export async function resolvePrompt(opts: ResolvePromptOptions): Promise<PromptResolution> {
  const model = opts.model;
  const url = opts.url ?? process.env.FUSION_PROMPT_URL;
  const signingKey = opts.signingKey ?? process.env.FUSION_PROMPT_SIGNING_KEY;
  const rollout = opts.rollout ?? parseRollout(process.env.FUSION_PROMPT_ROLLOUT) ?? 100;
  const userId = opts.userId ?? "anonymous";
  const dataDir = opts.dataDir ?? process.env.FUSION_DATA_DIR ?? DEFAULT_DATA_DIR;
  const cachePath = promptCachePath(dataDir);
  const cachedRaw = await readCache(cachePath);
  const cached = cachedRaw && signingKey && verifyPromptEntry(cachedRaw, signingKey) ? cachedRaw : undefined;

  const embedded = (reason: string): PromptResolution => {
    const template = resolveTemplate(model);
    return {
      template,
      source: "embedded",
      meta: { version: template.version, signatureVerified: false, cachePath, reason },
    };
  };

  if (!url) return embedded("未配置提示词服务（FUSION_PROMPT_URL），使用内嵌模板");
  if (!signingKey) return embedded("未配置签名密钥（FUSION_PROMPT_SIGNING_KEY），拒绝使用未签名提示词");

  let candidate: PromptCacheEntry | undefined;
  let source: PromptSourceKind = "embedded";
  let reason: string | undefined;

  try {
    const headers: Record<string, string> = {};
    if (cached?.etag && !opts.forceRefresh) headers["If-None-Match"] = cached.etag;

    const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    const res = await fetchImpl(url, {
      headers,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 3000),
    });

    if (res.status === 304) {
      if (cached) {
        candidate = cached;
        source = "cache";
      } else {
        reason = "服务端返回 304 但本地缓存不可用";
      }
    } else if (res.ok) {
      const body = (await res.json()) as PromptCacheEntry;
      if (verifyPromptEntry(body, signingKey)) {
        const etagHeader = res.headers.get("etag");
        candidate = {
          ...body,
          etag: body.etag || etagHeader || "",
          fetched_at: new Date().toISOString(),
        };
        source = "server";
        await writeCache(cachePath, candidate);
      } else {
        reason = "服务端提示词 sha256/签名校验失败，拒绝采用";
        if (cached) {
          candidate = cached;
          source = "cache";
          reason += "；回退到本地缓存";
        }
      }
    } else {
      reason = `服务端返回 HTTP ${res.status}`;
      if (cached) {
        candidate = cached;
        source = "cache";
        reason += "；回退到本地缓存";
      }
    }
  } catch (err) {
    reason = `拉取失败：${(err as Error).message}`;
    if (cached) {
      candidate = cached;
      source = "cache";
      reason += "；回退到本地缓存";
    }
  }

  if (!candidate) return embedded(reason ?? "服务端与缓存均不可用");

  if (!candidate.model_scope.includes("*") && !candidate.model_scope.includes(model)) {
    return embedded(`下发的 model_scope 不包含 ${model}（${candidate.model_scope.join(", ")}）`);
  }

  const bucket = computeRolloutBucket(userId, candidate.version);
  if (bucket >= rollout) {
    return embedded(`灰度未命中：bucket=${bucket}，rollout=${rollout}（版本 ${candidate.version}）`);
  }

  const template = pickTemplate(candidate.templates, model);
  if (!template) return embedded(`下发版本 ${candidate.version} 中没有适配 ${model} 的模板变体`);

  return {
    template,
    source,
    meta: {
      version: candidate.version,
      etag: candidate.etag,
      sha256: candidate.sha256,
      signatureVerified: true,
      rolloutBucket: bucket,
      cachePath,
      ...(reason ? { reason } : {}),
    },
  };
}
