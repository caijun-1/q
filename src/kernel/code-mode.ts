// code_mode（M6）：在受限 vm 沙箱中执行一小段 JavaScript。
// 不暴露 require / process / 网络；只提供 console 与 print，带执行超时与输出截断。
import vm from "node:vm";
import type { Tool } from "./tools";

export interface CodeModeOptions {
  timeoutMs?: number;
  maxOutput?: number;
}

export function createCodeModeTool(opts: CodeModeOptions = {}): Tool {
  const timeoutMs = opts.timeoutMs ?? 1000;
  const maxOutput = opts.maxOutput ?? 4000;

  return {
    name: "code_mode",
    description:
      "在受限沙箱中执行一段 JavaScript（无 require/process/文件与网络），返回 console 输出与表达式结果。适合做数据变换与计算。",
    parameters: {
      type: "object",
      properties: {
        code: { type: "string", description: "要执行的 JavaScript 代码；最后一个表达式的值会被返回" },
      },
      required: ["code"],
    },
    async run(args) {
      const code = String(args.code ?? "");
      const logs: string[] = [];
      const format = (value: unknown): string => {
        if (typeof value === "string") return value;
        try {
          return JSON.stringify(value, null, 2) ?? String(value);
        } catch {
          return String(value);
        }
      };
      const push = (...values: unknown[]) => logs.push(values.map(format).join(" "));

      const sandbox: Record<string, unknown> = {
        console: { log: push, info: push, warn: push, error: push },
        print: push,
      };
      const context = vm.createContext(sandbox, { name: "fusion-code-mode" });

      let result: unknown;
      try {
        const script = new vm.Script(code, { filename: "code_mode.js" });
        result = script.runInContext(context, { timeout: timeoutMs });
      } catch (err) {
        const message = `code_mode error: ${(err as Error).message}`;
        return logs.length ? `${message}\nconsole:\n${logs.join("\n")}` : message;
      }

      const lines = [...logs];
      if (result !== undefined) lines.push(`=> ${format(result)}`);
      let text = lines.join("\n") || "(no output)";
      if (text.length > maxOutput) text = `${text.slice(0, maxOutput)}\n...(truncated)`;
      return text;
    },
  };
}
