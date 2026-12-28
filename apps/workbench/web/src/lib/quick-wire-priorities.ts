/**
 * UX-P2-3 & UX-P2-6 pure authoring helpers:
 * - Scenario-aware Quick-Add & Wire-Drop priority tables (LangGraph / Copy->Image->Video / Diffusion)
 * - Multi-select alignment, distribution & left-to-right chain-wiring planners
 * - Zero-RPC pre-run readiness evaluator (missing models, media mismatch, unwired required inputs, missing messages slot)
 */
import type {
  EdgeDef,
  LayoutEntry,
  ModelCatalogItem,
  ModelDefaultsConfig,
  NodeConfig,
  Prefab,
  Topology,
} from "../types.ts";
import type { LocaleId } from "./i18n.ts";
import { pickLocale } from "./i18n.ts";
import { resolveNodeClass } from "./node-kind-registry.ts";
import { classifyModelMediaCapability } from "../units/inspector/inspector-helpers.tsx";
import { edgeKindForOutputPort, handlesForNode, categoryForNode } from "./flow-graph.ts";
import { isChamberBusUid } from "./port-wiring.ts";

export type CanvasCommandId =
  | "auto_layout"
  | "fit_view"
  | "toggle_browser"
  | "save_snapshot"
  | "toggle_theme"
  | "run_graph"
  | "open_assistant"
  | "open_missions"
  | "open_blackboard"
  | "open_model_settings"
  | "macro_langgraph_react"
  | "macro_copy_image_video"
  | "macro_supervised_diffusion";

export interface CanvasCommandItem {
  id: CanvasCommandId;
  labelZh: string;
  labelEn: string;
  hintZh?: string;
  hintEn?: string;
  shortcut?: string;
  keywords?: readonly string[];
}

export const UX2_POPULAR_PREFAB_ORDER: readonly string[] = Object.freeze([
  "builtin:source-task",
  "builtin:agent-llm-step",
  "builtin:agent-codex",
  "builtin:agent-claude",
  "builtin:agent-pi",
  "builtin:tool-node",
  "builtin:mcp-tool-node",
  "builtin:state-reducer",
  "builtin:agent",
  "builtin:engineer",
  "builtin:media-image",
  "builtin:media-video-compose",
  "builtin:media-video",
  "builtin:media-audio",
  "builtin:commander",
  "builtin:inspector",
  "builtin:sink-artifact",
  "builtin:sink-preview",
  "builtin:script-js",
  "builtin:source-web",
  "builtin:script-py",
  "builtin:judge-compare",
  "builtin:chamber",
  "builtin:planner",
  "builtin:reader",
  "builtin:gate-approve",
  "builtin:browser-operator",
  "builtin:desktop-operator",
]);

export type MultiAlignMode = "left" | "top" | "center-y" | "distribute-h" | "distribute-v";

export function computeAlignDistributePositions(
  uids: readonly string[],
  layoutNodes: Readonly<Record<string, LayoutEntry>>,
  mode: MultiAlignMode,
  fallbackWidth = 268,
  fallbackHeight = 152,
): Record<string, { x: number; y: number; w?: number; h?: number }> {
  const entries = uids
    .map((uid) => {
      const e = layoutNodes[uid];
      if (!e) return null;
      return { uid, x: e.x, y: e.y, w: e.w ?? fallbackWidth, h: e.h ?? fallbackHeight };
    })
    .filter((item): item is { uid: string; x: number; y: number; w: number; h: number } => item !== null);
  if (entries.length < 2) return {};

  const out: Record<string, { x: number; y: number; w?: number; h?: number }> = {};
  if (mode === "left") {
    const minX = Math.min(...entries.map((e) => e.x));
    for (const e of entries) out[e.uid] = { x: Math.round(minX), y: Math.round(e.y), w: e.w, h: e.h };
  } else if (mode === "top") {
    const minY = Math.min(...entries.map((e) => e.y));
    for (const e of entries) out[e.uid] = { x: Math.round(e.x), y: Math.round(minY), w: e.w, h: e.h };
  } else if (mode === "center-y") {
    const avgCenterY = entries.reduce((sum, e) => sum + e.y + e.h / 2, 0) / entries.length;
    for (const e of entries) out[e.uid] = { x: Math.round(e.x), y: Math.round(avgCenterY - e.h / 2), w: e.w, h: e.h };
  } else if (mode === "distribute-h") {
    const sorted = [...entries].sort((a, b) => a.x - b.x || a.y - b.y);
    let cursorX = sorted[0]!.x;
    for (const e of sorted) {
      out[e.uid] = { x: Math.round(cursorX), y: Math.round(e.y), w: e.w, h: e.h };
      cursorX += e.w + 56;
    }
  } else {
    const sorted = [...entries].sort((a, b) => a.y - b.y || a.x - b.x);
    let cursorY = sorted[0]!.y;
    for (const e of sorted) {
      out[e.uid] = { x: Math.round(e.x), y: Math.round(cursorY), w: e.w, h: e.h };
      cursorY += e.h + 40;
    }
  }
  return out;
}

export function buildChainWireOps(
  uids: readonly string[],
  topology: Topology,
  layoutNodes: Readonly<Record<string, LayoutEntry>>,
  prefabsById: Readonly<Record<string, Prefab>>,
  idFactory: () => string,
): Array<Record<string, unknown>> {
  const activeUids = uids.filter((uid) => topology.nodes[uid]?.lifecycle === "active" && !isChamberBusUid(uid));
  if (activeUids.length < 2) return [];
  const sorted = [...activeUids].sort((a, b) => {
    const la = layoutNodes[a];
    const lb = layoutNodes[b];
    const dx = (la?.x ?? 0) - (lb?.x ?? 0);
    if (Math.abs(dx) > 20) return dx;
    return (la?.y ?? 0) - (lb?.y ?? 0);
  });

  const existingPairs = new Set(
    Object.values(topology.edges)
      .filter((e) => e.enabled)
      .map((e) => `${e.from}->${e.to}`),
  );
  const ops: Array<Record<string, unknown>> = [];
  for (let i = 0; i < sorted.length - 1; i += 1) {
    const fromUid = sorted[i]!;
    const toUid = sorted[i + 1]!;
    if (existingPairs.has(`${fromUid}->${toUid}`)) continue;
    const fromNode = topology.nodes[fromUid]!;
    const toNode = topology.nodes[toUid]!;
    const fromPrefab = fromNode.prefabId ? prefabsById[fromNode.prefabId] : undefined;
    const toPrefab = toNode.prefabId ? prefabsById[toNode.prefabId] : undefined;
    const fromCfg: Partial<NodeConfig> = { ...(fromPrefab?.defaults ?? {}), ...fromNode.overrides };
    const toCfg: Partial<NodeConfig> = { ...(toPrefab?.defaults ?? {}), ...toNode.overrides };
    const fromHandles = handlesForNode(fromNode, categoryForNode(fromNode, fromPrefab), fromCfg.ports);
    const toHandles = handlesForNode(toNode, categoryForNode(toNode, toPrefab), toCfg.ports);
    const outSpec = fromHandles.sources[0];
    const inSpec = toHandles.targets[0];
    if (!outSpec || !inSpec) continue;
    const kind = edgeKindForOutputPort({ id: outSpec.id, role: outSpec.role });
    const conditionRoute = kind === "conditional" ? (outSpec.routeKey || outSpec.id) : undefined;
    const edge: EdgeDef = {
      id: idFactory(),
      from: fromUid,
      to: toUid,
      ...(outSpec.id && !["required", "pass", "reject", "error"].includes(outSpec.id) ? { fromPort: outSpec.id } : {}),
      ...(inSpec.id && inSpec.id !== "in" ? { toPort: inSpec.id } : {}),
      kind,
      ...(conditionRoute ? { conditionRoute } : {}),
      enabled: true,
    };
    ops.push({ op: "add_edge", edge });
    existingPairs.add(`${fromUid}->${toUid}`);
  }
  return ops;
}

export interface ReadinessIssue {
  id: string;
  severity: "error" | "warn";
  title: string;
  detail: string;
  actionKind: "open_settings_models" | "focus_node" | "open_blackboard";
  actionLabel: string;
  targetNodeUid?: string;
  suggestedSlotKey?: string;
}

export function evaluateGraphReadiness(params: {
  topology: Topology;
  prefabsById: Readonly<Record<string, Prefab>>;
  models: readonly ModelCatalogItem[];
  modelDefaults?: ModelDefaultsConfig;
  locale: LocaleId;
}): ReadinessIssue[] {
  const { topology, prefabsById, models, modelDefaults, locale } = params;
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const issues: ReadinessIssue[] = [];
  const activeNodes = Object.values(topology.nodes).filter(
    (n) => n.lifecycle === "active" && n.execMode !== "bypass" && n.execMode !== "mute" && !isChamberBusUid(n.uid),
  );
  if (activeNodes.length === 0) return issues;

  const loadedModels = models.filter((m) => m.configured && m.loaded !== false);
  const enabledEdges = Object.values(topology.edges).filter((e) => e.enabled);
  const blackboardKeys = new Set(Object.keys(topology.blackboard ?? {}));
  let needsAnyLlm = false;
  let missingModelChecked = false;

  for (const node of activeNodes) {
    const prefab = node.prefabId ? prefabsById[node.prefabId] : undefined;
    const cfg: Partial<NodeConfig> = { ...(prefab?.defaults ?? {}), ...node.overrides };
    const nodeClass = resolveNodeClass(node.primitive, cfg);
    const label = String(cfg.label ?? prefab?.name ?? node.uid);

    // 1. Check declared messagesKey state slot
    const msgKey = (cfg.stateBinding?.messagesKey ?? cfg.toolNode?.messagesKey ?? "").trim();
    if (msgKey && !blackboardKeys.has(msgKey)) {
      issues.push({
        id: `bb-missing:${msgKey}:${node.uid}`,
        severity: "warn",
        title: L(`缺少状态槽「${msgKey}」`, `Missing state slot "${msgKey}"`),
        detail: L(
          `节点「${label}」绑定了 ${msgKey} 状态槽，但画布黑板尚未声明。`,
          `Node "${label}" binds "${msgKey}" state slot, but it is not declared on the graph blackboard.`,
        ),
        actionKind: "open_blackboard",
        actionLabel: L("声明状态槽", "Declare Slot"),
        targetNodeUid: node.uid,
        suggestedSlotKey: msgKey,
      });
      blackboardKeys.add(msgKey);
    }

    // 2. Check AI / media model availability
    const isMediaImage = nodeClass === "media_image";
    const isMediaVideo = nodeClass === "media_video" && node.prefabId !== "builtin:media-video-compose" && !cfg.mediaGen?.kind?.includes("audio");
    const isAi =
      (node.primitive === "worker" || node.primitive === "judge") &&
      !isMediaImage &&
      !isMediaVideo &&
      cfg.verifier?.mode !== "compare_picker" &&
      cfg.authority?.role !== "assistant" &&
      !cfg.assistantProxy;
    if (isAi) needsAnyLlm = true;

    if (isMediaImage || isMediaVideo) {
      const requiredCap = isMediaVideo ? "video" : "image";
      const explicitModel = String(cfg.model ?? "").trim();
      const explicitProvider = String(cfg.provider ?? "").trim();
      const effectiveModel = explicitModel || modelDefaults?.defaultModelId || "";
      const effectiveProvider = explicitModel ? explicitProvider : (modelDefaults?.defaultProviderId || "");
      const hasAnyCap = loadedModels.some(
        (m) => classifyModelMediaCapability(m.id, m.providerId, m.input) === requiredCap,
      );
      const effectiveCap = effectiveModel
        ? classifyModelMediaCapability(effectiveModel, effectiveProvider)
        : null;
      if (!hasAnyCap || (effectiveCap !== null && effectiveCap !== requiredCap)) {
        issues.push({
          id: `media-model:${node.uid}`,
          severity: "warn",
          title: L(
            `「${label}」缺少${isMediaVideo ? "生视频" : "生图"}模型`,
            `"${label}" needs a ${isMediaVideo ? "video" : "image"} model`,
          ),
          detail: L(
            isMediaVideo
              ? "当前模型不支持视频生成；可配置生视频模型或改用「本地合成视频 (ffmpeg)」节点。"
              : "当前模型不支持生图；请前往设置载入生图模型，或为该节点指定生图端点。",
            isMediaVideo
              ? "Active model cannot generate video; configure a video model or use Video Composer (ffmpeg)."
              : "Active model cannot generate images; load an image model in Settings or assign one on this node.",
          ),
          actionKind: "open_settings_models",
          actionLabel: L("去配置模型", "Configure"),
          targetNodeUid: node.uid,
        });
      }
    }

    // 3. Check unwired required inputs on non-source nodes with >1 nodes on canvas
    if (activeNodes.length > 1 && node.primitive !== "source" && nodeClass !== "trigger" && nodeClass !== "resource") {
      const incoming = enabledEdges.filter((e) => e.to === node.uid);
      if (incoming.length === 0 && cfg.authority?.role !== "commander" && cfg.authority?.role !== "assistant") {
        issues.push({
          id: `unwired:${node.uid}`,
          severity: "warn",
          title: L(`「${label}」尚无上游连线`, `"${label}" has no incoming wire`),
          detail: L("未接入上游数据时该节点将以空输入或默认配置启动。", "With no incoming wire, this node will run with empty or default input."),
          actionKind: "focus_node",
          actionLabel: L("定位节点", "Locate"),
          targetNodeUid: node.uid,
        });
      }
    }
  }

  if (needsAnyLlm && loadedModels.length === 0 && !missingModelChecked) {
    missingModelChecked = true;
    issues.unshift({
      id: "llm-missing-global",
      severity: "error",
      title: L("尚未载入可用对话模型（推荐 DeepSeek）", "No LLM loaded yet (DeepSeek recommended)"),
      detail: L(
        "检测到 AI 节点，但工作区未载入可用模型。请前往设置启用内置 DeepSeek（deepseek-v4-pro / deepseek-flash）。",
        "AI nodes detected with no loaded model. Enable built-in DeepSeek (deepseek-v4-pro / deepseek-flash) in Settings.",
      ),
      actionKind: "open_settings_models",
      actionLabel: L("前往模型设置", "Model Settings"),
    });
  }

  return issues.slice(0, 8);
}
