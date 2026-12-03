// Provider 工厂：按显式参数 / 用户配置 / 环境变量选择实现
// （mock | anthropic | openai | openai-responses | custom）。
// 用户配置由桌面端写入 userData/provider.json，通过 FUSION_CONFIG_PATH 传给内核。
import * as fs from "node:fs";
import { AnthropicProvider } from "./anthropic";
import { OpenAIProvider } from "./openai";
import { OpenAIResponsesProvider } from "./openai-responses";
import { MockProvider, type Provider } from "./provider";

export type ProviderKind = "mock" | "anthropic" | "openai" | "openai-responses" | "custom";

/** 内置 Provider 清单（debug models 的数据源，不含插件动态注册项）。 */
export const BUILTIN_PROVIDER_KINDS: readonly ProviderKind[] = [
  "mock",
  "anthropic",
  "openai",
  "openai-responses",
  "custom",
];

/** 插件注册的 Provider 工厂（按名称覆盖内置选择逻辑）。 */
const registeredProviders = new Map<string, () => Provider>();

export function registerProviderFactory(name: string, factory: () => Provider): void {
  registeredProviders.set(name.toLowerCase(), factory);
}
export function unregisterProviderFactory(name: string): void {
  registeredProviders.delete(name.toLowerCase());
}
export function listProviderFactories(): string[] {
  return [...registeredProviders.keys()];
}

export interface ProviderConfig {
  kind?: string;
  apiKey?: string;
  baseUrl?: string;
  maxTokens?: number;
  model?: string;
}

function readConfig(): ProviderConfig {
  const file = process.env.FUSION_CONFIG_PATH;
  if (!file) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as ProviderConfig) : {};
  } catch {
    return {};
  }
}

export function createProvider(kind?: string, config?: ProviderConfig): Provider {
  const cfg = config ?? readConfig();
  // 配置优先级：显式请求 kind > 保存配置 cfg.kind > 环境变量 FUSION_PROVIDER > 默认值 "mock"。
  // 保存配置优先于环境变量，对齐 Hermes：用户保存的选择是权威，陈旧 env 不得覆盖。
  // "mock" 只是无配置时的兜底（首次启动不崩溃），不是「默认强制 mock」。
  const k = (kind ?? cfg.kind ?? process.env.FUSION_PROVIDER ?? "mock").toLowerCase();
  const registered = registeredProviders.get(k);
  if (registered) return registered();
  if (k === "anthropic") {
    return new AnthropicProvider({
      apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl,
      maxTokens: cfg.maxTokens,
      defaultModel: cfg.model,
    });
  }
  // "openai" 指官方 OpenAI 端点；"custom" 明确表示任意第三方 / 中转端点（国内中转站、
  // 自建网关等）。二者都走 OpenAI 兼容的 /chat/completions 实现，仅 name 不同：
  // custom 作为一等 kind 暴露给 CLI / 桌面端，便于用户显式选择自定义端点。
  if (k === "openai" || k === "custom") {
    return new OpenAIProvider({
      name: k,
      apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl,
      maxTokens: cfg.maxTokens,
      defaultModel: cfg.model,
    });
  }
  if (k === "openai-responses") {
    return new OpenAIResponsesProvider({
      apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl,
      maxTokens: cfg.maxTokens,
      defaultModel: cfg.model,
    });
  }
  return new MockProvider();
}
