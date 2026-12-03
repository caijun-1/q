// deep-research 内核：五阶段研究流水线（discover → question → verify → synthesize → render）。
//
// 为什么单独成模块：
//  1) 每个阶段都要能单独测试、单独替换。搜索和抓取未来会换成真实 provider，渲染会换成更像样的
//     排版器，所以这里只认注入进来的 search / fetch / writeDocx，不 import rpc、protocol、session。
//  2) 研究最怕的是「编来源」。verify 阶段宁可把结论标成 unverified，也不允许给它挂一个对不上的
//     sourceId；这个不变式（verified=true ⇔ sourceIds 非空）由 verifyClaimText 一处保证。
//  3) 交付物是 .docx。Markdown 只是中间态，落在 synthesis.md 便于人工复核与 diff。
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { ensureDir } from "./paths";

/* ---------------- 对外契约 ---------------- */

/** 一条候选来源（正文已经抓回来）。 */
export interface ResearchSource {
  id: string; // s1, s2...
  url: string;
  title?: string;
  fetchedAt: string; // ISO
  text: string; // 抓取到的正文
}

/** 一条结论。sourceIds 为空即「无来源」。 */
export interface ResearchClaim {
  id: string; // c1, c2...
  text: string;
  sourceIds: string[];
  /** 核对结果：snippet 是否真的出现在来源正文里 */
  verified: boolean;
  /** 核对的证据片段（来自来源原文） */
  evidence?: string;
}

/** 依赖注入：不真联网，方便测试与替换。 */
export interface ResearchDeps {
  /** 给定检索式返回候选来源（只要 url + title） */
  search(query: string): Promise<Array<{ url: string; title?: string }>>;
  /** 抓取一个 URL 的正文 */
  fetch(url: string): Promise<{ text: string; title?: string }>;
  /** 把结构化块渲染成 .docx，返回绝对路径（由调用方接 skills/docx 的 mkdocx） */
  writeDocx(blocks: DocBlock[], outPath: string): Promise<string>;
  /** 时钟，测试可注入固定值 */
  now?(): string;
}

export type StageName = "discover" | "question" | "verify" | "synthesize" | "render";

export interface ResearchStage {
  name: StageName;
  startedAt: string;
  endedAt: string;
  artifact: string;
}

export interface ResearchResult {
  runId: string;
  question: string;
  stages: ResearchStage[];
  sources: ResearchSource[];
  claims: ResearchClaim[];
  /** 无来源结论的数量，必须与报告里被标 unverified 的条数一致 */
  unverifiedCount: number;
  reportPath?: string;
  /** 任一阶段失败但整体可降级时的说明 */
  warnings: string[];
}

/** 与 skills/docx 的 mkdocx 对齐的块结构（子集）。 */
export type DocBlock =
  | { type: "heading"; level: number; text: string }
  | { type: "paragraph"; text: string }
  | { type: "list"; ordered?: boolean; items: string[] }
  | { type: "table"; header?: string[]; rows: string[][] }
  | { type: "code"; text: string }
  | { type: "pagebreak" };

export interface ResearchInput {
  question: string;
  /** 本次运行的父目录；实际产物落在 <outDir>/<runId>/ */
  outDir: string;
  /** 最多保留多少条来源，默认 8 */
  maxSources?: number;
  /** 同一域名最多取几条，默认 2（防止单一站点占满样本） */
  maxPerHost?: number;
}

/** 研究流程错误：code 面向调用方分流，message 面向日志。 */
export class ResearchError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ResearchError";
  }
}

/* ---------------- 常量 ---------------- */

const DEFAULT_MAX_SOURCES = 8;
const DEFAULT_MAX_PER_HOST = 2;
/** 结论条数上限：再多就不是报告摘要，而是抓取内容的堆砌。 */
const MAX_CLAIMS = 20;
/** 争议最多列三条，多了会盖过结论本身。 */
const MAX_TENSIONS = 3;
/** 定向追问上限。 */
const MAX_QUESTIONS = 8;
/** 单条结论的最短字符数：太短的句子（导航、栏目名）没有信息量。 */
const MIN_CLAIM_CHARS = 10;
const MAX_CLAIM_CHARS = 160;

/** 检索式的互补限定词：不调模型，靠固定后缀把同一问题推向不同证据类型。 */
const QUERY_SUFFIXES = ["综述 现状", "对比 数据", "案例 实践", "局限 争议"];

/** 句末切分：中英文句号、问号、叹号、分号与换行都算边界。 */
const SENTENCE_RE = /[^。！？!?；;\n]+[。！？!?；;]?/g;

/** 无出处断言的标志词：看到它们，说明这句话在替别人背书，但没给出处。 */
const UNSOURCED_RE =
  /据(估计|预测|报道|悉|了解|统计)|有(报道|消息|人士)称|研究(表明|显示|发现)|数据显示|分析人士|业内人士|专家(认为|表示|指出)/;

/** 「像结论」的判断：有断言动词，或带单位的数字。纯标题、导航行不该进结论。 */
const ASSERTION_RE =
  /达到|增至|增长|下降|回落|占据|占比|超过|预计|翻倍|放缓|表明|认为|显示|意味着|导致|支持|反对/;
/** 带单位的数字才是有信息量的量化断言；「2024 年」这种年份不算。 */
const METRIC_RE = /\d+(?:\.\d+)?\s*(?:%|％|亿|万|千|倍|美元|元|家|台|个|项|条|次|吨|公里)/;

/** 争议信号：转折、否定、口径差异。 */
const TENSION_RE = /然而|但是|但|不过|相反|并非|质疑|争议|风险|低于|高于|回落|放缓|差异较大|口径/;

/* ---------------- 小工具 ---------------- */

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 去空白、去半角标点、统一引号后再比较：格式差异不该造成「核对失败」。 */
function normalizeText(text: string): string {
  return text
    .replace(/[\s\u3000]+/g, "")
    .replace(/[“”"'‘’]/g, "")
    .replace(/[，,、]/g, "")
    .toLowerCase();
}

/** 按句切分，去掉空串与纯标点片段。 */
function splitSentences(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(SENTENCE_RE)) {
    const sentence = match[0].trim();
    if (sentence) out.push(sentence);
  }
  return out;
}

/** 去重用的 URL 键：忽略 #hash 与结尾斜杠，避免同一页面被当成两条来源。 */
function urlKey(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}${parsed.search}`;
  } catch {
    return url;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return url;
  }
}

/**
 * 判断一行是不是标题/栏目名，而不是正文句子。
 * 抓回来的 HTML 里 <h1>、导航栏、图注都会变成独立一行；它们没有句末标点也没有逗号，
 * 长度又短。不做这层过滤，报告里就会出现「2024 年市场观察」这种把标题当结论的条目。
 */
function looksLikeHeading(text: string): boolean {
  const value = text.trim();
  if (!value) return true;
  const hasSentenceEnd = /[。！？!?；;]$/.test(value);
  const hasComma = /[，,、]/.test(value);
  return !hasSentenceEnd && !hasComma && value.length <= 24;
}

/**
 * 取「用来核对的关键片段」：优先含数字的从句。
 * 为什么以数字为锚：数字最难被同义改写，模型编数据时最常改的也是数字。
 * 若整句都不可比（太短），退回整句比较，短句本身已经足够特异。
 */
function keySnippet(text: string): string {
  const clauses = text
    .split(/[，。；、：,;:]/)
    .map((part) => part.trim())
    .filter(Boolean);
  const withDigits = clauses.filter((part) => /\d/.test(part));
  const pool = withDigits.length ? withDigits : clauses;
  const longest = pool.sort((a, b) => b.length - a.length)[0] ?? text;
  return longest.trim();
}

/** 在来源正文里找出包含该片段的那一句，作为证据。 */
function findEvidence(sourceText: string, normalizedSnippet: string): string | undefined {
  const sentences = splitSentences(sourceText);
  for (const sentence of sentences) {
    if (normalizeText(sentence).includes(normalizedSnippet)) {
      return sentence.length > 220 ? `${sentence.slice(0, 220)}…` : sentence;
    }
  }
  return undefined;
}

/* ---------------- discover ---------------- */

/** 把原问题拆成 3–5 个互补检索式：原问题排第一（最贴近用户意图），其余加限定词。 */
export function splitQueries(question: string): string[] {
  const base = question.trim();
  if (!base) return [];
  const queries = [base, ...QUERY_SUFFIXES.map((suffix) => `${base} ${suffix}`)];
  // 去重但保留顺序：用户原问题永远是第一条
  return [...new Set(queries)].slice(0, 5);
}

interface Candidate {
  url: string;
  title?: string;
  host: string;
}

interface Discovery {
  queries: string[];
  candidates: Candidate[];
  sources: ResearchSource[];
  skipped: Array<{ url: string; reason: string }>;
}

/**
 * 检索 + 抓取。单条失败只记 warning：研究场景里一个站点 500 不该让整次调研归零。
 * 只有当「一条都没抓成」时才抛错——那时候确实没有可研究的材料。
 */
async function discoverSources(
  question: string,
  deps: ResearchDeps,
  options: { maxSources: number; maxPerHost: number; stamp: () => string },
  warnings: string[],
): Promise<Discovery> {
  const queries = splitQueries(question);
  const candidates: Candidate[] = [];
  const seen = new Set<string>();

  for (const query of queries) {
    let hits: Array<{ url: string; title?: string }>;
    try {
      hits = await deps.search(query);
    } catch (error) {
      warnings.push(`检索式「${query}」失败，已跳过：${errorMessage(error)}`);
      continue;
    }
    for (const hit of hits ?? []) {
      const url = String(hit?.url ?? "").trim();
      if (!/^https?:\/\//i.test(url)) {
        warnings.push(`忽略非 http(s) 链接：${url || "<空>"}`);
        continue;
      }
      const key = urlKey(url);
      if (seen.has(key)) continue;
      seen.add(key);
      const title = hit?.title?.trim();
      candidates.push({ url, ...(title ? { title } : {}), host: hostOf(url) });
    }
  }

  if (!candidates.length) throw new Error("所有检索式都没有返回可用的 http(s) 链接");

  // 按域名分散：同一站点最多 maxPerHost 条，避免一个内容农场把样本占满
  const perHost = new Map<string, number>();
  const picked: Candidate[] = [];
  for (const candidate of candidates) {
    const used = perHost.get(candidate.host) ?? 0;
    if (used >= options.maxPerHost) continue;
    perHost.set(candidate.host, used + 1);
    picked.push(candidate);
    if (picked.length >= options.maxSources) break;
  }

  const sources: ResearchSource[] = [];
  const skipped: Array<{ url: string; reason: string }> = [];
  for (const candidate of picked) {
    try {
      const page = await deps.fetch(candidate.url);
      const text = (page?.text ?? "").trim();
      if (!text) {
        skipped.push({ url: candidate.url, reason: "正文为空" });
        warnings.push(`抓取 ${candidate.url} 返回空正文，已跳过`);
        continue;
      }
      sources.push({
        id: `s${sources.length + 1}`,
        url: candidate.url,
        ...(page.title?.trim() || candidate.title ? { title: page.title?.trim() || candidate.title } : {}),
        fetchedAt: options.stamp(),
        text,
      });
    } catch (error) {
      skipped.push({ url: candidate.url, reason: errorMessage(error) });
      warnings.push(`抓取 ${candidate.url} 失败，已跳过：${errorMessage(error)}`);
    }
  }

  if (!sources.length) throw new Error("所有候选来源都抓取失败，没有可研究的正文");

  return { queries, candidates: picked, sources, skipped };
}

/* ---------------- question ---------------- */

export interface ResearchQuestion {
  id: string;
  question: string;
  reason: string;
  sourceId?: string;
}

/**
 * 找「信号缺口」：无出处断言优先，其次是没有年份/样本范围的数字。
 * 这些不是给用户看的结论，而是下一轮该去补的证据清单，所以单独落盘。
 */
export function buildQuestions(sources: ResearchSource[]): ResearchQuestion[] {
  const questions: ResearchQuestion[] = [];
  const seen = new Set<string>();

  for (const source of sources) {
    for (const sentence of splitSentences(source.text)) {
      const text = sentence.trim();
      if (text.length < MIN_CLAIM_CHARS || looksLikeHeading(text)) continue;
      const key = normalizeText(text);
      if (seen.has(key)) continue;

      if (UNSOURCED_RE.test(text)) {
        seen.add(key);
        questions.push({
          id: `q${questions.length + 1}`,
          question: `「${text}」出自哪份原始报告？请补充发布机构、时间与样本范围。`,
          reason: "来源里出现无出处断言",
          sourceId: source.id,
        });
      } else if (/\d+(\.\d+)?%/.test(text) && !/\d{4}\s*年/.test(text)) {
        // 有百分比却没有年份，读者无法判断这个数字是否过期
        seen.add(key);
        questions.push({
          id: `q${questions.length + 1}`,
          question: `「${text}」统计于哪一年、口径是什么？缺少时间点时无法与其它来源对齐。`,
          reason: "数字缺少时间或口径",
          sourceId: source.id,
        });
      }
      if (questions.length >= MAX_QUESTIONS) return questions;
    }
  }

  if (!questions.length) {
    questions.push({
      id: "q1",
      question: "现有来源是否覆盖了反方观点、失败案例与成本数据？",
      reason: "规则未发现明显缺口，但这三类证据最容易被漏掉",
    });
  }
  return questions;
}

/* ---------------- verify ---------------- */

export interface ClaimCandidate {
  text: string;
  sourceId: string;
}

/** 从句子里抽候选结论。规则型抽取只认「有断言动词」或「带单位的数字」的句子。 */
export function extractClaims(sources: ResearchSource[]): ClaimCandidate[] {
  const out: ClaimCandidate[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    for (const sentence of splitSentences(source.text)) {
      const text = sentence.trim();
      if (text.length < MIN_CLAIM_CHARS || text.length > MAX_CLAIM_CHARS) continue;
      if (looksLikeHeading(text)) continue;
      if (!ASSERTION_RE.test(text) && !METRIC_RE.test(text)) continue;
      // 转折句交给「争议与局限」：同一条句子既能是反方证据又能是结论，会让人不知道该信哪句
      if (TENSION_RE.test(text)) continue;
      const key = normalizeText(text);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ text, sourceId: source.id });
      if (out.length >= MAX_CLAIMS) return out;
    }
  }
  return out;
}

/**
 * 字面核对：结论的关键片段必须能在某个来源正文里逐字找到。
 * 找不到就 verified=false 且 sourceIds=[]——这是本模块最重要的一条不变式，
 * 任何「看起来合理所以给它挂个来源」的做法都在制造伪引用。
 */
export function verifyClaimText(
  text: string,
  sources: ResearchSource[],
): { verified: boolean; evidence?: string; sourceIds: string[] } {
  const claim = text.trim();
  if (!claim) return { verified: false, sourceIds: [] };

  const normalized = normalizeText(keySnippet(claim)) || normalizeText(claim);
  if (!normalized) return { verified: false, sourceIds: [] };

  const sourceIds: string[] = [];
  let evidence: string | undefined;
  for (const source of sources) {
    const hit = findEvidence(source.text, normalized);
    if (!hit) continue;
    sourceIds.push(source.id);
    if (!evidence) evidence = hit;
    if (sourceIds.length >= 3) break; // 三个来源已足够支撑，再多只是噪音
  }

  if (!sourceIds.length) return { verified: false, sourceIds: [] };
  return { verified: true, sourceIds, ...(evidence ? { evidence } : {}) };
}

export interface Tension {
  sourceId: string;
  text: string;
}

/** 收集与主流结论可能冲突的句子（转折、口径差异、风险提示），用于报告的「争议与局限」。 */
export function scanTensions(sources: ResearchSource[]): Tension[] {
  const out: Tension[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    for (const sentence of splitSentences(source.text)) {
      const text = sentence.trim();
      if (text.length < MIN_CLAIM_CHARS || looksLikeHeading(text)) continue;
      if (!TENSION_RE.test(text)) continue;
      const key = normalizeText(text);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ text, sourceId: source.id });
      if (out.length >= MAX_TENSIONS) return out;
    }
  }
  return out;
}

/* ---------------- synthesize ---------------- */

export interface SynthesisInput {
  question: string;
  runId: string;
  generatedAt: string;
  sources: ResearchSource[];
  claims: ResearchClaim[];
  tensions: Tension[];
}

/** 引用标记：`[^s3]` 这种形态在纯文本里也看得懂，不用依赖 Markdown 脚注渲染。 */
function citations(claim: ResearchClaim): string {
  return claim.sourceIds.map((id) => `[^${id}]`).join("");
}

/** 表格单元里的 `|` 会把列数弄乱，统一替换成 `/`。 */
function tableCell(value: string): string {
  return value.replace(/\|/g, "/").replace(/\r?\n/g, " ").trim();
}

/**
 * 生成报告正文（Markdown）。只写已核实结论；未核实的单独成节，并解释为什么不采信。
 * 章节顺序刻意固定：结论先给，局限随后，来源与未核实清单殿后。
 */
export function renderSynthesis(input: SynthesisInput): string {
  const { question, runId, generatedAt, sources, claims, tensions } = input;
  const verified = claims.filter((claim) => claim.verified);
  const unverified = claims.filter((claim) => !claim.verified);
  const lines: string[] = [];

  lines.push(`# ${question}`, "");
  lines.push(`生成时间：${generatedAt}`, "");
  lines.push(`运行编号：${runId}`, "");
  lines.push(
    `来源数量：${sources.length}；结论数量：${claims.length}（其中 ${unverified.length} 条未经核实）。`,
    "",
  );

  lines.push("## 结论摘要", "");
  if (verified.length) {
    // 摘要只放两条：再多就和「分点论述」完全重复，读者会直接跳过第一屏
    for (const claim of verified.slice(0, 2)) {
      lines.push(`- ${claim.text}${citations(claim)}`);
    }
  } else {
    lines.push("- 本次没有取得可核实的结论，详见「未经核实的说法」。");
  }
  lines.push("");

  lines.push("## 分点论述", "");
  if (verified.length) {
    verified.forEach((claim, index) => {
      lines.push(`### 要点 ${index + 1}`, "");
      lines.push(`${claim.text}${citations(claim)}`, "");
      // 出处写来源标题与链接：比重复一遍原句有用，也让读者能自己去核
      const cited = sources.find((source) => claim.sourceIds.includes(source.id));
      if (cited) {
        const caveat = UNSOURCED_RE.test(claim.text) ? "；注意该句在原文中没有标注原始出处" : "";
        lines.push(`出处：${cited.title ?? cited.url}（${cited.url}）${caveat}`, "");
      }
      // 证据片段与结论本身不同时才单独列：相同的话只是把同一句抄两遍
      if (claim.evidence && normalizeText(claim.evidence) !== normalizeText(claim.text)) {
        lines.push(`证据：「${claim.evidence}」`, "");
      }
    });
  } else {
    lines.push("本轮抽取的句子都没能通过字面核对，因此不展开论述。", "");
  }

  lines.push("## 争议与局限", "");
  if (tensions.length) {
    for (const tension of tensions) {
      lines.push(`- ${tension.text}[^${tension.sourceId}]`);
    }
  } else {
    lines.push("- 已抓取来源中没有出现明显的反方口径，但这不等于不存在分歧。");
  }
  lines.push(
    `- 本次仅覆盖 ${sources.length} 个来源，未包含一手数据、专家访谈与付费数据库；核对方式为字面比对，语义级改写可能未被识别。`,
    "",
  );

  lines.push("## 参考来源", "");
  lines.push("| 编号 | 标题 | 链接 |");
  lines.push("| --- | --- | --- |");
  for (const source of sources) {
    const title = tableCell(source.title ?? "（无标题）");
    lines.push(`| ${source.id} | ${title} | ${tableCell(source.url)} |`);
  }
  lines.push("");

  lines.push("## 未经核实的说法", "");
  if (unverified.length) {
    for (const claim of unverified) {
      lines.push(`- 「${claim.text}」——未在已抓取来源中找到对应原文，只作为待查线索，不作为结论。`);
    }
  } else {
    lines.push("本次抽取的结论均能在来源原文中找到对应句子，没有未核实条目。");
  }
  lines.push("");

  return lines.join("\n");
}

/* ---------------- render ---------------- */

function isTableRow(line: string): boolean {
  const text = line.trim();
  return text.startsWith("|") && text.endsWith("|") && text.length > 1;
}

function isTableSeparator(line: string): boolean {
  const cells = line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell));
}

function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

/**
 * Markdown → DocBlock。只支持本模块会产出的子集（标题/段落/列表/表格/引用），
 * 刻意不做完整 Markdown 解析：多解析一种语法，就多一处和报告实际写法对不上的可能。
 */
export function markdownToBlocks(markdown: string): DocBlock[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: DocBlock[] = [];
  let index = 0;

  const startsBlock = (text: string): boolean =>
    text.startsWith("#") ||
    text.startsWith("- ") ||
    text.startsWith("* ") ||
    text.startsWith("> ") ||
    isTableRow(text) ||
    /^\d+[.、]\s+/.test(text);

  while (index < lines.length) {
    const line = lines[index].trim();
    if (!line) {
      index += 1;
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2].trim() });
      index += 1;
      continue;
    }

    if (isTableRow(line) && index + 1 < lines.length && isTableSeparator(lines[index + 1])) {
      const header = splitRow(line);
      index += 2;
      const rows: string[][] = [];
      while (index < lines.length && isTableRow(lines[index].trim())) {
        rows.push(splitRow(lines[index].trim()));
        index += 1;
      }
      blocks.push({ type: "table", header, rows });
      continue;
    }

    if (line.startsWith("- ") || line.startsWith("* ")) {
      const items: string[] = [];
      while (index < lines.length) {
        const text = lines[index].trim();
        if (!text.startsWith("- ") && !text.startsWith("* ")) break;
        items.push(text.slice(2).trim());
        index += 1;
      }
      blocks.push({ type: "list", ordered: false, items });
      continue;
    }

    if (/^\d+[.、]\s+/.test(line)) {
      const items: string[] = [];
      while (index < lines.length) {
        const text = lines[index].trim();
        const match = /^\d+[.、]\s+(.*)$/.exec(text);
        if (!match) break;
        items.push(match[1].trim());
        index += 1;
      }
      blocks.push({ type: "list", ordered: true, items });
      continue;
    }

    if (line.startsWith("> ")) {
      blocks.push({ type: "paragraph", text: line.slice(2).trim() });
      index += 1;
      continue;
    }

    // 普通段落：把连续的非空、非块起始行合成一段（Markdown 里换行不代表分段）
    const paragraph: string[] = [line];
    index += 1;
    while (index < lines.length) {
      const text = lines[index].trim();
      if (!text || startsBlock(text)) break;
      paragraph.push(text);
      index += 1;
    }
    blocks.push({ type: "paragraph", text: paragraph.join(" ") });
  }

  return blocks;
}

/* ---------------- 主流程 ---------------- */

async function writeTextFile(file: string, content: string): Promise<void> {
  await ensureDir(path.dirname(file));
  await fs.writeFile(file, content, "utf8");
}

/**
 * 跑完整五阶段。降级规则：
 *  - discover 一条来源都没拿到 → 抛 ResearchError（没有材料就没有报告，不能假装成功）
 *  - question / verify 出错 → 记 warning 继续（少几道追问、少几条结论，报告仍然可读）
 *  - synthesize 出错 → 用最小骨架兜底（交付物优先级高于完美）
 *  - render 出错 → 保留 synthesis.md，reportPath 留空，整体仍返回
 */
export async function runResearch(input: ResearchInput, deps: ResearchDeps): Promise<ResearchResult> {
  const question = (input.question ?? "").trim();
  if (!question) throw new ResearchError("research_empty_question", "研究问题不能为空");

  const maxSources = Math.max(1, input.maxSources ?? DEFAULT_MAX_SOURCES);
  const maxPerHost = Math.max(1, input.maxPerHost ?? DEFAULT_MAX_PER_HOST);
  const stamp = (): string => deps.now?.() ?? new Date().toISOString();

  const runId = `rs_${randomBytes(4).toString("hex")}`;
  const runDir = path.join(input.outDir, runId);
  await ensureDir(runDir);

  const discoverFile = path.join(runDir, "discover.json");
  const questionsFile = path.join(runDir, "questions.json");
  const evidenceFile = path.join(runDir, "evidence.json");
  const synthesisFile = path.join(runDir, "synthesis.md");
  const reportFile = path.join(runDir, "report.docx");

  const stages: ResearchStage[] = [];
  const warnings: string[] = [];

  /* 1. discover */
  const discoverStart = stamp();
  let discovery: Discovery;
  try {
    discovery = await discoverSources(question, deps, { maxSources, maxPerHost, stamp }, warnings);
  } catch (error) {
    throw new ResearchError("research_discover_failed", `discover 阶段失败，无法继续：${errorMessage(error)}`);
  }
  await writeTextFile(
    discoverFile,
    `${JSON.stringify(
      {
        runId,
        question,
        generatedAt: discoverStart,
        queries: discovery.queries,
        candidates: discovery.candidates,
        sources: discovery.sources.map((source) => ({
          id: source.id,
          url: source.url,
          title: source.title,
          fetchedAt: source.fetchedAt,
          chars: source.text.length,
          // 只留片段：正文可能几百 KB，中间产物要能被人打开看
          preview: source.text.slice(0, 200),
        })),
        skipped: discovery.skipped,
        warnings,
      },
      null,
      2,
    )}\n`,
  );
  stages.push({ name: "discover", startedAt: discoverStart, endedAt: stamp(), artifact: discoverFile });

  /* 2. question */
  const questionStart = stamp();
  let questions: ResearchQuestion[] = [];
  try {
    questions = buildQuestions(discovery.sources);
  } catch (error) {
    warnings.push(`question 阶段生成追问失败，已降级为空清单：${errorMessage(error)}`);
  }
  try {
    await writeTextFile(
      questionsFile,
      `${JSON.stringify({ runId, question, generatedAt: questionStart, questions }, null, 2)}\n`,
    );
  } catch (error) {
    warnings.push(`question 阶段写入 questions.json 失败：${errorMessage(error)}`);
  }
  stages.push({ name: "question", startedAt: questionStart, endedAt: stamp(), artifact: questionsFile });

  /* 3. verify */
  const verifyStart = stamp();
  let claims: ResearchClaim[] = [];
  let tensions: Tension[] = [];
  try {
    const candidates = extractClaims(discovery.sources);
    claims = candidates.map((candidate, index) => {
      const checked = verifyClaimText(candidate.text, discovery.sources);
      return {
        id: `c${index + 1}`,
        text: candidate.text,
        sourceIds: checked.sourceIds,
        verified: checked.verified,
        ...(checked.evidence ? { evidence: checked.evidence } : {}),
      };
    });
    tensions = scanTensions(discovery.sources);
  } catch (error) {
    warnings.push(`verify 阶段核对失败，本次没有可用结论：${errorMessage(error)}`);
  }
  try {
    await writeTextFile(
      evidenceFile,
      `${JSON.stringify(
        {
          runId,
          checkedAt: verifyStart,
          claims,
          tensions,
          stats: {
            claims: claims.length,
            verified: claims.filter((claim) => claim.verified).length,
            unverified: claims.filter((claim) => !claim.verified).length,
          },
        },
        null,
        2,
      )}\n`,
    );
  } catch (error) {
    warnings.push(`verify 阶段写入 evidence.json 失败：${errorMessage(error)}`);
  }
  stages.push({ name: "verify", startedAt: verifyStart, endedAt: stamp(), artifact: evidenceFile });

  /* 4. synthesize */
  const synthesizeStart = stamp();
  let markdown: string;
  try {
    markdown = renderSynthesis({
      question,
      runId,
      generatedAt: synthesizeStart,
      sources: discovery.sources,
      claims,
      tensions,
    });
  } catch (error) {
    warnings.push(`synthesize 阶段生成正文失败，已写入最小骨架：${errorMessage(error)}`);
    markdown = `# ${question}\n\n本次研究流程在合成阶段失败，仅保留标题与运行编号（${runId}）。\n`;
  }
  try {
    await writeTextFile(synthesisFile, markdown);
  } catch (error) {
    warnings.push(`synthesize 阶段写入 synthesis.md 失败：${errorMessage(error)}`);
  }
  stages.push({ name: "synthesize", startedAt: synthesizeStart, endedAt: stamp(), artifact: synthesisFile });

  /* 5. render */
  const renderStart = stamp();
  let reportPath: string | undefined;
  try {
    const blocks = markdownToBlocks(markdown);
    const written = await deps.writeDocx(blocks, reportFile);
    reportPath = written;
  } catch (error) {
    // .docx 是交付物，但 synthesis.md 也有复核价值；这里不抛，交给调用方看 warning
    warnings.push(`render 阶段生成 docx 失败，已保留 synthesis.md：${errorMessage(error)}`);
  }
  stages.push({
    name: "render",
    startedAt: renderStart,
    endedAt: stamp(),
    artifact: reportPath ?? synthesisFile,
  });

  const unverifiedCount = claims.filter((claim) => !claim.verified).length;
  return {
    runId,
    question,
    stages,
    sources: discovery.sources,
    claims,
    unverifiedCount,
    ...(reportPath ? { reportPath } : {}),
    warnings,
  };
}
