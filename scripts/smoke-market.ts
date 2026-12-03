// 冒烟测试：扩展市场（P0-1 / P0-2 / P0-3）。
//   - 索引逐条校验：4 坏 1 好、整体非法不抛、单条坏不拖垮
//   - D2：工作区索引 > 数据目录索引 > 空索引（且不落副本）
//   - 安装：两阶段 + 失败零变更 + 版本冲突需 force + install≠enable
//   - 启停：in-stalled.json 为唯一事实源（D1），无需重启进程；plugin 工具随启停增减
//   - D1：旧 plugins.json 一次性迁移（.bak），迁移后不再被写入
//   - D6：索引明文 env 被拒、mcp.json 只落 ${ENV:NAME} 引用、DTO 掩码
//   - mcp：enabled 开关使 connectAll 跳过停用 server（不 spawn）
//   - sync：离线优雅降级 stale=true，且不动安装态
// 全程使用 os.tmpdir 临时目录 + FUSION_DATA_DIR 隔离，不联网、不启动真实 server。
// 运行：npm run smoke:market
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

/** 隔离数据目录必须在构造任何内核对象之前设置。 */
const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "q-market-"));
const dataDir = path.join(tmpRoot, "data");
const workspace = path.join(tmpRoot, "ws");
process.env.FUSION_DATA_DIR = dataDir;
await fs.mkdir(workspace, { recursive: true });

const { MarketStore, validateIndexEntries } = await import("../src/kernel/market");
const { PluginHost } = await import("../src/kernel/plugins");
const { ToolRuntime } = await import("../src/kernel/tools");
const { McpManager, loadMcpConfig, maskEnv, resolveEnvRefs, ENV_REF_RE } = await import("../src/kernel/mcp");
const { loadFeatureFlags, featureOn } = await import("../src/kernel/features");
const { marketInstalledPath, marketIndexPath, marketItemsDir, workspaceMarketIndex } =
  await import("../src/kernel/paths");
const { RpcServer } = await import("../src/kernel/rpc");
const { METHODS } = await import("../src/protocol/index");

/* ---------------- fixture 构造 ---------------- */

async function writePluginItem(dir: string, id: string, version = "1.0.0"): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "manifest.json"),
    JSON.stringify({ id, name: id, type: "plugin", version, entry: "index.mjs" }, null, 2),
    "utf8",
  );
  const toolName = `tool_${id.replace(/[^a-z0-9]/g, "_")}`;
  await fs.writeFile(
    path.join(dir, "index.mjs"),
    [
      `export const id = ${JSON.stringify(id)};`,
      `export const name = ${JSON.stringify(id)};`,
      `export const version = ${JSON.stringify(version)};`,
      "export function register(ctx) {",
      "  ctx.registerTool({",
      `    name: ${JSON.stringify(toolName)},`,
      '    description: "smoke tool",',
      "    parameters: { type: \"object\", properties: {} },",
      '    run: async () => "ok",',
      "  });",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
}

async function writeSkillItem(dir: string, id: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "SKILL.md"),
    ["---", `id: ${id}`, `name: ${id} skill`, "version: 1.2.0", "description: smoke skill", "---", "", "# body", ""].join("\n"),
    "utf8",
  );
}

async function writeMcpItem(dir: string, id: string, serverName: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "manifest.json"),
    JSON.stringify(
      {
        id,
        name: id,
        type: "mcp",
        version: "1.0.0",
        server: {
          name: serverName,
          command: "definitely-not-a-real-command-q-smoke",
          args: ["--x"],
          // D6：明文值必须被改写成 ${ENV:NAME} 引用
          env: { SMOKE_TOKEN: "sk-should-not-be-written" },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
}

function badIndex(): unknown[] {
  return [
    // ① invalid_id
    { id: "Bad_ID", name: "bad id", type: "plugin", version: "1.0.0", source: { kind: "local-dir", path: "./a" } },
    // ② invalid_type
    { id: "bad-type", name: "bad type", type: "widget", version: "1.0.0", source: { kind: "local-dir", path: "./b" } },
    // ③ invalid_source（git 缺 url）
    { id: "bad-source", name: "bad source", type: "plugin", version: "1.0.0", source: { kind: "git" } },
    // ④ env_plaintext_in_index（D6）
    {
      id: "bad-env",
      name: "bad env",
      type: "mcp",
      version: "1.0.0",
      source: { kind: "local-dir", path: "./c" },
      permissions: { env: { TOKEN: "sk-plain-secret" } },
    },
    // ⑤ 唯一的好条目
    { id: "good-one", name: "good", type: "plugin", version: "1.0.0", source: { kind: "local-dir", path: "./good" }, entry: "index.mjs" },
  ];
}

const created: Array<{ mcp?: { closeAll(): void } }> = [];

try {
  /* ==================== 1) 索引逐条校验（N2） ==================== */
  {
    const { items, errors } = validateIndexEntries(badIndex(), tmpRoot);
    assert(items.length === 1 && items[0].id === "good-one", `应只保留 1 条好条目，实际 ${items.length}`);
    const codes = new Set(errors.map((e) => e.code));
    for (const code of ["invalid_id", "invalid_type", "invalid_source", "env_plaintext_in_index"]) {
      assert(codes.has(code as never), `缺错误码 ${code}（实际 ${[...codes].join(",")}）`);
    }
    assert(errors.length >= 4, `4 坏条目应至少 4 条错误，实际 ${errors.length}`);
    // duplicate_id 单独验证
    const dup = validateIndexEntries(
      [
        { id: "dup-x", type: "plugin", version: "1", source: { kind: "local-dir", path: "." } },
        { id: "dup-x", type: "skill", version: "1", source: { kind: "local-dir", path: "." } },
      ],
      tmpRoot,
    );
    assert(dup.errors.some((e) => e.code === "duplicate_id"), "重复 id 应报 duplicate_id（跨 type 也算）");
    console.log("OK 1: 索引 4 坏 1 好 / 单条坏不拖垮 / duplicate_id");
  }

  /* ==================== 2) 挂 store + 整体非法索引 ==================== */
  const tools = new ToolRuntime();
  const plugins = new PluginHost(tools);
  let reloadMcpCount = 0;
  const store = new MarketStore({
    dataDir,
    workspaceIndexPath: () => workspaceMarketIndex(workspace),
    plugins,
    reloadMcp: async () => {
      reloadMcpCount++;
    },
  });
  store.attachTo(plugins);
  await store.init();
  await plugins.init();

  {
    // D2：无任何索引 → empty
    const empty = await store.loadIndex();
    assert(empty.source.kind === "empty" && empty.items.length === 0, "无索引时应为空索引");

    // 数据目录索引（含 4 坏 1 好）
    await fs.mkdir(path.dirname(marketIndexPath(dataDir)), { recursive: true });
    await fs.writeFile(
      marketIndexPath(dataDir),
      JSON.stringify({ schemaVersion: 1, name: "smoke", items: badIndex() }, null, 2),
      "utf8",
    );
    const dataIndex = await store.loadIndex();
    assert(dataIndex.source.kind === "data" && dataIndex.items.length === 1, "数据目录索引应生效且只留好条目");

    // 工作区索引优先，且不改写数据目录索引
    await fs.mkdir(path.dirname(workspaceMarketIndex(workspace)), { recursive: true });
    const wsItems = [{ id: "ws-only", name: "ws", type: "skill", version: "2.0.0", source: { kind: "local-dir", path: "." } }];
    await fs.writeFile(workspaceMarketIndex(workspace), JSON.stringify({ schemaVersion: 1, items: wsItems }, null, 2), "utf8");
    const before = await fs.readFile(marketIndexPath(dataDir), "utf8");
    const wsIndex = await store.loadIndex();
    assert(wsIndex.source.kind === "workspace" && wsIndex.items[0]?.id === "ws-only", "工作区索引应最高优先");
    assert((await fs.readFile(marketIndexPath(dataDir), "utf8")) === before, "工作区索引不应落副本到数据目录");

    // 整体非法 → 空列表 + index_invalid，不抛
    await fs.writeFile(workspaceMarketIndex(workspace), "{ this is not json", "utf8");
    const broken = await store.loadIndex();
    assert(broken.items.length === 0, "非法索引应返回空列表");
    assert(broken.errors.some((e) => e.code === "index_invalid"), "非法索引应报 index_invalid");
    // 恢复干净状态：删掉工作区索引
    await fs.rm(workspaceMarketIndex(workspace), { force: true });
    console.log("OK 2: D2 三档优先级 + 整体非法索引降级不抛");
  }

  /* ==================== 3) 安装 plugin：install≠enable ==================== */
  const pluginSrc = path.join(tmpRoot, "src-plugin");
  await writePluginItem(pluginSrc, "good-plugin");
  {
    // 让数据目录索引也包含该条目，验证 list 的索引 ∩ 安装态合并视图
    await fs.writeFile(
      marketIndexPath(dataDir),
      JSON.stringify(
        {
          schemaVersion: 1,
          items: [
            ...badIndex(),
            { id: "good-plugin", name: "good-plugin", type: "plugin", version: "1.0.0", source: { kind: "local-dir", path: "./src-plugin" }, entry: "index.mjs" },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );
    const result = await store.install({ path: pluginSrc });
    assert(result.ok, `plugin 安装应成功：${JSON.stringify(result.error)}`);
    const record = store.getInstalled("good-plugin");
    assert(!!record, "installed.json 应有记录");
    assert(record!.enabled === false, "install 不应自动启用（install≠enable）");
    assert(
      await fs
        .stat(path.join(marketItemsDir(dataDir), "good-plugin", "index.mjs"))
        .then(() => true)
        .catch(() => false),
      "条目应落到 market/items/<id>",
    );
    // 宿主已重扫，但未启用 → 不出现在插件工具集
    const listed = plugins.list().find((p) => p.id === "good-plugin");
    assert(!!listed && listed!.enabled === false, "安装后插件应为未启用");
    assert(!tools.has("tool_good_plugin"), "未启用时不应注册插件工具");
    // list 合并视图：索引 + 安装态 → both
    const view = await store.list();
    const merged = view.items.find((i) => i.id === "good-plugin");
    assert(!!merged && merged!.status === "both" && merged!.installed && merged!.enabled === false, `合并视图应 both：${JSON.stringify(merged)}`);
    console.log("OK 3: 安装 plugin 成功、落位正确、install≠enable、list 合并视图 both");
  }

  /* ==================== 4) 启停无需重启（D1） ==================== */
  {
    const on = await store.setEnabled("good-plugin", true);
    assert(on.ok, "启用应成功");
    assert(store.isEnabled("good-plugin"), "installed.json 应记录 enabled=true");
    assert(tools.has("tool_good_plugin"), "启用后插件工具应注册进运行时（无需重启）");
    assert(plugins.list().find((p) => p.id === "good-plugin")!.enabled === true, "plugin/list 应显示已启用");

    const off = await store.setEnabled("good-plugin", false);
    assert(off.ok, "停用应成功");
    assert(!tools.has("tool_good_plugin"), "停用后插件工具应消失");
    assert(plugins.list().find((p) => p.id === "good-plugin")!.enabled === false, "plugin/list 应显示已停用");

    // 重启进程（重建 store/plugins）后启用态不丢
    const tools2 = new ToolRuntime();
    const plugins2 = new PluginHost(tools2);
    const store2 = new MarketStore({ dataDir, plugins: plugins2, reloadMcp: async () => {} });
    store2.attachTo(plugins2);
    await store2.init();
    await plugins2.init();
    assert(!plugins2.list().find((p) => p.id === "good-plugin")!.enabled, "重启后停用态应保持");
    await store2.setEnabled("good-plugin", true);
    assert(tools2.has("tool_good_plugin"), "重启后启用仍生效");
    await store2.setEnabled("good-plugin", false);
    console.log("OK 4: 启停即时生效（无需重启）+ 重启后启用态不丢");
  }

  /* ==================== 5) 版本冲突 + force ==================== */
  {
    const same = await store.install({ path: pluginSrc });
    assert(!same.ok && same.error?.code === "version_conflict", `同版本应拒：${JSON.stringify(same)}`);

    const newerSrc = path.join(tmpRoot, "src-plugin-v2");
    await writePluginItem(newerSrc, "good-plugin", "2.0.0");
    const noForce = await store.install({ path: newerSrc });
    assert(!noForce.ok && noForce.error?.code === "version_conflict", "异版本无 force 应拒");

    const forced = await store.install({ path: newerSrc, force: true });
    assert(forced.ok && store.getInstalled("good-plugin")!.version === "2.0.0", "force 应覆盖到 2.0.0");
    console.log("OK 5: 同版本拒装 / 异版本需 force / force 覆盖生效");
  }

  /* ==================== 6) 安装失败零变更（N4） ==================== */
  {
    const installedBefore = await fs.readFile(marketInstalledPath(dataDir), "utf8");
    const itemsBefore = (await fs.readdir(marketItemsDir(dataDir))).sort();

    const missing = await store.install({ path: path.join(tmpRoot, "no-such-dir") });
    assert(!missing.ok && missing.error?.code === "source_missing", `缺目录应 source_missing：${JSON.stringify(missing)}`);

    const badSrc = path.join(tmpRoot, "src-no-manifest");
    await fs.mkdir(badSrc, { recursive: true });
    await fs.writeFile(path.join(badSrc, "readme.txt"), "no manifest here", "utf8");
    const noManifest = await store.install({ path: badSrc });
    assert(!noManifest.ok && noManifest.error?.code === "manifest_missing", `缺 manifest 应拒：${JSON.stringify(noManifest)}`);

    // entry 缺失：manifest 声明了不存在的入口
    const badEntrySrc = path.join(tmpRoot, "src-bad-entry");
    await fs.mkdir(badEntrySrc, { recursive: true });
    await fs.writeFile(
      path.join(badEntrySrc, "manifest.json"),
      JSON.stringify({ id: "bad-entry", name: "bad", type: "plugin", version: "1.0.0", entry: "nope.mjs" }),
      "utf8",
    );
    const badEntry = await store.install({ path: badEntrySrc });
    assert(!badEntry.ok && badEntry.error?.code === "entry_missing", `缺入口应 entry_missing：${JSON.stringify(badEntry)}`);

    const installedAfter = await fs.readFile(marketInstalledPath(dataDir), "utf8");
    const itemsAfter = (await fs.readdir(marketItemsDir(dataDir))).sort();
    assert(installedAfter === installedBefore, "失败后 installed.json 应零变更");
    assert(JSON.stringify(itemsAfter) === JSON.stringify(itemsBefore), `失败后 items 目录应零变更：${itemsAfter.join(",")}`);
    assert(!itemsAfter.some((n) => n.startsWith(".tmp-")), "失败后不应残留 .tmp 中间目录");
    console.log("OK 6: 失败零变更（source_missing / manifest_missing / entry_missing）");
  }

  /* ==================== 7) skill 安装 + 三类型齐备 ==================== */
  {
    const skillSrc = path.join(tmpRoot, "src-skill");
    await writeSkillItem(skillSrc, "good-skill");
    const result = await store.install({ path: skillSrc });
    assert(result.ok, `skill 安装应成功：${JSON.stringify(result.error)}`);
    assert(result.item?.type === "skill" && result.item!.enabled === false, "skill 也应 install≠enable");
    assert(
      await fs
        .stat(path.join(marketItemsDir(dataDir), "good-skill", "SKILL.md"))
        .then(() => true)
        .catch(() => false),
      "SKILL.md 应落位（T03 的 SkillRegistry 扫描它）",
    );
    const enabled = await store.setEnabled("good-skill", true);
    assert(enabled.ok && store.isEnabled("good-skill"), "skill 启停应落 installed.json");
    console.log("OK 7: skill 安装落位 + 启停（installed.json 承载体）");
  }

  /* ==================== 8) mcp 安装 / 停用跳过 / D6 ==================== */
  {
    const mcpSrc = path.join(tmpRoot, "src-mcp");
    await writeMcpItem(mcpSrc, "good-mcp", "smoke-server");
    const result = await store.install({ path: mcpSrc });
    assert(result.ok, `mcp 安装应成功：${JSON.stringify(result.error)}`);
    assert(result.requiresNewSession === true, "mcp 安装应提示需要新会话（R2）");

    const config = await loadMcpConfig(path.join(dataDir, "mcp.json"));
    const server = config.servers["smoke-server"];
    assert(!!server, "mcp.json 应写入 server");
    assert(server.enabled === false, "install≠enable：server 应为停用");
    assert(ENV_REF_RE.test(server.env?.SMOKE_TOKEN ?? ""), `mcp.json 的 env 必须是引用：${JSON.stringify(server.env)}`);
    assert(reloadMcpCount >= 1, "mcp 安装后应触发重连");

    // 停用的 server 不参与连接（不 spawn、不产生错误）
    const manager = await McpManager.connectAll(config, 300);
    created.push({ mcp: manager });
    assert(manager.serverNames.length === 0 && manager.errors.length === 0, "停用 server 应被 connectAll 跳过");
    manager.closeAll();

    // 启用 → enabled 字段清除 + 再次重连
    const before = reloadMcpCount;
    const on = await store.setEnabled("good-mcp", true);
    assert(on.ok, "mcp 启用应成功");
    const config2 = await loadMcpConfig(path.join(dataDir, "mcp.json"));
    assert(config2.servers["smoke-server"].enabled === undefined, "启用后应清掉 enabled 字段（缺省即启用）");
    assert(reloadMcpCount > before, "启停 mcp 应触发重连");
    await store.setEnabled("good-mcp", false);

    // D6：installed.json / mcp.json 都不含明文密钥
    const installedText = await fs.readFile(marketInstalledPath(dataDir), "utf8");
    const mcpText = await fs.readFile(path.join(dataDir, "mcp.json"), "utf8");
    assert(!installedText.includes("sk-should-not-be-written"), "installed.json 不得含密钥明文");
    assert(!mcpText.includes("sk-should-not-be-written"), "mcp.json 也不得含密钥明文（只存引用）");
    // 索引明文 env 条目：在 store.list 的 errors 里以 env_plaintext_in_index 暴露
    const view = await store.list();
    assert(
      view.errors.some((e) => e.code === "env_plaintext_in_index"),
      "索引明文 env 条目应报 env_plaintext_in_index",
    );
    // DTO 掩码
    assert(maskEnv({ A: "secret" })?.A === "***", "maskEnv 应掩码值");
    // spawn 期解析引用
    assert(resolveEnvRefs({ A: "${ENV:SMOKE_MARKET_T02}" }, { SMOKE_MARKET_T02: "v" }).A === "v", "应解析 ${ENV:NAME}");
    assert(resolveEnvRefs({ A: "${ENV:SMOKE_MISSING_T02}" }, {}).A === undefined, "未定义变量应丢弃该键");
    console.log("OK 8: mcp 安装 / 停用跳过 / enabled 开关 / D6 引用与掩码");
  }

  /* ==================== 9) 卸载 ==================== */
  {
    const removed = await store.remove("good-skill");
    assert(removed.ok, "卸载 skill 应成功");
    assert(!store.getInstalled("good-skill"), "installed.json 应删除记录");
    assert(
      !(await fs
        .stat(path.join(marketItemsDir(dataDir), "good-skill"))
        .then(() => true)
        .catch(() => false)),
      "卸载后条目目录应删除",
    );
    const missing = await store.remove("never-installed");
    assert(!missing.ok && missing.error?.code === "invalid_id", "卸载未安装条目应报错");
    console.log("OK 9: 卸载清理记录 + 目录");
  }

  /* ==================== 10) D1：旧 plugins.json 一次性迁移 ==================== */
  {
    const d1Dir = path.join(tmpRoot, "d1-data");
    await fs.mkdir(path.join(d1Dir, "plugins"), { recursive: true });
    await writePluginItem(path.join(d1Dir, "plugins", "legacy-flat.mjs.tmpdir"), "legacy-flat");
    // 平铺插件文件（旧形态）
    await fs.writeFile(
      path.join(d1Dir, "plugins", "legacy-flat.mjs"),
      [
        'export const id = "legacy-flat";',
        'export const name = "legacy flat";',
        "export function register(ctx) {",
        '  ctx.registerTool({ name: "tool_legacy_flat", description: "x", parameters: { type: "object", properties: {} }, run: async () => "ok" });',
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    await fs.writeFile(path.join(d1Dir, "plugins.json"), JSON.stringify({ enabled: ["legacy-flat"] }, null, 2), "utf8");

    const d1Tools = new ToolRuntime();
    const d1Plugins = new PluginHost(d1Tools, path.join(d1Dir, "plugins"), path.join(d1Dir, "plugins.json"), {
      marketItemsDir: path.join(d1Dir, "market", "items"),
    });
    const d1Store = new MarketStore({ dataDir: d1Dir, plugins: d1Plugins, reloadMcp: async () => {} });
    d1Store.attachTo(d1Plugins);
    await d1Store.init();
    await d1Plugins.init();

    assert(d1Store.getInstalled("legacy-flat")?.enabled === true, "迁移应把 legacy 平铺插件写入 installed.json 并保留启用态");
    assert(d1Tools.has("tool_legacy_flat"), "迁移后旧插件仍应被激活（无回归）");
    assert(!(await fs.stat(path.join(d1Dir, "plugins.json")).then(() => true).catch(() => false)), "plugins.json 应被移走");
    assert(
      await fs
        .stat(path.join(d1Dir, "plugins.json.migrated.bak"))
        .then(() => true)
        .catch(() => false),
      "应留下 plugins.json.migrated.bak",
    );

    // 迁移后 plugin/set 不再写 plugins.json，只写 installed.json
    const textBefore = await fs.readFile(path.join(d1Dir, "market", "installed.json"), "utf8");
    const ok = await d1Plugins.setEnabled("legacy-flat", false);
    assert(ok, "plugin/set 应成功");
    assert(!d1Tools.has("tool_legacy_flat"), "停用后工具应消失");
    const textAfter = await fs.readFile(path.join(d1Dir, "market", "installed.json"), "utf8");
    assert(textBefore !== textAfter && textAfter.includes('"legacy-flat"'), "plugin/set 应写 installed.json");
    assert(!(await fs.stat(path.join(d1Dir, "plugins.json")).then(() => true).catch(() => false)), "迁移后不得重建 plugins.json");
    console.log("OK 10: D1 一次性迁移（.bak）+ plugin/set 落到 installed.json、不再写 plugins.json");
  }

  /* ==================== 11) sync 离线降级 / 成功落库 ==================== */
  {
    const installedBefore = await fs.readFile(marketInstalledPath(dataDir), "utf8");
    const offlineStore = new MarketStore({
      dataDir,
      plugins,
      reloadMcp: async () => {},
      fetchImpl: (async () => {
        throw new Error("network down");
      }) as unknown as typeof fetch,
    });
    await offlineStore.init();
    const failed = await offlineStore.sync({ url: "https://example.invalid/index.json" });
    assert(!failed.ok && failed.stale === true, "离线同步应 ok:false + stale:true");
    assert(!!failed.error?.message, "离线同步应带可读错误");
    assert((await fs.readFile(marketInstalledPath(dataDir), "utf8")) === installedBefore, "同步失败不得改动安装态");

    const okStore = new MarketStore({
      dataDir,
      plugins,
      reloadMcp: async () => {},
      fetchImpl: (async () =>
        new Response(JSON.stringify({ schemaVersion: 1, name: "remote", items: badIndex() }), {
          status: 200,
          headers: { "content-type": "application/json", etag: "abc" },
        })) as unknown as typeof fetch,
    });
    await okStore.init();
    const synced = await okStore.sync({ url: "https://example.invalid/index.json" });
    assert(synced.ok && synced.imported === 1, `同步应只落 1 条好条目：${JSON.stringify(synced)}`);
    assert(!!synced.lastSyncAt && synced.stale === false, "同步成功应带 lastSyncAt 且非 stale");
    const after = await okStore.loadIndex();
    assert(after.source.kind === "data" && after.items[0]?.id === "good-one", "同步结果应落到数据目录索引");
    assert((await fs.readFile(marketInstalledPath(dataDir), "utf8")) === installedBefore, "同步成功也不得改动安装态");
    console.log("OK 11: sync 离线降级 stale（不动安装态）+ 成功落库（只落好条目）");
  }

  /* ==================== 12) validate（作者自检，只读） ==================== */
  {
    const badIndexDir = path.join(tmpRoot, "badindex");
    await fs.mkdir(badIndexDir, { recursive: true });
    await fs.writeFile(
      path.join(badIndexDir, "index.json"),
      JSON.stringify({ schemaVersion: 1, items: badIndex() }, null, 2),
      "utf8",
    );
    const bad = await store.validate(badIndexDir);
    assert(!bad.ok && bad.errors.length >= 4, `validate 目录索引应报多条错误：${JSON.stringify(bad.errors.map((e) => e.code))}`);
    const single = await store.validate(pluginSrc);
    assert(single.ok && single.items.length === 1, `validate 单条目目录应通过：${JSON.stringify(single.errors)}`);
    const missing = await store.validate(path.join(tmpRoot, "nope"));
    assert(!missing.ok && missing.errors[0].code === "index_missing", "validate 不存在路径应 index_missing");
    console.log("OK 12: validate 只读诊断（目录 / 单条目 / 不存在）");
  }

  /* ==================== 13) RPC 端到端（接缝 + 真实 JSON-RPC 帧） ==================== */
  {
    const frames: Array<Record<string, unknown>> = [];
    const server = new RpcServer((msg) => frames.push(msg as Record<string, unknown>));
    const call = async (id: number, method: string, params?: unknown) => {
      await server.handle(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      const frame = frames.find((f) => f.id === id) as
        | { result?: Record<string, unknown>; error?: { code: number; message: string } }
        | undefined;
      assert(!!frame, `方法 ${method} 应有响应帧`);
      return frame!;
    };

    const list1 = await call(1, METHODS.MARKET_LIST, {});
    assert(!!list1.result && Array.isArray(list1.result.items), "market/list 应返回 items 数组");
    assert(!!list1.result!.source, "market/list 应回传 source（D2）");

    // 索引里登记该条目，验证 RPC 侧的「索引 + 安装态」合并视图
    await fs.writeFile(
      marketIndexPath(dataDir),
      JSON.stringify(
        {
          schemaVersion: 1,
          items: [
            { id: "rpc-plugin", name: "rpc-plugin", type: "plugin", version: "1.0.0", source: { kind: "local-dir", path: "./src-rpc-plugin" } },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    const rpcPluginSrc = path.join(tmpRoot, "src-rpc-plugin");
    await writePluginItem(rpcPluginSrc, "rpc-plugin");
    const install = await call(2, METHODS.MARKET_INSTALL, { path: rpcPluginSrc });
    assert(install.result?.ok === true, `market/install（RPC）应成功：${JSON.stringify(install.result ?? install.error)}`);
    assert((install.result?.item as { enabled?: boolean } | undefined)?.enabled === false, "RPC 安装也不应自动启用");

    const list2 = await call(3, METHODS.MARKET_LIST, { type: "plugin" });
    const item = (list2.result!.items as Array<{ id: string; status: string }>).find((i) => i.id === "rpc-plugin");
    assert(!!item && item.status === "both", "安装后 list 应显示 both");

    const setOn = await call(4, METHODS.MARKET_SET, { id: "rpc-plugin", enabled: true });
    assert(setOn.result?.ok === true, "market/set 启用应成功");
    const remove = await call(5, METHODS.MARKET_REMOVE, { id: "rpc-plugin" });
    assert(remove.result?.ok === true, "market/remove 应成功");

    const badFlag = await call(6, METHODS.MARKET_SET, { id: "", enabled: true });
    assert(badFlag.result?.ok === false, "缺 id 应返回 ok:false（不抛 JSON-RPC error）");

    const validateRpc = await call(7, METHODS.MARKET_VALIDATE, { path: pluginSrc });
    assert(validateRpc.result?.ok === true, "market/validate 应通过");

    // mcp 条目：安装后应出现在 mcp/list（停用 → 未连接、不 spawn）
    const mcpList = await call(8, METHODS.MCP_LIST, {});
    const servers = mcpList.result as unknown as Array<{ name: string; connected: boolean }>;
    const smokeServer = servers.find((s) => s.name === "smoke-server");
    assert(!!smokeServer, "mcp/list 应列出已安装的 server");
    assert(smokeServer!.connected === false, "停用的 server 不应处于连接态");
    server.stop();
    console.log("OK 13: 6 个 market 方法经真实 JSON-RPC 帧走通（含参数校验不抛错）+ mcp/list 可见停用条目");
  }

  /* ==================== 14) feature flag ==================== */
  {
    assert(featureOn(loadFeatureFlags({}), "market") === true, "market flag 默认应为 true");
    assert(loadFeatureFlags({ FUSION_FEATURE_MARKET: "0" }).market === false, "单项覆盖应可关闭 market");
    assert(loadFeatureFlags({ FUSION_FEATURES: "tool_search" }).market === true, "market 不应被 FUSION_FEATURES 白名单关掉");

    process.env.FUSION_FEATURE_MARKET = "0";
    const frames: Array<Record<string, unknown>> = [];
    const server = new RpcServer((msg) => frames.push(msg as Record<string, unknown>));
    await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: METHODS.MARKET_LIST, params: {} }));
    const frame = frames.find((f) => f.id === 1) as { result?: { errors?: Array<{ code: string }> } };
    assert(frame.result?.errors?.some((e) => e.code === "feature_disabled"), "flag 关闭时 market/list 应返回 feature_disabled");
    server.stop();
    delete process.env.FUSION_FEATURE_MARKET;
    console.log("OK 14: market flag 默认开 / 单项覆盖 / 关闭时 feature_disabled");
  }

  console.log("OK: 扩展市场（索引校验 / 安装零变更 / 版本冲突 / 启停 D1 / 索引 D2 / env D6 / 离线降级 / RPC 接线）全部通过。");
} finally {
  for (const item of created) item.mcp?.closeAll();
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}
