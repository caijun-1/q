// 技能路由（T03）：skill/list、skill/get + 三处接缝接线（工具源 / 守卫 / 提示词段）。
//
// 接线约定（T01 契约）：
//   - 工厂在构造期**同步**执行；注册表扫描是同步惰性实现，首轮不会读到空数据；
//   - 启用态来自 MarketStore（D1）：`getSharedMarketStore()` + `store.isEnabled(id)`，
//     **不 new 第二个 MarketStore**（否则会出现两份 installed.json 写入方）；
//   - 激活态受 ToolGuard/PromptSection 无会话标识所限为进程内单例，
//     由提示词段提供者每轮 reset（U1：单轮激活）。
import { featureOn } from "../features";
import { getSharedMarketStore } from "../market";
import { marketItemsDir, workspaceSkillsDir } from "../paths";
import {
  SkillRegistry,
  SkillSession,
  createSkillUseTool,
  setSharedSkillSession,
  toSkillDTO,
} from "../skills";
import { METHODS, type SkillDTO, type SkillGetParams, type SkillGetResult, type SkillListParams } from "../../protocol/index";
import type { RpcDeps, RouteMap } from "./types";

/** 未找到技能时的占位 DTO（SkillGetResult 无 ok 字段，用 error 承载错误码）。 */
function missingSkillDTO(id: string): SkillDTO {
  return {
    id,
    name: id,
    version: "0.0.0",
    description: "",
    tools: [],
    model: "inherit",
    tags: [],
    source: "data",
    enabled: false,
    error: "skill_not_found",
    bodyChars: 0,
  };
}

/**
 * 创建技能域路由。
 * T03 实现要点：
 *  - 三来源扫描（workspace > data > market），单条坏 SKILL.md 只标 error 不拖垮；
 *  - 清单注入 ≤2000 字、只含启用且解析成功的技能；
 *  - skill_use 经 registerToolSource 注册；白名单经 registerToolGuard 强制执行。
 */
export function createSkillRoutes(deps: RpcDeps): RouteMap {
  const store = getSharedMarketStore();
  const registry = new SkillRegistry({
    dataDir: deps.dataDir(),
    itemsDir: marketItemsDir(deps.dataDir()),
    workspaceSkillsDir: () => {
      const cwd = deps.currentCwd();
      return cwd ? workspaceSkillsDir(cwd) : undefined;
    },
    // D1：有安装记录就以 installed.json 为准；无记录（工作区/数据目录技能）默认启用。
    isEnabledFromMarket: (id: string) => {
      if (!store) return undefined;
      return store.getInstalled(id) ? store.isEnabled(id) : undefined;
    },
  });
  const session = new SkillSession(registry);
  setSharedSkillSession(session);
  // 市场安装/卸载/启停后重扫技能目录。
  if (store) store.setSkillReloader(() => registry.reload());
  void registry.init().catch(() => {});

  // §7.5：skills flag 关闭 → 不注入清单、不注册 skill_use（读取类方法仍可用，便于诊断）。
  const enabled = featureOn(deps.features, "skills");
  if (enabled) {
    // ① 工具源：仅 depth=0（主会话）提供 skill_use，子代理不提供。
    deps.registerToolSource((depth) => (depth === 0 ? [createSkillUseTool(session)] : []));
    // ② 守卫：存在激活技能时强制白名单（Policy 放行后、执行前生效）。
    deps.registerToolGuard((call) => session.guard(call.name));
    // ③ 提示词段：每轮 turn 开始时清除上一轮激活态（U1 单轮），再返回技能清单。
    deps.registerPromptSection(() => {
      session.reset();
      return registry.promptSection();
    });
  }

  return {
    [METHODS.SKILL_LIST]: async (params) => {
      const p = (params ?? {}) as SkillListParams;
      // 缺省返回全部（含停用与坏条目，便于 UI 展示原因）；includeDisabled=false 时只返回启用项。
      return registry.list({ includeDisabled: p.includeDisabled !== false }).map(toSkillDTO);
    },

    [METHODS.SKILL_GET]: async (params): Promise<SkillGetResult> => {
      const p = (params ?? {}) as SkillGetParams;
      const id = typeof p.id === "string" ? p.id.trim() : "";
      if (!id) return { skill: { ...missingSkillDTO(""), error: "invalid_params" }, body: "" };
      const entry = registry.get(id);
      if (!entry) return { skill: missingSkillDTO(id), body: "" };
      return { skill: toSkillDTO(entry), body: entry.body };
    },
  };
}
