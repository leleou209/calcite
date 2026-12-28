/**
 * Wave C (UX-3) · Semantic Canvas Filter Lens Bar.
 * Dims non-matching nodes visually on large graphs without ever mutating graph topology.
 */
import { UiIcon } from "../../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import { resolveNodeClass } from "../../../lib/node-kind-registry.ts";
import { isChamberBusUid } from "../../../lib/port-wiring.ts";
import type { NodeInstance, Prefab, RunView, Topology } from "../../../types.ts";

export type CanvasFilterLens = "all" | "failed" | "bypassed" | "unwired" | "agent" | "media";

export interface CanvasFilterLensOption {
  id: CanvasFilterLens;
  labelZh: string;
  labelEn: string;
}

export const CANVAS_FILTER_LENS_OPTIONS: readonly CanvasFilterLensOption[] = [
  { id: "all", labelZh: "全部", labelEn: "All" },
  { id: "failed", labelZh: "失败", labelEn: "Failed" },
  { id: "bypassed", labelZh: "已旁路", labelEn: "Bypassed" },
  { id: "unwired", labelZh: "未连线", labelEn: "Unwired" },
  { id: "agent", labelZh: "Agent", labelEn: "Agent" },
  { id: "media", labelZh: "媒体", labelEn: "Media" },
];

function collectWiredNodeUids(topology: Topology): Set<string> {
  const wired = new Set<string>();
  for (const edge of Object.values(topology.edges)) {
    if (!edge.enabled) continue;
    wired.add(edge.from);
    wired.add(edge.to);
  }
  return wired;
}

function collectFailedNodeUids(runView: RunView | null | undefined): Set<string> {
  const failed = new Set<string>();
  if (!runView) return failed;
  for (const rn of runView.nodes) {
    if (rn.status === "failed") failed.add(rn.nodeUid);
  }
  return failed;
}

export function matchesCanvasFilterLens(
  lens: CanvasFilterLens,
  node: NodeInstance,
  topology: Topology,
  runView: RunView | null | undefined,
  prefabsById: Readonly<Record<string, Prefab>>,
  precomputed?: { wiredUids?: ReadonlySet<string>; failedUids?: ReadonlySet<string> },
): boolean {
  if (lens === "all") return true;
  if (isChamberBusUid(node.uid)) return true;

  if (lens === "failed") {
    const failed = precomputed?.failedUids ?? collectFailedNodeUids(runView);
    return failed.has(node.uid);
  }
  if (lens === "bypassed") {
    return node.execMode === "bypass";
  }
  if (lens === "unwired") {
    const wired = precomputed?.wiredUids ?? collectWiredNodeUids(topology);
    return !wired.has(node.uid);
  }

  const prefab = node.prefabId ? prefabsById[node.prefabId] : undefined;
  const nodeClass = resolveNodeClass(node.primitive, {
    ...(prefab?.defaults ?? {}),
    ...(node.overrides ?? {}),
  });

  if (lens === "agent") {
    return (
      node.primitive === "worker" ||
      node.primitive === "judge" ||
      nodeClass === "agent" ||
      nodeClass === "verifier" ||
      Boolean(node.overrides.authority?.role === "commander")
    );
  }

  if (lens === "media") {
    const pid = (node.prefabId ?? "").toLowerCase();
    return (
      nodeClass === "media_image" ||
      nodeClass === "media_video" ||
      nodeClass === "collection" ||
      pid.includes("media") ||
      pid.includes("image") ||
      pid.includes("video") ||
      pid.includes("audio") ||
      Boolean(node.overrides.mediaGen)
    );
  }

  return true;
}

export function computeCanvasLensCounts(
  topology: Topology,
  runView: RunView | null | undefined,
  prefabsById: Readonly<Record<string, Prefab>>,
): Record<CanvasFilterLens, number> {
  const activeNodes = Object.values(topology.nodes).filter(
    (n) => n.lifecycle === "active" && !isChamberBusUid(n.uid),
  );
  const wiredUids = collectWiredNodeUids(topology);
  const failedUids = collectFailedNodeUids(runView);
  const precomputed = { wiredUids, failedUids };
  const counts: Record<CanvasFilterLens, number> = {
    all: activeNodes.length,
    failed: 0,
    bypassed: 0,
    unwired: 0,
    agent: 0,
    media: 0,
  };
  for (const node of activeNodes) {
    for (const lens of ["failed", "bypassed", "unwired", "agent", "media"] as const) {
      if (matchesCanvasFilterLens(lens, node, topology, runView, prefabsById, precomputed)) {
        counts[lens] += 1;
      }
    }
  }
  return counts;
}

export interface CanvasFilterLensBarProps {
  activeLens: CanvasFilterLens;
  counts: Readonly<Record<CanvasFilterLens, number>>;
  locale: LocaleId;
  onSelectLens: (lens: CanvasFilterLens) => void;
  onClose?: () => void;
}

export function CanvasFilterLensBar({
  activeLens,
  counts,
  locale,
  onSelectLens,
  onClose,
}: CanvasFilterLensBarProps) {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  return (
    <div
      className="wc-filter-lens-bar nodrag nopan"
      data-testid="canvas-filter-lens-bar"
      role="toolbar"
      aria-label={L("画布语义滤镜", "Canvas Semantic Filter Lens")}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <span className="wc-filter-lens-prefix">
        <UiIcon name="filter" size={11} />
        <span>{L("滤镜", "Lens")}</span>
      </span>
      <div className="wc-filter-lens-chips">
        {CANVAS_FILTER_LENS_OPTIONS.map((opt) => {
          const active = activeLens === opt.id;
          const count = counts[opt.id] ?? 0;
          return (
            <button
              key={opt.id}
              type="button"
              className={`wc-lens-chip${active ? " is-active" : ""}`}
              data-testid={`canvas-lens-chip-${opt.id}`}
              aria-pressed={active}
              onClick={() => onSelectLens(active && opt.id !== "all" ? "all" : opt.id)}
            >
              <span>{L(opt.labelZh, opt.labelEn)}</span>
              <span className="wc-lens-count">{count}</span>
            </button>
          );
        })}
      </div>
      {onClose && (
        <button
          type="button"
          className="icon-btn lite wc-lens-close-btn"
          data-testid="canvas-lens-close-btn"
          aria-label={L("关闭滤镜条", "Close Filter Lens")}
          title={L("关闭滤镜条", "Close Filter Lens")}
          onClick={() => {
            onSelectLens("all");
            onClose();
          }}
        >
          <UiIcon name="close" size={11} />
        </button>
      )}
    </div>
  );
}
