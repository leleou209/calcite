/**
 * Track P1-A · 画布高频命令面板（Ctrl+K / Cmd+K & 双击空白画布快速建节点）。
 *
 * - 支持中英文（含 canonical.nameEn / prefab.id / tags / nodeClass / 画布内节点 / 快捷命令）模糊检索；
 * - 完整键盘操作（↑↓ 移动、Enter 确认含中文 IME 防误触、Esc 关闭）；
 * - 100% 语义 CSS 变量，零硬编码白底，完美兼容浅/暗主题与 studio/sharp/glass 风格。
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { NodeClassId, Prefab } from "../types.ts";
import { localizeNodeClass, localizePrefab, pickLocale, useLocale, type LocaleId } from "../lib/i18n.ts";
import { getNodeKindSpec, resolveNodeClass } from "../lib/node-kind-registry.ts";
import type { CanvasCommandId, CanvasCommandItem } from "../lib/quick-wire-priorities.ts";
import { ElementIcon, IconAutoLayout, IconClose, IconFit, IconGlobe, IconMonitor, IconPlay, IconSpark, NodeClassIcon, UiIcon } from "./icons.tsx";

export type { CanvasCommandId, CanvasCommandItem };

export interface CommandPaletteNodeSummary {
  uid: string;
  label: string;
  nodeClass: NodeClassId;
  execMode?: string;
}

export interface CommandPaletteFilteredResult {
  prefabs: Prefab[];
  nodes: CommandPaletteNodeSummary[];
  commands: CanvasCommandItem[];
}

export interface CanvasCommandPaletteProps {
  open: boolean;
  prefabs: Prefab[];
  nodes: Array<{ uid: string; label: string; nodeClass: NodeClassId; execMode?: string }>;
  spawnFlowPos?: { x: number; y: number } | null;
  onClose: () => void;
  onSpawnPrefab: (prefabId: string, pos?: { x: number; y: number } | null) => void;
  onFocusNode: (uid: string) => void;
  onExecuteCommand: (cmdId: CanvasCommandId) => void;
}

// ── Pure Command Palette Filter Helper ──

export const POPULAR_PREFAB_ORDER: readonly string[] = [
  "builtin:source-task",
  "builtin:agent-llm-step",
  "builtin:tool-node",
  "builtin:state-reducer",
  "builtin:agent",
  "builtin:engineer",
  "builtin:script-js",
  "builtin:media-image",
  "builtin:media-video-compose",
  "builtin:media-video",
  "builtin:media-audio",
  "builtin:commander",
  "builtin:inspector",
  "builtin:sink-artifact",
  "builtin:sink-preview",
  "builtin:source-web",
  "builtin:script-py",
  "builtin:judge-compare",
  "builtin:chamber",
  "builtin:planner",
  "builtin:reader",
  "builtin:gate-approve",
  "builtin:browser-operator",
  "builtin:desktop-operator",
];

const ADVANCED_PRIMITIVE_PREFAB_IDS: ReadonlySet<string> = new Set([
  "builtin:bundle-pack",
  "builtin:bundle-unpack",
  "builtin:bundle-switch",
]);

/**
 * 日常高频预制件排序权重（数值越小越靠前）：
 * - 高频核心节点（任务输入/代码工程师/JS脚本/绘图/交付产物等）置顶；
 * - 高级封包/布线原语（bundle-pack/unpack/switch、wiring-*）在空查询默认沉底，输入关键词仍 100% 可检索。
 */
export function getPrefabQuickPriority(prefabId: string): number {
  const idx = POPULAR_PREFAB_ORDER.indexOf(prefabId);
  if (idx >= 0) return idx;
  if (ADVANCED_PRIMITIVE_PREFAB_IDS.has(prefabId) || prefabId.startsWith("builtin:wiring-")) {
    return 1000;
  }
  return 100;
}

const NODE_CLASS_SEARCH_ALIASES: Readonly<Record<string, readonly string[]>> = {
  resource: ["resource", "source", "input", "素材", "资源", "输入"],
  delivery: ["delivery", "sink", "output", "preview", "交付", "预览", "产物"],
  agent: ["agent", "worker", "ai", "角色", "助手", "工程师", "规划"],
  verifier: ["verifier", "judge", "inspector", "compare", "验收", "对比", "质检", "评审"],
  media_image: ["media_image", "image", "draw", "绘图", "图片", "生图"],
  media_video: ["media_video", "video", "视频", "生视频"],
  bundle_ops: ["bundle_ops", "bundle", "pack", "unpack", "switch", "打包", "分流", "封包"],
  knowledge: ["knowledge", "rag", "memory", "知识", "记忆", "目录"],
  script: ["script", "code", "js", "python", "工具", "脚本"],
  gate: ["gate", "human", "approve", "hitl", "闸门", "人工", "审批"],
  chamber: ["chamber", "subflow", "chip", "subgraph", "组合", "子流程", "室"],
  subgraph: ["subgraph", "pipeline ref", "引用产线", "产线", "引用", "子图", "子流程"],
  wiring: ["wiring", "reroute", "relay", "hub", "布线", "线头", "传线", "集线"],
};

export const DEFAULT_CANVAS_COMMANDS: readonly CanvasCommandItem[] = [
  { id: "auto_layout", labelZh: "一键自动排版", labelEn: "Auto Layout Canvas", hintZh: "按产线结构自动整理全部节点位置", hintEn: "Arrange all nodes into layered columns", keywords: ["layout", "arrange", "tidy", "排版", "整理", "对齐"] },
  { id: "fit_view", labelZh: "适配画布视图", labelEn: "Fit Canvas View", hintZh: "将全部节点居中缩放至可见范围", hintEn: "Center and zoom to fit all nodes", shortcut: "F", keywords: ["fit", "zoom", "center", "view", "适配", "居中", "缩放"] },
  { id: "run_graph", labelZh: "快速运行当前产线", labelEn: "Quick Run Pipeline", hintZh: "输入任务目标并立即执行", hintEn: "Enter a goal and start execution", keywords: ["run", "execute", "start", "play", "运行", "执行", "启动", "产线"] },
  { id: "save_snapshot", labelZh: "保存产线版本", labelEn: "Save Pipeline Version", hintZh: "将当前草稿保存为历史版本", hintEn: "Save current draft as a version", shortcut: "Ctrl+S", keywords: ["save", "snapshot", "commit", "version", "保存", "存档", "版本", "产线"] },
  { id: "toggle_browser", labelZh: "打开 / 切换浏览器", labelEn: "Toggle Live Browser", hintZh: "打开侧边实时浏览器供 AI 操控或人工接管", hintEn: "Toggle embedded live browser dock", keywords: ["browser", "web", "webview", "chrome", "浏览器", "网页"] },
  { id: "toggle_theme", labelZh: "切换明暗主题", labelEn: "Toggle Light / Dark Theme", hintZh: "在浅色工作台与夜间暗色主题之间即时切换", hintEn: "Switch between light and dark color schemes", keywords: ["theme", "dark", "light", "mode", "night", "主题", "暗色", "夜间", "浅色"] },
  { id: "open_blackboard", labelZh: "管理状态黑板 (State Slots)", labelEn: "Manage Blackboard State Slots", hintZh: "声明 messages (append_by_id) 与自定义跨节点共享状态槽", hintEn: "Declare messages (append_by_id) and typed graph state slots", keywords: ["blackboard", "state", "messages", "reducer", "langgraph", "黑板", "状态槽"] },
  { id: "open_assistant", labelZh: "打开 AI 助手", labelEn: "Open AI Assistant", hintZh: "打开右侧 AI 助手抽屉生成、诊断或修改产线", hintEn: "Open AI Assistant drawer to build or diagnose pipelines", shortcut: "Ctrl+I", keywords: ["ai", "assistant", "copilot", "助手", "对话"] },
  { id: "open_missions", labelZh: "打开任务作战室 (监督扩散)", labelEn: "Open Mission Room (Diffusion)", hintZh: "启动与观测多 Agent 监督扩散与自动负载均衡编队", hintEn: "Launch and monitor supervised diffusion & load-balanced squads", keywords: ["mission", "governance", "diffusion", "swarm", "作战室", "监督", "扩散"] },
  { id: "open_model_settings", labelZh: "配置模型与 DeepSeek 路由", labelEn: "Model & DeepSeek Settings", hintZh: "载入或切换内置 DeepSeek / 绘图 / 视频生成模型", hintEn: "Configure built-in DeepSeek, image, and video models", keywords: ["model", "deepseek", "settings", "provider", "模型", "设置"] },
  { id: "macro_langgraph_react", labelZh: "插入宏：LangGraph ReAct 单步回环", labelEn: "Insert Macro: LangGraph ReAct Loop", hintZh: "一键插入单步大脑 ↔ 工具执行节点 + messages 状态槽", hintEn: "Insert LLM Step <-> ToolNode return loop + messages state slot", keywords: ["macro", "pattern", "langgraph", "react", "toolnode", "宏", "模板", "单步", "回环"] },
  { id: "macro_copy_image_video", labelZh: "插入宏：文案 → 生图 → 视频流水线", labelEn: "Insert Macro: Copy → Image → Video", hintZh: "一键插入分镜文案 + 关键帧生图 + 视频生成/合成链路", hintEn: "Insert storyboard copywriter -> image gen -> video gen/compose chain", keywords: ["macro", "pattern", "video", "image", "copywriting", "宏", "模板", "视频", "文案", "生图"] },
  { id: "macro_supervised_diffusion", labelZh: "插入宏：监督扩散并发编队", labelEn: "Insert Macro: Supervised Diffusion Squad", hintZh: "一键插入指挥官 + 独立副本并发工兵 + 质检官编队", hintEn: "Insert Commander + parallel isolated workers + verifier squad", keywords: ["macro", "pattern", "diffusion", "commander", "swarm", "宏", "模板", "扩散", "指挥官"] },
];

function inferPrefabNodeClassPure(prefab: Prefab): NodeClassId {
  const cfg = prefab.defaults;
  if (cfg?.nodeClass) return cfg.nodeClass;
  if (cfg?.wiring) return "wiring";
  if (cfg?.mediaGen) return cfg.mediaGen.kind === "video" ? "media_video" : "media_image";
  if (cfg?.bundleOps) return "bundle_ops";
  if (cfg?.knowledge) return "knowledge";
  switch (prefab.primitive) {
    case "source":
      return "resource";
    case "sink":
      return "delivery";
    case "judge":
      return "verifier";
    case "script":
      return "script";
    case "gate":
      return "gate";
    case "subgraph":
      return cfg?.subgraph?.mode === "chamber" ? "chamber" : "subgraph";
    case "worker":
    default:
      return "agent";
  }
}

function isOrderedSubsequence(needle: string, haystack: string): boolean {
  if (!needle || needle.length > haystack.length) return false;
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack[hi] === needle[ni]) ni += 1;
  }
  return ni === needle.length;
}

function scoreFieldToken(field: string, token: string, exactWeight: number, subWeight: number, fuzzyWeight = 0): number {
  if (!field) return 0;
  if (field === token) return exactWeight + 15;
  if (field.startsWith(token)) return exactWeight;
  if (field.includes(token)) return subWeight;
  if (fuzzyWeight > 0 && token.length >= 2 && isOrderedSubsequence(token, field)) return fuzzyWeight;
  return 0;
}

export function filterCommandPaletteItems(
  query: string,
  prefabs: readonly Prefab[],
  nodes: readonly CommandPaletteNodeSummary[],
  commands: readonly CanvasCommandItem[],
  locale: LocaleId = "zh-CN",
): CommandPaletteFilteredResult {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  const activePrefabs = prefabs.filter((p) => !p.archived);
  if (tokens.length === 0) {
    const orderedPrefabs = activePrefabs
      .map((item, index) => ({ item, priority: getPrefabQuickPriority(item.id), index }))
      .sort((a, b) => a.priority - b.priority || a.index - b.index)
      .map((entry) => entry.item);
    return {
      prefabs: orderedPrefabs,
      nodes: [...nodes],
      commands: [...commands],
    };
  }

  const scoredPrefabs: Array<{ item: Prefab; score: number; index: number }> = [];
  for (let index = 0; index < activePrefabs.length; index += 1) {
    const prefab = activePrefabs[index]!;
    const nameZh = (prefab.name ?? "").toLowerCase();
    const nameEn = (prefab.canonical?.nameEn ?? "").toLowerCase();
    const descZh = (prefab.description ?? "").toLowerCase();
    const descEn = (prefab.canonical?.descriptionEn ?? "").toLowerCase();
    const idL = (prefab.id ?? "").toLowerCase();
    const tagsL = (prefab.annotation?.tags ?? []).join(" ").toLowerCase();
    const nodeClass = inferPrefabNodeClassPure(prefab);
    const classAliases = (NODE_CLASS_SEARCH_ALIASES[nodeClass] ?? [nodeClass]).join(" ").toLowerCase();
    const primaryName = locale === "en-US" ? (nameEn || nameZh) : nameZh;
    const secondaryName = locale === "en-US" ? nameZh : nameEn;

    let total = 0;
    let matchedAll = true;
    for (const tok of tokens) {
      const s = Math.max(
        scoreFieldToken(primaryName, tok, 120, 92, 26),
        scoreFieldToken(secondaryName, tok, 108, 84, 22),
        scoreFieldToken(idL, tok, 82, 68, 16),
        scoreFieldToken(tagsL, tok, 74, 62, 0),
        scoreFieldToken(classAliases, tok, 64, 52, 0),
        scoreFieldToken(descZh, tok, 42, 34, 0),
        scoreFieldToken(descEn, tok, 42, 34, 0),
        scoreFieldToken((prefab.category ?? "").toLowerCase(), tok, 40, 30, 0),
      );
      if (s === 0) {
        matchedAll = false;
        break;
      }
      total += s;
    }
    if (matchedAll) {
      scoredPrefabs.push({ item: prefab, score: total, index });
    }
  }
  scoredPrefabs.sort(
    (a, b) =>
      b.score - a.score ||
      getPrefabQuickPriority(a.item.id) - getPrefabQuickPriority(b.item.id) ||
      a.index - b.index,
  );

  const scoredNodes: Array<{ item: CommandPaletteNodeSummary; score: number; index: number }> = [];
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index]!;
    const labelL = (node.label ?? "").toLowerCase();
    const uidL = (node.uid ?? "").toLowerCase();
    const classAliases = (NODE_CLASS_SEARCH_ALIASES[node.nodeClass] ?? [node.nodeClass]).join(" ").toLowerCase();
    const execL =
      node.execMode === "bypass"
        ? "bypass 旁路 跳过"
        : node.execMode === "mute"
          ? "mute 静音 禁用"
          : (node.execMode ?? "").toLowerCase();

    let total = 0;
    let matchedAll = true;
    for (const tok of tokens) {
      const s = Math.max(
        scoreFieldToken(labelL, tok, 120, 92, 24),
        scoreFieldToken(uidL, tok, 84, 68, 14),
        scoreFieldToken(classAliases, tok, 60, 48, 0),
        scoreFieldToken(execL, tok, 55, 45, 0),
      );
      if (s === 0) {
        matchedAll = false;
        break;
      }
      total += s;
    }
    if (matchedAll) {
      scoredNodes.push({ item: node, score: total, index });
    }
  }
  scoredNodes.sort((a, b) => b.score - a.score || a.index - b.index);

  const scoredCommands: Array<{ item: CanvasCommandItem; score: number; index: number }> = [];
  for (let index = 0; index < commands.length; index += 1) {
    const cmd = commands[index]!;
    const zhL = cmd.labelZh.toLowerCase();
    const enL = cmd.labelEn.toLowerCase();
    const hintZhL = (cmd.hintZh ?? "").toLowerCase();
    const hintEnL = (cmd.hintEn ?? "").toLowerCase();
    const idL = cmd.id.toLowerCase();
    const kwL = (cmd.keywords ?? []).join(" ").toLowerCase();
    const primaryLabel = locale === "en-US" ? enL : zhL;
    const secondaryLabel = locale === "en-US" ? zhL : enL;

    let total = 0;
    let matchedAll = true;
    for (const tok of tokens) {
      const s = Math.max(
        scoreFieldToken(primaryLabel, tok, 120, 92, 24),
        scoreFieldToken(secondaryLabel, tok, 108, 84, 20),
        scoreFieldToken(kwL, tok, 82, 68, 0),
        scoreFieldToken(idL, tok, 78, 62, 0),
        scoreFieldToken(hintZhL, tok, 40, 32, 0),
        scoreFieldToken(hintEnL, tok, 40, 32, 0),
      );
      if (s === 0) {
        matchedAll = false;
        break;
      }
      total += s;
    }
    if (matchedAll) {
      scoredCommands.push({ item: cmd, score: total, index });
    }
  }
  scoredCommands.sort((a, b) => b.score - a.score || a.index - b.index);

  return {
    prefabs: scoredPrefabs.map((x) => x.item),
    nodes: scoredNodes.map((x) => x.item),
    commands: scoredCommands.map((x) => x.item),
  };
}

// ── End Pure Command Palette Filter Helper ──

type FlatPaletteEntry =
  | { kind: "prefab"; key: string; prefab: Prefab }
  | { kind: "node"; key: string; node: CommandPaletteNodeSummary }
  | { kind: "command"; key: string; command: CanvasCommandItem };

const EMPTY_QUERY_PREFAB_LIMIT = 10;
const EMPTY_QUERY_NODE_LIMIT = 6;

function renderCommandIcon(cmdId: CanvasCommandId) {
  switch (cmdId) {
    case "auto_layout":
      return <IconAutoLayout size={13} />;
    case "fit_view":
      return <IconFit size={13} />;
    case "toggle_browser":
      return <IconGlobe size={13} />;
    case "run_graph":
      return <IconPlay size={13} />;
    case "toggle_theme":
      return <IconSpark size={13} />;
    case "open_blackboard":
      return <UiIcon name="database" size={13} />;
    case "open_assistant":
      return <UiIcon name="sparkles" size={13} />;
    case "open_missions":
    case "macro_supervised_diffusion":
      return <UiIcon name="users" size={13} />;
    case "open_model_settings":
      return <UiIcon name="settings" size={13} />;
    case "macro_langgraph_react":
      return <UiIcon name="brain" size={13} />;
    case "macro_copy_image_video":
      return <UiIcon name="film" size={13} />;
    case "save_snapshot":
    default:
      return <IconMonitor size={13} />;
  }
}

export function CanvasCommandPalette(props: CanvasCommandPaletteProps) {
  const { open, prefabs, nodes, spawnFlowPos, onClose, onSpawnPrefab, onFocusNode, onExecuteCommand } = props;
  const [locale] = useLocale();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const composingRef = useRef(false);
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null);
  const pointerMovedSinceOpenRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
    composingRef.current = false;
    lastPointerPosRef.current = null;
    pointerMovedSinceOpenRef.current = false;
    const raf = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open]);

  const handleItemMouseMove = (flatIdx: number, clientX: number, clientY: number): void => {
    const prev = lastPointerPosRef.current;
    if (!prev) {
      lastPointerPosRef.current = { x: clientX, y: clientY };
      return;
    }
    if (Math.abs(clientX - prev.x) < 2 && Math.abs(clientY - prev.y) < 2) {
      return;
    }
    pointerMovedSinceOpenRef.current = true;
    lastPointerPosRef.current = { x: clientX, y: clientY };
    setActiveIndex((cur) => (cur === flatIdx ? cur : flatIdx));
  };

  const filtered = useMemo(
    () => filterCommandPaletteItems(query, prefabs, nodes, DEFAULT_CANVAS_COMMANDS, locale),
    [query, prefabs, nodes, locale],
  );

  const trimmed = query.trim();
  const visiblePrefabs = trimmed ? filtered.prefabs : filtered.prefabs.slice(0, EMPTY_QUERY_PREFAB_LIMIT);
  const visibleNodes = trimmed ? filtered.nodes : filtered.nodes.slice(0, EMPTY_QUERY_NODE_LIMIT);
  const visibleCommands = filtered.commands;

  const flatEntries = useMemo<FlatPaletteEntry[]>(() => {
    const out: FlatPaletteEntry[] = [];
    for (const prefab of visiblePrefabs) {
      out.push({ kind: "prefab", key: `p:${prefab.id}`, prefab });
    }
    for (const node of visibleNodes) {
      out.push({ kind: "node", key: `n:${node.uid}`, node });
    }
    for (const command of visibleCommands) {
      out.push({ kind: "command", key: `c:${command.id}`, command });
    }
    return out;
  }, [visiblePrefabs, visibleNodes, visibleCommands]);

  useEffect(() => {
    setActiveIndex((prev) => {
      if (flatEntries.length === 0) return 0;
      return Math.max(0, Math.min(prev, flatEntries.length - 1));
    });
  }, [flatEntries.length]);

  useEffect(() => {
    if (!open) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, open]);

  if (!open) return null;

  // 全局唯一扁平选中索引：保证任何时刻整个面板中至多且恰好有一项拥有 .is-active 蓝底高亮
  const safeActiveIndex =
    flatEntries.length > 0 ? Math.max(0, Math.min(activeIndex, flatEntries.length - 1)) : -1;

  const executeEntry = (entry: FlatPaletteEntry | undefined): void => {
    if (!entry) return;
    if (entry.kind === "prefab") {
      onSpawnPrefab(entry.prefab.id, spawnFlowPos ?? null);
    } else if (entry.kind === "node") {
      onFocusNode(entry.node.uid);
    } else {
      onExecuteCommand(entry.command.id);
    }
    onClose();
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      if (flatEntries.length > 0) {
        setActiveIndex((prev) => (prev + 1) % flatEntries.length);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      if (flatEntries.length > 0) {
        setActiveIndex((prev) => (prev - 1 + flatEntries.length) % flatEntries.length);
      }
      return;
    }
    if (event.key === "Enter") {
      if (event.nativeEvent.isComposing || composingRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      executeEntry(safeActiveIndex >= 0 ? flatEntries[safeActiveIndex] : undefined);
    }
  };

  const prefabIndexOffset = 0;
  const nodeIndexOffset = visiblePrefabs.length;
  const commandIndexOffset = visiblePrefabs.length + visibleNodes.length;

  return (
    <div
      className="cmd-palette-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className="cmd-palette-dialog nodrag nopan"
        role="dialog"
        aria-modal="true"
        aria-label={pickLocale(locale, "画布命令面板", "Canvas Command Palette")}
        data-testid="canvas-command-palette"
        onKeyDown={handleKeyDown}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="cmd-palette-search-row">
          <svg
            className="cmd-palette-search-icon"
            width={15}
            height={15}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <input
            ref={inputRef}
            type="text"
            className="input cmd-palette-input"
            data-testid="canvas-command-palette-input"
            value={query}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            placeholder={
              spawnFlowPos
                ? pickLocale(locale, "搜索节点并在点击位置创建…", "Search a node to create here…")
                : pickLocale(locale, "搜索节点、跳转画布节点或执行命令…", "Search nodes, jump to canvas node, or run command…")
            }
          />
          {spawnFlowPos && (
            <span className="cmd-palette-anchor-pill">
              {pickLocale(locale, "此处创建", "Place here")}
            </span>
          )}
          <button
            type="button"
            className="btn tiny ghost cmd-palette-close"
            onClick={onClose}
            aria-label={pickLocale(locale, "关闭命令面板", "Close command palette")}
          >
            <IconClose size={12} />
          </button>
        </div>

        <div ref={listRef} className="cmd-palette-body" role="listbox">
          {flatEntries.length === 0 && (
            <div className="cmd-palette-empty">
              {pickLocale(locale, "没有匹配的节点或命令", "No matching nodes or commands")}
            </div>
          )}

          {visiblePrefabs.length > 0 && (
            <section className="cmd-palette-section" data-testid="cmd-palette-group-prefabs">
              <div className="cmd-palette-section-title">
                <span>{pickLocale(locale, "添加节点", "Add Node")}</span>
                <span className="cmd-palette-section-count">
                  {!trimmed && filtered.prefabs.length > visiblePrefabs.length
                    ? `${visiblePrefabs.length} / ${filtered.prefabs.length}`
                    : filtered.prefabs.length}
                </span>
              </div>
              {visiblePrefabs.map((prefab, idx) => {
                const flatIdx = prefabIndexOffset + idx;
                const active = flatIdx === safeActiveIndex;
                const loc = localizePrefab(prefab, locale);
                const nodeClass = resolveNodeClass(prefab.primitive, prefab.defaults);
                const kind = getNodeKindSpec(prefab.primitive);
                return (
                  <button
                    key={prefab.id}
                    type="button"
                    tabIndex={-1}
                    role="option"
                    aria-selected={active}
                    data-active={active ? "true" : undefined}
                    data-flat-index={flatIdx}
                    data-testid="cmd-palette-item-prefab"
                    data-prefab-id={prefab.id}
                    className={`cmd-palette-item${active ? " is-active" : ""}`}
                    onMouseMove={(event) => handleItemMouseMove(flatIdx, event.clientX, event.clientY)}
                    onClick={() => executeEntry(flatEntries[flatIdx])}
                  >
                    <span
                      className="cmd-palette-item-glyph"
                      style={{ ["--item-accent" as string]: kind.color }}
                    >
                      <ElementIcon icon={prefab.icon} nodeClass={resolveNodeClass(prefab.primitive, prefab.defaults)} size={12} />
                    </span>
                    <span className="cmd-palette-item-main">
                      <span className="cmd-palette-item-name">{loc.name}</span>
                      {loc.description && (
                        <span className="cmd-palette-item-desc">{loc.description}</span>
                      )}
                    </span>
                    <span className="cmd-palette-item-badge">
                      {localizeNodeClass(nodeClass, locale)}
                    </span>
                  </button>
                );
              })}
            </section>
          )}

          {visibleNodes.length > 0 && (
            <section className="cmd-palette-section" data-testid="cmd-palette-group-nodes">
              <div className="cmd-palette-section-title">
                <span>{pickLocale(locale, "画布内节点", "Jump to Node")}</span>
                <span className="cmd-palette-section-count">{filtered.nodes.length}</span>
              </div>
              {visibleNodes.map((node, idx) => {
                const flatIdx = nodeIndexOffset + idx;
                const active = flatIdx === safeActiveIndex;
                const isBypass = node.execMode === "bypass";
                const isMute = node.execMode === "mute";
                return (
                  <button
                    key={node.uid}
                    type="button"
                    tabIndex={-1}
                    role="option"
                    aria-selected={active}
                    data-active={active ? "true" : undefined}
                    data-flat-index={flatIdx}
                    data-testid="cmd-palette-item-node"
                    data-node-uid={node.uid}
                    className={`cmd-palette-item${active ? " is-active" : ""}`}
                    onMouseMove={(event) => handleItemMouseMove(flatIdx, event.clientX, event.clientY)}
                    onClick={() => executeEntry(flatEntries[flatIdx])}
                  >
                    <span className="cmd-palette-item-glyph is-node"><NodeClassIcon nodeClass={node.nodeClass} size={13} /></span>
                    <span className="cmd-palette-item-main">
                      <span className="cmd-palette-item-name">{node.label}</span>
                      <span className="cmd-palette-item-desc mono">{node.uid}</span>
                    </span>
                    {isBypass && (
                      <span className="cmd-palette-item-badge is-bypass">
                        {pickLocale(locale, "已旁路", "Bypassed")}
                      </span>
                    )}
                    {isMute && (
                      <span className="cmd-palette-item-badge is-bypass">
                        {pickLocale(locale, "已静音", "Muted")}
                      </span>
                    )}
                    <span className="cmd-palette-item-badge">
                      {localizeNodeClass(node.nodeClass, locale)}
                    </span>
                  </button>
                );
              })}
            </section>
          )}

          {visibleCommands.length > 0 && (
            <section className="cmd-palette-section" data-testid="cmd-palette-group-commands">
              <div className="cmd-palette-section-title">
                <span>{pickLocale(locale, "快捷命令", "Commands")}</span>
                <span className="cmd-palette-section-count">{visibleCommands.length}</span>
              </div>
              {visibleCommands.map((cmd, idx) => {
                const flatIdx = commandIndexOffset + idx;
                const active = flatIdx === safeActiveIndex;
                return (
                  <button
                    key={cmd.id}
                    type="button"
                    tabIndex={-1}
                    role="option"
                    aria-selected={active}
                    data-active={active ? "true" : undefined}
                    data-flat-index={flatIdx}
                    data-testid="cmd-palette-item-command"
                    data-command-id={cmd.id}
                    className={`cmd-palette-item${active ? " is-active" : ""}`}
                    onMouseMove={(event) => handleItemMouseMove(flatIdx, event.clientX, event.clientY)}
                    onClick={() => executeEntry(flatEntries[flatIdx])}
                  >
                    <span className="cmd-palette-item-glyph is-cmd">
                      {renderCommandIcon(cmd.id)}
                    </span>
                    <span className="cmd-palette-item-main">
                      <span className="cmd-palette-item-name">
                        {pickLocale(locale, cmd.labelZh, cmd.labelEn)}
                      </span>
                      {(cmd.hintZh || cmd.hintEn) && (
                        <span className="cmd-palette-item-desc">
                          {pickLocale(locale, cmd.hintZh ?? "", cmd.hintEn ?? "")}
                        </span>
                      )}
                    </span>
                    {cmd.shortcut && (
                      <kbd className="cmd-palette-kbd">{cmd.shortcut}</kbd>
                    )}
                  </button>
                );
              })}
            </section>
          )}
        </div>

        <footer className="cmd-palette-footer">
          <span>{pickLocale(locale, "↑↓ 选择 · Enter 确认 · Esc 关闭", "↑↓ Navigate · Enter Confirm · Esc Close")}</span>
          <span className="cmd-palette-footer-kbd">Ctrl+K</span>
        </footer>
      </div>
    </div>
  );
}
