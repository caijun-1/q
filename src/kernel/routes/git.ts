// git 路由（T05 实装）：只注册工具源，不新增 RPC 方法。
//
// 设计 §9-3：git 不进 UI 协议主链路 —— git 能力以 agent 工具形态提供
// （`git_status` / `git_diff` / `git_commit`），由模型在对话中调用，
// 风险与审批走既有 Policy/Approval 链路（见 policy.ts 的三个 case）。
//
// 因此本文件返回空 RouteMap（不影响 rpc.ts 的 routing），只在构造期注册 ToolSource：
//  - depth=0 提供三工具（主会话）；
//  - depth>0 不提供（子代理本就无审批通道，给 git_commit 只会制造无意义的拒绝）。
import { featureOn } from "../features";
import { createGitTools } from "../tools";
import type { RpcDeps, RouteMap } from "./types";

/**
 * 创建 git 域路由。
 * `features.git` 关闭时不注册任何工具（对话里不出现 git_*），路由表保持为空。
 */
export function createGitRoutes(deps: RpcDeps): RouteMap {
  if (!featureOn(deps.features, "git")) return {};
  deps.registerToolSource((depth) => (depth === 0 ? createGitTools() : []));
  return {};
}
