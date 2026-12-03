// M2 冒烟测试：Prompt 装配 / 占位符 / 多版本模板 / debug prompt-input 数据 / 会话集成。
// 运行：npm run smoke:prompt
import { Session } from "../src/kernel/session";
import { createDefaultToolRuntime } from "../src/kernel/tools";
import { assemblePrompt } from "../src/prompts/assembler";
import { renderTemplate } from "../src/prompts/render";
import { listTemplates } from "../src/prompts/templates";
import type { EnvSnapshot } from "../src/prompts/env";

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
}

const env: EnvSnapshot = {
  cwd: "C:\\work\\demo",
  os: "Windows_NT 10.0.26100 (win32/x64)",
  currentTimezone: "Asia/Shanghai",
  folderSelected: "demo",
  gitStatus: "main (clean)",
};

const tools = createDefaultToolRuntime().list();

async function main(): Promise<void> {
  // 1) 多版本模板选择
  const claude = assemblePrompt({ input: "hi", model: "claude-sonnet-4.5", tools, env });
  const codex = assemblePrompt({ input: "hi", model: "gpt-6.2-sol", tools, env });
  const fallback = assemblePrompt({ input: "hi", model: "unknown-model", tools, env });
  assert(claude.meta.templateId === "claude-style", "claude 模型应命中 claude-style");
  assert(codex.meta.templateId === "codex-style", "gpt-6.2-sol 应命中 codex-style");
  assert(fallback.meta.templateId === "default", "未知模型应兜底 default");

  // 2) 消息结构
  assert(claude.messages.length === 2, "应装配出 system + user 两条消息");
  assert(claude.messages[0].role === "system", "首条应为 system");
  assert(claude.messages[1].role === "user" && claude.messages[1].content === "hi", "次条应为 user 且内容一致");

  // 3) 占位符全部替换，无遗留
  assert(claude.meta.unresolved.length === 0, "提供完整变量后不应有未解析占位符");
  assert(claude.system.includes("claude-sonnet-4.5"), "应注入 modelName");
  assert(claude.system.includes("Asia/Shanghai"), "应注入 currentTimezone");
  assert(claude.system.includes("C:\\work\\demo"), "应注入 cwd");

  // 4) 工具说明
  assert(claude.meta.toolNames.includes("echo"), "toolNames 应包含 echo");
  assert(claude.system.includes("echo"), "系统提示词应包含工具说明");
  assert(claude.meta.sections.includes("tool_guidance"), "sections 应记录 tool_guidance");

  // 5) 持久指令
  const withInstr = assemblePrompt({
    input: "x",
    model: "gpt-6.2-sol",
    tools,
    env,
    persistentInstructions: "Always answer in Chinese.",
  });
  assert(withInstr.system.includes("Always answer in Chinese."), "应追加持久指令");
  assert(withInstr.meta.sections.includes("persistent_instructions"), "sections 应记录 persistent_instructions");

  // 6) 未解析占位符检测
  const r = renderTemplate("hi {{name}} and {{missing}}", { name: "A" });
  assert(r.text === "hi A and {{missing}}", "未解析占位符应保留原样");
  assert(r.unresolved.length === 1 && r.unresolved[0] === "missing", "应仅记录 missing 为未解析");

  // 7) 会话集成：runTurn 后应留下装配结果
  const s = new Session();
  let err = "";
  await s.runTurn(
    { input: "turn", model: "gpt-6.2-sol" },
    { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onDone: () => {}, onError: (m) => (err = m) },
  );
  assert(err === "", `runTurn 不应报错：${err}`);
  assert(!!s.lastAssembly, "会话应保留 lastAssembly");
  assert(s.lastAssembly!.meta.templateId === "codex-style", "会话应按模型选中 codex-style");
  assert(s.lastAssembly!.messages[0].role === "system", "会话消息首条应为 system");

  // 8) 所有模板具备元数据
  for (const t of listTemplates()) {
    assert(!!t.version && !!t.changelog && t.body.length > 0, `模板 ${t.id} 元数据不完整`);
  }

  console.log(
    `OK: 多版本选择 + 占位符 + 工具说明 + 持久指令 + 未解析检测 + 会话集成 + ${listTemplates().length} 份模板元数据 全部通过。`,
  );
}

void main();
