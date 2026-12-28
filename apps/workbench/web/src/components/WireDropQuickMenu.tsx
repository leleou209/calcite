/**
 * Track P1-A · 拖线放空地快速创建并连线浮卡（Wire-Drop Compatible Node Menu）。
 *
 * - 从输出口拖到空白处：按端口数据类型（image / text / json / any 等）智能推荐最兼容下游节点 + 布线元件；
 * - 从输入口拖到空白处：推荐最兼容上游素材源 / 无线出线盒 / AI 角色 / 知识库；
 * - 内置实时搜索、视口边界钳位、键盘 ↑↓/Enter（IME 安全）/Esc 与点击外部自动关闭。
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { NodeClassId, PortDataType, Prefab } from "../types.ts";
import { localizeNodeClass, localizePrefab, pickLocale, useLocale, type LocaleId } from "../lib/i18n.ts";
import { getNodeKindSpec, resolveNodeClass } from "../lib/node-kind-registry.ts";
import { IconClose, IconGlobe, IconMonitor } from "./icons.tsx";

export interface RecommendPrefabsForWireDropParams {
  fromHandleType: "source" | "target";
  portDataType: PortDataType;
  prefabs: readonly Prefab[];
  query?: string;
  locale?: LocaleId;
}

export interface WireDropQuickMenuProps {
  open: boolean;
  clientX: number;
  clientY: number;
  fromHandleType: "source" | "target";
  portDataType: PortDataType;
  sourceNodeLabel?: string;
  prefabs: readonly Prefab[];
  onSelectPrefab: (prefab: Prefab) => void;
  onClose: () => void;
}

// ── Pure Wire-Drop Recommendation Helper ──

const SOURCE_BUNDLE_PRIORITY: readonly string[] = [
  "builtin:bundle-unpack",
  "builtin:bundle-switch",
  "builtin:judge-compare",
  "builtin:agent",
  "builtin:sink-preview",
  "builtin:sink-artifact",
  "builtin:wiring-reroute",
  "builtin:wiring-relay-in",
];

const TARGET_UPSTREAM_PRIORITY: readonly string[] = [
  "builtin:source-task",
  "builtin:source-text",
  "builtin:source-web",
  "builtin:source-media",
  "builtin:source-document",
  "builtin:agent-llm-step",
  "builtin:agent",
  "builtin:wiring-relay-out",
  "builtin:wiring-reroute",
  "builtin:knowledge-rag",
  "builtin:script-js",
  "builtin:planner",
  "builtin:reader",
];

const WIRE_ADVANCED_PRIMITIVES: ReadonlySet<string> = new Set([
  "builtin:bundle-pack",
  "builtin:bundle-unpack",
  "builtin:bundle-switch",
]);

const WIRE_POPULAR_ORDER: readonly string[] = [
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

const SOURCE_IMAGE_PRIORITY: readonly string[] = [
  "builtin:media-image",
  "builtin:media-video",
  "builtin:media-video-compose",
  "builtin:judge-compare",
  "builtin:verifier",
  "builtin:inspector",
  "builtin:sink-preview",
  "builtin:sink-artifact",
  "builtin:agent",
  "builtin:wiring-reroute",
  "builtin:wiring-relay-in",
  "builtin:bundle-pack",
  "builtin:gate-approve",
];

const SOURCE_VIDEO_AUDIO_PRIORITY: readonly string[] = [
  "builtin:media-video-compose",
  "builtin:media-video",
  "builtin:sink-preview",
  "builtin:sink-artifact",
  "builtin:judge-compare",
  "builtin:inspector",
  "builtin:agent",
  "builtin:wiring-reroute",
  "builtin:wiring-relay-in",
  "builtin:bundle-pack",
];

const SOURCE_TEXT_PRIORITY: readonly string[] = [
  "builtin:agent",
  "builtin:agent-llm-step",
  "builtin:media-image",
  "builtin:media-video",
  "builtin:media-audio",
  "builtin:engineer",
  "builtin:tool-node",
  "builtin:state-reducer",
  "builtin:script-js",
  "builtin:sink-artifact",
  "builtin:sink-preview",
  "builtin:knowledge-rag",
  "builtin:wiring-reroute",
  "builtin:wiring-relay-in",
  "builtin:inspector",
  "builtin:commander",
  "builtin:planner",
  "builtin:chamber",
  "builtin:router",
  "builtin:bundle-pack",
];

const SOURCE_JSON_PRIORITY: readonly string[] = [
  "builtin:tool-node",
  "builtin:state-reducer",
  "builtin:agent-llm-step",
  "builtin:media-video-compose",
  "builtin:script-js",
  "builtin:script-py",
  "builtin:agent",
  "builtin:router",
  "builtin:judge-compare",
  "builtin:sink-artifact",
  "builtin:sink-preview",
  "builtin:wiring-reroute",
  "builtin:wiring-relay-in",
  "builtin:bundle-pack",
];

function getWireQuickPriority(prefabId: string): number {
  const idx = WIRE_POPULAR_ORDER.indexOf(prefabId);
  if (idx >= 0) return idx;
  if (WIRE_ADVANCED_PRIMITIVES.has(prefabId) || prefabId.startsWith("builtin:wiring-")) {
    return 1000;
  }
  return 100;
}

const TARGET_IMAGE_UPSTREAM_PRIORITY: readonly string[] = [
  "builtin:source-media",
  "builtin:media-image",
  "builtin:source-board",
  "builtin:source-web",
  "builtin:wiring-relay-out",
  "builtin:wiring-reroute",
  "builtin:source-text",
  "builtin:source-document",
  "builtin:agent",
  "builtin:knowledge-rag",
];

function inferWirePrefabClassPure(prefab: Prefab): NodeClassId {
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

function getWirePriorityList(
  fromHandleType: "source" | "target",
  portDataType: PortDataType,
): readonly string[] {
  if (fromHandleType === "target") {
    if (portDataType === "image" || portDataType === "video") {
      return TARGET_IMAGE_UPSTREAM_PRIORITY;
    }
    return TARGET_UPSTREAM_PRIORITY;
  }
  switch (portDataType) {
    case "image":
      return SOURCE_IMAGE_PRIORITY;
    case "video":
    case "audio":
      return SOURCE_VIDEO_AUDIO_PRIORITY;
    case "json":
      return SOURCE_JSON_PRIORITY;
    case "bundle":
      return SOURCE_BUNDLE_PRIORITY;
    case "text":
    case "file":
    case "any":
    default:
      return SOURCE_TEXT_PRIORITY;
  }
}

export function recommendPrefabsForWireDrop(
  params: RecommendPrefabsForWireDropParams,
): Prefab[] {
  const { fromHandleType, portDataType, prefabs, query = "", locale = "zh-CN" } = params;
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const priorityList = getWirePriorityList(fromHandleType, portDataType);
  const priorityRank = new Map<string, number>();
  for (let i = 0; i < priorityList.length; i += 1) {
    priorityRank.set(priorityList[i]!, priorityList.length - i);
  }

  const scored: Array<{ prefab: Prefab; score: number; index: number }> = [];

  for (let index = 0; index < prefabs.length; index += 1) {
    const prefab = prefabs[index]!;
    if (prefab.archived) continue;
    if (prefab.assetKind === "pack") continue;

    const wiringKind = prefab.defaults?.wiring?.kind;
    const nodeClass = inferWirePrefabClassPure(prefab);
    const isIncompatibleDirection =
      fromHandleType === "source"
        ? prefab.primitive === "source" || wiringKind === "relay_out"
        : prefab.primitive === "sink" || wiringKind === "relay_in";

    // 无检索词时直接过滤掉方向不兼容的节点（例如输出口连不到纯输入源/出线盒，输入口连不到纯交付/收线盒）
    if (tokens.length === 0 && isIncompatibleDirection) continue;

    let searchScore = 0;
    if (tokens.length > 0) {
      const nameZh = (prefab.name ?? "").toLowerCase();
      const nameEn = (prefab.canonical?.nameEn ?? "").toLowerCase();
      const descZh = (prefab.description ?? "").toLowerCase();
      const descEn = (prefab.canonical?.descriptionEn ?? "").toLowerCase();
      const idL = (prefab.id ?? "").toLowerCase();
      const tagsL = (prefab.annotation?.tags ?? []).join(" ").toLowerCase();
      const primary = locale === "en-US" ? (nameEn || nameZh) : nameZh;
      const secondary = locale === "en-US" ? nameZh : nameEn;

      let matchedAll = true;
      for (const tok of tokens) {
        let tokScore = 0;
        if (primary.startsWith(tok)) tokScore = Math.max(tokScore, 140);
        else if (primary.includes(tok)) tokScore = Math.max(tokScore, 100);
        if (secondary.startsWith(tok)) tokScore = Math.max(tokScore, 120);
        else if (secondary.includes(tok)) tokScore = Math.max(tokScore, 90);
        if (idL.includes(tok)) tokScore = Math.max(tokScore, 75);
        if (tagsL.includes(tok)) tokScore = Math.max(tokScore, 65);
        if (nodeClass.toLowerCase().includes(tok)) tokScore = Math.max(tokScore, 55);
        if (descZh.includes(tok) || descEn.includes(tok)) tokScore = Math.max(tokScore, 35);
        if (tokScore === 0) {
          matchedAll = false;
          break;
        }
        searchScore += tokScore;
      }
      if (!matchedAll) continue;
    }

    let compatScore = 0;
    const rank = priorityRank.get(prefab.id);
    if (rank !== undefined) {
      compatScore += 200 + rank * 18;
    } else if (fromHandleType === "source") {
      if (portDataType === "image" && (nodeClass === "media_image" || nodeClass === "verifier")) {
        compatScore += 190;
      } else if (
        nodeClass === "agent" ||
        nodeClass === "verifier" ||
        nodeClass === "delivery" ||
        nodeClass === "script" ||
        nodeClass === "media_image"
      ) {
        compatScore += 80;
      } else if (nodeClass === "chamber" || nodeClass === "gate" || nodeClass === "knowledge") {
        compatScore += 60;
      } else if (nodeClass === "bundle_ops" || nodeClass === "wiring") {
        compatScore += 20;
      }
    } else {
      if (nodeClass === "resource") compatScore += 160;
      else if (wiringKind === "relay_out" || wiringKind === "reroute") compatScore += 140;
      else if (nodeClass === "knowledge" || nodeClass === "agent") compatScore += 100;
      else if (nodeClass === "script" || nodeClass === "media_image" || nodeClass === "media_video") compatScore += 70;
      else if (nodeClass === "bundle_ops" || nodeClass === "wiring") compatScore += 20;
    }

    if (isIncompatibleDirection) {
      compatScore -= 180;
    }

    scored.push({
      prefab,
      score: compatScore + searchScore,
      index,
    });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      getWireQuickPriority(a.prefab.id) - getWireQuickPriority(b.prefab.id) ||
      a.index - b.index,
  );
  return scored.map((entry) => entry.prefab);
}

// ── End Pure Wire-Drop Recommendation Helper ──

const PORT_DATA_TYPE_LABELS: Readonly<Record<string, { zh: string; en: string }>> = {
  text: { zh: "文本", en: "Text" },
  markdown: { zh: "文档", en: "Markdown" },
  image: { zh: "图片", en: "Image" },
  video: { zh: "视频", en: "Video" },
  audio: { zh: "音频", en: "Audio" },
  document: { zh: "文档", en: "Document" },
  file: { zh: "文件", en: "File" },
  json: { zh: "数据", en: "JSON" },
  bundle: { zh: "封包", en: "Bundle" },
  any: { zh: "通用", en: "Any" },
};

const MENU_WIDTH = 296;
const MENU_EST_HEIGHT = 368;
const VIEWPORT_MARGIN = 16;
const BOTTOM_CLEARANCE = 56;

export function WireDropQuickMenu(props: WireDropQuickMenuProps) {
  const { open, clientX, clientY, fromHandleType, portDataType, sourceNodeLabel, prefabs, onSelectPrefab, onClose } = props;
  const [locale] = useLocale();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const composingRef = useRef(false);
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
    composingRef.current = false;
    lastPointerPosRef.current = null;
    const raf = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open, clientX, clientY]);

  const handleItemMouseMove = (idx: number, x: number, y: number): void => {
    const prev = lastPointerPosRef.current;
    if (!prev) {
      lastPointerPosRef.current = { x, y };
      return;
    }
    if (Math.abs(x - prev.x) < 2 && Math.abs(y - prev.y) < 2) {
      return;
    }
    lastPointerPosRef.current = { x, y };
    setActiveIndex((cur) => (cur === idx ? cur : idx));
  };

  useEffect(() => {
    if (!open) return;
    const onOutsidePointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (menuRef.current && target && menuRef.current.contains(target)) return;
      onClose();
    };
    window.addEventListener("pointerdown", onOutsidePointerDown, true);
    return () => window.removeEventListener("pointerdown", onOutsidePointerDown, true);
  }, [open, onClose]);

  const items = useMemo(
    () =>
      recommendPrefabsForWireDrop({
        fromHandleType,
        portDataType,
        prefabs,
        query,
        locale,
      }).slice(0, query.trim() ? 24 : 12),
    [fromHandleType, portDataType, prefabs, query, locale],
  );

  useEffect(() => {
    setActiveIndex((prev) => {
      if (items.length === 0) return 0;
      return Math.max(0, Math.min(prev, items.length - 1));
    });
  }, [items.length]);

  useEffect(() => {
    if (!open) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, open]);

  if (!open) return null;

  const safeActiveIndex =
    items.length > 0 ? Math.max(0, Math.min(activeIndex, items.length - 1)) : -1;

  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const clampedLeft = Math.max(VIEWPORT_MARGIN, Math.min(clientX + 8, vw - MENU_WIDTH - VIEWPORT_MARGIN));
  const clampedTop = Math.max(VIEWPORT_MARGIN, Math.min(clientY - 16, vh - MENU_EST_HEIGHT - BOTTOM_CLEARANCE));

  const typeInfo = PORT_DATA_TYPE_LABELS[String(portDataType).toLowerCase()] ?? PORT_DATA_TYPE_LABELS.any!;
  const headerBadge =
    fromHandleType === "source"
      ? pickLocale(locale, `从 ${typeInfo.zh} 输出创建并连线`, `Create & wire from ${typeInfo.en} output`)
      : pickLocale(locale, `为 ${typeInfo.zh} 输入创建上游源`, `Create upstream for ${typeInfo.en} input`);

  const handleSelect = (prefab: Prefab | undefined): void => {
    if (!prefab) return;
    onSelectPrefab(prefab);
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
      if (items.length > 0) setActiveIndex((prev) => (prev + 1) % items.length);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      if (items.length > 0) setActiveIndex((prev) => (prev - 1 + items.length) % items.length);
      return;
    }
    if (event.key === "Enter") {
      if (event.nativeEvent.isComposing || composingRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      handleSelect(safeActiveIndex >= 0 ? items[safeActiveIndex] : undefined);
    }
  };

  return (
    <div
      ref={menuRef}
      className="wire-drop-menu nodrag nopan"
      role="dialog"
      aria-label={headerBadge}
      data-testid="wire-drop-quick-menu"
      data-handle-type={fromHandleType}
      data-port-type={portDataType}
      style={{ left: clampedLeft, top: clampedTop, width: MENU_WIDTH }}
      onKeyDown={handleKeyDown}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <div className="wire-drop-menu-head">
        <span className="wire-drop-menu-badge" data-port-type={portDataType}>
          {headerBadge}
        </span>
        <button
          type="button"
          className="btn tiny ghost wire-drop-menu-close"
          onClick={onClose}
          aria-label={pickLocale(locale, "关闭快速连线菜单", "Close wire-drop menu")}
        >
          <IconClose size={11} />
        </button>
      </div>

      {sourceNodeLabel && (
        <div className="wire-drop-menu-origin">
          {fromHandleType === "source"
            ? pickLocale(locale, `来源：${sourceNodeLabel}`, `From: ${sourceNodeLabel}`)
            : pickLocale(locale, `目标：${sourceNodeLabel}`, `To: ${sourceNodeLabel}`)}
        </div>
      )}

      <div className="wire-drop-menu-search">
        <input
          ref={inputRef}
          type="text"
          className="input wire-drop-menu-input"
          data-testid="wire-drop-quick-menu-input"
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
          placeholder={pickLocale(locale, "筛选兼容节点…", "Filter compatible nodes…")}
        />
      </div>

      <div ref={listRef} className="wire-drop-menu-list" role="listbox">
        {items.length === 0 && (
          <div className="wire-drop-menu-empty">
            {pickLocale(locale, "没有找到兼容节点", "No compatible nodes found")}
          </div>
        )}
        {items.map((prefab, idx) => {
          const active = idx === safeActiveIndex;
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
              data-testid="wire-drop-menu-item"
              data-prefab-id={prefab.id}
              className={`wire-drop-menu-item${active ? " is-active" : ""}`}
              onMouseMove={(event) => handleItemMouseMove(idx, event.clientX, event.clientY)}
              onClick={() => handleSelect(prefab)}
            >
              <span
                className="wire-drop-menu-glyph"
                style={{ ["--item-accent" as string]: kind.color }}
              >
                {prefab.icon === "globe" ? (
                  <IconGlobe size={11} />
                ) : prefab.icon === "monitor" ? (
                  <IconMonitor size={11} />
                ) : (
                  loc.name.slice(0, 1)
                )}
              </span>
              <span className="wire-drop-menu-item-text">
                <span className="wire-drop-menu-item-name">{loc.name}</span>
                {loc.description && (
                  <span className="wire-drop-menu-item-desc">{loc.description}</span>
                )}
              </span>
              <span className="wire-drop-menu-item-tag">
                {localizeNodeClass(nodeClass, locale)}
              </span>
            </button>
          );
        })}
      </div>

      <div className="wire-drop-menu-footer">
        {pickLocale(locale, "↑↓ 选择 · Enter 创建并连线 · Esc 取消", "↑↓ Select · Enter Create & Wire · Esc Cancel")}
      </div>
    </div>
  );
}
