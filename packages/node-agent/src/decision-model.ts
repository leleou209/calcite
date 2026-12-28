/**
 * @calcite/node-agent —— System One 校准决策模型服务（CalciteDecisionService）。
 *
 * 统一抽象非自回归校准决策原语（零输出 Token、单次前向返回校准概率）：
 * - Google Gemini Decisions API：`POST https://generativelanguage.googleapis.com/v1beta/decisions` (`gemini-decision-1`)
 * - OpenRouter / TypeSafe Jev：`POST https://openrouter.ai/api/v1/decisions` (`typesafe/jev-latest`)
 * - 本地 Ollama System One：`POST http://127.0.0.1:11434/v1/systemone` (`clef-flash`)
 *
 * 支持三大原生原语：
 * - `noul`（0..1 二元校准概率，用于多路稀疏激活、安全守门、早停）
 * - `choice`（互斥选项全概率分布 + 置信度，用于精确单选路由）
 * - `score`（有序刻度期望分 + 分布，用于注意力汇聚权重分配）
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AttentionEdgeScore,
  AttentionJoinConfig,
  DecisionGateConfig,
  DecisionGateProviderKind,
} from "@calcite/contract";

export type DecisionQuestionSpec =
  | { type: "noul"; instructions: string }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] };

export type DecisionAnswer =
  | { type: "noul"; noul: number; confidence: number }
  | { type: "choice"; choice: string; probabilities: Record<string, number>; confidence: number }
  | {
      type: "score";
      score: number;
      probabilities: Record<string, number>;
      legend?: Record<string, string>;
      confidence: number;
    };

export interface DecisionInputBlock {
  type: "text" | "image";
  text?: string;
  data?: string;
  mime_type?: string;
}

export interface DecisionRequest {
  input: string | DecisionInputBlock[];
  questions: Record<string, DecisionQuestionSpec>;
  provider?: DecisionGateProviderKind;
  model?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface DecisionResponse {
  ok: boolean;
  provider?: Exclude<DecisionGateProviderKind, "auto" | "llm_fallback">;
  model?: string;
  answers: Record<string, DecisionAnswer>;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  error?: string;
}

export interface DecisionServiceStatus {
  available: boolean;
  activeProvider: Exclude<DecisionGateProviderKind, "auto"> | "llm_fallback";
  activeModel: string;
  providers: {
    google: { configured: boolean; defaultModel: string };
    openrouter: { configured: boolean; defaultModel: string };
    ollama: { configured: boolean; defaultModel: string; baseUrl: string };
  };
}

export interface RouterGateEvalInput {
  input: string | DecisionInputBlock[];
  routes: string[];
  config: DecisionGateConfig;
  /** 可选节点默认说明（来自节点 persona），在未填 branchCriteria 时提供语义背景。 */
  nodePersona?: string;
  signal?: AbortSignal;
}

export interface RouterGateEvalResult {
  ok: boolean;
  usedFallbackToLlm?: boolean;
  provider?: string;
  model?: string;
  mode: "choice" | "sparse_noul";
  primaryRoute: string;
  activatedRoutes: string[];
  routeScores: Record<string, number>;
  confidence: number;
  lowConfidenceFallback: boolean;
  latencyMs: number;
  inputTokens: number;
  reason: string;
  error?: string;
}

export interface AttentionJoinEdgeInput {
  edgeId: string;
  fromNodeUid: string;
  fromLabel: string;
  content: string;
}

export interface AttentionJoinEvalInput {
  query: string;
  inputs: AttentionJoinEdgeInput[];
  config: AttentionJoinConfig;
  signal?: AbortSignal;
}

export interface AttentionJoinEvalResult {
  ok: boolean;
  provider?: string;
  model?: string;
  /** 按注意力降序拼装裁剪后的最终上下文文本（供直接注入下游执行器）。 */
  aggregatedInput: string;
  /** 按 edgeId 记录每条入边的注意力分、权重、档位与裁剪前后字符数。 */
  attentionScores: Record<string, AttentionEdgeScore>;
  origTotalChars: number;
  keptTotalChars: number;
  savedPct: number;
  latencyMs: number;
  inputTokens: number;
  summary: string;
  error?: string;
}

function summarizeTextCompact(raw: string, maxChars: number): string {
  const clean = raw.replace(/\r\n/g, "\n").trim();
  if (clean.length <= maxChars) return clean;
  const limit = Math.max(80, maxChars);
  const headLen = Math.round(limit * 0.72);
  const tailLen = Math.max(30, limit - headLen - 16);
  const head = clean.slice(0, headLen).trimEnd();
  const tail = clean.slice(clean.length - tailLen).trimStart();
  return `${head}\n…(已压缩 ${clean.length - headLen - tailLen} 字)…\n${tail}`;
}

export interface CalciteDecisionServiceOptions {
  agentDir: string;
  /** 可选自定义 fetch（供单元测试与离线注入）。 */
  fetchFn?: typeof fetch;
  /** 可选覆盖 Ollama 地址（默认 http://127.0.0.1:11434）。 */
  ollamaBaseUrl?: string;
  /** 可选显式 API Key 覆写（测试用）。 */
  apiKeys?: Partial<Record<"google" | "openrouter", string>>;
}

const DEFAULT_MODELS = {
  google: "gemini-decision-1",
  openrouter: "typesafe/jev-latest",
  ollama: "clef-flash",
} as const;

function readProviderKeyFromAuthFile(agentDir: string, providerId: string): string | undefined {
  const authPath = join(agentDir, "auth.json");
  if (!existsSync(authPath)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
    const entry = raw[providerId];
    if (typeof entry === "string" && entry.trim()) return entry.trim();
    if (entry && typeof entry === "object") {
      const obj = entry as Record<string, unknown>;
      const k = obj.key ?? obj.apiKey ?? obj.access ?? obj.token;
      if (typeof k === "string" && k.trim()) return k.trim();
    }
  } catch {
    /* 忽略损坏或不可读的 auth.json */
  }
  return undefined;
}

function clamp01(v: unknown, fallback = 0): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, n));
}

function normalizeAnswers(raw: unknown): Record<string, DecisionAnswer> {
  if (!raw || typeof raw !== "object") return {};
  const obj = raw as Record<string, unknown>;
  const out: Record<string, DecisionAnswer> = {};

  // 兼容 Gemini `/v1beta/decisions` 的 `{ answers: { qid: { type, ... } } }`
  const answersRoot =
    obj.answers && typeof obj.answers === "object" ? (obj.answers as Record<string, unknown>) : obj;

  for (const [qid, val] of Object.entries(answersRoot)) {
    if (!val || typeof val !== "object") continue;
    const item = val as Record<string, unknown>;
    if (item.type === "noul" || typeof item.noul === "number") {
      const noul = clamp01(item.noul, 0);
      const confidence = clamp01(item.confidence, Math.max(noul, 1 - noul));
      out[qid] = { type: "noul", noul, confidence };
    } else if (item.type === "choice" || typeof item.choice === "string") {
      const probsRaw = (item.probabilities ?? {}) as Record<string, unknown>;
      const probabilities: Record<string, number> = {};
      for (const [k, p] of Object.entries(probsRaw)) {
        probabilities[k] = clamp01(p, 0);
      }
      const choice = String(item.choice ?? "");
      out[qid] = {
        type: "choice",
        choice,
        probabilities,
        confidence: clamp01(item.confidence, probabilities[choice] ?? 0),
      };
    } else if (item.type === "score" || typeof item.score === "number") {
      const probsRaw = (item.probabilities ?? {}) as Record<string, unknown>;
      const probabilities: Record<string, number> = {};
      for (const [k, p] of Object.entries(probsRaw)) {
        probabilities[k] = clamp01(p, 0);
      }
      const legend =
        item.legend && typeof item.legend === "object"
          ? Object.fromEntries(Object.entries(item.legend as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
          : undefined;
      out[qid] = {
        type: "score",
        score: Number(item.score ?? 0),
        probabilities,
        ...(legend ? { legend } : {}),
        confidence: clamp01(item.confidence, 0),
      };
    }
  }

  // 兼容 TypeSafe Jev / Ollama `/v1/systemone` 的分桶结构 `{ nouls, choices, scores }`
  if (obj.nouls && typeof obj.nouls === "object") {
    for (const [qid, v] of Object.entries(obj.nouls as Record<string, any>)) {
      const noul = clamp01(v?.noul ?? v?.probability ?? v, 0);
      out[qid] = { type: "noul", noul, confidence: clamp01(v?.confidence, Math.max(noul, 1 - noul)) };
    }
  }
  if (obj.choices && typeof obj.choices === "object") {
    for (const [qid, v] of Object.entries(obj.choices as Record<string, any>)) {
      const probabilities: Record<string, number> = {};
      for (const [k, p] of Object.entries((v?.probabilities ?? {}) as Record<string, unknown>)) {
        probabilities[k] = clamp01(p, 0);
      }
      const choice = String(v?.choice ?? "");
      out[qid] = {
        type: "choice",
        choice,
        probabilities,
        confidence: clamp01(v?.confidence, probabilities[choice] ?? 0),
      };
    }
  }
  if (obj.scores && typeof obj.scores === "object") {
    for (const [qid, v] of Object.entries(obj.scores as Record<string, any>)) {
      const probabilities: Record<string, number> = {};
      for (const [k, p] of Object.entries((v?.probabilities ?? {}) as Record<string, unknown>)) {
        probabilities[k] = clamp01(p, 0);
      }
      out[qid] = {
        type: "score",
        score: Number(v?.score ?? 0),
        probabilities,
        confidence: clamp01(v?.confidence, 0),
      };
    }
  }

  return out;
}

export class CalciteDecisionService {
  private readonly agentDir: string;
  private readonly fetchFn: typeof fetch;
  private readonly ollamaBaseUrl: string;
  private readonly apiKeys: Partial<Record<"google" | "openrouter", string>>;

  constructor(opts: CalciteDecisionServiceOptions) {
    this.agentDir = opts.agentDir;
    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.ollamaBaseUrl = (opts.ollamaBaseUrl ?? process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434").replace(/\/+$/, "");
    this.apiKeys = opts.apiKeys ?? {};
  }

  private resolveKey(provider: "google" | "openrouter"): string | undefined {
    const explicit = this.apiKeys[provider]?.trim();
    if (explicit) return explicit;
    const fromAuth = readProviderKeyFromAuthFile(this.agentDir, provider);
    if (fromAuth) return fromAuth;
    if (provider === "google") {
      return process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim() || undefined;
    }
    return process.env.OPENROUTER_API_KEY?.trim() || undefined;
  }

  getStatus(): DecisionServiceStatus {
    const hasGoogle = Boolean(this.resolveKey("google"));
    const hasOpenRouter = Boolean(this.resolveKey("openrouter"));
    const activeProvider = hasGoogle ? "google" : hasOpenRouter ? "openrouter" : "llm_fallback";
    const activeModel =
      activeProvider === "google"
        ? DEFAULT_MODELS.google
        : activeProvider === "openrouter"
          ? DEFAULT_MODELS.openrouter
          : "default-llm";
    return {
      available: hasGoogle || hasOpenRouter,
      activeProvider,
      activeModel,
      providers: {
        google: { configured: hasGoogle, defaultModel: DEFAULT_MODELS.google },
        openrouter: { configured: hasOpenRouter, defaultModel: DEFAULT_MODELS.openrouter },
        ollama: { configured: false, defaultModel: DEFAULT_MODELS.ollama, baseUrl: this.ollamaBaseUrl },
      },
    };
  }

  private resolveTargetProvider(
    requested: DecisionGateProviderKind | undefined,
  ): { provider: "google" | "openrouter" | "ollama"; key?: string } | null {
    if (requested === "llm_fallback") return null;
    if (requested === "google") {
      const key = this.resolveKey("google");
      return key ? { provider: "google", key } : null;
    }
    if (requested === "openrouter") {
      const key = this.resolveKey("openrouter");
      return key ? { provider: "openrouter", key } : null;
    }
    if (requested === "ollama") {
      return { provider: "ollama" };
    }
    // auto：优先 Google gemini-decision-1 → OpenRouter Jev
    const gKey = this.resolveKey("google");
    if (gKey) return { provider: "google", key: gKey };
    const orKey = this.resolveKey("openrouter");
    if (orKey) return { provider: "openrouter", key: orKey };
    return null;
  }

  async decide(req: DecisionRequest): Promise<DecisionResponse> {
    const t0 = Date.now();
    const target = this.resolveTargetProvider(req.provider);
    if (!target) {
      return {
        ok: false,
        answers: {},
        latencyMs: Date.now() - t0,
        inputTokens: 0,
        outputTokens: 0,
        error: "decision_provider_not_configured",
      };
    }

    const model = req.model?.trim() || DEFAULT_MODELS[target.provider];
    const controller = new AbortController();
    const timeoutMs = Math.max(2000, Math.min(30_000, req.timeoutMs ?? 12_000));
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    req.signal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      let url: string;
      let headers: Record<string, string>;
      let bodyObj: Record<string, unknown>;

      if (target.provider === "google") {
        url = "https://generativelanguage.googleapis.com/v1beta/decisions";
        headers = {
          "x-goog-api-key": target.key!,
          "content-type": "application/json",
        };
        bodyObj = {
          model,
          input: req.input,
          questions: req.questions,
        };
      } else if (target.provider === "openrouter") {
        url = "https://openrouter.ai/api/v1/decisions";
        headers = {
          authorization: `Bearer ${target.key!}`,
          "content-type": "application/json",
        };
        bodyObj = {
          model,
          input: typeof req.input === "string" ? req.input : req.input,
          questions: req.questions,
        };
      } else {
        url = `${this.ollamaBaseUrl}/v1/systemone`;
        headers = { "content-type": "application/json" };
        const stateText =
          typeof req.input === "string"
            ? req.input
            : req.input
                .filter((b) => b.type === "text" && b.text)
                .map((b) => b.text)
                .join("\n");
        bodyObj = {
          model,
          state: { input: stateText },
          questions: req.questions,
        };
      }

      const resp = await this.fetchFn(url, {
        method: "POST",
        headers,
        body: JSON.stringify(bodyObj),
        signal: controller.signal,
      });

      const rawText = await resp.text();
      if (!resp.ok) {
        return {
          ok: false,
          provider: target.provider,
          model,
          answers: {},
          latencyMs: Date.now() - t0,
          inputTokens: 0,
          outputTokens: 0,
          error: `HTTP ${resp.status}: ${rawText.slice(0, 260)}`,
        };
      }

      const parsed = JSON.parse(rawText) as Record<string, unknown>;
      const answers = normalizeAnswers(parsed);
      const usage = (parsed.usage ?? {}) as Record<string, unknown>;
      const inputTokens = Number(usage.total_input_tokens ?? usage.prompt_tokens ?? usage.total_tokens ?? 0) || 0;
      const outputTokens = Number(usage.total_output_tokens ?? usage.completion_tokens ?? 0) || 0;

      return {
        ok: true,
        provider: target.provider,
        model,
        answers,
        latencyMs: Date.now() - t0,
        inputTokens,
        outputTokens,
      };
    } catch (err) {
      return {
        ok: false,
        provider: target.provider,
        model,
        answers: {},
        latencyMs: Date.now() - t0,
        inputTokens: 0,
        outputTokens: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  /** 执行路由官神经门控：支持互斥单选（choice）与神经网络式稀疏多路激活（sparse_noul）。 */
  async evaluateRouterGate(opts: RouterGateEvalInput): Promise<RouterGateEvalResult> {
    const cfg = opts.config;
    const mode = cfg.mode === "choice" ? "choice" : "sparse_noul";
    const threshold = Math.max(0.05, Math.min(0.99, Number(cfg.threshold ?? 0.65)));
    const topK = Math.max(0, Math.round(Number(cfg.topK ?? 0)));
    const minConfidence = Math.max(0, Math.min(0.99, Number(cfg.minConfidence ?? 0.45)));
    const fallbackRoute = (cfg.fallbackRoute?.trim() || "*");

    // 候选路由去掉通配回退边 "*"
    const candidates = [...new Set(opts.routes.map((r) => r.trim()).filter((r) => r && r !== "*"))];
    if (candidates.length === 0) {
      return {
        ok: true,
        mode,
        primaryRoute: fallbackRoute,
        activatedRoutes: [fallbackRoute],
        routeScores: {},
        confidence: 1,
        lowConfidenceFallback: false,
        latencyMs: 0,
        inputTokens: 0,
        reason: "未声明具名候选分支，直接放行默认回退分支。",
      };
    }

    const extraGuide = [cfg.instructions?.trim(), opts.nodePersona?.trim()].filter(Boolean).join("\n");
    const criteriaMap = cfg.branchCriteria ?? {};
    const questions: Record<string, DecisionQuestionSpec> = {};
    // Google Decisions API 严格要求 question IDs 匹配 ^[A-Za-z0-9_-]{1,64}$；使用安全索引键以兼容中文/特殊路由名
    const routeToQid = new Map<string, string>();
    // choice 模式下同样用安全键映射到原始路由名，彻底兼容中文或含符号分支名
    const choiceKeyToRoute = new Map<string, string>();

    if (mode === "sparse_noul") {
      candidates.forEach((routeName, idx) => {
        const qid = `branch_${idx}`;
        routeToQid.set(routeName, qid);
        const desc = criteriaMap[routeName]?.trim();
        const qText = desc
          ? `根据输入内容，是否需要唤醒下游分支「${routeName}」（职责：${desc}）？${extraGuide ? `\n补充准则：${extraGuide}` : ""}`
          : `根据输入内容，是否需要唤醒下游分支「${routeName}」？${extraGuide ? `\n补充准则：${extraGuide}` : ""}`;
        questions[qid] = { type: "noul", instructions: qText };
      });
    } else {
      const choiceCriteria: Record<string, string> = {};
      candidates.forEach((routeName, idx) => {
        const safeKey = /^[A-Za-z0-9_-]{1,64}$/.test(routeName) ? routeName : `opt_${idx}`;
        choiceKeyToRoute.set(safeKey, routeName);
        choiceCriteria[safeKey] = criteriaMap[routeName]?.trim() || `路由至分支「${routeName}」`;
      });
      questions["select_route"] = {
        type: "choice",
        instructions: extraGuide
          ? `从以下候选分支中选择最匹配输入内容的唯一执行分支。\n补充准则：${extraGuide}`
          : "从以下候选分支中选择最匹配输入内容的唯一执行分支。",
        criteria: choiceCriteria,
      };
    }

    const res = await this.decide({
      input: opts.input,
      questions,
      ...(cfg.provider ? { provider: cfg.provider } : {}),
      ...(cfg.model ? { model: cfg.model } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });

    if (!res.ok) {
      return {
        ok: false,
        usedFallbackToLlm: res.error === "decision_provider_not_configured",
        ...(res.provider ? { provider: res.provider } : {}),
        ...(res.model ? { model: res.model } : {}),
        mode,
        primaryRoute: fallbackRoute,
        activatedRoutes: [fallbackRoute],
        routeScores: {},
        confidence: 0,
        lowConfidenceFallback: true,
        latencyMs: res.latencyMs,
        inputTokens: res.inputTokens,
        reason: `System One 决策模型调用未完成：${res.error ?? "unknown"}`,
        error: res.error,
      };
    }

    const routeScores: Record<string, number> = {};
    let activatedRoutes: string[] = [];
    let primaryRoute = fallbackRoute;
    let confidence = 0;
    let lowConfidenceFallback = false;

    if (mode === "sparse_noul") {
      const ranked = candidates
        .map((routeName) => {
          const qid = routeToQid.get(routeName)!;
          const ans = res.answers[qid];
          const score = ans && ans.type === "noul" ? ans.noul : 0;
          routeScores[routeName] = Number(score.toFixed(4));
          return { routeName, score };
        })
        .sort((a, b) => b.score - a.score);

      const best = ranked[0];
      confidence = best ? best.score : 0;
      const above = ranked.filter((x) => x.score >= threshold);
      const selected = topK > 0 ? above.slice(0, topK) : above;

      if (selected.length > 0 && confidence >= minConfidence) {
        activatedRoutes = selected.map((x) => x.routeName);
        primaryRoute = activatedRoutes[0]!;
      } else {
        lowConfidenceFallback = true;
        primaryRoute = fallbackRoute;
        activatedRoutes = [fallbackRoute];
      }
    } else {
      const ans = res.answers["select_route"];
      if (ans && ans.type === "choice") {
        for (const [safeKey, routeName] of choiceKeyToRoute.entries()) {
          routeScores[routeName] = Number((ans.probabilities[safeKey] ?? 0).toFixed(4));
        }
        confidence = ans.confidence;
        const resolvedChoice = choiceKeyToRoute.get(ans.choice) ?? ans.choice;
        if (resolvedChoice && candidates.includes(resolvedChoice) && confidence >= minConfidence) {
          primaryRoute = resolvedChoice;
          activatedRoutes = [resolvedChoice];
        } else {
          lowConfidenceFallback = true;
          primaryRoute = fallbackRoute;
          activatedRoutes = [fallbackRoute];
        }
      } else {
        lowConfidenceFallback = true;
      }
    }

    const scoreSummary = Object.entries(routeScores)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k}=${Math.round(v * 100)}%`)
      .join(" · ");

    const reason = lowConfidenceFallback
      ? `[${res.provider}/${res.model} · ${res.latencyMs}ms · 0输出Token] 最高激活置信度 ${(confidence * 100).toFixed(1)}% 未达门槛（阈值 ${(threshold * 100).toFixed(0)}% / 最低置信 ${(minConfidence * 100).toFixed(0)}%），自动走回退路由「${fallbackRoute}」｜各路概率：${scoreSummary}`
      : `[${res.provider}/${res.model} · ${res.latencyMs}ms · 0输出Token] ${mode === "sparse_noul" ? "稀疏并行激活" : "精确单选"} [${activatedRoutes.join(", ")}]（最高置信 ${(confidence * 100).toFixed(1)}%）｜各路概率：${scoreSummary}`;

    return {
      ok: true,
      ...(res.provider ? { provider: res.provider } : {}),
      ...(res.model ? { model: res.model } : {}),
      mode,
      primaryRoute,
      activatedRoutes,
      routeScores,
      confidence,
      lowConfidenceFallback,
      latencyMs: res.latencyMs,
      inputTokens: res.inputTokens,
      reason,
    };
  }

  /** 执行多输入节点注意力汇聚（单次批量 Score 前向：高分保留原文、中分浓缩摘要、低分 Mask 屏蔽）。 */
  async evaluateAttentionJoin(opts: AttentionJoinEvalInput): Promise<AttentionJoinEvalResult> {
    const items = opts.inputs;
    const origTotalChars = items.reduce((s, it) => s + it.content.length, 0);
    if (items.length <= 1) {
      const only = items[0];
      const scores: Record<string, AttentionEdgeScore> = {};
      if (only) {
        scores[only.edgeId] = {
          edgeId: only.edgeId,
          fromNodeUid: only.fromNodeUid,
          fromLabel: only.fromLabel,
          score: 3,
          weight: 1,
          tier: "full",
          origChars: only.content.length,
          keptChars: only.content.length,
        };
      }
      return {
        ok: true,
        aggregatedInput: only?.content ?? "",
        attentionScores: scores,
        origTotalChars,
        keptTotalChars: origTotalChars,
        savedPct: 0,
        latencyMs: 0,
        inputTokens: 0,
        summary: "单路输入无需注意力裁剪，已原样保留。",
      };
    }

    const cfg = opts.config;
    const highThreshold = Math.max(0.5, Math.min(3, Number(cfg.highThreshold ?? 2.0)));
    const midThreshold = Math.max(0.1, Math.min(highThreshold, Number(cfg.midThreshold ?? 1.0)));
    const summaryMaxChars = Math.max(80, Math.min(2000, Math.round(Number(cfg.summaryMaxChars ?? 280))));
    const keepTopOne = cfg.keepTopOne !== false;
    const queryText = (cfg.query?.trim() || opts.query.trim() || "完成当前节点的任务").slice(0, 1200);

    // 构造单次共享 Prefill 输入：各路过长文本仅截前 6000 字参与相关性打分，高分档仍保留完整原文
    const materialBlocks = items.map((it, idx) => {
      const snippet = it.content.length > 6000 ? `${it.content.slice(0, 6000)}\n…(后略 ${it.content.length - 6000} 字)` : it.content;
      return `【材料 #${idx}｜来源：${it.fromLabel}】\n${snippet}`;
    });
    const sharedInput = `【当前节点关注目标（Query）】\n${queryText}\n\n【上游各路输入材料（共 ${items.length} 路）】\n\n${materialBlocks.join("\n\n---\n\n")}`;

    const rubric = [
      "0-完全无关的干扰或噪声（应直接屏蔽丢弃）",
      "1-边缘背景参考（仅有少量信息，压缩为简短摘要即可）",
      "2-直接相关材料（对任务有明显帮助）",
      "3-核心关键依据（必须完整保留原文）",
    ];
    const questions: Record<string, DecisionQuestionSpec> = {};
    items.forEach((it, idx) => {
      questions[`edge_${idx}`] = {
        type: "score",
        instructions: `评估【材料 #${idx}｜来源：${it.fromLabel}】对完成【当前节点关注目标（Query）】的相关性与直接价值。`,
        criteria: rubric,
      };
    });

    const res = await this.decide({
      input: sharedInput,
      questions,
      ...(cfg.provider ? { provider: cfg.provider } : {}),
      ...(cfg.model ? { model: cfg.model } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });

    if (!res.ok) {
      // 未配置决策模型或暂时失败时优雅降级为原始全量拼接，绝不阻塞节点运行
      const fallbackText = items.map((it) => it.content).join("\n\n");
      return {
        ok: false,
        ...(res.provider ? { provider: res.provider } : {}),
        ...(res.model ? { model: res.model } : {}),
        aggregatedInput: fallbackText,
        attentionScores: {},
        origTotalChars,
        keptTotalChars: fallbackText.length,
        savedPct: 0,
        latencyMs: res.latencyMs,
        inputTokens: res.inputTokens,
        summary: `注意力汇聚未执行（${res.error ?? "unknown"}），已降级全量拼接。`,
        error: res.error,
      };
    }

    const evaluated = items.map((it, idx) => {
      const ans = res.answers[`edge_${idx}`];
      const rawScore = ans && ans.type === "score" ? Number(ans.score) : 1.5;
      const score = Math.max(0, Math.min(3, Number.isFinite(rawScore) ? rawScore : 1.5));
      const weight = Number((score / 3).toFixed(4));
      let tier: "full" | "summary" | "masked" =
        score >= highThreshold ? "full" : score >= midThreshold ? "summary" : "masked";
      return { item: it, score: Number(score.toFixed(3)), weight, tier };
    });

    evaluated.sort((a, b) => b.score - a.score);

    // 保底至少保留最高分 1 路，避免全部被 Mask 造成下游空输入
    if (keepTopOne && evaluated.length > 0 && evaluated.every((e) => e.tier === "masked")) {
      evaluated[0]!.tier = "summary";
    }

    const attentionScores: Record<string, AttentionEdgeScore> = {};
    const keptParts: string[] = [];
    let maskedCount = 0;
    let keptTotalChars = 0;

    for (const ev of evaluated) {
      const pct = Math.round(ev.weight * 100);
      if (ev.tier === "full") {
        const body = ev.item.content;
        keptTotalChars += body.length;
        keptParts.push(`[高注意力 ${pct}% · ${ev.item.fromLabel} · 完整原文]\n${body}`);
        attentionScores[ev.item.edgeId] = {
          edgeId: ev.item.edgeId,
          fromNodeUid: ev.item.fromNodeUid,
          fromLabel: ev.item.fromLabel,
          score: ev.score,
          weight: ev.weight,
          tier: "full",
          origChars: ev.item.content.length,
          keptChars: body.length,
        };
      } else if (ev.tier === "summary") {
        const body = summarizeTextCompact(ev.item.content, summaryMaxChars);
        keptTotalChars += body.length;
        keptParts.push(`[中注意力 ${pct}% · ${ev.item.fromLabel} · 浓缩摘要]\n${body}`);
        attentionScores[ev.item.edgeId] = {
          edgeId: ev.item.edgeId,
          fromNodeUid: ev.item.fromNodeUid,
          fromLabel: ev.item.fromLabel,
          score: ev.score,
          weight: ev.weight,
          tier: "summary",
          origChars: ev.item.content.length,
          keptChars: body.length,
        };
      } else {
        maskedCount += 1;
        attentionScores[ev.item.edgeId] = {
          edgeId: ev.item.edgeId,
          fromNodeUid: ev.item.fromNodeUid,
          fromLabel: ev.item.fromLabel,
          score: ev.score,
          weight: ev.weight,
          tier: "masked",
          origChars: ev.item.content.length,
          keptChars: 0,
        };
      }
    }

    const savedPct =
      origTotalChars > 0 ? Math.max(0, Math.round(((origTotalChars - keptTotalChars) / origTotalChars) * 100)) : 0;

    if (maskedCount > 0) {
      keptParts.push(
        `[System One 注意力汇聚：已屏蔽 ${maskedCount} 路低相关噪声，上下文保留 ${keptTotalChars}/${origTotalChars} 字（压缩 ${savedPct}%）]`,
      );
    }

    const breakdown = evaluated
      .map((e) => `${e.item.fromLabel}=${Math.round(e.weight * 100)}%(${e.tier})`)
      .join(" · ");

    return {
      ok: true,
      ...(res.provider ? { provider: res.provider } : {}),
      ...(res.model ? { model: res.model } : {}),
      aggregatedInput: keptParts.join("\n\n"),
      attentionScores,
      origTotalChars,
      keptTotalChars,
      savedPct,
      latencyMs: res.latencyMs,
      inputTokens: res.inputTokens,
      summary: `[${res.provider}/${res.model} · ${res.latencyMs}ms · 0输出Token] 注意力裁剪压缩 ${savedPct}%（${origTotalChars}→${keptTotalChars}字）｜${breakdown}`,
    };
  }
}
