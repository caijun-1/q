// 技能自检路由（T14）：`skill/doctor`。
//
// 为什么单独一个文件而不是塞进 routes/skill.ts：
//   skill.ts 属于 T03 的既有契约（三来源扫描 + 清单注入 + 白名单守卫），自检是**只读诊断**，
//   走的是完全不同的实现（真的去碰磁盘、跑 node --check）。放在一起会让那个文件承担两种职责。
//
// 共享实例：诊断必须看「运行时真正在用的那份注册表」，因此经由 `getSharedSkillSession()`
// 取 routes/skill.ts 建好的 registry，而不是新建一个（否则两份缓存会给出两个结论）。
import { METHODS } from "../../protocol/index";
import { featureOn } from "../features";
import { diagnoseSkills, skillDoctorUnavailable, type SkillDoctorResult } from "../skill-doctor";
import { getSharedSkillSession } from "../skills";
import type { RpcDeps, RouteMap } from "./types";

/**
 * 创建技能自检路由。
 * 工具的当前集合来自 `deps.tools`（基础工具运行时），用于校验技能白名单是否引用了不存在的工具。
 */
export function createSkillDoctorRoutes(deps: RpcDeps): RouteMap {
  return {
    [METHODS.SKILL_DOCTOR]: async (): Promise<SkillDoctorResult> => {
      // skills flag 关闭时 createSkillRoutes 仍会建注册表（读取类方法照常可诊断），
      // 但那不是「运行时真正在用的那份」——技能不会被注入，诊断结论没有意义。
      // 这里显式判成不可用：宁可说「我不知道」，也不要给一份看起来健康的空表。
      if (!featureOn(deps.features, "skills")) {
        return skillDoctorUnavailable("技能库已关闭（FUSION_FEATURE_SKILLS=0）");
      }
      const session = getSharedSkillSession();
      // 注册表还没装配（极少见：installRoutes 之前就调 doctor）时，同样不能报健康。
      if (!session) return skillDoctorUnavailable("技能注册表尚未装配（installRoutes 未执行）");
      const tools = deps.tools.list().map((tool) => tool.name);
      return diagnoseSkills(session.registryRef, tools);
    },
  };
}
