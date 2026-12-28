/**
 * U03 Node card interaction helpers (collection item drag, quickbar dispatch).
 */
import type { DragEvent, MouseEvent as ReactMouseEvent } from "react";
import type { QuickbarActionId } from "../../lib/flow-graph.ts";
import { collectionItemDragPayload } from "../../lib/collection-logic.ts";
import type { CalciteFlowNodeData } from "./node-card-types.ts";

export function handleChamberCardDoubleClick(
  event: ReactMouseEvent<HTMLElement>,
  isChamber: boolean,
  onEnterChamber?: () => void,
): void {
  if (!isChamber || !onEnterChamber) return;
  const targetEl = event.target instanceof Element ? event.target : null;
  if (targetEl?.closest("button, input, textarea, select, [contenteditable='true']")) return;
  event.preventDefault();
  event.stopPropagation();
  onEnterChamber();
}

export function dispatchOpenCollectionEditor(nodeUid: string): void {
  window.dispatchEvent(
    new CustomEvent("calcite:open-collection-editor", {
      detail: { nodeUid },
    }),
  );
}

export function startCollectionItemDragEvent(
  event: DragEvent<HTMLElement>,
  item: { uri: string; kind: string; name?: string; mimeType?: string },
): void {
  if (!event.altKey) {
    event.preventDefault();
    event.currentTarget.draggable = false;
    return;
  }
  const payload = collectionItemDragPayload(item);
  if (!payload) {
    event.preventDefault();
    return;
  }
  event.stopPropagation();
  event.dataTransfer.setData("application/calcite-mount-item", payload);
  event.dataTransfer.setData("text/plain", item.uri);
  event.dataTransfer.effectAllowed = "copy";
}

export function resolveQuickbarActionHandler(params: {
  actionId: QuickbarActionId;
  data: CalciteFlowNodeData;
  naturalDims: { w: number; h: number } | null;
  toggleConnectMode: () => void;
}): (() => void) | undefined {
  const { actionId, data, naturalDims, toggleConnectMode } = params;
  switch (actionId) {
    case "enter":
      return data.onEnterChamber;
    case "run":
      return data.onQuickRun;
    case "spawn_child":
      return data.onSpawnChildCommander;
    case "spawn_worker":
      return data.onSpawnChildWorker;
    case "mission_room":
      return data.onOpenMissionRoom;
    case "collection":
      return () => dispatchOpenCollectionEditor(String(data.uid));
    case "connect":
      return toggleConnectMode;
    case "session":
      return data.authorityThreadId
        ? () => {
            window.dispatchEvent(
              new CustomEvent("calcite:open-assistant-thread", {
                detail: { threadId: data.authorityThreadId },
              }),
            );
          }
        : undefined;
    case "edit":
      return data.onOpenEditor;
    case "annotate":
      return data.onAnnotateImage ?? data.onOpenEditor;
    case "fit_aspect":
      return naturalDims && data.onFitMediaAspect
        ? () => data.onFitMediaAspect?.(naturalDims.w, naturalDims.h)
        : undefined;
    case "rotate":
      return data.onRotateOrientation;
    case "pin":
      return data.onPin;
    case "reset_session":
      return data.onResetSession;
    case "settings":
      return data.onOpenInspector;
    default:
      return undefined;
  }
}
