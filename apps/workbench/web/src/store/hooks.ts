import { useCallback, useRef, useSyncExternalStore } from "react";
import type { NodeLiveStreamBuffer, ToolCallTraceItem } from "../types.ts";
import type { InteractionState, InteractionStore } from "./interaction-store.ts";
import type { LayoutState, LayoutStore } from "./layout-store.ts";
import type { ServerTruthState, ServerTruthStore } from "./server-truth.ts";

export interface NodeLiveStreamSnapshot {
  textDelta: string;
  thinkingDelta: string;
  activeTool: ToolCallTraceItem | null;
  updatedAt: number;
  buffer: NodeLiveStreamBuffer | null;
}

const EMPTY_NODE_LIVE_STREAM: NodeLiveStreamSnapshot = Object.freeze({
  textDelta: "",
  thinkingDelta: "",
  activeTool: null,
  updatedAt: 0,
  buffer: null,
});

function latestRunningTool(toolCalls: readonly ToolCallTraceItem[]): ToolCallTraceItem | null {
  for (let i = toolCalls.length - 1; i >= 0; i -= 1) {
    const item = toolCalls[i]!;
    if (item.status === "running") return item;
  }
  return null;
}

export function shallowEqual<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const keysA = Object.keys(a as Record<string, unknown>);
  const keysB = Object.keys(b as Record<string, unknown>);
  if (keysA.length !== keysB.length) return false;
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i]!;
    if (!Object.prototype.hasOwnProperty.call(recB, k) || !Object.is(recA[k], recB[k])) {
      return false;
    }
  }
  return true;
}

function useExternalStoreSelector<TState, TSelected>(
  subscribe: (listener: () => void) => () => void,
  getState: () => TState,
  selector: (state: TState) => TSelected,
  isEqual: (a: TSelected, b: TSelected) => boolean = Object.is,
): TSelected {
  const selectorRef = useRef(selector);
  selectorRef.current = selector;
  const isEqualRef = useRef(isEqual);
  isEqualRef.current = isEqual;
  const hasCacheRef = useRef(false);
  const cacheRef = useRef<TSelected>(undefined as TSelected);

  const getSelectedSnapshot = useCallback((): TSelected => {
    const next = selectorRef.current(getState());
    if (hasCacheRef.current && isEqualRef.current(cacheRef.current, next)) {
      return cacheRef.current;
    }
    hasCacheRef.current = true;
    cacheRef.current = next;
    return next;
  }, [getState]);

  return useSyncExternalStore(subscribe, getSelectedSnapshot, getSelectedSnapshot);
}

export function useServerTruth(store: ServerTruthStore): ServerTruthState {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

export function useServerTruthSelector<TSelected>(
  store: ServerTruthStore,
  selector: (state: ServerTruthState) => TSelected,
  isEqual: (a: TSelected, b: TSelected) => boolean = Object.is,
): TSelected {
  return useExternalStoreSelector(store.subscribe, store.getSnapshot, selector, isEqual);
}

export function useLayout(store: LayoutStore): LayoutState {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

export function useInteraction(store: InteractionStore): InteractionState {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

export function useInteractionSelector<TSelected>(
  store: InteractionStore,
  selector: (state: InteractionState) => TSelected,
  isEqual: (a: TSelected, b: TSelected) => boolean = Object.is,
): TSelected {
  return useExternalStoreSelector(store.subscribe, store.getSnapshot, selector, isEqual);
}

/** 仅订阅单个 `nodeUid` 的实时流片段，浅比较稳定引用，其他节点零重渲染。 */
export function useNodeLiveStream(
  store: InteractionStore,
  nodeUid: string | null | undefined,
): NodeLiveStreamSnapshot {
  const cacheRef = useRef<NodeLiveStreamSnapshot>(EMPTY_NODE_LIVE_STREAM);

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!nodeUid) return () => undefined;
      return store.subscribeNodeStream(nodeUid, listener);
    },
    [store, nodeUid],
  );

  const getSnapshot = useCallback((): NodeLiveStreamSnapshot => {
    if (!nodeUid) return EMPTY_NODE_LIVE_STREAM;
    const buffer = store.getNodeLiveStream(nodeUid);
    if (!buffer) {
      if (cacheRef.current !== EMPTY_NODE_LIVE_STREAM) {
        cacheRef.current = EMPTY_NODE_LIVE_STREAM;
      }
      return EMPTY_NODE_LIVE_STREAM;
    }
    const activeTool = latestRunningTool(buffer.toolCalls);
    const prev = cacheRef.current;
    if (
      prev.textDelta === buffer.text &&
      prev.thinkingDelta === buffer.thinking &&
      prev.activeTool === activeTool &&
      prev.updatedAt === buffer.updatedAt
    ) {
      return prev;
    }
    const next: NodeLiveStreamSnapshot = {
      textDelta: buffer.text,
      thinkingDelta: buffer.thinking,
      activeTool,
      updatedAt: buffer.updatedAt,
      buffer,
    };
    cacheRef.current = next;
    return next;
  }, [store, nodeUid]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
