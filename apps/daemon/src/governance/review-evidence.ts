/**
 * 验收证据视图：把子报告冻结的 criteria、proof 引用与对应运行的真实产物摘录
 * 拼成可直接逐条核对的快照。
 *
 * 设计边界：
 * - 只提供事实与提示，不替模型判断：`evidenceHint` 仅在**完整产物文本**（不是返回给
 *   上级的截断摘录）中找不到标准关键词时给出“请核查”的提示，绝不据此自动拒收；
 * - 全文扫描有界（默认 2MB）；触发上限时在 artifact 中显式标记 `truncatedForScan`
 *   并给出实际扫描字节数，提示文案绝不把“摘录截断”与“产物缺项”混为一谈；
 * - 摘录有界（默认 4KB，优先保留标准关键词附近的关键段），并始终带 digest / 字节数；
 * - 对运行证据读取归档条目；对“子报告引用了孙报告”的 proof，退化为该报告的摘要摘录；
 * - 不读模型私有推理，不改变任何治理状态。
 */
import { readdirSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { canonicalJson, sha256Hex, type AssuranceLevel, type Governance as G } from "@calcite/contract";
import {
  evaluateMechanicalChecks,
  extractClaimedEditedPaths,
  type EvaluateMechanicalChecksInput,
  type MechanicalCheckEvaluation,
  type MechanicalCheckFact,
  type MechanicalCheckStatus,
  type VerificationDiffSummary,
  type VerificationEvidence,
} from "./mechanical-assurance.ts";

export {
  evaluateMechanicalChecks,
  extractClaimedEditedPaths,
  type EvaluateMechanicalChecksInput,
  type MechanicalCheckEvaluation,
  type MechanicalCheckFact,
  type MechanicalCheckStatus,
  type VerificationDiffSummary,
  type VerificationEvidence,
};

/**
 * 完整产物中找不到标准关键词时的提示前缀（只提示，不自动拒收）。
 * 实际提示必须由 `evidenceKeywordHint` 附带扫描字节数与是否截断扫描。
 */
export const EVIDENCE_KEYWORD_HINT = "在完整产物中未找到标准关键词，请核查";

/** 证据缺失（proof.ref 无法解析到产物）时的提示；与“关键词缺项”区分。 */
export const EVIDENCE_MISSING_HINT = "未找到可核对的产物证据，请核查";

/** 产物摘录的默认上限：2–4KB 量级，足以核对关键段落，又不淹没上下文。 */
export const EVIDENCE_EXCERPT_LIMIT = 4096;

/**
 * 全文扫描的默认上限：2MB。超过时只扫描前 2MB，并在 artifact 中标记
 * `truncatedForScan`，让上级明确知道提示不是“摘录截断”造成的。
 */
export const EVIDENCE_SCAN_LIMIT = 2 * 1024 * 1024;

/** 归档 / 报告的原始证据来源（内容尚未裁剪）。 */
export interface EvidenceSource {
  runId?: string;
  reportId?: string;
  status: string;
  digest: string;
  path?: string;
  bytes: number;
  content: string;
  /** 产物实际观察时间（归档条目 timestamp 或报告生成时间）；负向声明新鲜度对照用。 */
  observedAt?: string | number;
  /** 经 `@calcite/audit` AssuranceEvaluator 核定的真实保障等级。 */
  assurance?: AssuranceLevel;
  /** 附着于运行/槽位留档的结构化机械验证证据（可选）。 */
  verificationEvidence?: VerificationEvidence;
}

/** 随 proof 一起给出的产物摘录。 */
export interface ArtifactExcerpt {
  runId?: string;
  reportId?: string;
  status: string;
  digest: string;
  path?: string;
  bytes: number;
  excerpt: string;
  truncated: boolean;
  /** 实际扫描的字节数：未触发扫描上限时等于产物字节数。 */
  scannedBytes: number;
  /** 返回给上级的摘录字节数。 */
  excerptBytes: number;
  /** 是否因扫描上限只扫描了完整产物的前缀（而摘录的 `truncated` 只表示摘录裁剪）。 */
  truncatedForScan: boolean;
  /** 经 `@calcite/audit` 核定的真实保障等级（recorded / correlated / attested）。 */
  assurance?: AssuranceLevel;
}

/** 验收时当前工作区里与负向声明相关的状态。 */
export interface NegativeClaimCurrentState {
  exists: boolean;
  /** 具体路径或 glob 首个命中文件的字节数。 */
  bytes?: number;
  /** glob 在验收快照中的命中数。 */
  matches?: number;
}

/**
 * 负向声明审计提示：只并列“报告时观察到的负向声明”与“验收时当前工作区状态”，
 * 不改判 accept/rework。`changed=true` 时附带简短提示文案。
 */
export interface NegativeClaimHint {
  claim: string;
  observedAt: string;
  acceptanceAt: string;
  path?: string;
  /** glob 唯一/首个命中时的具体路径（仅作核对线索）。 */
  matchedPath?: string;
  current: NegativeClaimCurrentState;
  changed: boolean;
  /** 仅 changed=true 时给出的一句提示。 */
  hint?: string;
}

/** 单条 proof 的验收证据：引用 + 产物摘录 + 提示。 */
export interface ProofEvidence {
  criterionId: string;
  ref: string;
  artifact?: ArtifactExcerpt;
  evidenceHint?: string;
  /** 负向声明（不存在/未找到/0 命中/not found/missing 等）与验收快照的差异提示。 */
  negativeClaimHint?: NegativeClaimHint;
  /** 结构化机械验证事实与告警（exitCode / diffSummary / verifierVerdict）。 */
  mechanicalChecks?: MechanicalCheckEvaluation;
}

/** 一份子报告的验收证据视图。 */
export interface ChildReportEvidence {
  orderId: string;
  reportId: string;
  attempt: number;
  status: G.Order["status"];
  objective: string;
  criteria: Array<{ id: string; text: string }>;
  proofs: ProofEvidence[];
}

const PUNCTUATION = /[，。；：、（）()【】\[\]{}<>《》『』「」“”"'‘’,.;:!?！？|·—–]+/gu;
/** 常见连接/修饰前缀：剥掉后留下可核对的关键词元。 */
const LEADING_PARTICLES =
  /^(?:的|了|并|且|均|与|和|及|或|含|带有|带|必须|需要|给出|提供|同时|全部|所有|每条|每个|每一|可按|能够|可以)+/u;
const TRAILING_PARTICLES = /(?:的|了|等)$/u;
/** 泛化词不作为“唯一命中”依据，避免因为“覆盖/文件”等常见词漏掉真正的缺项。 */
const GENERIC_KEYWORDS = new Set([
  "覆盖", "文件", "报告", "检查", "质量", "给出", "提供", "内容", "标准",
  "要求", "主要", "全部", "所有", "每条", "每个", "进行", "完成", "相关",
]);

function splitConnectors(value: string): string[] {
  // 只在连接词两侧都有至少两个汉字时切开，避免破坏英文路径/标识。
  return value.split(/(?<=[\p{Script=Han}]{2})(?:与|和|及|或|并|且|均)(?=[\p{Script=Han}]{2})/u);
}

/**
 * 从 criterion 文本提取可核对的关键词元：
 * - 英文/路径/编号按空白与标点切分后原样保留；
 * - 中文按标点与常见连接词切分，剥掉“的/并给出/需要”等修饰；
 * - 过滤单字与纯数字，最多 24 个；匹配时优先非泛化词。
 */
export function criterionKeywords(text: string): string[] {
  const normalized = String(text ?? "")
    .toLowerCase()
    .replace(PUNCTUATION, " ");
  const out = new Set<string>();
  for (const raw of normalized.split(/\s+/u)) {
    for (const part of splitConnectors(raw)) {
      const token = part.replace(LEADING_PARTICLES, "").replace(TRAILING_PARTICLES, "").trim();
      if (token.length < 2) continue;
      if (/^[0-9]+$/u.test(token)) continue;
      out.add(token);
      if (out.size >= 24) return [...out];
    }
  }
  return [...out];
}

function normalizeForMatch(value: string): string {
  return String(value ?? "").toLowerCase().replace(/\s+/gu, "");
}

/**
 * 摘录中是否包含 criterion 的关键词元。
 * 优先要求命中非泛化关键词；若 criterion 只有泛化词，则退回全部关键词。
 * 无法提取关键词时返回 true（没有依据就不误报）。
 */
export function hasCriterionKeyword(excerpt: string, criterionText: string): boolean {
  const haystack = normalizeForMatch(excerpt);
  if (!haystack) return false;
  const keywords = criterionKeywords(criterionText);
  if (keywords.length === 0) return true;
  const specific = keywords.filter((keyword) => !GENERIC_KEYWORDS.has(keyword));
  const candidates = specific.length > 0 ? specific : keywords;
  return candidates.some((keyword) => haystack.includes(normalizeForMatch(keyword)));
}

/** 全文扫描结果：关键词是否命中、实际扫描字节数与是否触发扫描上限。 */
export interface CriterionKeywordScan {
  found: boolean;
  scannedBytes: number;
  truncatedForScan: boolean;
}

/**
 * 在完整产物文本中扫描 criterion 关键词（不再只看 4KB 摘录）。
 * 超过上限时只扫描前 limit 字节并标记 truncatedForScan；提示文案据此明确
 * 说明扫描范围，避免上级把“摘录截断”误当成缺项原因。
 */
export function scanCriterionKeyword(
  content: string,
  criterionText: string,
  limit = EVIDENCE_SCAN_LIMIT,
): CriterionKeywordScan {
  const text = String(content ?? "");
  const max = Math.max(1024, Math.floor(limit));
  const buffer = Buffer.from(text, "utf8");
  const truncatedForScan = buffer.length > max;
  const scanned = truncatedForScan ? buffer.subarray(0, max).toString("utf8") : text;
  return {
    found: hasCriterionKeyword(scanned, criterionText),
    scannedBytes: truncatedForScan ? max : buffer.length,
    truncatedForScan,
  };
}

/** 生成关键词缺项提示：必须带扫描字节数，并区分是否截断扫描。 */
export function evidenceKeywordHint(scan: Pick<CriterionKeywordScan, "scannedBytes" | "truncatedForScan">): string {
  const scope = scan.truncatedForScan
    ? `已扫描前 ${scan.scannedBytes} bytes，超出扫描上限，未覆盖全文`
    : `已扫描 ${scan.scannedBytes} bytes`;
  return `在完整产物中未找到标准关键词（${scope}），请核查`;
}

/**
 * 为单个 criterion 裁剪摘录：优先抓取关键词附近的关键段（±320 字符），
 * 找不到关键词时保留首尾两段；总长不超过 limit。
 */
export function excerptForCriterion(
  content: string,
  criterionText: string,
  limit = EVIDENCE_EXCERPT_LIMIT,
): { excerpt: string; truncated: boolean } {
  const text = String(content ?? "");
  const max = Math.max(512, Math.floor(limit));
  if (text.length <= max) return { excerpt: text, truncated: false };
  const normalized = text.toLowerCase();
  const keywords = criterionKeywords(criterionText)
    .map((keyword) => keyword.toLowerCase())
    .filter((keyword) => keyword.length >= 2);
  const ranges: Array<[number, number]> = [];
  for (const keyword of keywords) {
    let from = 0;
    while (ranges.length < 48) {
      const at = normalized.indexOf(keyword, from);
      if (at < 0) break;
      ranges.push([Math.max(0, at - 320), Math.min(text.length, at + keyword.length + 320)]);
      from = at + keyword.length;
    }
  }
  if (ranges.length === 0) {
    const head = Math.floor(max / 2);
    const tail = max - head;
    return {
      excerpt: `${text.slice(0, head)}\n…\n${text.slice(-tail)}`,
      truncated: true,
    };
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && range[0] <= last[1] + 120) {
      last[1] = Math.max(last[1], range[1]);
    } else {
      merged.push([range[0], range[1]]);
    }
  }
  let excerpt = "";
  let coveredTo = 0;
  for (const [start, end] of merged) {
    if (excerpt.length >= max) break;
    const piece = `${excerpt ? "\n…\n" : ""}${text.slice(start, end)}`;
    if (excerpt.length + piece.length > max) {
      excerpt += piece.slice(0, Math.max(0, max - excerpt.length));
      excerpt += "…";
      break;
    }
    excerpt += piece;
    coveredTo = end;
  }
  if (coveredTo < text.length && !excerpt.endsWith("…")) excerpt += "\n…";
  return { excerpt, truncated: true };
}

const NEGATIVE_CLAIM_PATTERN =
  /(?:不存在|未找到|未发现|找不到|查无|缺失|缺少|0\s*命中|零命中|未命中|无匹配|no\s+such\s+file(?:\s+or\s+directory)?|not\s+found|does\s+not\s+exist|doesn't\s+exist|missing|absent|0\s+matches?|no\s+matches?|没有[^\n]{0,12}(?:文件|目录|配置|路径)|无[^\n]{0,12}(?:文件|目录|配置|路径)|\b[A-Za-z0-9_.*?\[\]/-]+\s*=\s*0\b)/i;
const ZERO_MATCH_PATTERN = /^(?:0\s*命中|零命中|未命中|无匹配|0\s+matches?|no\s+matches?)$/i;
const GLOB_CHARS = /[*?[]/;
const SKIP_WALK_DIRS = new Set(["node_modules", ".git", ".calcite", ".calcite-work"]);

function toPosixPath(value: string): string {
  return value.replace(/\\/g, "/");
}

function isoTime(value: string | number | undefined, fallback: string): string {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim();
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
    return trimmed;
  }
  return fallback;
}

function stripTokenWrapping(raw: string): string {
  return raw
    .trim()
    .replace(/^[`'"([{<]+/u, "")
    .replace(/[`'")\]}>,;。，；：]+$/u, "")
    .replace(/:\d+(?:-\d+)?$/u, "")
    .replace(/\/+$/u, "");
}

function looksLikePathToken(raw: string): boolean {
  const token = stripTokenWrapping(raw);
  if (token.length < 2 || token.length > 260) return false;
  if (/[\u4e00-\u9fff]/u.test(token)) return false;
  if (/^(?:https?|file):\/\//i.test(token)) return false;
  if (token.startsWith("-") || /^[0-9]+$/u.test(token)) return false;
  if (/[|\\<>{}()$=,]/.test(token)) return false;
  if (/^[A-Z]\d+(?:\/[A-Z]\d+)+$/u.test(token)) return false;
  if (token.includes("/")) {
    if (token === "/" || token.startsWith("//")) return false;
    return /^[A-Za-z0-9_.*?\[\]-]+(?:\/[A-Za-z0-9_.*?\[\]-]+)*$/u.test(token);
  }
  return /^[A-Za-z0-9_.*?\[\]-]+\.[A-Za-z0-9.*?]+$/u.test(token);
}

interface PathCandidate {
  path: string;
  source: "find" | "quoted" | "plain";
}

function findCommandCandidates(line: string): PathCandidate[] {
  const out: PathCandidate[] = [];
  const findRe = /\bfind\b/gi;
  let match: RegExpExecArray | null;
  while ((match = findRe.exec(line)) !== null) {
    const tail = line.slice(match.index);
    const rawTokens = tail.match(/`[^`]*`|'[^']*'|"[^"]*"|\S+/g) ?? [];
    const tokens = rawTokens.map((token) => stripTokenWrapping(token.replace(/^[`'"]|[`'"]$/g, "")));
    let base: string | undefined;
    let name: string | undefined;
    for (let i = 1; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token === "-name" || token === "-iname") {
        name = tokens[i + 1];
        break;
      }
      if (!token || token.startsWith("-") || token === "(" || token === "!" || token === "\\(") continue;
      if (base === undefined) base = token;
    }
    if (!name) continue;
    const cleanName = stripTokenWrapping(name);
    if (!cleanName || !looksLikePathToken(cleanName)) continue;
    const cleanBase = base ? stripTokenWrapping(base) : "";
    const pattern = cleanBase && cleanBase !== "."
      ? `${cleanBase.replace(/\/+$/u, "")}/**/${cleanName}`
      : `**/${cleanName}`;
    out.push({ path: pattern, source: "find" });
  }
  return out;
}

function quotedPathCandidates(line: string): PathCandidate[] {
  const out: PathCandidate[] = [];
  const quoteRe = /`([^`\n]+)`|'([^'\n]+)'|"([^"\n]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = quoteRe.exec(line)) !== null) {
    const inner = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!inner) continue;
    for (const part of inner.split(/\s+/)) {
      if (looksLikePathToken(part)) out.push({ path: stripTokenWrapping(part), source: "quoted" });
    }
  }
  return out;
}

function plainPathCandidates(line: string): PathCandidate[] {
  const out: PathCandidate[] = [];
  const parts = line
    .replace(/[`'"()\[\]{}（）【】<>]/gu, " ")
    .split(/[\s,;，。；：:=→]+/u);
  for (const part of parts) {
    if (!part) continue;
    if (looksLikePathToken(part)) out.push({ path: stripTokenWrapping(part), source: "plain" });
  }
  return out;
}

function dedupeCandidates(candidates: readonly PathCandidate[]): PathCandidate[] {
  const seen = new Set<string>();
  const out: PathCandidate[] = [];
  for (const candidate of candidates) {
    if (!candidate.path || seen.has(candidate.path)) continue;
    seen.add(candidate.path);
    out.push(candidate);
  }
  return out;
}

function normalizeReferencePath(raw: string): string | undefined {
  const posix = toPosixPath(stripTokenWrapping(raw)).replace(/^\.\/+/u, "");
  if (!posix || posix === ".") return undefined;
  if (posix.startsWith("/") || /^[A-Za-z]:\//u.test(posix)) return undefined;
  if (posix.split("/").some((segment) => segment === "..")) return undefined;
  return posix.replace(/\/+$/u, "");
}

function globToRegExp(glob: string): RegExp {
  let out = "^";
  for (let i = 0; i < glob.length; ) {
    const char = glob[i]!;
    if (char === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
        } else {
          out += ".*";
          i += 2;
        }
      } else {
        out += "[^/]*";
        i += 1;
      }
    } else if (char === "?") {
      out += "[^/]";
      i += 1;
    } else if (char === "[") {
      const end = glob.indexOf("]", i + 1);
      if (end > i + 1) {
        out += `[${glob.slice(i + 1, end).replace(/\\/g, "\\\\")}]`;
        i = end + 1;
      } else {
        out += "\\[";
        i += 1;
      }
    } else {
      out += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  out += "$";
  return new RegExp(out);
}

function listWorkspaceFiles(root: string, base: string, limit = 20_000): string[] {
  const files: string[] = [];
  let visited = 0;
  const stack: string[] = [base];
  while (stack.length > 0 && visited < limit) {
    const relDir = stack.pop()!;
    const absDir = relDir ? join(root, relDir) : root;
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited >= limit) break;
      const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_WALK_DIRS.has(entry.name)) continue;
        stack.push(childRel);
      } else if (entry.isFile()) {
        files.push(childRel);
      }
    }
  }
  return files;
}

function queryWorkspaceReference(
  workspaceDir: string,
  rawPath: string,
): { exists: boolean; bytes?: number; matches?: number; matchedPath?: string } {
  // matchedPath 不属于 current 状态字段，只用于提示里给出具体命中路径。
  const reference = normalizeReferencePath(rawPath);
  if (!reference) return { exists: false };
  const root = resolve(workspaceDir);
  if (!GLOB_CHARS.test(reference)) {
    const abs = resolve(root, reference);
    if (abs !== root && !abs.startsWith(root + sep)) return { exists: false };
    try {
      const stat = statSync(abs);
      return {
        exists: true,
        ...(stat.isFile() ? { bytes: stat.size } : {}),
      };
    } catch {
      return { exists: false };
    }
  }
  const pattern = reference.includes("/") ? reference : `**/${reference}`;
  const segments = pattern.split("/");
  const staticSegments: string[] = [];
  for (const segment of segments) {
    if (!segment || GLOB_CHARS.test(segment)) break;
    staticSegments.push(segment);
  }
  const base = staticSegments.join("/");
  const regex = globToRegExp(pattern);
  const matched = listWorkspaceFiles(root, base).filter((file) => regex.test(file)).sort();
  let bytes: number | undefined;
  if (matched[0]) {
    try {
      const stat = statSync(join(root, matched[0]));
      if (stat.isFile()) bytes = stat.size;
    } catch {
      /* 读不到大小不影响存在性结论 */
    }
  }
  return {
    exists: matched.length > 0,
    ...(bytes !== undefined ? { bytes } : {}),
    matches: matched.length,
    ...(matched[0] !== undefined ? { matchedPath: matched[0] } : {}),
  };
}

function isContentSearchZeroHit(line: string, matchedText: string): boolean {
  if (!ZERO_MATCH_PATTERN.test(matchedText.trim())) return false;
  if (/\b(?:grep|rg|ripgrep|ag)\b/i.test(line)) return true;
  if (/(?:对|在)\s*[^，。；\n]{1,120}(?:零命中|0\s*命中|未命中|无匹配)/u.test(line)) return true;
  return false;
}

function negativeClaimHintMessage(input: {
  observedAt: string;
  acceptanceAt: string;
  hasPath: boolean;
}): string {
  if (input.hasPath) {
    return `报告声称为负向（观察于 ${input.observedAt}），验收时该路径已存在/状态已变化（${input.acceptanceAt}），请核查是否环境变化导致误判。`;
  }
  return `报告含负向声明（观察于 ${input.observedAt}），验收时无法定位路径对照快照（${input.acceptanceAt}），请核查是否环境变化导致误判。`;
}

interface EvaluatedNegativeClaim {
  claim: string;
  path?: string;
  matchedPath?: string;
  current: NegativeClaimCurrentState;
  changed: boolean;
  score: number;
}

/**
 * 审计产物中的负向声明并与验收时工作区对照。
 * - 能提取路径/glob 时比较验收快照的存在性/字节数/glob 命中数；
 * - 只有状态确实变化（changed=true）时附带一句提示；不改变任何治理决定；
 * - 提取不到路径时仍返回通用提示对象（changed=true，无 path）。
 */
export function auditNegativeClaims(input: {
  content: string;
  workspaceDir?: string;
  observedAt?: string | number;
  acceptanceAt?: string | number;
}): NegativeClaimHint | undefined {
  const workspaceDir = input.workspaceDir;
  if (!workspaceDir) return undefined;
  const acceptanceAt = isoTime(input.acceptanceAt, new Date().toISOString());
  const observedAt = isoTime(input.observedAt, acceptanceAt);
  const lines = String(input.content ?? "").split(/\r?\n/);
  const concrete: EvaluatedNegativeClaim[] = [];
  const generic: EvaluatedNegativeClaim[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const matched = line.match(NEGATIVE_CLAIM_PATTERN);
    if (!matched) continue;
    if (isContentSearchZeroHit(line, matched[0])) continue;
    const claim = line.slice(0, 500);
    const candidates = dedupeCandidates([
      ...findCommandCandidates(line),
      ...quotedPathCandidates(line),
      ...plainPathCandidates(line),
    ]);
    if (candidates.length === 0) {
      generic.push({
        claim,
        current: { exists: false },
        changed: true,
        score: 0,
      });
      continue;
    }
    const candidate = candidates[0]!;
    const current = queryWorkspaceReference(workspaceDir, candidate.path);
    const matchedPath = current.matchedPath;
    let score = 0;
    if (candidate.source === "find") score += 100;
    if (GLOB_CHARS.test(candidate.path)) score += 50;
    if (matchedPath !== undefined) score += 40;
    if (/\.[A-Za-z0-9]{1,8}$/u.test(candidate.path)) score += 10;
    if (current.exists && current.bytes !== undefined) score += 5;
    concrete.push({
      claim,
      path: candidate.path,
      ...(matchedPath !== undefined ? { matchedPath } : {}),
      current: {
        exists: current.exists,
        ...(current.bytes !== undefined ? { bytes: current.bytes } : {}),
        ...(current.matches !== undefined ? { matches: current.matches } : {}),
      },
      changed: current.exists,
      score,
    });
  }
  const changedConcrete = concrete
    .filter((item) => item.changed)
    .sort((a, b) => b.score - a.score);
  const chosen = changedConcrete[0] ?? concrete[0] ?? generic[0];
  if (!chosen) return undefined;
  const hasPath = chosen.path !== undefined;
  return {
    claim: chosen.claim,
    observedAt,
    acceptanceAt,
    ...(chosen.path !== undefined ? { path: chosen.path } : {}),
    ...(chosen.matchedPath !== undefined ? { matchedPath: chosen.matchedPath } : {}),
    current: chosen.current,
    changed: chosen.changed,
    ...(chosen.changed
      ? { hint: negativeClaimHintMessage({ observedAt, acceptanceAt, hasPath }) }
      : {}),
  };
}

export interface BuildChildReportEvidenceInput {
  order: G.Order;
  report: G.Report;
  /** 按 proof.ref 解析原始证据；找不到时返回 undefined（仍保留 proof 与提示）。 */
  artifactForRef(ref: string): EvidenceSource | undefined;
  /** 验收时工作区根目录；提供时才对负向声明做当前状态对照。 */
  workspaceDir?: string;
  /** 验收快照时间（T2）；缺省为构建证据的当前时间。 */
  acceptanceAt?: string | number;
  /** 返回给上级的摘录上限（字符数）；默认 EVIDENCE_EXCERPT_LIMIT。 */
  limit?: number;
  /** 完整产物扫描上限（字节数）；默认 EVIDENCE_SCAN_LIMIT。 */
  scanLimit?: number;
}

/**
 * 构建一份子报告的验收证据视图。
 * - criteria 取订单冻结的标准；
 * - proofs 保留报告里的全部引用；每条附产物摘录（含 digest）与关键词提示；
 * - 关键词提示以**完整产物扫描**为准：摘录未含但全文含时不提示，避免“摘录截断”歧义；
 * - 同一 ref 被多个 criterion 复用时只解析一次。
 */
export function buildChildReportEvidence(input: BuildChildReportEvidenceInput): ChildReportEvidence {
  const { order, report } = input;
  const cache = new Map<string, EvidenceSource | undefined>();
  const negativeCache = new Map<string, NegativeClaimHint | undefined>();
  const proofs: ProofEvidence[] = [];
  for (const proof of report.proofs) {
    let source = cache.get(proof.ref);
    if (!cache.has(proof.ref)) {
      source = input.artifactForRef(proof.ref);
      cache.set(proof.ref, source);
    }
    const criterionText = order.criteria.find((criterion) => criterion.id === proof.criterionId)?.text ?? "";
    let artifact: ArtifactExcerpt | undefined;
    let evidenceHint: string | undefined;
    let negativeClaimHint: NegativeClaimHint | undefined;
    let mechanicalChecks: MechanicalCheckEvaluation | undefined;
    if (source === undefined) {
      evidenceHint = EVIDENCE_MISSING_HINT;
    } else {
      const { excerpt, truncated } = excerptForCriterion(source.content, criterionText, input.limit);
      const scan = scanCriterionKeyword(source.content, criterionText, input.scanLimit);
      artifact = {
        ...(source.runId !== undefined ? { runId: source.runId } : {}),
        ...(source.reportId !== undefined ? { reportId: source.reportId } : {}),
        status: source.status,
        digest: source.digest,
        ...(source.path !== undefined ? { path: source.path } : {}),
        bytes: source.bytes,
        excerpt,
        truncated,
        scannedBytes: scan.scannedBytes,
        excerptBytes: Buffer.byteLength(excerpt, "utf8"),
        truncatedForScan: scan.truncatedForScan,
        ...(source.assurance !== undefined ? { assurance: source.assurance } : {}),
      };
      if (!scan.found) evidenceHint = evidenceKeywordHint(scan);
      if (!negativeCache.has(proof.ref)) {
        negativeCache.set(
          proof.ref,
          auditNegativeClaims({
            content: source.content,
            workspaceDir: input.workspaceDir,
            observedAt: source.observedAt,
            acceptanceAt: input.acceptanceAt,
          }),
        );
      }
      negativeClaimHint = negativeCache.get(proof.ref);
      if (source.verificationEvidence !== undefined) {
        mechanicalChecks = evaluateMechanicalChecks({
          verificationEvidence: source.verificationEvidence,
          content: source.content,
          criterionText,
        });
      }
    }
    proofs.push({
      criterionId: proof.criterionId,
      ref: proof.ref,
      ...(artifact !== undefined ? { artifact } : {}),
      ...(evidenceHint !== undefined ? { evidenceHint } : {}),
      ...(negativeClaimHint !== undefined ? { negativeClaimHint } : {}),
      ...(mechanicalChecks !== undefined ? { mechanicalChecks } : {}),
    });
  }
  return {
    orderId: order.id,
    reportId: report.id,
    attempt: report.attempt,
    status: order.status,
    objective: order.objective,
    criteria: order.criteria.map((criterion) => ({ id: criterion.id, text: criterion.text })),
    proofs,
  };
}

/** 便于测试/日志：证据视图的摘要（不含大段摘录）。 */
export function summarizeChildReportEvidence(evidence: ChildReportEvidence): Record<string, unknown> {
  return {
    orderId: evidence.orderId,
    reportId: evidence.reportId,
    criteria: evidence.criteria.length,
    proofs: evidence.proofs.length,
    hinted: evidence.proofs.filter((proof) => proof.evidenceHint !== undefined).length,
    negativeClaimHinted: evidence.proofs.filter((proof) => proof.negativeClaimHint?.changed === true).length,
    mechanicalFailed: evidence.proofs.filter((proof) => proof.mechanicalChecks?.status === "fail").length,
    mechanicalWarned: evidence.proofs.filter((proof) => proof.mechanicalChecks?.status === "warn").length,
    digest: sha256Hex(canonicalJson(evidence)),
  };
}
