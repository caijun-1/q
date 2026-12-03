// Local-Only 隐私锁域路由：privacy/get | privacy/set
// 开启后在内核级阻断：1) 非本机/非 Mock 的云端 LLM 请求；2) web_search 与外部 MCP 工具。
import { METHODS, type PrivacySetParams } from "../../protocol/index";
import type { RouteMap, RpcDeps } from "./types";

export interface PrivacyController {
  isLocalOnly: () => boolean;
  setLocalOnly: (next: boolean) => void;
}

export function isLocalEndpointUrl(rawUrl?: string): boolean {
  if (!rawUrl || !rawUrl.trim()) return false;
  try {
    const u = new URL(rawUrl.trim());
    const host = u.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function isProviderAllowedInLocalOnly(providerName?: string, baseUrl?: string): boolean {
  const name = (providerName || "").toLowerCase();
  if (!name || name === "mock" || name.startsWith("mock")) return true;
  if (name === "ollama" || name === "lmstudio") return true;
  return isLocalEndpointUrl(baseUrl);
}

export function createPrivacyRoutes(deps: RpcDeps, ctrl: PrivacyController): RouteMap {
  deps.registerToolGuard((call) => {
    if (!ctrl.isLocalOnly()) return { allowed: true };
    if (call.name === "web_search" || call.name.startsWith("mcp__")) {
      return {
        allowed: false,
        reason: `local_only_privacy_lock (Local-Only 隐私锁已开启，禁止调用外部工具 ${call.name})`,
      };
    }
    return { allowed: true };
  });

  return {
    [METHODS.PRIVACY_GET]: () => ({ localOnly: ctrl.isLocalOnly() }),
    [METHODS.PRIVACY_SET]: (params: unknown) => {
      const p = (params ?? {}) as PrivacySetParams;
      ctrl.setLocalOnly(Boolean(p?.localOnly));
      return { localOnly: ctrl.isLocalOnly() };
    },
  };
}
