/**
 * U04 Layer 6 · 预制件拖拽三态视觉层：
 * - `PrefabDragThumbnailOverlay`：未进入画布时（侧边栏 / 节点库抽屉 / 顶栏上方）的紧凑「拖拽缩略」浮层；
 * - `CanvasPrefabDragPreview`：进入画布未放手时的 1:1 真实节点「虚化预览」层，放入完成时平滑解除虚化。
 */
import { memo, useMemo, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ReactFlowProvider, useReactFlow, useViewport, type NodeProps } from "@xyflow/react";
import type { Prefab } from "../../../types.ts";
import { localizePrefab, pickLocale, useLocale } from "../../../lib/i18n.ts";
import { getNodeClassSpec, getNodeKindSpec, resolveNodeClass } from "../../../lib/node-kind-registry.ts";
import { buildPackPreviewFlow, buildSinglePrefabPreviewNode } from "../../../lib/factory-flow-bridge.ts";
import { CalciteFlowNode, type CalciteFlowNodeType } from "../../../components/CalciteFlowNode.tsx";
import { WiringFlowNode, type WiringFlowNodeData, type WiringFlowNodeType } from "../../../components/WiringFlowNodes.tsx";
import { ElementIcon, IconGlobe, IconMonitor } from "../../../components/icons.tsx";
import { usePrefabDragState } from "../interaction/prefab-drag-store.ts";

function isPackPrefab(prefab: Prefab): boolean {
  return prefab.assetKind === "pack" && Boolean(prefab.pack && prefab.pack.nodes.length > 0);
}

function isChamberPrefab(prefab: Prefab): boolean {
  return (
    prefab.assetKind === "chamber" ||
    (!prefab.builtin && prefab.defaults?.subgraph?.mode === "chamber")
  );
}

/**
 * 阶段 1 · 未进入画布时的紧凑「拖拽缩略」胶囊（挂载于全局 body Portal，随指针平滑跟随）。
 */
export const PrefabDragThumbnailOverlay = memo(function PrefabDragThumbnailOverlay(): ReactNode {
  const drag = usePrefabDragState();
  const [locale] = useLocale();

  if (!drag.active || !drag.prefab || drag.overCanvas || drag.committing) return null;
  if (typeof document === "undefined") return null;

  const prefab = drag.prefab;
  const loc = localizePrefab(prefab, locale);
  const kind = getNodeKindSpec(prefab.primitive);
  const nodeClass = resolveNodeClass(prefab.primitive, prefab.defaults);
  const classSpec = getNodeClassSpec(nodeClass);
  const isPack = isPackPrefab(prefab);
  const isChamber = !isPack && isChamberPrefab(prefab);
  const accent = isPack
    ? "var(--amber, #D97706)"
    : isChamber
      ? "var(--violet, #6366F1)"
      : prefab.presentation?.accentColor || classSpec.color || kind.color;

  return createPortal(
    <div
      className="calcite-prefab-drag-thumb"
      data-testid="prefab-drag-thumbnail"
      data-drag-phase="thumbnail"
      data-prefab-id={prefab.id}
      aria-hidden="true"
      style={{
        transform: `translate3d(${Math.round(drag.clientX + 14)}px, ${Math.round(drag.clientY + 14)}px, 0)`,
        "--drag-accent": accent,
      } as CSSProperties}
    >
      <span className="calcite-prefab-drag-thumb-icon">
        {prefab.icon === "globe" ? (
          <IconGlobe size={13} />
        ) : prefab.icon === "monitor" ? (
          <IconMonitor size={13} />
        ) : (
          <ElementIcon
            icon={prefab.icon}
            nodeClass={isChamber ? "chamber" : nodeClass}
            assetKind={isPack ? "pack" : isChamber ? "chamber" : "node"}
            size={13}
          />
        )}
      </span>
      <span className="calcite-prefab-drag-thumb-name">{loc.name}</span>
      {isPack && (
        <span className="calcite-prefab-drag-thumb-badge">
          {pickLocale(locale, "节点包", "Pack")}
        </span>
      )}
      {isChamber && (
        <span className="calcite-prefab-drag-thumb-badge">
          {pickLocale(locale, "子流程", "Subflow")}
        </span>
      )}
    </div>,
    document.body,
  ) as unknown as ReactNode;
});

export interface CanvasPrefabDragPreviewProps {
  readonly prefabsById: Readonly<Record<string, Prefab>>;
  readonly mode: "studio" | "run";
}

const PREVIEW_NODE_BASE_PROPS = {
  selected: false,
  dragging: false,
  draggable: false,
  selectable: false,
  deletable: false,
  isConnectable: false,
  zIndex: 1,
  positionAbsoluteX: 0,
  positionAbsoluteY: 0,
} as const;

/**
 * 阶段 2 / 3 · 进入画布后的 1:1 真实节点虚化预览层（挂载于 `<ReactFlow>` 内部，精准跟随实时缩放平移）。
 */
export const CanvasPrefabDragPreview = memo(function CanvasPrefabDragPreview({
  prefabsById,
  mode,
}: CanvasPrefabDragPreviewProps) {
  const drag = usePrefabDragState();
  const [locale] = useLocale();
  const viewport = useViewport();
  const { screenToFlowPosition } = useReactFlow();

  const activePrefab = mode === "studio" && drag.active && (drag.overCanvas || drag.committing) ? drag.prefab : null;

  const previewModel = useMemo(() => {
    if (!activePrefab) return null;
    if (isPackPrefab(activePrefab)) {
      const packFlow = buildPackPreviewFlow(activePrefab, prefabsById, null, null);
      if (packFlow.nodes.length === 0) return null;
      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      for (const n of packFlow.nodes) {
        const w = n.width ?? 268;
        const h = n.height ?? 152;
        if (n.position.x < minX) minX = n.position.x;
        if (n.position.y < minY) minY = n.position.y;
        if (n.position.x + w > maxX) maxX = n.position.x + w;
        if (n.position.y + h > maxY) maxY = n.position.y + h;
      }
      return {
        kind: "pack" as const,
        nodes: packFlow.nodes,
        centerX: (minX + maxX) / 2,
        centerY: (minY + maxY) / 2,
        accent: activePrefab.presentation?.accentColor || "var(--amber, #D97706)",
      };
    }

    const localized = localizePrefab(activePrefab, locale);
    const single = buildSinglePrefabPreviewNode(activePrefab, prefabsById, {
      displayLabelOverride: activePrefab.builtin ? localized.name : undefined,
      renderPass: "shaded",
    });
    const nodeClass = resolveNodeClass(activePrefab.primitive, activePrefab.defaults);
    const classSpec = getNodeClassSpec(nodeClass);
    return {
      kind: "single" as const,
      single,
      accent: activePrefab.presentation?.accentColor || classSpec.color || "var(--accent-solid)",
    };
  }, [activePrefab, prefabsById, locale]);

  if (!activePrefab || !previewModel) return null;

  const flowPoint = screenToFlowPosition({ x: drag.clientX, y: drag.clientY });
  const phase = drag.committing ? "committing" : "preview";

  return (
    <div
      className="calcite-prefab-drag-preview-layer"
      data-testid="canvas-prefab-drag-preview"
      data-drag-phase={phase}
      data-prefab-id={activePrefab.id}
      aria-hidden="true"
    >
      <div
        className="calcite-prefab-drag-preview-viewport"
        style={{
          transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`,
        }}
      >
        <ReactFlowProvider>
          {previewModel.kind === "single" ? (
            <div
              className={`calcite-prefab-drag-preview-item ${drag.committing ? "is-committing" : "is-preview"}`}
              style={{
                left: Math.round(flowPoint.x - previewModel.single.width / 2),
                top: Math.round(flowPoint.y - previewModel.single.height / 2),
                width: previewModel.single.width,
                height: previewModel.single.height,
                "--drag-accent": previewModel.accent,
              } as CSSProperties}
            >
              {previewModel.single.wiringData ? (
                <WiringFlowNode
                  {...(PREVIEW_NODE_BASE_PROPS as Omit<NodeProps<WiringFlowNodeType>, "id" | "type" | "data">)}
                  id={previewModel.single.node.id}
                  type="wiring"
                  data={previewModel.single.wiringData as WiringFlowNodeData}
                />
              ) : (
                <CalciteFlowNode
                  {...(PREVIEW_NODE_BASE_PROPS as Omit<NodeProps<CalciteFlowNodeType>, "id" | "type" | "data">)}
                  id={previewModel.single.node.id}
                  type="calcite"
                  data={previewModel.single.flowData}
                />
              )}
            </div>
          ) : (
            previewModel.nodes.map((member) => {
              const memberW = member.width ?? 268;
              const memberH = member.height ?? 152;
              const left = Math.round(flowPoint.x + (member.position.x - previewModel.centerX));
              const top = Math.round(flowPoint.y + (member.position.y - previewModel.centerY));
              return (
                <div
                  key={member.id}
                  className={`calcite-prefab-drag-preview-item ${drag.committing ? "is-committing" : "is-preview"}`}
                  style={{
                    left,
                    top,
                    width: memberW,
                    height: memberH,
                    "--drag-accent": previewModel.accent,
                  } as CSSProperties}
                >
                  {member.type === "wiring" ? (
                    <WiringFlowNode
                      {...(PREVIEW_NODE_BASE_PROPS as Omit<NodeProps<WiringFlowNodeType>, "id" | "type" | "data">)}
                      id={member.id}
                      type="wiring"
                      data={member.data as WiringFlowNodeData}
                    />
                  ) : (
                    <CalciteFlowNode
                      {...(PREVIEW_NODE_BASE_PROPS as Omit<NodeProps<CalciteFlowNodeType>, "id" | "type" | "data">)}
                      id={member.id}
                      type="calcite"
                      data={member.data as CalciteFlowNodeType["data"]}
                    />
                  )}
                </div>
              );
            })
          )}
        </ReactFlowProvider>
      </div>
    </div>
  );
});
