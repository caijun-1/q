// 市场路由（T02 实装）：market/list|install|remove|set|sync|validate（6 个方法）。
//
// 接线要点（T01 契约）：
//   - 工厂在构造期**同步**执行，因此 MarketStore 的异步读盘走 init()（幂等 promise）：
//     这里 fire-and-forget 触发一次，PluginHost.init 会 await 同一个 promise（D1 就绪）；
//   - 商店的 workspace 索引路径来自 deps.currentCwd()（D2 最高优先）；
//   - features.market=false 时六个方法一律返回 feature_disabled 结果（不抛 JSON-RPC error）。
import path from "node:path";
import { featureOn } from "../features";
import { MarketStore, setSharedMarketStore, workspaceIndexResolver } from "../market";
import { METHODS, type MarketError } from "../../protocol/index";
import type {
  MarketInstallParams,
  MarketListParams,
  MarketRemoveParams,
  MarketSetParams,
  MarketSyncParams,
  MarketValidateParams,
} from "../../protocol/index";
import type { RpcDeps, RouteMap } from "./types";

/**
 * 创建市场域路由。
 * T02 实现要点：
 *  - 索引与安装态物理分离（index.json / installed.json）；单条坏不拖垮整表；
 *  - 安装两阶段 + 失败零变更；install ≠ enable；启停以 installed.json 为唯一事实源；
 *  - sync 失败优雅降级（stale=true，不动安装态）。
 */
export function createMarketRoutes(deps: RpcDeps): RouteMap {
  const store = new MarketStore({
    dataDir: deps.dataDir(),
    workspaceIndexPath: workspaceIndexResolver(() => deps.currentCwd()),
    plugins: deps.plugins,
    reloadMcp: () => deps.reloadMcp(),
  });

  // D1：把 store 挂成插件启用态来源（同步完成，PluginHost.init 之前生效）。
  // flag 关闭时**不挂**，PluginHost 完整回退旧行为（读/写 plugins.json，只扫平铺目录）。
  const marketEnabled = featureOn(deps.features, "market");
  if (marketEnabled) {
    store.attachTo(deps.plugins);
    // 裁定 5：构造期不 await，后台初始化；handler 内 await 同一个幂等 promise。
    void store.init().catch(() => {});
  }
  // 供 T03（技能注册表）读取启用态 / 注入刷新钩子，避免第二份 MarketStore。
  setSharedMarketStore(store);

  const disabled = (): boolean => !marketEnabled;
  const featureDisabled = (): MarketError => ({
    code: "feature_disabled",
    message: "扩展市场已关闭（FUSION_FEATURE_MARKET=0）",
  });

  return {
    [METHODS.MARKET_LIST]: async (params) => {
      const p = (params ?? {}) as MarketListParams;
      if (disabled()) {
        return {
          items: [],
          errors: [{ itemId: "#feature", ...featureDisabled() }],
          source: { kind: "empty" },
          stale: false,
        };
      }
      return store.list(p);
    },

    [METHODS.MARKET_INSTALL]: async (params) => {
      if (disabled()) return { ok: false, error: featureDisabled() };
      const p = (params ?? {}) as MarketInstallParams;
      const path0 = typeof p.path === "string" ? p.path.trim() : "";
      // 相对路径按「当前 turn 的 cwd」解析（CLI 里就是用户 shell 的 cwd）。
      const normalized: MarketInstallParams = {
        ...(typeof p.id === "string" ? { id: p.id } : {}),
        ...(path0 ? { path: path.resolve(deps.currentCwd(), path0) } : {}),
        ...(p.force === true ? { force: true } : {}),
      };
      return store.install(normalized);
    },

    [METHODS.MARKET_REMOVE]: async (params) => {
      if (disabled()) return { ok: false, error: { itemId: "", ...featureDisabled() } };
      const p = (params ?? {}) as MarketRemoveParams;
      const id = typeof p.id === "string" ? p.id.trim() : "";
      if (!id) {
        return {
          ok: false,
          error: { itemId: "", code: "invalid_params", message: "id 不能为空" },
        };
      }
      return store.remove(id);
    },

    [METHODS.MARKET_SET]: async (params) => {
      if (disabled()) return { ok: false, error: { itemId: "", ...featureDisabled() } };
      const p = (params ?? {}) as MarketSetParams;
      const id = typeof p.id === "string" ? p.id.trim() : "";
      if (!id) {
        return {
          ok: false,
          error: { itemId: "", code: "invalid_params", message: "id 不能为空" },
        };
      }
      return store.setEnabled(id, p.enabled === true);
    },

    [METHODS.MARKET_SYNC]: async (params) => {
      if (disabled()) {
        return { ok: false, stale: true, error: featureDisabled() };
      }
      return store.sync((params ?? {}) as MarketSyncParams);
    },

    [METHODS.MARKET_VALIDATE]: async (params) => {
      const p = (params ?? {}) as MarketValidateParams;
      const target = typeof p.path === "string" ? p.path.trim() : "";
      if (!target) {
        return {
          ok: false,
          items: [],
          errors: [{ itemId: "#path", code: "invalid_params", message: "path 不能为空" }],
        };
      }
      // validate 是只读诊断，flag 关闭时也允许（作者自检不依赖市场开关）。
      return store.validate(path.resolve(deps.currentCwd(), target));
    },
  };
}
