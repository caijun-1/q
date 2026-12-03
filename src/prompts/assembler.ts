// Prompt 装配管线（蓝图 §7.2）：
//   system = render(模板, 占位符) + persistent_instructions + tool_guidance
//   env_context（git 等逐轮变化项）放在 volatileContext，由 session 拼到当前 user 消息前。
// 产出模型实际可见的消息列表，并附带可观测元数据。
import type { Tool } from "../kernel/tools";
import { collectEnv, type EnvSnapshot } from "./env";
import { renderTemplate } from "./render";
import { resolveTemplate } from "./templates";
import type { PromptAssembly, PromptSection, PromptTemplate, PromptVars } from "./types";

export interface AssembleOptions {
  input: string;
  model: string;
  tools: Tool[];
  cwd?: string;
  persistentInstructions?: string;
  /** 允许测试注入固定的环境快照，避免依赖机器状态。 */
  env?: EnvSnapshot;
  /** 指定模板（M5 服务端下发时传入）；缺省按模型选内嵌变体。 */
  template?: PromptTemplate;
  /** 命中长期记忆的条目，注入到系统提示词。 */
  memory?: string[];
  /** 提示词来源元数据，仅用于观测。 */
  promptSource?: PromptAssembly["meta"]["promptSource"];
  /**
   * P1 接缝：外部注入的提示词附加段（技能清单 / plan 指令等）。
   * 逐段以 `# <title|id>` + 正文追加，并把 `id` 记入 `meta.sections`；
   * 缺省（undefined / 空数组）时输出与既有实现逐字节一致。
   */
  extraSections?: PromptSection[];
}

export function assemblePrompt(opts: AssembleOptions): PromptAssembly {
  const env = opts.env ?? collectEnv(opts.cwd);
  const template = opts.template ?? resolveTemplate(opts.model);

  const toolList = opts.tools.map((t) => `- ${t.name}: ${t.description}`).join("\n") || "(none)";
  // 缓存友好：system 是整条请求的前缀头，只有逐轮字节稳定才能命中上游前缀缓存。
  // cwd / os / timezone / folderSelected 在同一会话内不变 → 留在 system（命中即免费）；
  // gitStatus 一变文件就变，system 里只放稳定占位，真实值挪到 volatileContext（session 拼到尾部）。
  const vars: PromptVars = {
    modelName: opts.model,
    currentTimezone: env.currentTimezone,
    cwd: env.cwd,
    os: env.os,
    folderSelected: env.folderSelected,
    gitStatus: "(see environment snapshot below)",
    enabledTools: toolList,
  };

  const rendered = renderTemplate(template.body, vars as unknown as Record<string, string>);
  const sections: string[] = ["base_template"];

  let system = rendered.text.trimEnd();

  if (opts.persistentInstructions?.trim()) {
    sections.push("persistent_instructions");
    system += `\n\n# Persistent instructions\n${opts.persistentInstructions.trim()}`;
  }

  sections.push("tool_guidance");
  system += `\n\n# Available tools\n${toolList}`;

  // P1 接缝：按注册顺序追加外部段；空的 body 跳过（不污染 sections 元数据）。
  for (const section of opts.extraSections ?? []) {
    const body = (section?.body ?? "").trim();
    if (!body) continue;
    const heading = section.title?.trim() || section.id;
    sections.push(section.id);
    system += `\n\n# ${heading}\n${body}`;
  }

  // 逐轮可能变化的上下文：放在前缀之外，由 session 拼到当前 user 消息前。
  // 这样 [system + 历史] 仍是稳定缓存前缀，只有尾部这一小段是新鲜计费的 → 命中率逼近上限。
  const volatileParts: string[] = [`# Environment snapshot (this turn)\n- Git: ${env.gitStatus}`];
  if (opts.memory?.length) {
    const items = opts.memory.map((m) => `- ${m}`).join("\n");
    volatileParts.push(`# Long-term memory\n以下是跨会话记住的相关信息，请在合适时参考：\n${items}`);
  }
  const volatileContext = volatileParts.join("\n\n");

  return {
    messages: [
      { role: "system", content: system },
      { role: "user", content: opts.input },
    ],
    system,
    volatileContext,
    meta: {
      templateId: template.id,
      templateVersion: template.version,
      model: opts.model,
      placeholders: rendered.used,
      unresolved: rendered.unresolved,
      toolNames: opts.tools.map((t) => t.name),
      sections,
      ...(opts.promptSource ? { promptSource: opts.promptSource } : {}),
    },
  };
}
