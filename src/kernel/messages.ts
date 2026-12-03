// 人话文案层（T18）：把机器可读的 code 翻译成「下一步做什么」，而不是再重复一遍失败。
//
// 为什么单独成模块：
//  1) 错误码散在 market / git / path-guard / skills / session 五处，文案如果跟着代码走，
//     同一类问题会出现五种说法；集中一处才能保证口径一致、能做 i18n。
//  2) 用户在失败现场最需要的不是"失败了"，而是「范围多大、有什么后果、能不能撤销、现在干嘛」。
//     所以每条 hint 必须写动作，不写情绪。
//  3) 这里只做翻译，不做判定：reversible 描述的是"这次操作一旦生效能否撤回"，
//     它决定 UI 要不要红字提醒，不参与任何权限判断。
import type { MarketErrorCode } from "../protocol/index";

/** 错误码 → 给人看的一句话建议。key 必须是机器可读 code（snake_case）。 */
export interface ErrorHint {
  /** 中文建议，一句话，可执行 */
  zh: string;
  /** 英文对照（i18n 用） */
  en: string;
  /** 是否可撤销；不可撤销的要在 UI 上显式标注 */
  reversible: boolean;
}

/**
 * MarketErrorCode 的运行时清单。
 * 类型只活在编译期，而冒烟测试需要真的遍历一遍；`satisfies` 配合下面的 Exclude 保证
 * 协议新增 code 而这里没跟上时编译直接失败，不会出现「测试跑绿但漏了一条」。
 */
export const MARKET_ERROR_CODES = [
  "index_missing",
  "index_invalid",
  "invalid_id",
  "invalid_type",
  "empty_version",
  "invalid_source",
  "entry_escape",
  "entry_missing",
  "duplicate_id",
  "env_plaintext_in_index",
  "source_missing",
  "manifest_missing",
  "version_conflict",
  "checksum_mismatch",
  "unsupported_type",
  "feature_disabled",
  "invalid_params",
  "io_error",
] as const satisfies readonly MarketErrorCode[];

type MissingMarketCode = Exclude<MarketErrorCode, (typeof MARKET_ERROR_CODES)[number]>;
const _codesComplete: MissingMarketCode extends never ? true : never = true;
void _codesComplete;

/**
 * 文案表。写法约定：
 *  - zh 先说「为什么会这样」，再说「改哪里 / 换什么动作」，不写「请重试」；
 *  - reversible=false 时 zh 必须交代后果（不可/无法/不能），否则用户会以为点一下就回去了；
 *  - en 是给人读的英文，不是中文拼音，也不留空。
 */
export const ERROR_HINTS = {
  /* ---------------- market：索引与条目校验 ---------------- */
  index_missing: {
    zh: "找不到市场索引：确认 .q/market.json 或数据目录下的 index.json 是否存在，路径不对就先改路径再同步。",
    en: "Market index not found: check .q/market.json or the data-dir index.json path before syncing again.",
    reversible: true,
  },
  index_invalid: {
    zh: "索引 JSON 解析失败：用 JSON 校验工具定位到具体行，修好 items 数组后重新 validate，别整表重写。",
    en: "The index JSON failed to parse: locate the offending line with a JSON validator and fix the items array.",
    reversible: true,
  },
  invalid_id: {
    zh: "条目 id 不合规：必须以小写字母或数字开头、2-64 位、只含 . _ -，改完再 validate 一次。",
    en: "Invalid item id: start with a lowercase letter or digit, 2-64 chars, only dots, underscores and dashes.",
    reversible: true,
  },
  invalid_type: {
    zh: "type 只能是 plugin、skill 或 mcp：把该条目的 type 字段改成三者之一后重新校验。",
    en: "type must be one of plugin, skill or mcp: correct that field in the entry and validate again.",
    reversible: true,
  },
  empty_version: {
    zh: "version 是空的：补一个形如 1.0.0 的语义化版本，市场靠它判断升级与冲突。",
    en: "version is empty: add a semantic version such as 1.0.0, which the market uses for upgrade checks.",
    reversible: true,
  },
  invalid_source: {
    zh: "source 配置不完整：kind=git 要 url，kind=local-dir 要 path，补全后重新自检。",
    en: "Incomplete source config: kind=git requires url, kind=local-dir requires path; fill it in and re-validate.",
    reversible: true,
  },
  entry_escape: {
    zh: "entry 指到了条目目录之外：改成目录内的相对路径，不能以 / 开头，也不能包含 ..。",
    en: "entry escapes the item directory: use a relative path inside it, without a leading slash or double dots.",
    reversible: true,
  },
  entry_missing: {
    zh: "entry 指向的文件不存在：确认打包时带上了入口文件，或修正 manifest 里的相对路径。",
    en: "The entry file does not exist: include it in the package or fix the relative path in the manifest.",
    reversible: true,
  },
  duplicate_id: {
    zh: "同一份索引里 id 重复：合并或改名；id 是安装与启停的唯一键，重复时后一条会覆盖前一条。",
    en: "Duplicate id in one index: merge or rename, because id is the unique key for install and enable state.",
    reversible: true,
  },
  env_plaintext_in_index: {
    zh: "索引里出现了明文密钥：立刻删除并轮换该密钥；索引会公开分发，已泄露的值无法收回。",
    en: "Plaintext secret found in the index: delete it and rotate the credential, since a published index cannot be recalled.",
    reversible: false,
  },
  source_missing: {
    zh: "找不到条目源目录：确认 path 存在或 git url 可访问，安装前先用 market/validate 自检。",
    en: "Item source directory missing: verify the local path or git url, and run market/validate before installing.",
    reversible: true,
  },
  manifest_missing: {
    zh: "缺少 manifest.json：plugin 与 mcp 条目必须带清单，补齐 id、version、entry 后重新打包。",
    en: "manifest.json is missing: plugin and mcp items need it; add id, version and entry, then repackage.",
    reversible: true,
  },
  version_conflict: {
    zh: "本地已装同版本或更高优先级版本：确实要覆盖就带 force，否则先 market/remove 再安装。",
    en: "A conflicting version is installed: pass force to overwrite, or run market/remove first and install again.",
    reversible: true,
  },
  checksum_mismatch: {
    zh: "文件校验和对不上：多半是下载被截断或源已更新，删掉缓存重新同步后再安装。",
    en: "Checksum mismatch: the download was likely truncated or the source changed; clear the cache and sync again.",
    reversible: true,
  },
  unsupported_type: {
    // 不写「升级后会支持」：那会让用户一直等一个可能永远不会来的版本
    zh: "当前版本的市场只支持 plugin / skill / mcp 三类；如果你手上是别的形态，请改用这三类中的一种来打包。",
    en: "This market version only supports plugin, skill and mcp; repackage the item as one of those three types.",
    reversible: true,
  },
  feature_disabled: {
    zh: "市场功能被关掉了：在设置里打开 market 开关，或直接用本地路径安装而不走市场。",
    en: "The market feature is disabled: enable the market flag in settings, or install from a local path instead.",
    reversible: true,
  },
  invalid_params: {
    // 兜底族：具体哪个字段错只有调用方知道，所以最后一句必须指向"提供更多信息"
    zh: "参数不合法：核对必填字段与类型，例如 id 必须是非空字符串、path 必须是工作区内的路径；把完整错误原文一起发出来，能定位到具体原因。",
    en: "Invalid parameters: check required fields and types, such as a non-empty id; include the full error text to pinpoint the cause.",
    reversible: true,
  },
  io_error: {
    zh: "本地读写失败：先看磁盘剩余空间和目录权限，关闭占用该文件的程序后重跑同一步骤；把完整错误原文一起发出来，能定位到具体原因。",
    en: "Local read or write failed: check free disk space and permissions, then rerun; include the full error text to pinpoint the cause.",
    reversible: true,
  },

  /* ---------------- git（D5 白名单） ---------------- */
  git_unavailable: {
    zh: "本机没有可用的 git：安装 git 并确保在 PATH 里，或者改用文件工具直接编辑。",
    en: "git is not available on this machine: install it and add it to PATH, or edit files with file tools.",
    reversible: true,
  },
  not_a_git_repo: {
    zh: "当前目录和上层都不是 git 仓库：先在正确目录执行 git init，或切到仓库内的工作目录再试。",
    en: "Not inside a git repository: run git init in the right directory, or switch to the repository workspace.",
    reversible: true,
  },
  git_forbidden_subcommand: {
    zh: "该 git 动词或参数被安全策略禁止（force push、reset --hard 会改写历史）：改用 git_commit，或让用户手动执行；历史一旦改写无法自动恢复。",
    en: "This git verb or flag is blocked by policy because it rewrites history; use git_commit or ask the user to run it manually.",
    reversible: false,
  },
  git_timeout: {
    zh: "git 命令超时：仓库可能过大或存在 index.lock，确认没有其它 git 进程占用后重新执行。",
    en: "The git command timed out: a large repo or a stale index.lock is likely; ensure no other git process runs.",
    reversible: true,
  },
  git_failed: {
    zh: "git 返回非零退出码：先读 stderr 的具体报错（冲突、未跟踪文件、权限），处理完再重复这一步；把完整错误原文一起发出来，能定位到具体原因。",
    en: "git exited with a non-zero code: read stderr for the real cause such as conflicts, then retry; include the full error text.",
    reversible: true,
  },

  /* ---------------- path guard（T12 硬拒） ---------------- */
  path_protected_git: {
    zh: ".git 内部由 git 工具维护：改用 git_status、git_diff、git_commit 操作；直接写会破坏仓库，损坏后无法用普通手段还原。",
    en: "Files under .git are managed by git: use git_status, git_diff or git_commit instead of writing them directly.",
    reversible: false,
  },
  path_protected_credentials: {
    zh: "凭据目录（.ssh、.aws、.gnupg 等）不接受工具写入：请用户手动操作，或先把文件复制到工作区再改；覆盖后原凭据无法找回。",
    en: "Credential directories such as .ssh and .aws are off limits: ask the user to change them or copy files out first.",
    reversible: false,
  },
  path_protected_system: {
    zh: "系统目录不接受工具写入：在工作区内完成改动再交给用户部署；系统文件被改写后无法自动还原。",
    en: "System directories are read-only for tools: make changes inside the workspace and let the user deploy them.",
    reversible: false,
  },
  path_protected_root: {
    zh: "删除目标指向工作区根或其祖先：请给出具体文件或目录；根目录一旦删除无法恢复，工具不会执行。",
    en: "The delete target is the workspace root or an ancestor: name a concrete file; deleting the root is unrecoverable.",
    reversible: false,
  },

  /* ---------------- 审批 / 计划 ---------------- */
  dirty_worktree_requires_approval: {
    zh: "工作区有未提交改动，补丁可能和你的修改冲突：先 git_status 看清变更并提交或 stash，再批准这次操作。",
    en: "The worktree has uncommitted changes that may conflict: review with git_status and commit or stash first.",
    reversible: true,
  },
  approval_unavailable: {
    zh: "当前没有可用的审批通道（子代理或无人值守场景）：改成只读操作，或回到主会话带明确授权重新发起。",
    en: "No approval channel is available in this context: fall back to read-only work or re-request from the main session.",
    reversible: true,
  },
  plan_mode_readonly: {
    zh: "计划阶段只能用只读工具：先用 read_file、list_files 探索代码，计划批准后再写文件或执行命令。",
    en: "Plan mode is read-only: explore with read_file and list_files first, and wait for approval before writing.",
    reversible: true,
  },

  /* ---------------- skill ---------------- */
  skill_parse_error: {
    zh: "SKILL.md 的 front-matter 解析失败：检查首尾 --- 是否闭合、键名是否小写、数组是否写成 [a, b]。",
    en: "SKILL.md front-matter failed to parse: check the closing delimiter, lowercase keys and inline arrays.",
    reversible: true,
  },
  skill_missing_field: {
    zh: "技能缺少必填字段 name 或 description：补上后重新加载；缺任一项该技能会被整条跳过。",
    en: "The skill lacks a required name or description field: add it and reload, otherwise the skill is skipped.",
    reversible: true,
  },
  skill_tool_not_allowed: {
    zh: "该工具不在当前技能的白名单里：换用技能声明的工具，或先载入另一个技能再调用它。",
    en: "This tool is outside the active skill allowlist: use a declared tool, or load a different skill first.",
    reversible: true,
  },
  subagent_tool_not_allowed: {
    zh: "子代理不允许调用该工具：把这一步交回主会话执行，或改用子代理可用的只读工具。",
    en: "Subagents may not call this tool: hand the step back to the main session or use a read-only tool.",
    reversible: true,
  },
  frontmatter_missing: {
    zh: "文件没有 front-matter：首行必须是 ---，并用另一行 --- 收尾，中间只写 key: value。",
    en: "Front-matter is missing: the first line must be three dashes and a matching closing line must follow.",
    reversible: true,
  },
  frontmatter_invalid: {
    zh: "front-matter 里有非法行：不支持嵌套对象和多行块，键名只能用小写字母、数字、下划线和短横线。",
    en: "Invalid line inside front-matter: nested objects and multiline blocks are unsupported; keys must be flat.",
    reversible: true,
  },
  submit_plan_invalid: {
    zh: "计划内容不合法：步骤限 1-50 条、每条不超过 500 字，状态只能是 pending、in_progress 或 done，按这个格式改完再提交。",
    en: "Invalid plan payload: keep 1-50 steps under 500 characters each, with pending, in_progress or done status.",
    reversible: true,
  },
  submit_plan_rejected: {
    zh: "计划被拒：计划阶段必须先探索代码，补几次 read_file 或 list_files 拿到事实后重新提交。",
    en: "The plan was rejected: explore the code with read_file or list_files first, then submit the plan again.",
    reversible: true,
  },
  /* ---- T16：产物能力声明（artifact/*）---- */
  artifact_invalid_declaration: {
    zh: "产物声明不是一个对象：请改用包含 key、title、kind、contract、capabilities 五个字段的对象重新声明。",
    en: "The artifact declaration must be an object with key, title, kind, contract and capabilities fields.",
    reversible: true,
  },
  artifact_invalid_key: {
    zh: "产物 key 不合法：请改成小写字母开头、只含小写字母数字连字符、长度 1-64；key 会用作文件名，不能含大写、空格、斜杠或中文。",
    en: "Invalid artifact key: start lowercase, use only lowercase letters, digits and hyphens, max 64 chars; it becomes a filename.",
    reversible: true,
  },
  artifact_invalid_title: {
    zh: "产物标题不合法：请改成 1-120 字的非空字符串；过长的标题在卡片里会被截断到不可读。",
    en: "Invalid artifact title: a non-empty string of 1-120 characters; longer titles get truncated in the card.",
    reversible: true,
  },
  artifact_invalid_kind: {
    zh: "产物形态不合法：请改成 design、slides、doc、sheet 或 page 之一再声明。",
    en: "Invalid artifact kind: use one of design, slides, doc, sheet or page.",
    reversible: true,
  },
  artifact_invalid_contract: {
    zh: "产物契约版本不合法：请改成 q-1.0 这样的格式（小写前缀 + 主.次 版本号）再声明。",
    en: "Invalid artifact contract: use a form like q-1.0 (lowercase prefix plus major.minor).",
    reversible: true,
  },
  artifact_invalid_tint: {
    zh: "产物色调不在允许列表：请改用 violet、blue、teal、green、yellow、orange、red、gray 之一。",
    en: "Artifact tint is not allowed: pick one of violet, blue, teal, green, yellow, orange, red or gray.",
    reversible: true,
  },
  artifact_invalid_icon: {
    zh: "产物图标不在允许列表：请改用 palette、slides、document、table、page、code、chart 之一。",
    en: "Artifact icon is not allowed: pick one of palette, slides, document, table, page, code or chart.",
    reversible: true,
  },
  artifact_invalid_capabilities: {
    zh: "产物能力声明格式不合法：请改用对象，且 downloads、comments、assets 三项的值只能是布尔值。",
    en: "Invalid artifact capabilities: capabilities must be an object; downloads, comments and assets take booleans.",
    reversible: true,
  },
  artifact_unsupported_capability: {
    zh: "产物声明了 Q 不支持的能力位：Q 是本地应用，没有云端房间、数据库或用户体系；请删掉这些能力位，只声明本机支持的能力。",
    en: "The artifact declares a capability Q does not support: Q is local-only and has no cloud rooms, databases or user system.",
    reversible: true,
  },
  artifact_unsupported_flag: {
    zh: "产物开关不在允许列表：请改用 bottom_toolbar、full_bleed、print_friendly 之一，其它开关本地渲染没有对应实现。",
    en: "Artifact flag is not allowed: use bottom_toolbar, full_bleed or print_friendly; other flags have no local rendering.",
    reversible: true,
  },
  artifact_files_outside_workspace: {
    zh: "产物文件逃出了工作区：请改回工作区内的相对路径，不能用 ../ 或绝对路径指向外部。",
    en: "An artifact file escapes the workspace: files must be workspace-relative paths, not ../ or absolute paths.",
    reversible: true,
  },
  artifact_invalid_files: {
    zh: "产物文件列表不合法：请改成字符串数组，每一项都是非空的工作区相对路径。",
    en: "Invalid artifact files: files must be an array of non-empty, workspace-relative string paths.",
    reversible: true,
  },
} satisfies Record<string, ErrorHint>;

/**
 * 编译期覆盖检查：MarketErrorCode 的每个成员都必须在表里。
 * 这里没有写 `Record<string, ErrorHint>` 注解，就是为了让 `keyof typeof ERROR_HINTS` 保留字面量联合，
 * 否则它退化成 string，下面的 Exclude 永远是 never，检查形同虚设。
 */
type MissingMarketHints = Exclude<MarketErrorCode, keyof typeof ERROR_HINTS>;
const _marketHintsComplete: MissingMarketHints extends never ? true : never = true;
void _marketHintsComplete;

/**
 * 取文案。三级回退，全部命中失败才返回 undefined（调用方降级为原 message）：
 *  1) 完整 code（有些调用方直接传 `io_error`）；
 *  2) 冒号前的前缀（技能错误形如 `skill_missing_field: description`）；
 *  3) 首个 snake_case 词（守卫理由形如 `skill_tool_not_allowed (tool 不在白名单)`）。
 * 不做模糊包含匹配：`abc_git_failed_x` 这种拼错的码应该暴露出来，而不是被猜中。
 */
export function hintFor(code: string | undefined): ErrorHint | undefined {
  if (!code) return undefined;
  const key = code.trim();
  if (!key) return undefined;
  // 表本身是字面量对象（为了保住 key 的联合类型），查表时退成宽索引
  const table: Record<string, ErrorHint> = ERROR_HINTS;
  if (table[key]) return table[key];

  const colon = key.indexOf(":");
  if (colon > 0) {
    const prefix = key.slice(0, colon).trim();
    if (table[prefix]) return table[prefix];
  }

  const head = /^([a-z][a-z0-9_]*)/.exec(key);
  if (head && table[head[1]]) return table[head[1]];
  return undefined;
}

/* ---------------- 批量操作的部分失败 ---------------- */

/** 批量操作的部分失败描述。 */
export interface PartialFailure {
  /** 成功的条目（人能识别的名字，不是 index） */
  done: string[];
  /** 失败的条目 + 原因 */
  failed: Array<{ name: string; reason: string }>;
  /** 因失败而未执行、需要用户决定的条目 */
  skipped: string[];
}

/** 最多列出多少个名字：超过就只给数量，避免一条消息刷屏。 */
const MAX_LISTED_NAMES = 5;

/**
 * 拼接名字列表。分隔符与溢出说明分开传：中文用「、」「等 N 项」，英文用「, 」「… (N total)」，
 * 共用一套分隔符会拼出「a、b、c」这种中英混排的英文句子。
 */
function listNames(names: string[], separator: string, overflow: (total: number) => string): string {
  if (names.length <= MAX_LISTED_NAMES) return names.join(separator);
  return `${names.slice(0, MAX_LISTED_NAMES).join(separator)}${overflow(names.length)}`;
}

/**
 * 中文与英文两版人话。
 * 三种形态都要说得清数量：全成功不写「失败 0 项」这种噪音，全失败不写「已完成 0 项」当主语，
 * 因为用户读第一句就要知道「我的东西到底动了没有」。
 */
export function formatPartialFailure(p: PartialFailure): { zh: string; en: string } {
  const done = p.done ?? [];
  const failed = p.failed ?? [];
  const skipped = p.skipped ?? [];
  // reason 由调用方给（可能是中文），这里不再翻译，避免二次加工丢失细节
  const failedText = failed.map((item) => `${item.name}（${item.reason}）`).join("、");
  const failedTextEn = failed.map((item) => `${item.name} (${item.reason})`).join(", ");

  const zh: string[] = [];
  const en: string[] = [];

  if (done.length) {
    zh.push(`已完成 ${done.length} 项（${listNames(done, "、", (total) => ` 等 ${total} 项`)}）。`);
    en.push(`${done.length} completed (${listNames(done, ", ", (total) => ` … ${total} total`)}).`);
  }
  if (failed.length) {
    zh.push(`未处理 ${failed.length} 项：${failedText}。`);
    en.push(`${failed.length} not processed: ${failedTextEn}.`);
  }
  if (skipped.length) {
    zh.push(`其余 ${skipped.length} 项未执行，等你确认。`);
    en.push(`${skipped.length} remaining were not attempted and need your confirmation.`);
  }

  // 三种形态的兜底：调用方可能传三个空数组（例如预先检查全部命中），此时也要给出确定结论
  if (!zh.length) {
    zh.push("本次没有需要处理的条目。");
    en.push("There was nothing to process in this batch.");
  } else if (!failed.length && !skipped.length) {
    zh.push("全部完成，没有失败或跳过的条目。");
    en.push("All items finished with no failures and nothing skipped.");
  } else if (!done.length) {
    zh.unshift("没有任何条目完成。");
    en.unshift("Nothing in this batch was completed.");
  }

  return { zh: zh.join(""), en: en.join(" ") };
}

/* ---------------- 审批卡片三要素 ---------------- */

/** 审批卡片的人话文案：范围 / 后果 / 可撤销。 */
export interface ApprovalCopy {
  scope: string; // 这次操作会动到什么
  consequence: string; // 做了会怎样
  reversible: boolean;
  undoHint?: string; // reversible 为 false 时说明为什么不能撤销
}

/** 补丁里到底涉及几个文件：数 `*** X File:` 指令行，比解析整份补丁轻得多。 */
function countPatchFiles(patch: string): number {
  return (patch.match(/^\*\*\* (?:Add|Update|Delete) File: /gm) ?? []).length;
}

function asText(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

/**
 * 按工具生成审批文案。
 * 原则：scope 说「动什么」，consequence 说「做完会怎样」，两者都不能是工具名复读；
 * 未知工具一律按不可撤销处理——宁可多提醒一次，也不要让用户在没有预期的情况下放行。
 */
export function describeApproval(input: {
  tool: string;
  args: Record<string, unknown>;
  reason?: string;
}): ApprovalCopy {
  const tool = input.tool;
  const args = input.args ?? {};
  const reasonSuffix = input.reason ? `触发原因：${input.reason}。` : "";

  if (tool === "write_file") {
    const path = asText(args.path, "(未提供路径)");
    return {
      scope: `覆盖 ${path}`,
      consequence: `${reasonSuffix}文件原有内容会被整体替换，覆盖后原文无法恢复。`,
      reversible: false,
      undoHint: "没有历史副本可回退；如需保留旧内容，先提交到 git 再写入。",
    };
  }

  if (tool === "apply_patch") {
    const patch = asText(args.patch, "");
    const files = countPatchFiles(patch) || 1;
    return {
      scope: `修改 ${files} 个文件`,
      consequence: `${reasonSuffix}按补丁逐处替换；上下文匹配不上的指令不会应用，整批要么全成要么全不写。`,
      reversible: true,
      undoHint: "可用 git 恢复到未提交前的状态（工作区已有提交时）。",
    };
  }

  if (tool === "shell") {
    const command = asText(args.command, "(未提供命令)");
    const shown = command.length > 120 ? `${command.slice(0, 120)}…` : command;
    return {
      scope: "在本机执行命令",
      consequence: `${reasonSuffix}将执行：${shown}。命令可能写文件、装依赖或访问网络。`,
      reversible: false,
      undoHint: "命令产生的副作用（新文件、已安装的包、已发出的请求）无法由系统自动回滚。",
    };
  }

  if (tool === "git_commit") {
    const message = asText(args.message, "(未提供提交信息)");
    return {
      scope: "在当前分支创建一次提交",
      consequence: `${reasonSuffix}提交信息为「${message}」，本地历史前进一个节点。`,
      reversible: true,
      undoHint: "未推送时可用 git reset 撤回；已推送的提交改写历史会影响协作者。",
    };
  }

  if (tool.startsWith("mcp__")) {
    return {
      scope: `调用外部工具 ${tool}`,
      consequence: `${reasonSuffix}请求会发往外部 MCP 服务，参数与数据离开本机，结果由对方返回。`,
      reversible: false,
      undoHint: "外部服务一旦收到请求就无法撤回，只能由对方侧处理。",
    };
  }

  return {
    scope: `执行工具 ${tool}`,
    consequence: `${reasonSuffix}参数：${JSON.stringify(args).slice(0, 120)}。`,
    reversible: false,
    undoHint: "未知工具的副作用无法预估，默认按不可撤销处理。",
  };
}
