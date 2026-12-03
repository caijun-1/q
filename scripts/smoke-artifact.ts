// 冒烟测试：产物能力声明（T16）。
//   - 声明合法性：key/kind/contract/tint/icon/flags 各自校验
//   - 核心：云端能力位（room/db/user/mcp/...）一律拒绝并解释「为什么需要云端」
//   - files 越界拒绝、缺失文件不丢而给 warning
//   - scope 覆盖：workspace 优先于 data，同名 key 只返回一条
//   - 坏 JSON 隔离：单条坏不拖垮整表
//   - remove：删不存在返回 removed:false
// 全程 os.tmpdir 临时目录，不联网、不启动真实 server。
// 运行：npm run smoke:artifact
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "q-artifact-"));
const dataDir = path.join(tmpRoot, "data");
const workspace = path.join(tmpRoot, "ws");
process.env.FUSION_DATA_DIR = dataDir;
await fs.mkdir(workspace, { recursive: true });

const { createArtifactRoutes, ARTIFACT_ERROR, unsupportedCapabilityMessage } =
  await import("../src/kernel/routes/artifact");
const { artifactsDir, workspaceArtifactsDir } = await import("../src/kernel/paths");
const { METHODS } = await import("../src/protocol/index");
const { hintFor } = await import("../src/kernel/messages");

/* ---------------- 最小 RpcDeps 桩：只提供 artifact 路由用到的两个能力 ---------------- */
function makeDeps() {
  return {
    dataDir: () => dataDir,
    currentCwd: () => workspace,
    // 其余字段 artifact 路由不会用到，用占位即可（RouteMap 只碰 currentCwd/dataDir）。
    respond: () => {},
    respondError: () => {},
    notify: () => {},
    tools: undefined as never,
    plugins: undefined as never,
    memory: undefined as never,
    features: undefined as never,
    reloadMcp: async () => {},
    mcpList: async () => [],
    abortTurn: () => false,
    registerToolSource: () => {},
    registerPromptSection: () => {},
    registerToolGuard: () => {},
    registerPreflightGuard: () => {},
    setPlanGate: () => {},
  };
}

const routes = createArtifactRoutes(makeDeps() as never);
const list = routes[METHODS.ARTIFACT_LIST];
const declare = routes[METHODS.ARTIFACT_DECLARE];
const remove = routes[METHODS.ARTIFACT_REMOVE];

/** 合法声明的脚手架。 */
function goodDeclaration(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: "quarterly-deck",
    title: "季度汇报",
    kind: "slides",
    contract: "q-1.0",
    capabilities: { downloads: true },
    ...overrides,
  };
}

/* ================= 1) 合法声明 ================= */
{
  const res = (await declare({ declaration: goodDeclaration() })) as {
    ok: boolean;
    artifact: { key: string; createdAt: string; scope: string };
  };
  assert(res.ok === true, `合法声明应成功：${JSON.stringify(res)}`);
  assert(res.artifact.key === "quarterly-deck", "key 应回显");
  assert(typeof res.artifact.createdAt === "string" && res.artifact.createdAt.length > 0, "createdAt 应自动补上");
  assert(res.artifact.scope === "workspace", "缺省 scope 应为 workspace");
  const file = path.join(workspaceArtifactsDir(workspace), "quarterly-deck.artifact.json");
  const onDisk = JSON.parse(await fs.readFile(file, "utf8"));
  assert(onDisk.key === "quarterly-deck", "声明应落盘到 .q/artifacts/");
  console.log("OK 1: 合法声明落盘，createdAt 自动补，scope 缺省 workspace");
}

/* ================= 2) kind 非法 ================= */
{
  const res = (await declare({ declaration: goodDeclaration({ kind: "video" }) })) as { ok: boolean; code: string };
  assert(res.ok === false && res.code === ARTIFACT_ERROR.INVALID_KIND, `kind 非法应拒：${JSON.stringify(res)}`);
  console.log("OK 2: kind 不在枚举 → artifact_invalid_kind");
}

/* ================= 3) key 非法 ================= */
{
  for (const bad of ["BadKey", "has space", "a".repeat(65), "中文字"]) {
    const res = (await declare({ declaration: goodDeclaration({ key: bad }) })) as { ok: boolean; code: string };
    assert(res.ok === false && res.code === ARTIFACT_ERROR.INVALID_KEY, `key「${bad}」应拒`);
  }
  console.log("OK 3: 大写/空格/超长/中文 key → artifact_invalid_key");
}

/* ================= 4) 云端能力位一律拒绝并解释 ================= */
{
  for (const cap of ["room", "db", "user", "mcp", "sample", "paste", "artifact"]) {
    const res = (await declare({
      declaration: goodDeclaration({ capabilities: { downloads: true, [cap]: {} } }),
    })) as { ok: boolean; code: string; message: string };
    assert(res.ok === false, `${cap} 应被拒`);
    assert(res.code === ARTIFACT_ERROR.UNSUPPORTED_CAPABILITY, `${cap} 拒绝码应为 unsupported：${res.code}`);
    assert(
      res.message.includes("本地应用") || res.message.includes("云端"),
      `${cap} 的拒绝信息应解释「为什么需要云端」：${res.message}`,
    );
  }
  console.log("OK 4: room/db/user/mcp/sample/paste/artifact 全拒，且 message 解释原因");
}

/* ================= 5) tint / icon / flag 不在允许列表 ================= */
{
  const badTint = (await declare({ declaration: goodDeclaration({ tint: "magenta" }) })) as { ok: boolean; code: string };
  assert(badTint.ok === false && badTint.code === ARTIFACT_ERROR.INVALID_TINT, "非法 tint 应拒");
  const badIcon = (await declare({ declaration: goodDeclaration({ icon: "rocket" }) })) as { ok: boolean; code: string };
  assert(badIcon.ok === false && badIcon.code === ARTIFACT_ERROR.INVALID_ICON, "非法 icon 应拒");
  const badFlag = (await declare({
    declaration: goodDeclaration({ capabilities: { flags: ["live_sync"] } }),
  })) as { ok: boolean; code: string };
  assert(badFlag.ok === false && badFlag.code === ARTIFACT_ERROR.UNSUPPORTED_FLAG, "非法 flag 应拒");
  console.log("OK 5: 非法 tint/icon/flag 各自拒绝");
}

/* ================= 6) files 越界 ================= */
{
  const res = (await declare({
    declaration: goodDeclaration({ files: ["../outside.txt"] }),
  })) as { ok: boolean; code: string };
  assert(res.ok === false && res.code === ARTIFACT_ERROR.FILES_OUTSIDE_WORKSPACE, `越界应拒：${JSON.stringify(res)}`);
  console.log("OK 6: files 含 ../ 越界 → artifact_files_outside_workspace");
}

/* ================= 7) files 缺失 → ok 但给 warning ================= */
{
  const res = (await declare({
    declaration: goodDeclaration({ key: "missing-file", files: ["not-yet.pptx"] }),
  })) as { ok: boolean; warnings?: string[] };
  assert(res.ok === true, "缺失文件不应让声明失败（产物可先声明后生成）");
  assert(Array.isArray(res.warnings) && res.warnings.length === 1, "应有 warning 说明文件缺失");
  assert(res.warnings![0].includes("not-yet.pptx"), "warning 应点名缺失文件");
  console.log("OK 7: files 缺失不失败，但给出 warning 并保留声明");
}

/* ================= 8) scope 覆盖：workspace 优先于 data ================= */
{
  // data 作用域声明同名 key
  const dataRes = (await declare({
    declaration: goodDeclaration({ title: "data 版标题" }),
    scope: "data",
  })) as { ok: boolean };
  assert(dataRes.ok === true, "data 作用域声明应成功");
  // workspace 作用域已在上一步声明过同名 key（quarterly-deck，title=季度汇报）
  const listRes = (await list({})) as { artifacts: Array<{ key: string; title: string; scope: string }> };
  const match = listRes.artifacts.filter((a) => a.key === "quarterly-deck");
  assert(match.length === 1, `同名 key 应只返回一条，实际 ${match.length}`);
  assert(match[0].scope === "workspace", "同名 key 应以 workspace 为准");
  assert(match[0].title === "季度汇报", "workspace 的标题应覆盖 data 的");
  console.log("OK 8: 同名 key 时 workspace 覆盖 data，list 只返回一条");
}

/* ================= 9) 坏 JSON 隔离 ================= */
{
  await fs.mkdir(workspaceArtifactsDir(workspace), { recursive: true });
  await fs.writeFile(path.join(workspaceArtifactsDir(workspace), "broken.artifact.json"), "{ 这不是 JSON", "utf8");
  const listRes = (await list({})) as {
    artifacts: Array<{ key: string }>;
    errors: Array<{ path: string; message: string }>;
  };
  assert(Array.isArray(listRes.errors) && listRes.errors.length === 1, `坏 JSON 应进 errors：${JSON.stringify(listRes.errors)}`);
  assert(listRes.errors[0].path.includes("broken.artifact.json"), "error 应指出坏文件路径");
  assert(listRes.artifacts.some((a) => a.key === "quarterly-deck"), "坏 JSON 不应拖垮其它产物");
  console.log("OK 9: 坏 JSON 隔离进 errors，其它产物照常返回");
}

/* ================= 10) remove ================= */
{
  const removed = (await remove({ key: "quarterly-deck" })) as { removed: boolean };
  assert(removed.removed === true, "存在的 key 应删除成功");
  const again = (await remove({ key: "quarterly-deck" })) as { removed: boolean };
  assert(again.removed === false, "不存在的 key 应 removed:false");
  console.log("OK 10: remove 生效，删不存在返回 removed:false");
}

/* ================= 11) unsupportedCapabilityMessage 单测 ================= */
{
  const msg = unsupportedCapabilityMessage("room");
  assert(msg.includes("云端") && msg.includes("room"), "room 的文案应含「云端」与能力名");
  const unknown = unsupportedCapabilityMessage("teleport");
  assert(unknown.includes("不认识"), "未知能力位应说「不认识」而非「不支持」");
  console.log("OK 11: unsupportedCapabilityMessage 对已知/未知能力位都给出解释");
}

/* ================= 12) 错误码有对应 hint ================= */
{
  for (const code of Object.values(ARTIFACT_ERROR)) {
    const hint = hintFor(code);
    assert(hint !== undefined, `错误码 ${code} 应有 hint 文案`);
  }
  console.log("OK 12: 所有 artifact 错误码在 ERROR_HINTS 里都有 hint");
}

console.log("OK: artifact 能力声明（校验 / 云端位拒绝 / 越界 / scope 覆盖 / 坏 JSON 隔离 / remove / hint）全部通过。");
