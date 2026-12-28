/**
 * 模型分类标准（零依赖纯函数，daemon 与前端共用的唯一事实源）。
 *
 * 解决的问题：模型仓库只有“可手填的分类标识”，默认全部「未分级」，AI 助手 / 节点 Agent 拿到的只是一份
 * 无序的原始模型列表，于是会选到几代以前的老模型。这里根据模型 ID / 名称 / 成本 / 上下文自动识别：
 *   - family（模型家族）、generation（世代版本号）、tier（旗舰 / 推理 / 均衡 / 高速）、modality（对话 / 绘画 / 音乐 / 3D / 语音 / 向量）
 *   - lifecycle（当前 / 预览 / 较旧 / 已弃用），并在整个目录内做“世代对比”：同一家族同一档位出现了更新世代，旧的自动标为较旧；
 *   - recommended：每个（家族, 档位）里最新的稳定版，供 AI 优先选用。
 * 用户仍可在设置页手动覆写档位与标签（覆写优先于自动识别）。
 */

import {
  buildRankingIndex,
  judgeRankingLegacy,
  matchModelRanking,
  type ModelRankingSnapshot,
  type ModelRankingView,
} from "./model-rankings.ts";

export type ModelModality = "chat" | "image" | "video" | "music" | "3d" | "audio" | "embedding";
export type ModelTier = "flagship" | "reasoning" | "balanced" | "fast" | "unclassified";
export type ModelLifecycle = "current" | "preview" | "legacy" | "deprecated";
/** 面向展示与 AI 选型的最终状态。 */
export type ModelStatus = "recommended" | "current" | "preview" | "legacy" | "deprecated";
/** 自动识别的能力标签（前端按语言映射为中文 / 英文文案）。 */
export type ModelAutoTag = "coding" | "vision" | "long-context" | "cost-effective";

export interface ModelClassificationInput {
  providerId: string;
  id: string;
  name?: string;
  reasoning?: boolean;
  contextWindow?: number;
  cost?: { input?: number; output?: number } | undefined;
  input?: ReadonlyArray<string> | undefined;
}

/** 单个模型的静态识别结果（不依赖目录里的其它模型）。 */
export interface ModelClassification {
  family: string;
  familyLabel: string;
  /** 世代展示文本，如 "4.5"；别名类模型（deepseek-chat / *-latest）为空串。 */
  generation: string;
  /** 世代可比较数值：major*100+minor（4.5→405）；别名 / 无法解析为 0。 */
  genNumber: number;
  tier: ModelTier;
  modality: ModelModality;
  lifecycle: ModelLifecycle;
  /** 静态规则命中的较旧 / 弃用原因（中文，给人看）。 */
  lifecycleReason?: string;
  /** 带日期的快照 ID（如 -20250514 / -0613）。 */
  snapshot: boolean;
  /** 快照日期戳（YYYYMMDD；仅有 MMDD 或无日期时为 0），同世代内用于比较新旧。 */
  stamp: number;
  /** 别名（无世代号：deepseek-chat、*-latest）：恒视为该家族“当前”，不参与世代对比。 */
  alias: boolean;
  tags: ModelAutoTag[];
}

/** 写入 `model.list_models` 返回项的分类视图（目录级对比后的最终结论）。 */
export interface ModelClassificationView {
  family: string;
  familyLabel: string;
  generation: string;
  genNumber: number;
  tier: ModelTier;
  modality: ModelModality;
  status: ModelStatus;
  recommended: boolean;
  /** true = 已确认失效 / 弃用（含 Artificial Analysis 排名表中确认失效的模型），均不建议使用。 */
  notRecommended?: boolean;
  /** 同家族同档位已有更新世代时，指向最新模型的 id。 */
  supersededBy?: string;
  /** 较旧 / 弃用的原因（中文）。 */
  reason?: string;
  snapshot: boolean;
  tags: ModelAutoTag[];
  /** 匹配到的 Artificial Analysis 排名（需先配置 AA API Key 并刷新数据；未匹配则无）。 */
  ranking?: ModelRankingView;
}

// ─────────────────────────────────────────────────────────────
// 家族识别
// ─────────────────────────────────────────────────────────────

const FAMILY_RULES: ReadonlyArray<{ key: string; label: string; test: RegExp }> = [
  { key: "claude-fable", label: "Claude Fable", test: /claude.*fable/ },
  { key: "claude-opus", label: "Claude Opus", test: /opus/ },
  { key: "claude-sonnet", label: "Claude Sonnet", test: /sonnet/ },
  { key: "claude-haiku", label: "Claude Haiku", test: /haiku/ },
  { key: "claude", label: "Claude", test: /claude/ },
  { key: "gpt-oss", label: "GPT-OSS", test: /gpt-oss/ },
  { key: "openai-o", label: "OpenAI o 系列", test: /(^|\/)o[1-9](-|\.|$)/ },
  { key: "gpt", label: "GPT", test: /gpt|chatgpt|codex/ },
  { key: "gemini", label: "Gemini", test: /gemini/ },
  { key: "gemma", label: "Gemma", test: /gemma/ },
  { key: "deepseek", label: "DeepSeek", test: /deepseek/ },
  { key: "qwen", label: "Qwen", test: /qwen|qwq|qvq/ },
  { key: "kimi", label: "Kimi", test: /kimi|moonshot/ },
  { key: "glm", label: "GLM", test: /glm|zai-/ },
  { key: "grok", label: "Grok", test: /grok/ },
  { key: "llama", label: "Llama", test: /llama/ },
  { key: "mistral", label: "Mistral", test: /mistral|mixtral|magistral|codestral|devstral|ministral|pixtral/ },
  { key: "minimax", label: "MiniMax", test: /minimax|abab/ },
  { key: "doubao", label: "Doubao", test: /doubao|(^|[-_/])seed-/ },
  { key: "ernie", label: "ERNIE", test: /ernie/ },
  { key: "hunyuan", label: "Hunyuan", test: /hunyuan/ },
  { key: "yi", label: "Yi", test: /(^|[-_/])yi-/ },
  { key: "command", label: "Command", test: /command/ },
  { key: "phi", label: "Phi", test: /(^|[-_/])phi-?\d/ },
  { key: "nova", label: "Nova", test: /(^|[-_/])nova/ },
  { key: "step", label: "Step", test: /(^|[-_/])step-/ },
  { key: "mimo", label: "MiMo", test: /mimo/ },
  { key: "longcat", label: "LongCat", test: /longcat/ },
  { key: "sonar", label: "Sonar", test: /sonar/ },
];

/** 单模型线的家族（无档位后缀时默认旗舰）。 */
const SINGLE_LINE_FAMILIES = new Set(["gpt", "grok", "kimi", "glm", "minimax", "deepseek", "doubao", "ernie", "hunyuan", "mimo", "longcat", "step"]);
/** `turbo` 在这些家族里表示“高速轻量”；在 OpenAI 里是老款旗舰（gpt-4-turbo），不能算高速。 */
const TURBO_IS_FAST = new Set(["qwen", "hunyuan", "ernie", "glm", "doubao"]);

function lastSegment(id: string): string {
  const parts = id.toLowerCase().split("/");
  return parts[parts.length - 1] ?? id.toLowerCase();
}

function matchFamily(text: string): { key: string; label: string } | null {
  for (const rule of FAMILY_RULES) {
    if (rule.test.test(text)) return { key: rule.key, label: rule.label };
  }
  return null;
}

function resolveFamily(idLower: string, nameLower: string): { key: string; label: string } {
  const byId = matchFamily(idLower);
  if (byId) return byId;
  // 部分聚合网关的 ID 不含家族词，但展示名含（如 "Claude Sonnet 4"）。
  const byName = nameLower ? matchFamily(nameLower) : null;
  if (byName) return byName;
  const stem = /[a-z]+/.exec(lastSegment(idLower))?.[0] ?? "model";
  return { key: stem, label: stem.charAt(0).toUpperCase() + stem.slice(1) };
}

// ─────────────────────────────────────────────────────────────
// 模态识别（与设置页“特殊模型”归类同源；前端 inferSpecialModelCategory 委托到这里）
// ─────────────────────────────────────────────────────────────

const VIDEO_RE = /(?:veo|sora|kling|runway|luma|wan\d|wan-|cogvideo|hailuo|vidu|seedance|video-gen|text-to-video|\bt2v\b|\bi2v\b)/i;
const IMAGE_RE = /(imagen|dall-?e|flux|moss-image|midjourney|stable-?diffusion|sdxl|\bsd3\b|ideogram|recraft|seedream|kolors|gpt-image|qwen-?image|cogview|wanx|hunyuan-?image|janus|step-1x|z-image|kandinsky|pixart|playground-v|nano-banana|gemini-[^/\s]*image|image-gen|text-to-image|\bt2i\b)/i;
const MUSIC_RE = /(\bsuno\b|\budio\b|lyria|musicgen|minimax-music|stable-audio|music-|ace-step|mureka|diffrhythm)/i;
const MODEL3D_RE = /(tripo|meshy|hunyuan-?3d|rodin|shap-?e|point-?e|3d-gen|trellis|instantmesh|zero123)/i;
const AUDIO_RE = /(whisper|\btts\b|speech|transcribe|elevenlabs|cosyvoice|fish-?speech|sensevoice|paraformer|\basr\b|audio-preview|funaudio|kokoro|chattts|index-?tts|step-audio|minimax-speech)/i;
const EMBEDDING_RE = /(embed|embedding|\bbge-|\be5-|rerank|moderation|text-similarity)/i;

export function inferModelModality(modelId: string, modelName = ""): ModelModality {
  const hay = `${modelId} ${modelName}`;
  if (VIDEO_RE.test(hay)) return "video";
  if (IMAGE_RE.test(hay)) return "image";
  if (MUSIC_RE.test(hay)) return "music";
  if (MODEL3D_RE.test(hay)) return "3d";
  if (AUDIO_RE.test(hay)) return "audio";
  if (EMBEDDING_RE.test(hay)) return "embedding";
  return "chat";
}

// ─────────────────────────────────────────────────────────────
// 世代 / 快照解析
// ─────────────────────────────────────────────────────────────

/** 去掉日期快照后缀，返回 [去掉后的 id, 是否有快照]。 */
function stripSnapshot(base: string): { text: string; snapshot: boolean } {
  let text = base;
  let snapshot = false;
  const rules: RegExp[] = [
    /[-_](20\d{2}[-_]?\d{2}[-_]?\d{2})(?=$|[-_])/g, // 20250514 / 2025-05-14
    /[-_](0[1-9]|1[0-2])[0-3]\d(?=$|[-_])/g, // MMDD：0613 / 1106 / 0324
    /[-_]2[3-9](0[1-9]|1[0-2])(?=$|[-_])/g, // YYMM：2411 / 2507
    /[-_](0[1-9]|1[0-2])[-_][0-3]\d(?=$|[-_])/g, // MM-DD：preview-05-20
  ];
  for (const rule of rules) {
    const next = text.replace(rule, "");
    if (next !== text) {
      snapshot = true;
      text = next;
    }
  }
  return { text, snapshot };
}

/** 快照日期戳：20250514 → 20250514；2411 → 20241100；仅 MMDD / 无日期 → 0。 */
function snapshotStamp(base: string): number {
  const full = /[-_](20\d{2})[-_]?(\d{2})[-_]?(\d{2})(?=$|[-_])/.exec(base);
  if (full) return Number(`${full[1]}${full[2]}${full[3]}`);
  const ym = /[-_](2[3-9])(0[1-9]|1[0-2])(?=$|[-_])/.exec(base);
  if (ym) return Number(`20${ym[1]}${ym[2]}00`);
  return 0;
}

/** 抽取参数规模（单位 B），MoE 取总参数：72b → 72，8x7b → 56，235b-a22b → 235。 */
function parseParamsB(base: string): number | null {
  const moe = /(\d+)x(\d+(?:\.\d+)?)b/.exec(base);
  if (moe) return Number(moe[1]) * Number(moe[2]);
  const match = /(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)b(?![a-z0-9])/.exec(base);
  return match ? Number(match[1]) : null;
}

function stripParams(text: string): string {
  return text
    .replace(/\d+x\d+(?:\.\d+)?b/g, " ")
    .replace(/(?:^|[-_/ ])a\d+(?:\.\d+)?b(?=$|[-_ ])/g, " ")
    .replace(/\d+(?:\.\d+)?[bkm](?![a-z0-9])/g, " ");
}

function parseGeneration(text: string): { genNumber: number; label: string } {
  const tokens = text.split(/[-_/ :]+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i += 1) {
    const match = /^([a-z]{0,8})(\d{1,2}(?:\.\d{1,2})?)([a-z]{0,2})$/.exec(tokens[i]!);
    if (!match) continue;
    let numberText = match[2]!;
    // claude-3-5-sonnet / claude-sonnet-4-5 / gemini-2-5：整数 + 紧随的单个数字 → 小数版本
    if (!numberText.includes(".")) {
      const next = tokens[i + 1];
      if (next && /^\d$/.test(next)) numberText = `${numberText}.${next}`;
    }
    const [major, minor = "0"] = numberText.split(".");
    const genNumber = Number(major) * 100 + Number(minor.padEnd(1, "0").slice(0, 2));
    return { genNumber, label: numberText };
  }
  return { genNumber: 0, label: "" };
}

// ─────────────────────────────────────────────────────────────
// 档位识别
// ─────────────────────────────────────────────────────────────

function hasWord(text: string, words: string): boolean {
  return new RegExp(`(^|[-_/ .])(${words})(?=$|[-_/ .\\d])`).test(text);
}

function inferTier(
  family: string,
  base: string,
  paramsB: number | null,
  input: ModelClassificationInput,
): ModelTier {
  if (family === "openai-o") return "reasoning";
  if (/(reasoner|thinking|qwq|(^|[-_/ ])r1(?=$|[-_ .]))/.test(base)) return "reasoning";
  if (hasWord(base, "flash|haiku|mini|nano|lite|small|air|instant|fast|tiny|distill|speed|spark|lightning|ministral")) return "fast";
  if (hasWord(base, "turbo") && TURBO_IS_FAST.has(family)) return "fast";
  if (hasWord(base, "opus|fable|pro|max|ultra|large|heavy|maverick")) return "flagship";
  if (hasWord(base, "sonnet|plus|medium|standard|scout")) return "balanced";
  if (paramsB !== null) {
    if (paramsB >= 150) return "flagship";
    if (paramsB >= 25) return "balanced";
    return "fast";
  }
  if (SINGLE_LINE_FAMILIES.has(family)) return "flagship";
  const out = input.cost?.output;
  if (typeof out === "number" && out > 0) {
    if (out >= 10) return "flagship";
    if (out >= 2) return "balanced";
    return "fast";
  }
  return "unclassified";
}

// ─────────────────────────────────────────────────────────────
// 较旧 / 弃用（静态规则，不依赖目录）
// ─────────────────────────────────────────────────────────────

function staticLifecycle(
  family: string,
  base: string,
  genNumber: number,
): { lifecycle: ModelLifecycle; reason?: string } {
  if (/gpt-3\.5|text-(davinci|babbage|curie|ada)|(^|[-_/])(davinci|babbage|curie)(?=$|[-_])|code-davinci/.test(base)) {
    return { lifecycle: "deprecated", reason: "GPT-3.5 / GPT-3 时代模型，官方已停止更新" };
  }
  if (family === "gpt" && /^gpt-4(-turbo|-32k|-vision)?(-preview)?$/.test(base)) {
    return { lifecycle: "legacy", reason: "GPT-4 早期版本，已被 GPT-4.1 / GPT-5 系列取代" };
  }
  if (family.startsWith("claude") && /claude-(1|2|instant)/.test(base)) {
    return { lifecycle: "deprecated", reason: "Claude 1 / 2 / Instant 已退役" };
  }
  if (family.startsWith("claude") && genNumber > 0 && genNumber < 400) {
    return { lifecycle: "legacy", reason: "Claude 3.x 及更早世代，已被 Claude 4 系列取代" };
  }
  if (family === "gemini" && genNumber > 0 && genNumber < 200) {
    return { lifecycle: "deprecated", reason: "Gemini 1.x 已停止支持" };
  }
  if (family === "llama" && genNumber > 0 && genNumber < 301) {
    return { lifecycle: "legacy", reason: "Llama 3.0 及更早世代" };
  }
  if (family === "gemma" && genNumber > 0 && genNumber < 300) {
    return { lifecycle: "legacy", reason: "Gemma 2 及更早世代" };
  }
  if (/palm|bison|gecko/.test(base)) {
    return { lifecycle: "deprecated", reason: "PaLM 系列已退役" };
  }
  if (/(preview|experimental|(^|[-_])exp(?=$|[-_])|beta|alpha|(^|[-_])rc\d*(?=$|[-_]))/.test(base)) {
    return { lifecycle: "preview" };
  }
  return { lifecycle: "current" };
}

function autoTags(input: ModelClassificationInput, base: string, family: string, tier: ModelTier, modality: ModelModality, lifecycle: ModelLifecycle): ModelAutoTag[] {
  if (modality !== "chat") return [];
  const tags: ModelAutoTag[] = [];
  if (/(code|coder|codex|devstral|codestral|starcoder)/.test(base)) tags.push("coding");
  if (/(^|[-_/ ])(vl|vision|omni|multimodal)(?=$|[-_ ])|-v(?=$|[-_])/.test(base) || ["claude", "gemini", "grok"].some((f) => family.startsWith(f)) || family === "gpt") {
    tags.push("vision");
  }
  if ((input.contextWindow ?? 0) >= 200_000) tags.push("long-context");
  const out = input.cost?.output;
  if (lifecycle !== "legacy" && lifecycle !== "deprecated" && (tier === "fast" || (typeof out === "number" && out > 0 && out <= 2))) {
    tags.push("cost-effective");
  }
  return tags;
}

/** 单个模型的静态识别。 */
export function classifyModel(input: ModelClassificationInput): ModelClassification {
  const idLower = input.id.toLowerCase();
  const nameLower = (input.name ?? "").toLowerCase();
  const modality = inferModelModality(input.id, input.name ?? "");
  const family = resolveFamily(idLower, nameLower);
  const base = lastSegment(input.id).replace(/:(free|beta|thinking|extended)$/, "");
  const paramsB = parseParamsB(base);
  const { text: undated, snapshot } = stripSnapshot(base);
  const gen = parseGeneration(stripParams(undated));
  const alias = gen.genNumber === 0;
  const tier = modality === "chat" ? inferTier(family.key, undated, paramsB, input) : "unclassified";
  const { lifecycle, reason } = staticLifecycle(family.key, undated, gen.genNumber);
  return {
    family: family.key,
    familyLabel: family.label,
    generation: gen.label,
    genNumber: gen.genNumber,
    tier,
    modality,
    lifecycle,
    ...(reason ? { lifecycleReason: reason } : {}),
    snapshot,
    stamp: snapshotStamp(base),
    alias,
    tags: autoTags(input, undated, family.key, tier, modality, lifecycle),
  };
}

// ─────────────────────────────────────────────────────────────
// 目录级对比：谁是最新、谁已被取代、谁值得推荐
// ─────────────────────────────────────────────────────────────

/** 跨家族继任：openai-o 系列被 GPT-5（含推理）取代。 */
const CROSS_FAMILY_SUCCESSOR: Readonly<Record<string, { family: string; minGen: number; label: string }>> = {
  "openai-o": { family: "gpt", minGen: 500, label: "GPT-5 系列" },
};

export type ClassifiedCatalogItem<T> = T & { classification: ModelClassificationView };

interface Work<T> {
  item: T;
  c: ModelClassification;
}

/**
 * 对一组模型做分类并在组内做世代对比。传入的集合就是“对比宇宙”：
 *   - daemon 在整个内置注册表上调用一次，得到“世界相对”的较旧判定；
 *   - AI 选型再对“用户已配置的模型”调用一次，得到“可用相对”的推荐（不会因为注册表里有用户没配的新模型而漏掉推荐）。
 */
export interface ClassifyCatalogOptions {
  /** Artificial Analysis 排名快照：提供时用其发布日期 / 智能指数作为“较旧”与排序的客观依据。 */
  rankings?: ModelRankingSnapshot | null;
}

export function classifyModelCatalog<T extends ModelClassificationInput>(
  items: readonly T[],
  options: ClassifyCatalogOptions = {},
): Array<ClassifiedCatalogItem<T>> {
  const rankIndex = options.rankings && options.rankings.entries.length > 0 ? buildRankingIndex(options.rankings) : null;
  const work = items.map((item) => {
    const c = classifyModel(item);
    const ranking = rankIndex && c.modality === "chat" ? matchModelRanking(item, rankIndex) : undefined;
    // 缺少厂商成本元数据时，若匹配到了 AA 输出单价且档位仍未分级，用同一成本阈值补齐档位（如 gemini-4-carbon/neon/hydrogen）。
    const tier: ModelTier = c.tier === "unclassified" && c.modality === "chat" && typeof ranking?.priceOutput === "number" && ranking.priceOutput > 0
      ? (ranking.priceOutput >= 10 ? "flagship" : ranking.priceOutput >= 2 ? "balanced" : "fast")
      : c.tier;
    const verdict = c.lifecycle === "current" && ranking && rankIndex ? judgeRankingLegacy(ranking, rankIndex) : null;
    const lifecycle: ModelLifecycle = verdict?.retired ? "deprecated" : verdict?.legacy ? "legacy" : c.lifecycle;
    const lifecycleReason = verdict?.legacy ? verdict.reason : c.lifecycleReason;
    return {
      item,
      c: tier === c.tier && lifecycle === c.lifecycle && lifecycleReason === c.lifecycleReason
        ? c
        : { ...c, tier, lifecycle, ...(lifecycleReason ? { lifecycleReason } : {}) },
      ranking,
      rankingSupersededBy: verdict?.legacy ? verdict.supersededByName : undefined,
    };
  });

  // 家族内各档位最新稳定世代、以及整个家族最新稳定世代
  const bestByLine = new Map<string, (typeof work)[number]>();
  const bestGenByFamily = new Map<string, number>();
  const isStable = (w: (typeof work)[number]): boolean => w.c.lifecycle === "current" && !w.c.alias && w.c.genNumber > 0 && w.c.modality === "chat";
  for (const w of work) {
    if (!isStable(w)) continue;
    const line = `${w.c.family}|${w.c.tier}`;
    const cur = bestByLine.get(line);
    if (!cur || w.c.genNumber > cur.c.genNumber || (w.c.genNumber === cur.c.genNumber && (w.c.stamp > cur.c.stamp || (w.c.stamp === cur.c.stamp && !w.c.snapshot && cur.c.snapshot)))) bestByLine.set(line, w);
    bestGenByFamily.set(w.c.family, Math.max(bestGenByFamily.get(w.c.family) ?? 0, w.c.genNumber));
  }

  const resolved = work.map((w) => {
    let lifecycle: ModelLifecycle = w.c.lifecycle;
    let reason = w.c.lifecycleReason;
    let supersededBy: string | undefined = w.rankingSupersededBy;
    const { ranking } = w;
    if (lifecycle === "current" && !w.c.alias && w.c.modality === "chat") {
      const line = `${w.c.family}|${w.c.tier}`;
      const best = bestByLine.get(line);
      const familyBest = bestGenByFamily.get(w.c.family) ?? 0;
      const successor = CROSS_FAMILY_SUCCESSOR[w.c.family];
      if (best && best.c.genNumber > w.c.genNumber) {
        lifecycle = "legacy";
        supersededBy = best.item.id;
        reason = `同系列同档位已有更新世代 ${best.c.generation}（${best.item.id}）`;
      } else if (familyBest >= w.c.genNumber + 100) {
        lifecycle = "legacy";
        reason = `该家族最新世代已到 ${familyBest / 100}，本模型落后一个大版本以上`;
      } else if (successor) {
        const next = work.find((o) => o.c.family === successor.family && isStable(o) && o.c.genNumber >= successor.minGen && (o.c.tier === "reasoning" || o.c.tier === "flagship"));
        if (next) {
          lifecycle = "legacy";
          supersededBy = next.item.id;
          reason = `已被 ${successor.label}（${next.item.id}）取代`;
        }
      }
    }
    return { w, lifecycle, reason, supersededBy, ranking };
  });

  // 每个（家族, 档位）里推荐“最新稳定世代”：同世代并列的全部推荐（如直连与网关各一份、别名与快照各一份），
  // 仅当并列者都带日期快照时才取日期最新的（mistral-large-2411 优于 2407）。
  const recommendedIds = new Set<(typeof work)[number]>();
  const groups = new Map<string, Array<(typeof resolved)[number]>>();
  for (const r of resolved) {
    if (r.lifecycle !== "current" || r.w.c.modality !== "chat") continue;
    const key = `${r.w.c.family}|${r.w.c.tier}`;
    const bucket = groups.get(key);
    if (bucket) bucket.push(r);
    else groups.set(key, [r]);
  }
  for (const bucket of groups.values()) {
    const topGen = Math.max(...bucket.map((r) => r.w.c.genNumber));
    const top = bucket.filter((r) => r.w.c.genNumber === topGen);
    const newestStamp = Math.max(...top.map((r) => r.w.c.stamp));
    for (const r of top) {
      if (r.w.c.stamp > 0 && r.w.c.stamp < newestStamp) continue;
      recommendedIds.add(r.w);
    }
  }

  return resolved.map(({ w, lifecycle, reason, supersededBy, ranking }) => {
    const recommended = recommendedIds.has(w);
    const status: ModelStatus = lifecycle === "current" ? (recommended ? "recommended" : "current") : lifecycle;
    const classification: ModelClassificationView = {
      family: w.c.family,
      familyLabel: w.c.familyLabel,
      generation: w.c.generation,
      genNumber: w.c.genNumber,
      tier: w.c.tier,
      modality: w.c.modality,
      status,
      recommended,
      ...(status === "deprecated" ? { notRecommended: true } : {}),
      ...(supersededBy ? { supersededBy } : {}),
      ...(reason ? { reason } : {}),
      snapshot: w.c.snapshot,
      tags: w.c.tags,
      ...(ranking ? { ranking } : {}),
    };
    return { ...w.item, classification };
  });
}

// ─────────────────────────────────────────────────────────────
// AI 选型：给助手 / 节点 Agent 的“已排序、已标注、默认不含老模型”的清单
// ─────────────────────────────────────────────────────────────

export type ModelPurpose = "general" | "reasoning" | "fast";

const STATUS_RANK: Record<ModelStatus, number> = { recommended: 0, current: 1, preview: 2, legacy: 3, deprecated: 4 };
const TIER_ORDER: Record<ModelPurpose, ModelTier[]> = {
  general: ["flagship", "reasoning", "balanced", "fast", "unclassified"],
  reasoning: ["reasoning", "flagship", "balanced", "fast", "unclassified"],
  fast: ["fast", "balanced", "flagship", "reasoning", "unclassified"],
};

export interface ModelSelectionOptions {
  /** Artificial Analysis 排名快照：提供时按智能指数排序，并用发布日期 / 取代关系判定较旧。 */
  rankings?: ModelRankingSnapshot | null;
  includeLegacy?: boolean;
  modality?: ModelModality;
  purpose?: ModelPurpose;
}

export interface ModelSelectionEntry {
  providerId: string;
  modelId: string;
  name: string;
  family: string;
  generation: string;
  tier: ModelTier;
  status: ModelStatus;
  recommended: boolean;
  /** true = 已确认失效（含 AA 排名表确认失效），均不建议使用、严禁主动选用。 */
  notRecommended?: boolean;
  contextWindow?: number;
  reasoning?: boolean;
  tags: ModelAutoTag[];
  supersededBy?: string;
  reason?: string;
  /** Artificial Analysis 智能指数与名次（仅在配置并刷新排名数据且匹配成功时有）。 */
  intelligence?: number;
  rank?: number;
}

export interface ModelSelectionResult {
  guidance: string;
  models: ModelSelectionEntry[];
  /** 因较旧 / 已弃用被默认隐藏的数量（includeLegacy=true 时为 0）。 */
  hiddenLegacyCount: number;
}

type SelectableItem = ModelClassificationInput & { loaded?: boolean; configured?: boolean };

/**
 * 面向 AI 的选型清单：以传入集合（通常 = 用户已配置且已载入的模型）为宇宙重新对比，
 * 默认只给对话模型的“当前 / 推荐 / 预览”，较旧与已弃用默认隐藏，并按 推荐→档位→世代→上下文 排序。
 */
export function selectModelsForAssistant(items: readonly SelectableItem[], options: ModelSelectionOptions = {}): ModelSelectionResult {
  const purpose = options.purpose ?? "general";
  const modality = options.modality ?? "chat";
  const classified = classifyModelCatalog(items.filter((m) => m.loaded !== false), { rankings: options.rankings ?? null });
  const matching = classified.filter((m) => m.classification.modality === modality);
  const visible = matching.filter((m) => options.includeLegacy === true || (m.classification.status !== "legacy" && m.classification.status !== "deprecated"));
  // 若默认过滤后为空：优先退回仅含 legacy（仍排除 AA 确认失效的 deprecated 模型）；只有当全部模型都已失效时才列出并明确禁止静默使用。
  const legacyOnlyFallback = visible.length === 0 && matching.length > 0
    ? matching.filter((m) => m.classification.status !== "deprecated")
    : [];
  const allDeprecatedFallback = visible.length === 0 && legacyOnlyFallback.length === 0 && matching.length > 0;
  const usingFallback = visible.length === 0 && matching.length > 0;
  const pool = visible.length > 0 ? visible : (legacyOnlyFallback.length > 0 ? legacyOnlyFallback : matching);
  const tierOrder = TIER_ORDER[purpose];
  const sorted = [...pool].sort((a, b) => {
    const ca = a.classification;
    const cb = b.classification;
    if (STATUS_RANK[ca.status] !== STATUS_RANK[cb.status]) return STATUS_RANK[ca.status] - STATUS_RANK[cb.status];
    // 有客观排名时，通用 / 推理任务直接按智能指数从高到低（跨家族可比）；轻量任务仍先看档位。
    if (purpose !== "fast") {
      const ia = ca.ranking?.intelligence ?? null;
      const ib = cb.ranking?.intelligence ?? null;
      if (ia !== null && ib !== null && ia !== ib) return ib - ia;
    }
    const ta = tierOrder.indexOf(ca.tier);
    const tb = tierOrder.indexOf(cb.tier);
    if (ta !== tb) return ta - tb;
    if (ca.genNumber !== cb.genNumber) return cb.genNumber - ca.genNumber;
    return (b.contextWindow ?? 0) - (a.contextWindow ?? 0);
  });
  const models: ModelSelectionEntry[] = sorted.map((m) => ({
    providerId: m.providerId,
    modelId: m.id,
    name: m.name ?? m.id,
    family: m.classification.familyLabel,
    generation: m.classification.generation,
    tier: m.classification.tier,
    status: m.classification.status,
    recommended: m.classification.recommended,
    ...(m.classification.status === "deprecated" ? { notRecommended: true } : {}),
    ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
    ...(m.reasoning !== undefined ? { reasoning: m.reasoning } : {}),
    tags: m.classification.tags,
    ...(m.classification.supersededBy ? { supersededBy: m.classification.supersededBy } : {}),
    ...(m.classification.reason ? { reason: m.classification.reason } : {}),
    ...(m.classification.ranking && m.classification.ranking.intelligence !== null
      ? { intelligence: m.classification.ranking.intelligence, ...(m.classification.ranking.rank !== null ? { rank: m.classification.ranking.rank } : {}) }
      : {}),
  }));
  const hiddenLegacyCount = options.includeLegacy === true ? 0 : matching.length - pool.length;
  const guidance = allDeprecatedFallback
    ? "当前已配置的模型全部已失效（含 Artificial Analysis 排名表中确认失效的模型），均不建议使用。请勿静默使用，先提示用户在「设置 → 模型与路由」接入有效的新模型。"
    : usingFallback
      ? "当前已配置的模型全部较旧（已自动隐藏 AA 确认失效模型），可用但不推荐，建议提示用户在「设置 → 模型与路由」接入更新的模型。"
      : "选模型规则：0) 若条目带 intelligence（Artificial Analysis 智能指数，越高越强）/ rank，同状态下已按它排序，优先靠前者；1) 只选 status 为 recommended 的模型（每个家族 / 档位里最新的稳定版），其次 current；2) 严禁使用 legacy / deprecated（较旧 / 已失效不建议使用，默认已隐藏；其中 AA 排名表确认失效的 deprecated 模型均不建议使用）；"
        + "3) 通用任务优先 tier=flagship，需要深度推理用 reasoning，批量 / 轻量 / 低成本任务用 fast 或 balanced；4) preview 为预览版，除非用户指定否则不要用；5) modelId 必须原样取自本清单。";
  return { guidance, models, hiddenLegacyCount };
}

/**
 * 在一组候选模型里挑“最该用的那个”（无显式配置时的自动兜底，替代“取列表第一个”）：
 * 排序同 `selectModelsForAssistant`（推荐 > 当前 > 预览 > 较旧，通用任务偏旗舰，其次世代新、上下文大）。
 * 候选里只有较旧模型时仍返回其中最好的一个（不会返回 undefined）。
 */
export function pickBestModel<T extends ModelClassificationInput & { loaded?: boolean }>(
  items: readonly T[],
  purpose: ModelPurpose = "general",
  rankings?: ModelRankingSnapshot | null,
): T | undefined {
  const picked = selectModelsForAssistant(items, { purpose, rankings: rankings ?? null }).models[0];
  if (!picked) return undefined;
  return items.find((item) => item.providerId === picked.providerId && item.id === picked.modelId);
}

// ─────────────────────────────────────────────────────────────
// 展示辅助（前端与测试共用）
// ─────────────────────────────────────────────────────────────

export const MODEL_TIER_LABEL_ZH: Readonly<Record<ModelTier, string>> = {
  flagship: "旗舰",
  reasoning: "推理",
  balanced: "均衡",
  fast: "高速",
  unclassified: "未分级",
};
export const MODEL_TIER_LABEL_EN: Readonly<Record<ModelTier, string>> = {
  flagship: "Flagship",
  reasoning: "Reasoning",
  balanced: "Balanced",
  fast: "Fast",
  unclassified: "Unclassified",
};
export const MODEL_STATUS_LABEL_ZH: Readonly<Record<ModelStatus, string>> = {
  recommended: "推荐",
  current: "当前",
  preview: "预览",
  legacy: "较旧",
  deprecated: "不建议使用",
};
export const MODEL_STATUS_LABEL_EN: Readonly<Record<ModelStatus, string>> = {
  recommended: "Recommended",
  current: "Current",
  preview: "Preview",
  legacy: "Legacy",
  deprecated: "Not recommended",
};
export const MODEL_MODALITY_LABEL_ZH: Readonly<Record<ModelModality, string>> = {
  chat: "对话",
  image: "绘画",
  video: "视频",
  music: "音乐",
  "3d": "3D",
  audio: "语音",
  embedding: "向量",
};
export const MODEL_MODALITY_LABEL_EN: Readonly<Record<ModelModality, string>> = {
  chat: "Chat",
  image: "Image",
  video: "Video",
  music: "Music",
  "3d": "3D",
  audio: "Speech",
  embedding: "Embedding",
};
export const MODEL_AUTO_TAG_LABEL_ZH: Readonly<Record<ModelAutoTag, string>> = {
  coding: "编程",
  vision: "视觉多模态",
  "long-context": "长上下文",
  "cost-effective": "高性价比",
};
export const MODEL_AUTO_TAG_LABEL_EN: Readonly<Record<ModelAutoTag, string>> = {
  coding: "Coding",
  vision: "Vision",
  "long-context": "Long Context",
  "cost-effective": "Cost-Effective",
};
