// B2 冒烟：内嵌提示词变体（≥14）/ slug 命中 / 前缀规则 / 占位符闭合 / 装配集成。
// 运行：npm run smoke:templates
import { assemblePrompt } from "../src/prompts/assembler";
import type { EnvSnapshot } from "../src/prompts/env";
import { renderTemplate } from "../src/prompts/render";
import { listTemplates, resolveTemplate } from "../src/prompts/templates";
import type { PromptTemplate } from "../src/prompts/types";

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exitCode = 1;
    throw new Error(msg);
  }
}

const env: EnvSnapshot = {
  cwd: "C:\\work\\demo",
  os: "Windows_NT 10.0.26100 (win32/x64)",
  currentTimezone: "Asia/Shanghai",
  folderSelected: "demo",
  gitStatus: "main (clean)",
};

const vars: Record<string, string> = {
  modelName: "test-model",
  cwd: env.cwd,
  os: env.os,
  currentTimezone: env.currentTimezone,
  folderSelected: env.folderSelected,
  gitStatus: env.gitStatus,
  enabledTools: "- echo: test tool",
};

const KNOWN_PLACEHOLDERS = new Set(Object.keys(vars));
const PLACEHOLDER_RE = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

/** slug -> 期望的模板 id。覆盖精确旧 ID、系列前缀、分段边界与兜底。 */
const EXPECT: Array<[string, string]> = [
  ["claude-sonnet-4.5", "claude-style"],
  ["claude-opus-4.5", "claude-style"],
  ["claude-haiku-4.5", "claude-style"],
  ["claude-opus-4.1", "claude-opus"],
  ["claude-3-opus-20240229", "claude-opus"],
  ["claude-3-5-sonnet-20241022", "claude-sonnet"],
  ["claude-3-haiku-20240307", "claude-haiku"],
  ["gpt-6.2-sol", "codex-style"],
  ["gpt-5.6-sol", "codex-style"],
  ["gpt-6.0-preview", "gpt-6"],
  ["gpt-5.4", "gpt-5"],
  ["gpt-4o-mini", "gpt-4o"],
  ["deepseek-chat", "deepseek"],
  ["deepseek-coder", "deepseek"],
  ["qwen2.5-coder", "qwen"],
  ["qwen3-8b", "qwen"],
  ["gemini-2.5-pro", "gemini"],
  ["glm-4", "glm"],
  ["moonshot-v1-8k", "kimi"],
  ["kimi-k2", "kimi"],
  ["mistral-large", "mistral"],
  ["llama-3.1-70b", "llama"],
  ["grok-3", "grok"],
  ["mock-echo-1", "mock-echo-1"],
  ["totally-unknown-model", "default"],
  ["gpt-50", "default"], // 分段边界：不得被 gpt-5 前缀误吞
];

function main(): void {
  // 1) 变体数量与元数据
  const templates: PromptTemplate[] = listTemplates();
  assert(templates.length >= 14, `变体数应 >= 14，实际 ${templates.length}`);
  assert(new Set(templates.map((t) => t.id)).size === templates.length, "变体 id 不应重复");
  for (const t of templates) {
    assert(!!t.version, `模板 ${t.id} 缺少 version`);
    assert(!!t.changelog, `模板 ${t.id} 缺少 changelog`);
    assert(t.body.length > 0, `模板 ${t.id} body 为空`);
  }

  // 2) slug 命中映射
  for (const [model, expected] of EXPECT) {
    const id = resolveTemplate(model).id;
    assert(id === expected, `模型 ${model} 应命中 ${expected}，实际 ${id}`);
  }

  // 3) 精确优先于前缀：精确条目存在于 claude-style / codex-style，前缀条目存在于系列变体
  assert(resolveTemplate("claude-sonnet-4.5").id !== resolveTemplate("claude-sonnet-4.6").id, "精确匹配应优先于前缀匹配");
  assert(resolveTemplate("gpt-6.2-sol").id !== resolveTemplate("gpt-6.3").id, "精确匹配应优先于前缀匹配");

  // 4) 通配兜底 + resolveTemplate 不抛异常
  for (const model of ["", "*", "unknown", "gpt", "claude", "/", "a.b:c"]) {
    const t = resolveTemplate(model);
    assert(!!t && templates.includes(t), `resolveTemplate(${JSON.stringify(model)}) 应返回已注册模板`);
  }

  // 5) 每个模板的占位符都在 renderTemplate 支持集合内，且渲染后无遗留
  for (const t of templates) {
    const rendered = renderTemplate(t.body, vars);
    assert(rendered.unresolved.length === 0, `模板 ${t.id} 含未解析占位符：${rendered.unresolved.join(", ")}`);
    for (const match of t.body.matchAll(PLACEHOLDER_RE)) {
      const name = match[1];
      if (!name) continue;
      assert(KNOWN_PLACEHOLDERS.has(name), `模板 ${t.id} 引用了未知占位符 {{${name}}}`);
    }
  }

  // 6) assemblePrompt 集成：代表 slug 走完整装配管线后模板 id 与 unresolved 一致
  for (const [model, expected] of EXPECT) {
    const assembly = assemblePrompt({ input: "ping", model, tools: [], env });
    assert(assembly.meta.templateId === expected, `装配 ${model} 应使用 ${expected}，实际 ${assembly.meta.templateId}`);
    assert(assembly.meta.unresolved.length === 0, `装配 ${model} 不应有未解析占位符`);
    assert(assembly.messages.length === 2, `装配 ${model} 应产出 system + user 两条消息`);
  }

  console.log(`OK: ${templates.length} 份变体 / ${EXPECT.length} 条 slug 映射 / 占位符闭合 / 装配集成 全部通过。`);
}

try {
  main();
} catch (err) {
  if (!process.exitCode) process.exitCode = 1;
  console.error(err instanceof Error ? err.message : String(err));
}
