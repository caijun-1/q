// 审批记忆路由（T13）：approval/memory（列出）+ approval/forget（撤销）。
//
// 只读写 `approvals.json`，不碰审批主链路：
//  - 记住发生在 rpc.ts 的 TOOL_APPROVE 分支（那里才拿得到 callId → 工具名 + 文件夹）；
//  - 放行发生在 rpc.ts 的 onApprovalRequired 前置查询。
// 本文件只提供「看得到 + 撤得掉」这两个能力，避免用户被一次误点永久困住。
import { getSharedApprovalMemory } from "../approval-memory";
import { METHODS, type ApprovalForgetParams, type ApprovalForgetResult } from "../../protocol/index";
import type { RpcDeps, RouteMap } from "./types";

/**
 * 创建审批记忆路由。
 * 共享实例按 dataDir 缓存，因此与 rpc.ts 里那份是同一个对象（同一写入方）。
 */
export function createApprovalRoutes(deps: RpcDeps): RouteMap {
  const memory = getSharedApprovalMemory(deps.dataDir());

  return {
    [METHODS.APPROVAL_MEMORY]: async () => memory.list(),

    [METHODS.APPROVAL_FORGET]: async (params): Promise<ApprovalForgetResult> => {
      const p = (params ?? {}) as ApprovalForgetParams;
      const key = typeof p.key === "string" ? p.key : "";
      // 空 key 一律拒绝：宁可返回 removed=false，也不要误删整表。
      if (!key.trim()) return { removed: false };
      return { removed: memory.forget(key) };
    },
  };
}
