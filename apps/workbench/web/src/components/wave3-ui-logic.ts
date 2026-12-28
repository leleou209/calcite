/**
 * Wave 3 · Track C2 纯逻辑内核（无 JSX / 无 DOM / 无 React）。
 *
 * 三栏聚焦工作室、实时流、效率瀑布、Copilot 两段审阅、分组框、语义缩放 LOD
 * 的所有可测决策都收敛在这里，既保证 `.tsx` 组件保持哑展示，又让
 * `node --test` 可以直接导入验证（Node 不支持导入 .tsx）。
 */
import type {
  ConnectionHealth,
  EdgeDef,
  ModelCatalogItem,
  NodeTimingSpan,
  PausingState,
  Prefab,
  RunEfficiencyMetrics,
  SlotEntry,
  ToolCallTraceItem,
  Topology,
} from "../types.ts";
import { buildModelClassMap, compareModelsByClassification, modelClassKey } from "../lib/model-class-view.ts";

// ═══════════════════════════════════════════════════════════════════════
// W3-9 语义缩放 LOD（0.48 进入 / 0.50 退出，0.02 迟滞死区防临界抖动）
// ═══════════════════════════════════════════════════════════════════════

export const LOD_ENTER_SCALE = 0.48;
export const LOD_EXIT_SCALE = 0.5;

/** 纯状态机：只在越过错带边界时翻转，避免临界缩放反复切换类名。 */
export function nextLodCompact(scale: number, compact: boolean): boolean {
  if (!Number.isFinite(scale)) return compact;
  if (compact) return !(scale > LOD_EXIT_SCALE);
  return scale < LOD_ENTER_SCALE;
}

/** 快捷判定：给定 scale 直接推最终状态（仅用于无历史态的场景，如测试/首帧）。 */
export function lodCompactForScale(scale: number): boolean {
  return nextLodCompact(scale, false);
}

// ═══════════════════════════════════════════════════════════════════════
// W3-5 效率瀑布图：时间窗口与百分比坐标
// ═══════════════════════════════════════════════════════════════════════

export interface WaterfallWindow {
  start: number;
  end: number;
  totalMs: number;
}

/** 可见条的最小宽度（百分比），保证 0ms 的 cached/pinned span 仍可点击悬停。 */
export const MIN_SPAN_WIDTH_PCT = 0.8;

function spanEffectiveEnd(span: NodeTimingSpan): number {
  const byFinish = Number.isFinite(span.finishedAt) ? span.finishedAt : span.startedAt;
  const byDuration = Number.isFinite(span.startedAt) ? span.startedAt + Math.max(0, span.durationMs || 0) : byFinish;
  return Math.max(byFinish, byDuration);
}

export function waterfallWindow(spans: readonly NodeTimingSpan[]): WaterfallWindow {
  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  for (const span of spans) {
    if (!Number.isFinite(span.startedAt)) continue;
    start = Math.min(start, span.startedAt);
    end = Math.max(end, spanEffectiveEnd(span));
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return { start: 0, end: 0, totalMs: 0 };
  return { start, end, totalMs: Math.max(0, end - start) };
}

export interface SpanBarGeometry {
  leftPct: number;
  widthPct: number;
}

export function spanBarGeometry(window: WaterfallWindow, span: NodeTimingSpan): SpanBarGeometry {
  if (window.totalMs <= 0) return { leftPct: 0, widthPct: 100 };
  const left = clampPct(((span.startedAt - window.start) / window.totalMs) * 100);
  const right = clampPct(((spanEffectiveEnd(span) - window.start) / window.totalMs) * 100);
  return { leftPct: left, widthPct: Math.max(right - left, MIN_SPAN_WIDTH_PCT) };
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m${String(seconds).padStart(2, "0")}s`;
}

export interface EfficiencyKpi {
  key: string;
  label: string;
  value: string;
  hint: string;
}

/** 8 项效率 KPI（瀑布图上方卡片行）。 */
export function buildEfficiencyKpis(metrics: RunEfficiencyMetrics): EfficiencyKpi[] {
  return [
    { key: "wall", label: "总墙钟", value: formatDurationMs(metrics.totalDurationMs), hint: "run_started → run_ended 的真实耗时" },
    { key: "critical", label: "关键路径", value: formatDurationMs(metrics.criticalPathMs), hint: "所有活跃节点区间的并集（不含调度空闲）" },
    { key: "speedup", label: "并行加速比", value: `${metrics.parallelSpeedup.toFixed(2)}×`, hint: "节点耗时之和 ÷ 总墙钟" },
    { key: "overhead", label: "调度开销", value: formatDurationMs(metrics.schedulerOverheadMs), hint: "总墙钟 − 活跃区间并集" },
    { key: "cache", label: "缓存命中节点", value: `${metrics.cacheHitNodes}`, hint: "cache_hit / pinned_hit 复用节点数" },
    { key: "saved", label: "节省估算", value: `$${metrics.savedUsdEstimate.toFixed(3)}`, hint: "缓存/固定复用避免的模型调用费用" },
    { key: "reject", label: "REJECT 轮次", value: `${metrics.rejectRounds}`, hint: "验收打回重做的独立轮次" },
    { key: "cacheRate", label: "Prompt 缓存率", value: `${(metrics.cacheReadRatio * 100).toFixed(1)}%`, hint: "cacheRead ÷（input + cacheRead）" },
  ];
}

// ═══════════════════════════════════════════════════════════════════════
// W3-7 Copilot 两段式逐条审阅
// ═══════════════════════════════════════════════════════════════════════

type CopilotReviewStage = "confirm_prefabs" | "confirm_ops";

export interface CopilotReviewDraft {
  /** 已勾选的 op 下标（默认全选）。 */
  selectedOpIndices: number[];
  /** 已勾选的拟新建预制件 ID（默认全选）。 */
  selectedPrefabIds: string[];
  /** Step 1 已成功入库的预制件 ID。 */
  savedPrefabIds: string[];
  stage: CopilotReviewStage;
}

function stageForPrefabs(prefabs: ReadonlyArray<Pick<Prefab, "id">>): CopilotReviewStage {
  return prefabs.length > 0 ? "confirm_prefabs" : "confirm_ops";
}

export function initialCopilotReview(
  ops: ReadonlyArray<Record<string, unknown>>,
  prefabs: ReadonlyArray<Pick<Prefab, "id">> = [],
): CopilotReviewDraft {
  return {
    selectedOpIndices: ops.map((_, index) => index),
    selectedPrefabIds: prefabs.map((prefab) => prefab.id),
    savedPrefabIds: [],
    stage: stageForPrefabs(prefabs),
  };
}

export function filterSelectedOps<T>(ops: readonly T[], selected: Iterable<number>): T[] {
  const set = selected instanceof Set ? selected : new Set(selected);
  return ops.filter((_, index) => set.has(index));
}

/**
 * 引用了「提案建议但尚未入库」预制件的 op 下标。
 * Step 1 跳过的预制件必须自动取消勾选依赖它的 instantiate_prefab，防 422。
 */
export function opsBlockedByUnsavedPrefabs(
  ops: ReadonlyArray<Record<string, unknown>>,
  suggestedPrefabIds: Iterable<string>,
  savedPrefabIds: Iterable<string>,
): number[] {
  const suggested = new Set(suggestedPrefabIds);
  const saved = new Set(savedPrefabIds);
  const blocked: number[] = [];
  ops.forEach((op, index) => {
    if (op.op !== "instantiate_prefab") return;
    const prefabId = typeof op.prefabId === "string" ? op.prefabId : undefined;
    if (prefabId && suggested.has(prefabId) && !saved.has(prefabId)) blocked.push(index);
  });
  return blocked;
}

/**
 * Step 2 守卫：必须已越过 Step 1（stage = confirm_ops）且至少勾选 1 条 op。
 * 无建议预制件时 initialCopilotReview 直接进入 confirm_ops。
 */
export function canApplyCopilotOps(draft: CopilotReviewDraft): boolean {
  return draft.stage === "confirm_ops" && draft.selectedOpIndices.length > 0;
}

/** 每条 GraphOp 的中文可读摘要（逐条勾选审阅用）。 */
export function summarizeGraphOp(op: Record<string, unknown>): string {
  const kind = String(op.op ?? "unknown");
  const uid = String(op.uid ?? op.nodeUid ?? "");
  switch (kind) {
    case "instantiate_prefab":
      return `+ 新建节点 ${labelOf(op) || String(op.prefabId ?? "预制件")}${uid ? ` (${uid})` : ""}`;
    case "add_custom_node":
      return `+ 新建自定义节点 ${labelOf(op) || uid}`;
    case "add_edge": {
      const edge = asRecord(op.edge);
      const fromPort = typeof edge.fromPort === "string" && edge.fromPort.trim() ? `.${edge.fromPort.trim()}` : "";
      const toPort = typeof edge.toPort === "string" && edge.toPort.trim() ? `.${edge.toPort.trim()}` : "";
      return `+ 连线 ${String(edge.from ?? "?")}${fromPort} → ${String(edge.to ?? "?")}${toPort} (${String(edge.kind ?? "required")})`;
    }
    case "patch_node_overrides": {
      const patch = asRecord(op.patch);
      const unset = Array.isArray(op.unsetFields) ? (op.unsetFields as unknown[]) : [];
      const fields = [...Object.keys(patch), ...unset.map(String)];
      return `~ 修改配置 ${uid}${fields.length > 0 ? ` (${fields.join(" / ")})` : ""}`;
    }
    case "set_node_exec_mode":
      return `~ 切换 ${uid} 运行态为 ${String(op.execMode ?? "active")}`;
    case "archive_node":
      return `- 归档节点 ${uid}`;
    case "restore_node":
      return `+ 恢复节点 ${uid}`;
    case "purge_node_hard":
      return `- 永久删除节点 ${uid}`;
    case "delete_edge":
      return `- 删边 ${String(op.id ?? "")}`;
    case "update_edge":
      return `~ 修改边 ${String(op.id ?? "")}`;
    case "upsert_blackboard_slot":
      return `~ 写入黑板槽位 ${String(asRecord(op.slot).key ?? "")}`;
    case "delete_blackboard_slot":
      return `- 删除黑板槽位 ${String(op.key ?? "")}`;
    case "update_graph_meta":
      return "~ 修改图元信息";
    case "group_to_subgraph":
      return `~ 封装为子图 ${String(op.newGraphId ?? "")}`;
    case "rebind_node_prefab":
      return `~ 重绑预制件 ${uid}`;
    default:
      return `${kind}${uid ? ` ${uid}` : ""}`;
  }
}

function labelOf(op: Record<string, unknown>): string {
  const overrides = asRecord(op.overrides);
  if (typeof overrides.label === "string") return overrides.label;
  if (typeof op.label === "string") return op.label;
  return "";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// ═══════════════════════════════════════════════════════════════════════
// W3-4 聚焦工作室：拓扑序相邻导航 + 脏守卫 + 模型目录
// ═══════════════════════════════════════════════════════════════════════

/** 稳定的拓扑序（Kahn，非 reject/error 入边计数；环内节点按插入序补尾）。 */
export function topologyOrder(topology: Pick<Topology, "nodes" | "edges">): string[] {
  const uids = Object.keys(topology.nodes);
  const indegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const uid of uids) {
    indegree.set(uid, 0);
    outgoing.set(uid, []);
  }
  for (const edge of Object.values(topology.edges)) {
    if (!edge.enabled) continue;
    if (edge.kind === "reject" || edge.kind === "error") continue;
    if (!indegree.has(edge.from) || !indegree.has(edge.to)) continue;
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
    outgoing.get(edge.from)!.push(edge.to);
  }
  const indexOf = new Map(uids.map((uid, index) => [uid, index] as const));
  const queue = uids.filter((uid) => (indegree.get(uid) ?? 0) === 0);
  const order: string[] = [];
  const seen = new Set<string>();
  const popNext = (): string | undefined => {
    // 同层按定义顺序出队：相邻导航直觉稳定，不受入边追加顺序影响。
    queue.sort((a, b) => (indexOf.get(a) ?? 0) - (indexOf.get(b) ?? 0));
    return queue.shift();
  };
  while (queue.length > 0) {
    const uid = popNext()!;
    if (seen.has(uid)) continue;
    seen.add(uid);
    order.push(uid);
    for (const next of outgoing.get(uid) ?? []) {
      indegree.set(next, (indegree.get(next) ?? 1) - 1);
      if ((indegree.get(next) ?? 0) === 0 && !seen.has(next)) queue.push(next);
    }
  }
  for (const uid of uids) if (!seen.has(uid)) order.push(uid);
  return order;
}

/** Alt+←/→：按拓扑序取相邻节点；越界返回 null（不回绕，避免误跳）。 */
export function adjacentNodeUid(order: readonly string[], current: string | null, delta: -1 | 1): string | null {
  if (!current) return order[0] ?? null;
  const index = order.indexOf(current);
  if (index < 0) return order[0] ?? null;
  const nextIndex = index + delta;
  if (nextIndex < 0 || nextIndex >= order.length) return null;
  return order[nextIndex] ?? null;
}

export type DirtyGuardDecision = "proceed" | "confirm";

/** Esc / Alt+方向：脏草稿必须先弹内联保护条，绝不静默丢弃 Prompt。 */
export function dirtyGuardDecision(intent: "close" | "navigate", dirty: boolean): DirtyGuardDecision {
  return dirty ? "confirm" : "proceed";
}

export interface GroupedModelOption {
  providerId: string;
  providerName: string;
  configured: boolean;
  models: ModelCatalogItem[];
}

/** Inspector / 聚焦工作室模型下拉：按 providerId 分组并标注已配/未配。 */
export function groupModelsByProvider(
  models: readonly ModelCatalogItem[],
  providerNames: Record<string, string> = {},
): GroupedModelOption[] {
  const groups = new Map<string, GroupedModelOption>();
  // 分类感知：组内“推荐 > 当前 > 较旧、旗舰在前、世代新”，并把分类结论写进每个条目，供下拉标注“旗舰 · 推荐 / 较旧”。
  const classMap = buildModelClassMap(models);
  const ordered = [...models]
    .sort((a, b) => compareModelsByClassification(a, b, classMap))
    .map((model) => {
      const view = classMap.get(modelClassKey(model.providerId, model.id));
      return view && model.classification === undefined ? { ...model, classification: view } : model;
    });
  for (const model of ordered) {
    let group = groups.get(model.providerId);
    if (!group) {
      group = {
        providerId: model.providerId,
        providerName: providerNames[model.providerId] ?? model.providerId,
        configured: false,
        models: [],
      };
      groups.set(model.providerId, group);
    }
    group.models.push(model);
    if (model.configured) group.configured = true;
  }
  return [...groups.values()].sort(
    (a, b) =>
      Number(b.configured) - Number(a.configured)
      || compareModelsByClassification(a.models[0]!, b.models[0]!, classMap)
      || a.providerName.localeCompare(b.providerName),
  );
}

/** 是否存在任何已配置模型（决定是否显示「未配模型前往设置」引导）。 */
export function hasConfiguredModel(models: readonly ModelCatalogItem[]): boolean {
  return models.some((model) => model.configured);
}

// ═══════════════════════════════════════════════════════════════════════
// Wave 6 · W6-4 / W6-5 已载入模型池 / 协议中文标签 / Base URL 规整预览
// ═══════════════════════════════════════════════════════════════════════

/** 模型目录项 + 后端 W6-1 新增的可选 `loaded` 标记（未返回时视为默认载入）。 */
export type LoadedModelCatalogItem = ModelCatalogItem & { loaded?: boolean };

/**
 * 严格只保留「真正可用」的模型：
 * - `configured === true`（已写 Key 或本地免 Key 端点）且
 * - `loaded !== false`（未显式设为不载入）。
 *
 * 节点模型下拉与 ProviderMenu「已载入模型池」共用此唯一口径，
 * 绝不允许把 1,700 个未配 Key 的内置模型混入节点选择器。
 */
export function filterLoadedModels(models: readonly LoadedModelCatalogItem[]): LoadedModelCatalogItem[] {
  return models.filter((model) => model.configured === true && model.loaded !== false);
}

export const OPENAI_COMPAT_PROTOCOL_LABEL =
  "OpenAI 兼容格式（Chat Completions · 绝大多数中转/国内 API/Ollama）";

/** 兼容后端历史别名 `openai-compatible`（W6-1 会自动归一为 `openai-completions`）。 */
function normalizeProtocol(api?: string): string {
  const value = typeof api === "string" ? api.trim().toLowerCase() : "";
  return value === "openai-compatible" ? "openai-completions" : value;
}

/** 底层协议枚举 → 清晰产品中文（设置页下拉 / 已载入模型卡片共用）。 */
export function formatProtocolLabel(api?: string): string {
  switch (normalizeProtocol(api)) {
    case "openai-completions":
      return OPENAI_COMPAT_PROTOCOL_LABEL;
    case "openai-responses":
      return "OpenAI Responses API（新版响应协议）";
    case "anthropic-messages":
      return "Anthropic Messages 格式（Claude 官方/中转）";
    case "google-generative-ai":
      return "Google Gemini 格式";
    default:
      return api && api.trim() ? api.trim() : OPENAI_COMPAT_PROTOCOL_LABEL;
  }
}

/** 用户常直接粘贴完整请求地址，这些端点后缀在保存/拉取前必须剥掉。 */
const ENDPOINT_STRIP_SUFFIXES = ["/chat/completions", "/responses", "/messages", "/models"] as const;

function isBareOrigin(text: string): boolean {
  try {
    const url = new URL(text);
    return url.pathname === "" || url.pathname === "/";
  } catch {
    return /^https?:\/\/[^/?#]+$/i.test(text);
  }
}

/**
 * 与后端 `CalciteModelService.normalizeEndpoint` 同源的前端预览：
 * - 剥离 `/chat/completions`、`/responses`、`/messages`、`/models` 与末尾斜杠；
 * - 裸域名对 OpenAI 兼容协议自动补 `/v1`（Anthropic / Gemini 保持原样）；
 * - 返回中文提示，供表单实时展示「保存与拉取时将自动规整为 …」。
 */
export function previewNormalizedBaseUrl(
  raw: string,
  api?: string,
): { baseUrl: string; changed: boolean; hint?: string } {
  const original = typeof raw === "string" ? raw.trim() : "";
  if (!original) return { baseUrl: "", changed: false };

  let text = original;
  const removed: string[] = [];
  // 容忍重复粘贴：`…/v1/chat/completions/`、`…/v1/models` 等。
  for (let guard = 0; guard < 6; guard += 1) {
    let mutated = false;
    const slashTrimmed = text.replace(/\/+$/, "");
    if (slashTrimmed !== text) {
      text = slashTrimmed;
      mutated = true;
    }
    const lower = text.toLowerCase();
    for (const suffix of ENDPOINT_STRIP_SUFFIXES) {
      if (lower.endsWith(suffix) && text.length > suffix.length) {
        text = text.slice(0, -suffix.length);
        removed.unshift(suffix);
        mutated = true;
        break;
      }
    }
    if (!mutated) break;
  }

  // 未显式指定协议时按默认的 OpenAI 兼容格式处理（与协议下拉首项一致）。
  const protocol = normalizeProtocol(api) || "openai-completions";
  const openAiCompatible = protocol === "openai-completions" || protocol === "openai-responses";
  let addedV1 = false;
  if (text && openAiCompatible && isBareOrigin(text)) {
    text = `${text.replace(/\/+$/, "")}/v1`;
    addedV1 = true;
  }

  const changed = text !== original;
  let hint: string | undefined;
  if (changed) {
    const parts: string[] = [];
    if (removed.length > 0) parts.push(`已自动移除路径后缀 ${removed.map((suffix) => `「${suffix}」`).join("")}`);
    if (addedV1) parts.push("已为裸域名自动补全 /v1（OpenAI 兼容端点默认前缀）");
    if (parts.length === 0) parts.push("已移除末尾斜杠");
    hint = `${parts.join("，")}；保存与拉取时将自动规整为「${text}」`;
  }
  return { baseUrl: text, changed, ...(hint ? { hint } : {}) };
}

// ═══════════════════════════════════════════════════════════════════════
// W3-6 可视化分组框
// ═══════════════════════════════════════════════════════════════════════

export interface CanvasRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface GroupPadding {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export const GROUP_PADDING: GroupPadding = Object.freeze({ top: 36, right: 24, bottom: 24, left: 24 });

/** 选中节点包围盒外扩 padding（顶部额外留标题栏高度）。 */
export function computeGroupRect(
  boxes: Record<string, CanvasRect>,
  uids: readonly string[],
  padding: GroupPadding = GROUP_PADDING,
): CanvasRect | null {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let found = 0;
  for (const uid of uids) {
    const box = boxes[uid];
    if (!box) continue;
    found += 1;
    minX = Math.min(minX, box.x);
    minY = Math.min(minY, box.y);
    maxX = Math.max(maxX, box.x + box.w);
    maxY = Math.max(maxY, box.y + box.h);
  }
  if (found === 0) return null;
  return {
    x: minX - padding.left,
    y: minY - padding.top,
    w: maxX - minX + padding.left + padding.right,
    h: maxY - minY + padding.top + padding.bottom,
  };
}

function centerInside(rect: CanvasRect, box: CanvasRect): boolean {
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  return cx >= rect.x && cx <= rect.x + rect.w && cy >= rect.y && cy <= rect.y + rect.h;
}

/** 拖动分组标题栏时整体平移的成员：节点中心落在框内。 */
export function nodesInsideGroup<T extends CanvasRect>(rect: CanvasRect, boxes: Record<string, T>): string[] {
  return Object.entries(boxes)
    .filter(([, box]) => centerInside(rect, box))
    .map(([uid]) => uid);
}

// ═══════════════════════════════════════════════════════════════════════
// W3-8 暂停胶囊 / 连接自愈横幅 / 422 模型未配置
// ═══════════════════════════════════════════════════════════════════════

export interface PauseCapsule {
  label: string;
  tone: "idle" | "pausing" | "paused" | string;
  disablePause: boolean;
  highlightResume: boolean;
}

export function pauseCapsuleFor(pausing: PausingState, runStatus?: string): PauseCapsule {
  if (pausing === "pausing") {
    return { label: "PAUSING（等待当前工具完成…）", tone: "pausing", disablePause: true, highlightResume: false };
  }
  if (pausing === "paused") {
    return { label: "PAUSED", tone: "paused", disablePause: true, highlightResume: true };
  }
  return {
    label: (runStatus ?? "idle").toUpperCase(),
    tone: (runStatus ?? "idle").toLowerCase(),
    disablePause: false,
    highlightResume: false,
  };
}

export interface ConnectionBanner {
  tone: "info" | "warn";
  title: string;
  detail: string;
}

export function connectionBannerFor(health: ConnectionHealth): ConnectionBanner | null {
  if (health === "reconnecting") {
    return {
      tone: "info",
      title: "正在重连 Daemon（保留当前画布）…",
      detail: "断线期间画布与未保存草稿不会丢失；恢复后按 afterSeq 无缝续传。",
    };
  }
  if (health === "auth_failed") {
    return {
      tone: "warn",
      title: "Daemon Token 已失效（401），画布未丢失",
      detail: "Daemon 可能已重启并生成新 Token；输入新 Token 即可一键热重连，绝不强踢回 Demo。",
    };
  }
  return null;
}

/** 事件广播名：Run 启动 422 MODEL_NOT_CONFIGURED → App 级引导卡。 */
export const MODEL_NOT_CONFIGURED_EVENT = "calcite:model-not-configured";
/** 事件广播名：任意入口启动 Run 成功后通知 App 订阅 SSE（画布 quickbar / 聚焦工作室）。 */
export const RUN_STARTED_EVENT = "calcite:run-started";
export interface RunStartedDetail { runId: string }

export interface ModelNotConfiguredDetail {
  message: string;
  missingNodes?: Array<{ nodeUid?: string; label?: string; reason?: string }>;
}

/** 兼容 DaemonError（domainCode/httpStatus）与普通 RPC 错误载荷。 */
export function isModelNotConfiguredError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const record = err as Record<string, unknown>;
  const domainCode = typeof record.domainCode === "string" ? record.domainCode : undefined;
  if (domainCode === "MODEL_NOT_CONFIGURED") return true;
  const data = asRecord(record.data);
  if (data.domainCode === "MODEL_NOT_CONFIGURED") return true;
  if (data.code === "MODEL_NOT_CONFIGURED") return true;
  if (record.code === "MODEL_NOT_CONFIGURED") return true;
  const httpStatus = Number(record.httpStatus ?? record.status ?? 0);
  const message = typeof record.message === "string" ? record.message : String(record.message ?? "");
  if (message.includes("MODEL_NOT_CONFIGURED")) return true;
  return httpStatus === 422 && /模型|model/i.test(message) && /未配置|not configured/i.test(message);
}

export function modelNotConfiguredDetail(err: unknown): ModelNotConfiguredDetail {
  const record = err && typeof err === "object" ? (err as Record<string, unknown>) : {};
  const data = asRecord(record.data);
  const missing = Array.isArray(data.missingNodes)
    ? (data.missingNodes as Array<Record<string, unknown>>).map((item) => ({
        ...(typeof item.nodeUid === "string" ? { nodeUid: item.nodeUid } : {}),
        ...(typeof item.label === "string" ? { label: item.label } : {}),
        ...(typeof item.reason === "string" ? { reason: item.reason } : {}),
      }))
    : undefined;
  return {
    message: typeof record.message === "string" ? record.message : "尚未配置可用模型（MODEL_NOT_CONFIGURED）",
    ...(missing ? { missingNodes: missing } : {}),
  };
}

// ═══════════════════════════════════════════════════════════════════════
// Wave 4 · W4-5 节点实时遥测 / 智能 REQUIRED 标签 / 连线交互
// ═══════════════════════════════════════════════════════════════════════

/** 事件广播名：任何视图请求画布定位并选中某节点（瀑布行点击等）。 */
export const FOCUS_NODE_EVENT = "calcite:focus-node";
export interface FocusNodeDetail { nodeUid: string }

/** 瀑布行 → 画布聚焦事件载荷（组件与测试共用同一形状）。 */
export function focusNodeDetail(span: Pick<NodeTimingSpan, "nodeUid">): FocusNodeDetail {
  return { nodeUid: span.nodeUid };
}

/** 宽屏瀑布开关：纯翻转，便于在组件与测试中复用同一状态语义。 */
export function nextWaterfallExpand(expanded: boolean): boolean {
  return !expanded;
}

/** 瀑布行右栏 meta 的完整文本（宽屏浮层与窄栏共用）。 */
export function waterfallRowMeta(span: NodeTimingSpan): { duration: string; status: string; tokens: string; cost: string } {
  const tokens = Math.max(0, (span.tokensIn ?? 0) + (span.tokensOut ?? 0));
  return {
    duration: formatDurationMs(span.durationMs),
    status: String(span.status ?? "done"),
    tokens: `${tokens} tok`,
    cost: `$${(span.costUsd ?? 0).toFixed(3)}`,
  };
}

export interface EdgeLabelContext {
  hoveredEdgeId?: string | null;
  selectedEdgeId?: string | null;
  hoveredNodeUid?: string | null;
  selectedNodeUids?: readonly string[];
}

/**
 * 智能 `REQUIRED` 标签降噪：普通 required 且无自定义 label 的前向边默认隐藏，
 * 仅悬停边 / 选中边 / 悬停或选中其一端点节点时浮显；REJECT / CONDITIONAL / ERROR
 * 与用户自定义标签保持常显。
 */
export function shouldShowEdgeLabel(
  edge: Pick<EdgeDef, "id" | "kind" | "label" | "from" | "to">,
  context: EdgeLabelContext = {},
): boolean {
  if (edge.kind !== "required") return true;
  if (typeof edge.label === "string" && edge.label.trim().length > 0) return true;
  if (context.hoveredEdgeId === edge.id || context.selectedEdgeId === edge.id) return true;
  if (context.hoveredNodeUid === edge.from || context.hoveredNodeUid === edge.to) return true;
  const selected = context.selectedNodeUids ?? [];
  return selected.includes(edge.from) || selected.includes(edge.to);
}

export interface NodeTelemetryInput {
  /** 该节点当前运行状态（RunView.nodes[].status）。 */
  status?: string;
  /** 当前轮次（entry，>1 时显示循环微标）。 */
  entry?: number;
  /** 实时流缓冲里的累计 elapsedMs（优先）。 */
  elapsedMs?: number;
  /** 活跃工具 startedAt（elapsedMs 缺失时的兜底起点）。 */
  startedAt?: number;
  /** 当前时刻（驱动秒表）。 */
  now?: number;
  toolCalls?: ReadonlyArray<Pick<ToolCallTraceItem, "toolName" | "status" | "startedAt">>;
}

export interface NodeTelemetrySummary {
  /** running 或多轮循环时节点卡片才渲染遥测行。 */
  visible: boolean;
  elapsedLabel: string;
  loopLabel: string;
  /** 最新 running 工具名（无则 null）。 */
  activeTool: string | null;
}

/** 运行/多轮节点卡片的紧凑遥测摘要（秒表 + 轮次 #02 + 活跃工具）。 */
export function nodeTelemetrySummary(input: NodeTelemetryInput): NodeTelemetrySummary {
  const running = input.status === "running";
  const entry = Math.max(1, Math.floor(Number(input.entry ?? 1)) || 1);
  const loopLabel = entry > 1 ? `#${String(entry).padStart(2, "0")}` : "";
  let elapsedMs = Number(input.elapsedMs);
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) {
    const startedAt = Number(input.startedAt);
    const now = Number(input.now);
    elapsedMs = Number.isFinite(startedAt) && Number.isFinite(now) && now > startedAt ? now - startedAt : 0;
  }
  let activeTool: string | null = null;
  const calls = input.toolCalls ?? [];
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    const call = calls[index];
    if (call && call.status === "running") {
      activeTool = call.toolName;
      break;
    }
  }
  return {
    visible: running || entry > 1,
    elapsedLabel: running && elapsedMs > 0 ? formatElapsedSeconds(elapsedMs) : "",
    loopLabel,
    activeTool,
  };
}

/** 节点卡片秒表：千米内保留 1 位小数（如 `4.2s`），分钟级 `1m02s`。 */
export function formatElapsedSeconds(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0.0s";
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m${String(seconds).padStart(2, "0")}s`;
}

// ═══════════════════════════════════════════════════════════════════════
// Wave 4 · W4-6 多循环 Round Diff
// ═══════════════════════════════════════════════════════════════════════

export type DiffLineKind = "same" | "add" | "del";
export interface LineDiffRow { kind: DiffLineKind; text: string }

/** 行级 Diff 安全上限：总行数与 LCS 单元格数双重封顶，避免大文件卡死 UI。 */
export const DIFF_MAX_TOTAL_LINES = 4000;
export const DIFF_MAX_LCS_CELLS = 250_000;

function splitDiffLines(text: string): string[] {
  if (!text) return [];
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  // 末尾换行产生的空行不参与对比，避免每轮都多出一条无意义空行。
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * 纯行级 LCS Diff：`same` 保留、`del` 仅旧文本有、`add` 仅新文本有。
 * 超过安全上限时退化为「公共前缀/后缀 + 中间整段替换」，保证不卡顿且结果可解释。
 */
export function computeLineDiff(oldText: string, newText: string): LineDiffRow[] {
  const a = splitDiffLines(oldText ?? "");
  const b = splitDiffLines(newText ?? "");
  if (a.length === 0 && b.length === 0) return [];
  if (
    a.length + b.length > DIFF_MAX_TOTAL_LINES ||
    a.length * b.length > DIFF_MAX_LCS_CELLS
  ) {
    return coarseLineDiff(a, b);
  }

  // LCS 动态规划表（(a+1) x (b+1)）。
  const rows = a.length + 1;
  const cols = b.length + 1;
  const table: Uint32Array = new Uint32Array(rows * cols);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * cols + j] = a[i] === b[j]
        ? table[(i + 1) * cols + (j + 1)]! + 1
        : Math.max(table[(i + 1) * cols + j]!, table[i * cols + (j + 1)]!);
    }
  }

  const out: LineDiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i]! });
      i += 1;
      j += 1;
    } else if (table[(i + 1) * cols + j]! >= table[i * cols + (j + 1)]!) {
      out.push({ kind: "del", text: a[i]! });
      i += 1;
    } else {
      out.push({ kind: "add", text: b[j]! });
      j += 1;
    }
  }
  while (i < a.length) {
    out.push({ kind: "del", text: a[i]! });
    i += 1;
  }
  while (j < b.length) {
    out.push({ kind: "add", text: b[j]! });
    j += 1;
  }
  return out;
}

function coarseLineDiff(a: readonly string[], b: readonly string[]): LineDiffRow[] {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const out: LineDiffRow[] = [];
  for (let i = 0; i < prefix; i += 1) out.push({ kind: "same", text: a[i]! });
  for (let i = prefix; i < a.length - suffix; i += 1) out.push({ kind: "del", text: a[i]! });
  for (let i = prefix; i < b.length - suffix; i += 1) out.push({ kind: "add", text: b[i]! });
  for (let i = a.length - suffix; i < a.length; i += 1) out.push({ kind: "same", text: a[i]! });
  return out;
}

export interface RoundConditionChange {
  criterion: string;
  from?: boolean | "unverifiable";
  to?: boolean | "unverifiable";
  kind: "added" | "removed" | "changed";
}

export interface RoundComparison {
  leftEntry: number;
  rightEntry: number;
  statusFrom: string;
  statusTo: string;
  statusChanged: boolean;
  verdictFrom: string;
  verdictTo: string;
  verdictChanged: boolean;
  durationDeltaMs: number | null;
  costDeltaUsd: number | null;
  conditions: RoundConditionChange[];
  rejectReasons: string[];
}

/** 两轮槽位的结构化对比（状态/verdict/耗时/费用/验收条款/打回理由）。 */
export function buildRoundComparison(left: SlotEntry, right: SlotEntry): RoundComparison {
  const leftConditions = new Map((left.output.conditions ?? []).map((item) => [item.criterion, item.met] as const));
  const rightConditions = new Map((right.output.conditions ?? []).map((item) => [item.criterion, item.met] as const));
  const criteria = [...new Set([...leftConditions.keys(), ...rightConditions.keys()])];
  const conditions: RoundConditionChange[] = [];
  for (const criterion of criteria) {
    const from = leftConditions.get(criterion);
    const to = rightConditions.get(criterion);
    if (from === undefined && to !== undefined) conditions.push({ criterion, to, kind: "added" });
    else if (from !== undefined && to === undefined) conditions.push({ criterion, from, kind: "removed" });
    else if (from !== to) conditions.push({ criterion, from, to, kind: "changed" });
  }
  const reasons = new Set<string>();
  for (const entry of [left, right]) {
    const reason = typeof entry.output.reason === "string" ? entry.output.reason.trim() : "";
    if (reason && (entry.status === "rejected" || entry.output.verdict === "REJECT")) reasons.add(reason);
  }
  const leftDuration = left.cost?.durationMs;
  const rightDuration = right.cost?.durationMs;
  const leftCost = left.cost?.estimatedUsd;
  const rightCost = right.cost?.estimatedUsd;
  return {
    leftEntry: left.entry,
    rightEntry: right.entry,
    statusFrom: left.status,
    statusTo: right.status,
    statusChanged: left.status !== right.status,
    verdictFrom: left.output.verdict ?? "",
    verdictTo: right.output.verdict ?? "",
    verdictChanged: (left.output.verdict ?? "") !== (right.output.verdict ?? ""),
    durationDeltaMs:
      typeof leftDuration === "number" && typeof rightDuration === "number" ? rightDuration - leftDuration : null,
    costDeltaUsd:
      typeof leftCost === "number" && typeof rightCost === "number" ? rightCost - leftCost : null,
    conditions,
    rejectReasons: [...reasons],
  };
}

// ═══════════════════════════════════════════════════════════════════════
// Wave 4 · W4-6 持久化工具留痕（run.tools → ToolCallTraceItem）
// ═══════════════════════════════════════════════════════════════════════

/** `run.tools` 的宽松行形状（ToolTraceLine 子集，展示层不反向依赖后端包）。 */
export interface PersistedToolTrace {
  id?: string;
  nodeUid?: string;
  entry?: number;
  phase?: "start" | "end";
  tool: string;
  status: string;
  durationMs?: number;
  args?: unknown;
  result?: unknown;
  summary?: string;
  startedAt?: number;
  endedAt?: number;
  seq?: number;
}

const TOOL_TEXT_LIMIT = 4000;

function stringifyToolValue(value: unknown, limit = TOOL_TEXT_LIMIT): string {
  if (value === undefined || value === null) return "";
  let text: string;
  if (typeof value === "string") text = value;
  else {
    try {
      text = JSON.stringify(value, null, 2);
    } catch {
      text = String(value);
    }
  }
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/**
 * 持久化 `run.tools` 行 → 实时面板的 `ToolCallTraceItem`。
 * `tools.jsonl` 每工具通常有 start/end 两行：按 id 合并为一条，取 end 的
 * status/duration/result 与 start 的 startedAt/args/summary；可按节点过滤并排序。
 */
export function mapPersistedToolTraces(
  traces: readonly PersistedToolTrace[] | null | undefined,
  nodeUid?: string,
): ToolCallTraceItem[] {
  const groups = new Map<string, PersistedToolTrace[]>();
  (traces ?? []).forEach((trace, index) => {
    if (!trace || typeof trace.tool !== "string") return;
    if (nodeUid && trace.nodeUid && trace.nodeUid !== nodeUid) return;
    const key = trace.id ?? `trace-${index}`;
    const list = groups.get(key);
    if (list) list.push(trace);
    else groups.set(key, [trace]);
  });

  const items: ToolCallTraceItem[] = [];
  for (const [key, list] of groups) {
    const ordered = [...list].sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0));
    const start = ordered.find((trace) => trace.phase === "start") ?? ordered[0]!;
    const end = [...ordered].reverse().find((trace) => trace.phase === "end" || trace.phase === undefined || trace.status !== "running") ?? ordered[ordered.length - 1]!;
    const status: ToolCallTraceItem["status"] = end.status === "running"
      ? "running"
      : end.status === "error"
        ? "error"
        : "finished";
    const startedAt = Number(start.startedAt ?? end.startedAt);
    items.push({
      traceId: start.id ?? end.id ?? key,
      toolName: end.tool || start.tool,
      argsSummary: (end.summary || start.summary || stringifyToolValue(start.args ?? end.args)),
      startedAt: Number.isFinite(startedAt) ? startedAt : 0,
      status,
      ...(typeof end.durationMs === "number" ? { durationMs: end.durationMs } : {}),
      ...(end.endedAt !== undefined ? { finishedAt: end.endedAt } : {}),
      ...(end.result !== undefined ? { resultPreview: stringifyToolValue(end.result) } : {}),
    });
  }
  return items.sort((a, b) => a.startedAt - b.startedAt);
}
