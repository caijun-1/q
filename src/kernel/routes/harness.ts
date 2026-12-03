// 外部驱动域路由：harness/list | harness/check | harness/register | harness/remove
import {
  METHODS,
  type HarnessCheckParams,
  type HarnessRegisterParams,
  type HarnessRemoveParams,
} from "../../protocol/index";
import type { HarnessManager } from "../harness";
import type { RouteMap } from "./types";

export function createHarnessRoutes(manager: HarnessManager): RouteMap {
  return {
    [METHODS.HARNESS_LIST]: async () => ({ harnesses: await manager.list() }),
    [METHODS.HARNESS_CHECK]: async (params: unknown) => {
      const p = (params ?? {}) as HarnessCheckParams;
      if (!p?.id) throw new Error("id required");
      return manager.check(String(p.id));
    },
    [METHODS.HARNESS_REGISTER]: async (params: unknown) => {
      const p = (params ?? {}) as HarnessRegisterParams;
      return manager.register(p);
    },
    [METHODS.HARNESS_REMOVE]: (params: unknown) => {
      const p = (params ?? {}) as HarnessRemoveParams;
      if (!p?.id) throw new Error("id required");
      return { removed: manager.remove(String(p.id)) };
    },
  };
}
