// 由 PROTOCOL_SCHEMA 单源生成 TS 绑定（蓝图 §5.6 / §6）。
// 用法：
//   npm run generate:ts             写出 src/protocol/generated.ts
//   npm run generate:ts -- --check  只比对，不一致退出码 1
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROTOCOL_SCHEMA } from "../src/protocol/index";

type SchemaMethod = (typeof PROTOCOL_SCHEMA.methods)[number];
type SchemaNotification = (typeof PROTOCOL_SCHEMA.notifications)[number];

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, "..");
const INDEX_FILE = path.join(PROJECT_ROOT, "src", "protocol", "index.ts");
const OUTPUT_FILE = path.join(PROJECT_ROOT, "src", "protocol", "generated.ts");
const OUTPUT_REL = "src/protocol/generated.ts";

const EXPORTED_TYPE_RE = /^export\s+(?:interface|type)\s+([A-Za-z_$][\w$]*)/gm;

function collectExportedTypes(source: string): Set<string> {
  const found = new Set<string>();
  for (const match of source.matchAll(EXPORTED_TYPE_RE)) {
    if (match[1]) found.add(match[1]);
  }
  return found;
}

interface ResolvedType {
  code: string;
  imports: string[];
  missing?: string;
}

/** 把 schema 中的类型字符串解析为 TS 代码；悬空类型用 unknown 兜底。 */
function resolveTypeRef(ref: string | undefined, exported: Set<string>, context: string): ResolvedType {
  if (!ref || !ref.trim()) return { code: "undefined", imports: [] };
  const trimmed = ref.trim();

  // 内联对象类型（例如 "{ removed: boolean }"）直接原样输出。
  if (trimmed.startsWith("{")) return { code: trimmed, imports: [] };

  let base = trimmed;
  let suffix = "";
  while (base.endsWith("[]")) {
    base = base.slice(0, -2);
    suffix += "[]";
  }

  if (exported.has(base)) {
    return { code: `${base}${suffix}`, imports: [base] };
  }
  return { code: `unknown${suffix}`, imports: [], missing: `${ref} (${context})` };
}

interface Generated {
  content: string;
  missing: string[];
}

function buildContent(exported: Set<string>): Generated {
  const missing: string[] = [];
  const imports = new Set<string>();

  const resolve = (ref: string | undefined, context: string): string => {
    const result = resolveTypeRef(ref, exported, context);
    for (const name of result.imports) imports.add(name);
    if (result.missing) missing.push(result.missing);
    return result.code;
  };

  const methodLines: string[] = [];
  for (const m of PROTOCOL_SCHEMA.methods as SchemaMethod[]) {
    const params = resolve(m.params, `method ${m.name} params`);
    const result = resolve(m.result, `method ${m.name} result`);
    methodLines.push(`  ${JSON.stringify(m.name)}: MethodBinding<${params}, ${result}>; // ${m.summary}`);
  }

  const notificationLines: string[] = [];
  for (const n of PROTOCOL_SCHEMA.notifications as SchemaNotification[]) {
    const params = resolve(n.params, `notification ${n.name} params`);
    notificationLines.push(`  ${JSON.stringify(n.name)}: ${params}; // ${n.summary}`);
  }

  const methodNames = PROTOCOL_SCHEMA.methods.map((m) => `  ${JSON.stringify(m.name)},`);
  const notificationNames = PROTOCOL_SCHEMA.notifications.map((n) => `  ${JSON.stringify(n.name)},`);

  const importBlock =
    imports.size > 0
      ? `import type {\n${[...imports].sort().map((name) => `  ${name},`).join("\n")}\n} from "./index";\n\n`
      : "";

  const missingBlock =
    missing.length > 0
      ? `// Schema references without a matching declaration in index.ts (mapped to unknown):\n${missing
          .map((item) => `// - ${item}`)
          .join("\n")}\n\n`
      : "";

  const content =
    `// AUTO-GENERATED FILE. DO NOT EDIT BY HAND.\n` +
    `// Source: src/protocol/index.ts (PROTOCOL_SCHEMA.methods / notifications).\n` +
    `// Regenerate: npm run generate:ts ; verify: npm run generate:ts -- --check\n\n` +
    importBlock +
    missingBlock +
    `export const METHOD_NAMES = [\n${methodNames.join("\n")}\n] as const;\n` +
    `export type MethodName = (typeof METHOD_NAMES)[number];\n\n` +
    `export const NOTIFICATION_NAMES = [\n${notificationNames.join("\n")}\n] as const;\n` +
    `export type NotificationName = (typeof NOTIFICATION_NAMES)[number];\n\n` +
    `export interface MethodBinding<Params, Result> {\n  params: Params;\n  result: Result;\n}\n\n` +
    `export type MethodSchemaMap = {\n${methodLines.join("\n")}\n};\n\n` +
    `export type NotificationSchemaMap = {\n${notificationLines.join("\n")}\n};\n\n` +
    `export type ParamsOf<M extends MethodName> = MethodSchemaMap[M]["params"];\n` +
    `export type ResultOf<M extends MethodName> = MethodSchemaMap[M]["result"];\n` +
    `export type ParamsOfNotification<N extends NotificationName> = NotificationSchemaMap[N];\n`;

  return { content, missing };
}

function printDiff(generated: string, disk: string): void {
  const a = generated.split("\n");
  const b = disk.split("\n");
  console.error(`MISMATCH: ${OUTPUT_REL} is out of date.`);
  console.error(`  generated: ${a.length} lines; on disk: ${b.length} lines.`);
  let shown = 0;
  for (let i = 0; i < Math.max(a.length, b.length) && shown < 12; i++) {
    if (a[i] !== b[i]) {
      console.error(`  L${i + 1} generated: ${JSON.stringify(a[i] ?? "<missing>")}`);
      console.error(`  L${i + 1} on disk  : ${JSON.stringify(b[i] ?? "<missing>")}`);
      shown++;
    }
  }
  if (shown >= 12) console.error("  ... diff truncated (first 12 differences shown).");
  console.error("Run `npm run generate:ts` to refresh the generated file.");
}

function main(): void {
  const indexSource = readFileSync(INDEX_FILE, "utf8");
  const { content, missing } = buildContent(collectExportedTypes(indexSource));

  if (process.argv.includes("--check")) {
    const disk = existsSync(OUTPUT_FILE) ? readFileSync(OUTPUT_FILE, "utf8") : "";
    if (disk !== content) {
      printDiff(content, disk);
      process.exitCode = 1;
      return;
    }
    console.log(
      `OK: ${OUTPUT_REL} matches PROTOCOL_SCHEMA (${PROTOCOL_SCHEMA.methods.length} methods, ` +
        `${PROTOCOL_SCHEMA.notifications.length} notifications, ${missing.length} unresolved refs).`,
    );
    return;
  }

  writeFileSync(OUTPUT_FILE, content, "utf8");
  console.log(
    `OK: wrote ${OUTPUT_REL} (${PROTOCOL_SCHEMA.methods.length} methods, ` +
      `${PROTOCOL_SCHEMA.notifications.length} notifications, ${missing.length} unresolved refs mapped to unknown).`,
  );
  for (const item of missing) console.log(`  note: ${item} -> unknown`);
}

main();
