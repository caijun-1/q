// 行为守则接线（T11）：只注册提示词段，不新增 RPC 方法。
//
// 与 routes/git.ts 同一种风格：域模块在自己的工厂函数里完成接缝注册，
// `rpc.ts` 的 installRoutes 只多一行 —— 这样「零影响缺省」由装配器保证
// （未注册时 extraSections 为空，系统提示词逐字节不变）。
import { createBehaviorSection } from "../../prompts/behavior";
import type { RpcDeps, RouteMap } from "./types";

/**
 * 创建行为守则域路由。
 * 段内容恒定，因此直接返回单一段；`collectPromptSections` 每轮都会调用提供者，
 * 这里返回新对象即可（避免调用方意外改到共享实例）。
 */
export function createBehaviorRoutes(deps: RpcDeps): RouteMap {
  deps.registerPromptSection(() => createBehaviorSection());
  return {};
}
