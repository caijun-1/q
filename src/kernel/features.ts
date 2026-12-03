// Feature flags（M6 + P1）：控制 MCP / tool_search / code_mode 等能力的启用。
// 读取顺序：FUSION_FEATURES 白名单 → FUSION_FEATURE_<NAME> 单项覆盖 → 默认值。
//
// P1 注意（设计 §7.5）：新增的 market / skills / plan_mode / git 四个 flag
// **不进入** FUSION_FEATURES 白名单循环，只受 FUSION_FEATURE_<NAME> 单项覆盖。
// 原因：白名单语义是「只启用列表」，若新 flag 进白名单，任何显式设置 FUSION_FEATURES
// 的用户会静默失去既有新增能力，且会破坏 smoke:m6 的现有断言。
export interface FeatureFlags {
  mcp: boolean;
  tool_search: boolean;
  code_mode: boolean;
  /** 注入式模型打分（默认关，需显式开启并注入 scorer 才生效）。
   *  可选以兼容仅声明旧三开关的调用方；loadFeatureFlags 始终显式返回该值。 */
  policy_model_score?: boolean;
  /** 云端复核审计（默认关，需显式开启并注入 hook 才生效）。 */
  cloud_review?: boolean;

  /* ---- P1 新增（默认开，不进 FUSION_FEATURES 白名单） ---- */
  /** 扩展市场：market/* 路由与市场层存储。关闭时相关方法返回 feature_disabled。 */
  market?: boolean;
  /** 技能库：技能清单注入 + skill_use 工具。 */
  skills?: boolean;
  /** plan-first：turn/start mode="plan" 生效。关闭时按 normal 执行并回传 warning。 */
  plan_mode?: boolean;
  /** git 工具：git_status / git_diff / git_commit。 */
  git?: boolean;
  /** 兼容别名（与 skills 同值），仅为避免调用方误用单数名。 */
  skill?: boolean;
  /** 兼容别名（与 plan_mode 同值）。 */
  plan?: boolean;
  /**
   * T14：启动时把仓库自带的 `skills/<id>` 补进 `<dataDir>/skills`（缺省开）。
   * 关掉后内置技能不会被落地，注册表也就扫不到它们——只在明确不需要内置技能时关。
   */
  builtinSkillsBootstrap?: boolean;
}

export const DEFAULT_FEATURES: FeatureFlags = {
  mcp: true,
  tool_search: true,
  code_mode: true,
  policy_model_score: false,
  cloud_review: false,
  market: true,
  skills: true,
  plan_mode: true,
  git: true,
  skill: true,
  plan: true,
  builtinSkillsBootstrap: true,
};

/**
 * 参与 FUSION_FEATURES 白名单循环的开关（**仅既有的 5 个**）。
 * 新增 flag 一律不加入，避免白名单把 P1 能力静默关掉。
 */
const WHITELIST_KEYS = [
  "mcp",
  "tool_search",
  "code_mode",
  "policy_model_score",
  "cloud_review",
] as const;

const FALSE_RE = /^(0|false|off|no)$/i;

/** P1 能力的正式名（用于 featureOn 的类型收窄）。 */
export type P1FeatureName = "market" | "skills" | "plan_mode" | "git";

/** 别名 → 正式名（`skill` → `skills`，`plan` → `plan_mode`）。 */
const FEATURE_ALIASES: Record<string, P1FeatureName> = {
  skill: "skills",
  plan: "plan_mode",
};

/** 正式名 → 别名（读取时双向兜底，兼容手写字面量只给了一侧的情况）。 */
const FEATURE_REVERSE_ALIASES: Partial<Record<P1FeatureName, "skill" | "plan">> = {
  skills: "skill",
  plan_mode: "plan",
};

/** 手写字面量对象可能缺字段，此处给出与 DEFAULT_FEATURES 一致的兜底值。 */
export function featureOn(
  flags: FeatureFlags,
  name: P1FeatureName | "skill" | "plan",
): boolean {
  const canonical = FEATURE_ALIASES[name] ?? (name as P1FeatureName);
  const alias = FEATURE_REVERSE_ALIASES[canonical];
  const value = flags[canonical] ?? (alias ? flags[alias] : undefined);
  return value === undefined ? DEFAULT_FEATURES[canonical] === true : value;
}

/** 把别名字段同步为正式字段（以正式字段为准）。 */
function syncAliases(flags: FeatureFlags): FeatureFlags {
  flags.skill = flags.skills;
  flags.plan = flags.plan_mode;
  return flags;
}

export function loadFeatureFlags(env: NodeJS.ProcessEnv = process.env): FeatureFlags {
  const flags: FeatureFlags = { ...DEFAULT_FEATURES };
  const keys = Object.keys(flags) as (keyof FeatureFlags)[];

  const allowList = (env.FUSION_FEATURES ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (allowList.length > 0) {
    // 只作用于既有 5 个开关；P1 flag 不受白名单影响（设计 §7.5）。
    for (const key of WHITELIST_KEYS) flags[key] = allowList.includes(key);
  }

  // 单项覆盖对所有 flag 生效（含 P1 的 4 个）。
  for (const key of keys) {
    const override = env[`FUSION_FEATURE_${key.toUpperCase()}`];
    if (override !== undefined) flags[key] = !FALSE_RE.test(override.trim());
  }

  return syncAliases(flags);
}

/** 从命令行参数解析 feature 列表，例如 `--features mcp,code_mode`。 */
export function parseFeatureList(raw: string | undefined): FeatureFlags | undefined {
  if (raw === undefined) return undefined;
  const enabled = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  // 保持既有语义：`--features` 只列举既有 5 个开关，P1 flag 沿用默认值。
  const keys: (keyof FeatureFlags)[] = [
    "mcp",
    "tool_search",
    "code_mode",
    "policy_model_score",
    "cloud_review",
  ];
  const flags = { ...DEFAULT_FEATURES };
  for (const key of keys) flags[key] = enabled.includes(key);
  return syncAliases(flags);
}
