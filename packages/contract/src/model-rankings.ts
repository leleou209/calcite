/**
 * 模型排名数据（Artificial Analysis，零依赖纯函数，daemon 与前端共用）。
 *
 * 为什么需要它：仅靠模型名称里的版本号只能判断“同家族里谁更新”，无法回答“这个模型到底老不老、强不强”。
 * Artificial Analysis（https://artificialanalysis.ai/）提供独立评测的 Intelligence Index（综合智能指数）与发布日期，
 * 这里把它的免费 Data API（`/api/v2/language/models/free`）返回的数据解析、与本地模型 ID 对齐，并作为“较旧”与“推荐”的客观依据。
 *
 * 合规：使用其 API 必须署名（可见的来源链接），且需要用户自己的 API Key（免费注册即可，100 次请求 / 24 小时）。
 * 本模块只做解析与匹配；抓取、Key 存储与缓存在 daemon 侧，署名展示在前端。
 */

export const MODEL_RANKING_SOURCE = {
  id: "artificialanalysis",
  name: "Artificial Analysis",
  url: "https://artificialanalysis.ai/",
  apiKeyUrl: "https://artificialanalysis.ai/api-key-management-redirect",
  endpoint: "https://artificialanalysis.ai/api/v2/language/models/free",
} as const;

export interface ModelRankingEntry {
  id: string;
  slug: string;
  name: string;
  /** 模型厂商名（如 "Anthropic"）。 */
  creator: string;
  /** ISO 日期 YYYY-MM-DD。 */
  releaseDate?: string;
  /** Intelligence Index 综合智能指数（0–100 量级）；未测评为 null。 */
  intelligence: number | null;
  /** 在 AA 当前榜单的任意评测维度（含 coding / legal / finance 等）是否有分；全为 null 表示 AA 已将其移出活跃评测。 */
  hasAnyEvaluation?: boolean;
  priceInput?: number | null;
  priceOutput?: number | null;
}

export interface ModelRankingSnapshot {
  source: typeof MODEL_RANKING_SOURCE.id;
  /** 抓取时间（毫秒时间戳）。 */
  fetchedAt: number;
  /** Intelligence Index 版本（major.minor，如 5）。分数只应在同一大版本内比较。 */
  indexVersion: number | null;
  entries: ModelRankingEntry[];
}

/** 写入分类结果的排名视图（某个本地模型匹配到的 AA 条目）。 */
export interface ModelRankingView {
  /** Intelligence Index 综合智能指数；若该模型在 AA 库内有发布日期 / 价格但未纳入当前指数版本，则为 null。 */
  intelligence: number | null;
  /** 在全部已评测模型里的名次（1 = 最强）；未评分时为 null。 */
  rank: number | null;
  total: number;
  releaseDate?: string;
  matchedName: string;
  matchedSlug: string;
  creator: string;
  /** exact：ID 精确对上；variant：只对上其推理强度 / 思考变体（取其中最高分）。 */
  match: "exact" | "variant";
  indexVersion?: number;
  /** AA 记录的输出 token 单价（$/1M），供缺少厂商价格元数据时推断档位。 */
  priceOutput?: number | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

export interface ParsedRankingPage {
  indexVersion: number | null;
  entries: ModelRankingEntry[];
  hasMore: boolean;
  page: number;
  totalPages: number;
}

/** 解析 `/api/v2/language/models/free` 的一页响应（对未知 / 缺失字段宽容，字段只会被弃用不会改名）。 */
export function parseArtificialAnalysisPage(payload: unknown): ParsedRankingPage {
  const root = asRecord(payload);
  if (!root || !Array.isArray(root.data)) throw new Error("Artificial Analysis 响应格式不符：缺少 data 数组");
  const pagination = asRecord(root.pagination);
  const entries: ModelRankingEntry[] = [];
  for (const raw of root.data) {
    const item = asRecord(raw);
    if (!item) continue;
    const slug = str(item.slug) ?? str(item.id);
    const name = str(item.name);
    if (!slug || !name) continue;
    const evaluations = asRecord(item.evaluations);
    const pricing = asRecord(item.pricing);
    const creator = asRecord(item.model_creator);
    const intelligence = num(evaluations?.artificial_analysis_intelligence_index);
    const hasAnyEvaluation = evaluations
      ? Object.values(evaluations).some((v) => num(v) !== null)
      : false;
    entries.push({
      id: str(item.id) ?? slug,
      slug,
      name,
      creator: str(creator?.name) ?? "",
      ...(str(item.release_date) ? { releaseDate: str(item.release_date)!.slice(0, 10) } : {}),
      intelligence,
      hasAnyEvaluation,
      priceInput: num(pricing?.price_1m_input_tokens),
      priceOutput: num(pricing?.price_1m_output_tokens),
    });
  }
  return {
    indexVersion: num(root.intelligence_index_version),
    entries,
    hasMore: pagination?.has_more === true,
    page: num(pagination?.page) ?? 1,
    totalPages: num(pagination?.total_pages) ?? 1,
  };
}

// ─────────────────────────────────────────────────────────────
// ID 对齐
// ─────────────────────────────────────────────────────────────

/** 推理强度 / 思考变体后缀：这些词只表示“同一模型的不同档位运行方式”，不改变模型身份。 */
const VARIANT_WORDS = new Set([
  "thinking", "reasoning", "non", "nonreasoning", "high", "low", "medium", "minimal", "max", "xhigh", "adaptive", "persistent",
  "instruct", "chat", "preview", "latest", "default", "effort", "extended", "budget", "none", "think",
]);

/** 仅做基本清洗（保留日期快照），用于识别用户显式点名某个旧日期快照（如 deepseek-v4-pro-0424）。 */
function normalizeRawKey(raw: string): string {
  let text = raw.toLowerCase().trim();
  text = text.split("/").pop() ?? text;
  text = text.replace(/:(free|beta|thinking|extended)$/, "");
  text = text.replace(/\(.*?\)/g, " ");
  text = text.replace(/[.\s_]+/g, "-").replace(/[^a-z0-9-]+/g, "").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return text;
}

/** 把本地模型 ID / AA slug / AA 名称归一成可比较的键：小写、去厂商前缀与日期快照、点与空白转连字符。 */
export function normalizeModelKey(raw: string): string {
  let text = raw.toLowerCase().trim();
  text = text.split("/").pop() ?? text;
  text = text.replace(/:(free|beta|thinking|extended)$/, "");
  text = text.replace(/\(.*?\)/g, " ");
  text = text.replace(/[-_](20\d{2}[-_]?\d{2}[-_]?\d{2})(?=$|[-_])/g, "");
  text = text.replace(/[-_](0[1-9]|1[0-2])[0-3]\d(?=$|[-_])/g, "");
  text = text.replace(/[-_]2[3-9](0[1-9]|1[0-2])(?=$|[-_])/g, "");
  text = text.replace(/[.\s_]+/g, "-").replace(/[^a-z0-9-]+/g, "").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return text;
}

/** 补齐 Claude 常见的“版本号与档位互换”写法（claude-sonnet-4-5 ↔ claude-4-5-sonnet）。 */
function expandKeyAliases(key: string): string[] {
  if (!key) return [];
  const out = [key];
  const tierFirst = /^claude-(opus|sonnet|haiku|fable)-(\d+(?:-\d+)?)(.*)$/.exec(key);
  if (tierFirst) out.push(`claude-${tierFirst[2]}-${tierFirst[1]}${tierFirst[3]}`);
  const verFirst = /^claude-(\d+(?:-\d+)?)-(opus|sonnet|haiku|fable)(.*)$/.exec(key);
  if (verFirst) out.push(`claude-${verFirst[2]}-${verFirst[1]}${verFirst[3]}`);
  return out;
}

function remainderIsVariant(remainder: string): boolean {
  const words = remainder.split("-").filter(Boolean);
  return words.length > 0 && words.every((w) => VARIANT_WORDS.has(w) || /^\d+k$/.test(w));
}

export interface RankingIndex {
  snapshot: ModelRankingSnapshot;
  /** 有分数的条目按分数降序，rank = 下标 + 1。 */
  ranked: ModelRankingEntry[];
  rankOf: Map<string, number>;
  keys: Array<{ key: string; rawKey: string; entry: ModelRankingEntry }>;
  /** 数据里最新的发布日期（用作“现在”，不依赖本机时钟）。 */
  asOf?: string;
}

export function buildRankingIndex(snapshot: ModelRankingSnapshot): RankingIndex {
  const ranked = snapshot.entries
    .filter((e) => e.intelligence !== null)
    .sort((a, b) => (b.intelligence ?? 0) - (a.intelligence ?? 0));
  const rankOf = new Map<string, number>();
  ranked.forEach((entry, index) => rankOf.set(entry.id, index + 1));
  const keys: RankingIndex["keys"] = [];
  for (const entry of snapshot.entries) {
    const slugKey = normalizeModelKey(entry.slug);
    const slugRaw = normalizeRawKey(entry.slug);
    keys.push({ key: slugKey, rawKey: slugRaw, entry });
    const nameKey = normalizeModelKey(entry.name);
    if (nameKey !== slugKey) keys.push({ key: nameKey, rawKey: normalizeRawKey(entry.name), entry });
  }
  const dates = snapshot.entries.map((e) => e.releaseDate).filter((d): d is string => Boolean(d)).sort();
  return { snapshot, ranked, rankOf, keys, ...(dates.length > 0 ? { asOf: dates[dates.length - 1]! } : {}) };
}

/**
 * 本地模型 → AA 排名条目：
 *  - 若本地 ID 显式带有日期快照（如 deepseek-v4-pro-0424）且 AA 存在同日期条目，优先锁到该快照，避免借用新版分数；
 *  - 否则优先取有 Intelligence Index 分数的条目（含其推理强度变体最高分），若该模型仅在 AA 留有历史发布日期 / 价格而未纳入当前指数版本，则退回匹配该历史条目以提供客观发布日期与取代判定。
 */
export function matchModelRanking(
  item: { id: string; name?: string },
  index: RankingIndex,
): ModelRankingView | undefined {
  const rawKeys = new Set([normalizeRawKey(item.id), ...(item.name ? [normalizeRawKey(item.name)] : [])].filter(Boolean));
  const baseKeys = [normalizeModelKey(item.id), ...(item.name ? [normalizeModelKey(item.name)] : [])].filter(Boolean);
  const itemKeys = [...new Set(baseKeys.flatMap(expandKeyAliases))];
  const itemHasPinnedDate = [...rawKeys].some((rk) => !itemKeys.includes(rk));

  type Candidate = { entry: ModelRankingEntry; match: "exact" | "variant"; pinned: boolean };
  let best: Candidate | undefined;
  const isBetter = (next: Candidate, cur: Candidate): boolean => {
    if (next.pinned !== cur.pinned) return next.pinned;
    const nextScored = next.entry.intelligence !== null;
    const curScored = cur.entry.intelligence !== null;
    if (nextScored !== curScored) return nextScored;
    if (next.match !== cur.match) return next.match === "exact";
    if (nextScored && curScored && next.entry.intelligence !== cur.entry.intelligence) {
      return (next.entry.intelligence ?? 0) > (cur.entry.intelligence ?? 0);
    }
    return (next.entry.releaseDate ?? "") > (cur.entry.releaseDate ?? "");
  };
  const consider = (entry: ModelRankingEntry, match: "exact" | "variant", pinned: boolean): void => {
    const next: Candidate = { entry, match, pinned };
    if (!best || isBetter(next, best)) best = next;
  };

  for (const candidate of index.keys) {
    const pinned = itemHasPinnedDate && rawKeys.has(candidate.rawKey);
    if (pinned) {
      consider(candidate.entry, "exact", true);
      continue;
    }
    for (const key of itemKeys) {
      if (candidate.key === key) consider(candidate.entry, "exact", false);
      else if (candidate.key.startsWith(`${key}-`) && remainderIsVariant(candidate.key.slice(key.length + 1))) {
        consider(candidate.entry, "variant", false);
      }
    }
  }
  if (!best) return undefined;
  const { entry, match } = best;
  const rank = entry.intelligence !== null ? (index.rankOf.get(entry.id) ?? null) : null;
  return {
    intelligence: entry.intelligence,
    rank,
    total: index.ranked.length,
    ...(entry.releaseDate ? { releaseDate: entry.releaseDate } : {}),
    matchedName: entry.name,
    matchedSlug: entry.slug,
    creator: entry.creator,
    match,
    ...(index.snapshot.indexVersion !== null ? { indexVersion: index.snapshot.indexVersion } : {}),
    ...(entry.priceOutput !== undefined ? { priceOutput: entry.priceOutput } : {}),
  };
}

// ─────────────────────────────────────────────────────────────
// 基于排名的“较旧”判定
// ─────────────────────────────────────────────────────────────

/** 发布满这么多个月即视为在 AA 表中确认过期失效（相对数据里最新的发布日期）。 */
export const RANKING_STALE_MONTHS = 12;
/** 被“同厂商更新且更强”的模型取代所需的最小分差与发布间隔。 */
export const RANKING_SUPERSEDE_MIN_GAP = 8;
export const RANKING_SUPERSEDE_MIN_DAYS = 45;
/** AA 活跃榜单全部评测分清空后的确认失效窗口：避开刚发布待测新模型（<30 天）；同厂商有新评分模型 ≥30 天即确认失效，独立满 90 天亦确认失效。 */
export const RANKING_DROPPED_MIN_DAYS = 30;
export const RANKING_DROPPED_ALONE_DAYS = 90;

function monthsBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return (b - a) / (1000 * 60 * 60 * 24 * 30.4375);
}

function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  return Number.isFinite(a) && Number.isFinite(b) ? (b - a) / 86_400_000 : 0;
}

export interface RankingLegacyVerdict {
  legacy: boolean;
  /** true = 确定属于 Artificial Analysis 表中已失效模型（不建议使用，映射为 deprecated）。 */
  retired?: boolean;
  reason?: string;
  /** 取代它的 AA 条目名称（用于“更新的同类模型”提示）。 */
  supersededByName?: string;
}

/**
 * 用 Artificial Analysis 客观数据判断一个已匹配到 AA 表里的模型是否“失效 / 较旧”：
 *  1) 发布距最新 AA 数据满 12 个月 → 确认在 AA 表中失效（retired=true，不建议使用）；
 *  2) AA 活跃榜单全部评测维度均已清空（intelligence=null 且无其它维度分），且发布已满 30 天（避开刚发布待测新模型）：
 *     若同厂商已在 ≥30 天后推出有 AA 评分的新模型，或自身发布已满 90 天仍无任何 AA 评分 → 确认在 AA 表中失效（retired=true，不建议使用）；
 *  3) 仍有 AA 评分时：同厂商存在发布晚 ≥45 天、智能指数高 ≥8 分、且输出单价不超过其 1.5 倍的模型 → 较旧（legacy=true，默认隐藏不选用）。
 * 仅对“明确命中 AA 表的条目”生效，未收录的别名 / 私有模型不受影响；未定价开源小模型亦不被高价云端 API 旗舰误判。
 */
export function judgeRankingLegacy(view: ModelRankingView, index: RankingIndex): RankingLegacyVerdict {
  const entry = index.snapshot.entries.find((e) => e.slug === view.matchedSlug);
  const versionTag = view.indexVersion ? ` v${view.indexVersion}` : "";
  if (view.releaseDate && index.asOf) {
    const age = monthsBetween(view.releaseDate, index.asOf);
    if (age >= RANKING_STALE_MONTHS) {
      const scoreSuffix = view.intelligence !== null
        ? `Artificial Analysis 智能指数 ${view.intelligence}，第 ${view.rank}/${view.total} 名`
        : `未纳入最新 Artificial Analysis${versionTag} 评分`;
      return {
        legacy: true,
        retired: true,
        reason: `发布于 ${view.releaseDate}，距最新排名数据已 ${Math.floor(age)} 个月（${scoreSuffix}），AA 排名表确认已失效、不建议使用`,
      };
    }
  }
  const hasAnyEval = entry?.hasAnyEvaluation ?? (view.intelligence !== null);
  if (view.intelligence === null && !hasAnyEval && entry && view.releaseDate && index.asOf) {
    const ageDays = daysBetween(view.releaseDate, index.asOf);
    if (ageDays >= RANKING_DROPPED_MIN_DAYS) {
      let successor: ModelRankingEntry | undefined;
      for (const other of index.snapshot.entries) {
        if (other.id === entry.id || other.creator !== entry.creator || !other.releaseDate || other.intelligence === null) continue;
        if (daysBetween(view.releaseDate, other.releaseDate) < RANKING_DROPPED_MIN_DAYS) continue;
        if (!successor || other.intelligence > (successor.intelligence ?? 0)) successor = other;
      }
      if (successor) {
        return {
          legacy: true,
          retired: true,
          supersededByName: successor.name,
          reason: `已在 Artificial Analysis${versionTag} 排名表停止评测（发布于 ${view.releaseDate}），同厂商已有更新的 ${successor.name}（智能指数 ${successor.intelligence}），不建议使用`,
        };
      }
      if (ageDays >= RANKING_DROPPED_ALONE_DAYS) {
        return {
          legacy: true,
          retired: true,
          reason: `发布于 ${view.releaseDate}，在 Artificial Analysis${versionTag} 排名表已无有效评测分，确认失效、不建议使用`,
        };
      }
    }
  }
  if (entry && view.releaseDate && view.intelligence !== null) {
    const price = entry.priceOutput ?? null;
    let successor: ModelRankingEntry | undefined;
    for (const other of index.snapshot.entries) {
      if (other.id === entry.id || other.creator !== entry.creator || !other.releaseDate || other.intelligence === null) continue;
      if (daysBetween(view.releaseDate, other.releaseDate) < RANKING_SUPERSEDE_MIN_DAYS) continue;
      if (other.intelligence < view.intelligence + RANKING_SUPERSEDE_MIN_GAP) continue;
      const otherPrice = other.priceOutput ?? null;
      if (price !== null && price > 0 && (otherPrice === null || otherPrice > price * 1.5)) continue;
      if (price === null && otherPrice !== null && otherPrice > 0) continue;
      if (!successor || other.intelligence > (successor.intelligence ?? 0)) successor = other;
    }
    if (successor) {
      return {
        legacy: true,
        retired: false,
        supersededByName: successor.name,
        reason: `被同厂商更新、更强、价格相近的 ${successor.name} 取代（智能指数 ${view.intelligence} → ${successor.intelligence}）`,
      };
    }
  }
  return { legacy: false };
}
