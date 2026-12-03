// 占位符渲染引擎：把 {{name}} 替换为变量值。
// 未提供的占位符保留原样并记入 unresolved，便于 `debug prompt-input` 暴露问题。
import type { RenderResult } from "./types";

const PLACEHOLDER_RE = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

export function renderTemplate(template: string, vars: Record<string, string>): RenderResult {
  const used: string[] = [];
  const unresolved: string[] = [];

  const text = template.replace(PLACEHOLDER_RE, (match: string, name: string) => {
    if (Object.prototype.hasOwnProperty.call(vars, name)) {
      if (!used.includes(name)) used.push(name);
      return vars[name];
    }
    if (!unresolved.includes(name)) unresolved.push(name);
    return match;
  });

  return { text, used, unresolved };
}
