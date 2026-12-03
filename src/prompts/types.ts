// Prompt 体系类型：模板、占位符变量、装配结果。
// 对齐蓝图 §7：内嵌多版本变体 + 模板占位符 + 可观测装配结果。
import type { ChatMessage } from "../protocol/index";

/** 一份内嵌提示词模板（按模型 slug 组织，可多版本共存）。 */
export interface PromptTemplate {
  id: string;
  version: string;
  /** 适用的模型 slug；"*" 表示兜底。 */
  models: string[];
  changelog: string;
  body: string;
}

/**
 * 提示词附加段（P1 接缝）：内核模块（技能清单 / plan 指令）通过
 * `registerPromptSection` 注入，`id` 会写入 `PromptAssembly.meta.sections`，
 * 便于 `debug prompt-input` 观测是否生效。
 * 单源定义在此（协议/接缝层通过 `kernel/routes/types` 再导出）。
 */
export interface PromptSection {
  id: string;
  title?: string;
  body: string;
}

/** 模板占位符变量集合（对齐 Claude 式运行时注入）。 */
export interface PromptVars {
  modelName: string;
  currentTimezone: string;
  cwd: string;
  os: string;
  folderSelected: string;
  gitStatus: string;
  enabledTools: string;
}

export interface RenderResult {
  text: string;
  /** 被成功替换的占位符名（去重、按出现顺序）。 */
  used: string[];
  /** 未提供取值、保留原样的占位符名（便于 debug 暴露问题）。 */
  unresolved: string[];
}

/** 一次 turn 的完整装配结果：模型实际可见的消息 + 可观测元数据。 */
export interface PromptAssembly {
  messages: ChatMessage[];
  system: string;
  /**
   * 逐轮可能变化的上下文（真实 git 状态 / 长期记忆等）。
   * 不放进 system，而是由 session 拼到当前 user 消息前——
   * 这样 [system + 历史] 始终是稳定前缀，能命中上游前缀缓存，只有尾部这一小段新鲜计费。
   */
  volatileContext?: string;
  meta: {
    templateId: string;
    templateVersion: string;
    model: string;
    placeholders: string[];
    unresolved: string[];
    toolNames: string[];
    sections: string[];
    /** 本次提示词来源（M5）：server / cache / embedded。 */
    promptSource?: {
      kind: "server" | "cache" | "embedded";
      version: string;
      etag?: string;
      signatureVerified: boolean;
    };
  };
}
