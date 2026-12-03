import type { RouteHandler } from "./types";
import type { LocalUsageStore } from "../usage";

export function createUsageRoutes(store: LocalUsageStore): Record<string, RouteHandler> {
  return {
    "usage/heatmap": async (params) => {
      const p = (params ?? {}) as { days?: number; model?: string };
      return store.heatmap(p.days ?? 180, p.model);
    },
    "usage/day-detail": async (params) => {
      const p = (params ?? {}) as { day?: string; model?: string };
      if (!p.day) throw new Error("day required");
      return store.dayDetail(p.day, p.model);
    },
    "usage/export-csv": async (params) => {
      const p = (params ?? {}) as { days?: number; model?: string };
      return store.exportCsv(p.days ?? 180, p.model);
    },
  };
}
