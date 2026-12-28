/** Layer B —— 纯视觉布局态：60fps 本地坐标，500ms 防抖回写 graph.save_layout。 */
import type { Layout, LayoutEntry, Viewport } from "../types.ts";
import { CANVAS_GRID_STEP, CANVAS_NODE_H, CANVAS_NODE_W } from "../lib/canvas-constants.ts";

export type LayoutGroup = NonNullable<Layout["groups"]>[string];

export interface LayoutState {
  graphId: string | null;
  nodes: Record<string, LayoutEntry>;
  groups: NonNullable<Layout["groups"]>;
  viewport: Viewport;
}

export interface LayoutStoreOptions {
  debounceMs?: number;
  onSave?: (layout: Layout) => void | Promise<void>;
  initial?: LayoutState;
}

export interface SetPositionsOptions {
  snap?: boolean;
  persist?: boolean;
  /** 压入本地布局撤销栈（Auto-Layout / 批量对齐专用）。 */
  recordUndo?: boolean;
}

const EMPTY: LayoutState = {
  graphId: null,
  nodes: {},
  groups: {},
  viewport: { tx: 0, ty: 0, scale: 1 },
};

const MAX_LAYOUT_UNDO = 10;

let lastCanvasHistoryClock = 0;

/** Monotonic timestamp shared by topology & layout undo/redo stacks to preserve strict causal ordering. */
export function nextCanvasHistoryClock(): number {
  const now = Date.now();
  lastCanvasHistoryClock = now > lastCanvasHistoryClock ? now : lastCanvasHistoryClock + 1;
  return lastCanvasHistoryClock;
}

interface LayoutUndoEntry {
  nodes: Record<string, LayoutEntry>;
  at: number;
}

const snap = (value: number): number => Math.round(value / CANVAS_GRID_STEP) * CANVAS_GRID_STEP;

export class LayoutStore {
  private state: LayoutState = EMPTY;
  private readonly listeners = new Set<() => void>();
  private readonly debounceMs: number;
  private onSave?: (layout: Layout) => void | Promise<void>;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  /** 本次尚未落盘成功的节点 uid 集合：同图刷新拉回旧 layout.json 时保留这些本地新坐标，防回弹到默认位点。 */
  private dirtyNodeUids = new Set<string>();
  /** 本次尚未落盘成功的分组改动标记：同图刷新拉回旧 layout.json 时保留本地分组，防回弹。 */
  private dirtyGroups = false;
  private layoutUndoStack: LayoutUndoEntry[] = [];
  private layoutRedoStack: LayoutUndoEntry[] = [];

  constructor(opts: LayoutStoreOptions = {}) {
    this.debounceMs = opts.debounceMs ?? 500;
    this.onSave = opts.onSave;
    this.state = opts.initial ?? EMPTY;
  }

  setSaveHandler(handler: ((layout: Layout) => void | Promise<void>) | undefined): void {
    this.onSave = handler;
  }

  getSnapshot = (): LayoutState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  applyLayout(layout: Layout): void {
    const sameGraph = this.state.graphId === layout.graphId;
    const preservedDirty: Record<string, LayoutEntry> = {};
    if (sameGraph && this.dirtyNodeUids.size > 0) {
      for (const uid of this.dirtyNodeUids) {
        const localEntry = this.state.nodes[uid];
        if (localEntry) preservedDirty[uid] = localEntry;
      }
    }
    const keepLocalGroups = sameGraph && this.dirtyGroups;
    const hasPreserved = Object.keys(preservedDirty).length > 0 || keepLocalGroups;
    if (!hasPreserved) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      this.dirty = false;
      this.dirtyNodeUids.clear();
      this.dirtyGroups = false;
    } else if (!sameGraph) {
      this.dirtyGroups = false;
    }
    this.state = {
      graphId: layout.graphId,
      nodes: { ...layout.nodes, ...preservedDirty },
      groups: keepLocalGroups ? { ...this.state.groups } : { ...(layout.groups ?? {}) },
      viewport: layout.viewport ?? { tx: 0, ty: 0, scale: 1 },
    };
    this.emit();
    if (hasPreserved && !this.timer) {
      this.scheduleSave();
    }
  }

  ensureNode(uid: string, x: number, y: number, w = CANVAS_NODE_W, h = CANVAS_NODE_H): void {
    if (this.state.nodes[uid]) return;
    this.dirtyNodeUids.add(uid);
    this.state = {
      ...this.state,
      nodes: { ...this.state.nodes, [uid]: { x, y, w, h } },
    };
    this.emit();
    this.scheduleSave();
  }

  /** 移除指定节点的本地布局（用于乐观预占位后图编辑失败时的回滚）。 */
  removeNode(uid: string, opts: { persist?: boolean } = {}): void {
    if (!(uid in this.state.nodes)) {
      this.dirtyNodeUids.delete(uid);
      return;
    }
    const nextNodes = { ...this.state.nodes };
    delete nextNodes[uid];
    this.dirtyNodeUids.delete(uid);
    this.state = { ...this.state, nodes: nextNodes };
    this.emit();
    if (opts.persist !== false) this.scheduleSave();
  }

  /** 切换图时丢弃上一张图的坐标与本地布局撤销栈。 */
  reset(graphId: string): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.dirty = false;
    this.dirtyNodeUids.clear();
    this.dirtyGroups = false;
    this.layoutUndoStack = [];
    this.layoutRedoStack = [];
    this.state = { graphId, nodes: {}, groups: {}, viewport: { tx: 0, ty: 0, scale: 1 } };
    this.emit();
  }

  scheduleSaveNow(): void {
    this.scheduleSave();
  }

  /**
   * 批量坐标更新（Auto-Layout / 对齐 / 多选拖拽统一入口）。
   * 单次 emit，绝不影响 ServerTruth.topology.version。
   */
  setNodesPositions(
    updates: Record<
      string,
      {
        x: number;
        y: number;
        w?: number;
        h?: number;
        sizeCustomized?: boolean;
        gridResizeDelta?: { cols?: number; rows?: number };
      }
    >,
    opts: SetPositionsOptions = {},
  ): void {
    const entries = Object.entries(updates);
    if (entries.length === 0) return;
    if (opts.recordUndo) this.pushLayoutUndo();

    const nodes: Record<string, LayoutEntry> = { ...this.state.nodes };
    for (const [uid, update] of entries) {
      const existing = nodes[uid] ?? { x: update.x, y: update.y, w: CANVAS_NODE_W, h: CANVAS_NODE_H };
      nodes[uid] = {
        ...existing,
        x: opts.snap ? snap(update.x) : update.x,
        y: opts.snap ? snap(update.y) : update.y,
        w: update.w ?? existing.w,
        h: update.h ?? existing.h,
        ...(update.sizeCustomized !== undefined ? { sizeCustomized: update.sizeCustomized } : {}),
        ...(update.gridResizeDelta !== undefined ? { gridResizeDelta: update.gridResizeDelta } : {}),
      };
      if (opts.persist !== false) this.dirtyNodeUids.add(uid);
    }
    this.state = { ...this.state, nodes };
    this.emit();
    if (opts.persist !== false) this.scheduleSave();
  }

  /** W8-3 / W13：更新节点纯展示属性（形态 / 朝向 / 颜色 / 圆角 / 端口标签 / 折叠态 / 尺寸），落 layout.json 不标脏拓扑。 */
  setNodePresentation(
    uid: string,
    patch: Partial<
      Pick<
        LayoutEntry,
        | "shape"
        | "orientation"
        | "mediaRotation"
        | "aspectRatio"
        | "accentColor"
        | "surfaceColor"
        | "borderRadius"
        | "showPortLabels"
        | "cardSections"
        | "geometry"
        | "gridResizeDelta"
        | "sizeCustomized"
        | "collapsed"
        | "w"
        | "h"
      >
    >,
    opts: { persist?: boolean } = {},
  ): void {
    const existing = this.state.nodes[uid] ?? { x: 80, y: 120, w: CANVAS_NODE_W, h: CANVAS_NODE_H };
    const next: LayoutEntry = { ...existing, ...patch };
    if ((patch.w !== undefined || patch.h !== undefined) && patch.sizeCustomized === undefined) {
      next.sizeCustomized = true;
    }
    if (patch.accentColor === undefined && "accentColor" in patch) delete next.accentColor;
    if (patch.surfaceColor === undefined && "surfaceColor" in patch) delete next.surfaceColor;
    if (patch.borderRadius === undefined && "borderRadius" in patch) delete next.borderRadius;
    if (patch.cardSections === undefined && "cardSections" in patch) delete next.cardSections;
    if (patch.geometry === undefined && "geometry" in patch) delete next.geometry;
    if (patch.gridResizeDelta === undefined && "gridResizeDelta" in patch) delete next.gridResizeDelta;
    if (patch.collapsed === false || (patch.collapsed === undefined && "collapsed" in patch)) {
      delete next.collapsed;
    }
    this.state = {
      ...this.state,
      nodes: { ...this.state.nodes, [uid]: next },
    };
    if (opts.persist !== false) this.dirtyNodeUids.add(uid);
    this.emit();
    if (opts.persist !== false) this.scheduleSave();
  }

  /** 多选协同拖拽：以起始位置 + 总增量一次更新，零累积浮点漂移。 */
  moveNodesDelta(
    uids: string[],
    dx: number,
    dy: number,
    opts: { snap?: boolean; persist?: boolean; recordUndo?: boolean } = {},
  ): void {
    const updates: Record<string, { x: number; y: number }> = {};
    for (const uid of uids) {
      const box = this.state.nodes[uid];
      if (!box) continue;
      updates[uid] = { x: box.x + dx, y: box.y + dy };
    }
    this.setNodesPositions(updates, {
      snap: opts.snap ?? false,
      persist: opts.persist !== false,
      recordUndo: opts.recordUndo,
    });
  }

  setNodePosition(
    uid: string,
    x: number,
    y: number,
    opts: { snap?: boolean; persist?: boolean; recordUndo?: boolean } = {},
  ): void {
    this.setNodesPositions({ [uid]: { x, y } }, { snap: opts.snap, persist: opts.persist, recordUndo: opts.recordUndo });
  }

  /** 回退最近一次 recordUndo 的批量布局；返回是否有可回退项。 */
  undoLastLayoutBatch(): boolean {
    const previous = this.layoutUndoStack.pop();
    if (!previous) return false;
    this.layoutRedoStack.push({ nodes: { ...this.state.nodes }, at: nextCanvasHistoryClock() });
    while (this.layoutRedoStack.length > MAX_LAYOUT_UNDO) this.layoutRedoStack.shift();
    for (const uid of Object.keys(previous.nodes)) this.dirtyNodeUids.add(uid);
    this.state = { ...this.state, nodes: { ...previous.nodes } };
    this.emit();
    this.scheduleSave();
    return true;
  }

  /** 重做最近一次被撤销的布局调整；返回是否有可重做项。 */
  redoLastLayoutBatch(): boolean {
    const next = this.layoutRedoStack.pop();
    if (!next) return false;
    this.layoutUndoStack.push({ nodes: { ...this.state.nodes }, at: nextCanvasHistoryClock() });
    while (this.layoutUndoStack.length > MAX_LAYOUT_UNDO) this.layoutUndoStack.shift();
    for (const uid of Object.keys(next.nodes)) this.dirtyNodeUids.add(uid);
    this.state = { ...this.state, nodes: { ...next.nodes } };
    this.emit();
    this.scheduleSave();
    return true;
  }

  canUndoLayout(): boolean {
    return this.layoutUndoStack.length > 0;
  }

  canRedoLayout(): boolean {
    return this.layoutRedoStack.length > 0;
  }

  clearRedo(): void {
    this.layoutRedoStack = [];
  }

  peekLastUndoTimestamp(): number | null {
    return this.layoutUndoStack.length > 0 ? this.layoutUndoStack[this.layoutUndoStack.length - 1]!.at : null;
  }

  peekLastRedoTimestamp(): number | null {
    return this.layoutRedoStack.length > 0 ? this.layoutRedoStack[this.layoutRedoStack.length - 1]!.at : null;
  }

  private pushLayoutUndo(): void {
    this.layoutUndoStack.push({ nodes: { ...this.state.nodes }, at: nextCanvasHistoryClock() });
    while (this.layoutUndoStack.length > MAX_LAYOUT_UNDO) this.layoutUndoStack.shift();
    this.layoutRedoStack = [];
  }

  setViewport(viewport: Viewport): void {
    this.state = { ...this.state, viewport };
    this.emit();
  }

  setGroups(groups: NonNullable<Layout["groups"]>): void {
    this.state = { ...this.state, groups: { ...groups } };
    this.dirtyGroups = true;
    this.emit();
    this.scheduleSave();
  }

  /** 新增或更新画布分组框（纯视觉布局层，落 graph.save_layout，不污染拓扑版本）。 */
  upsertGroup(group: LayoutGroup, opts: { persist?: boolean } = {}): void {
    if (!group.id) return;
    const nextGroup: LayoutGroup = {
      ...group,
      rect: { ...group.rect },
    };
    this.state = {
      ...this.state,
      groups: { ...this.state.groups, [group.id]: nextGroup },
    };
    if (opts.persist !== false) this.dirtyGroups = true;
    this.emit();
    if (opts.persist !== false) this.scheduleSave();
  }

  /** 删除画布分组框（不删除框内节点）。 */
  removeGroup(groupId: string, opts: { persist?: boolean } = {}): void {
    if (!(groupId in this.state.groups)) return;
    const nextGroups = { ...this.state.groups };
    delete nextGroups[groupId];
    this.state = { ...this.state, groups: nextGroups };
    if (opts.persist !== false) this.dirtyGroups = true;
    this.emit();
    if (opts.persist !== false) this.scheduleSave();
  }

  /** 分组框与框内节点原子联动平移：单次 emit + 单次持久化，零浮点漂移。 */
  moveGroupWithNodes(
    groupId: string,
    dx: number,
    dy: number,
    enclosedNodeUids: readonly string[],
    opts: { snap?: boolean; persist?: boolean; recordUndo?: boolean } = {},
  ): void {
    const existingGroup = this.state.groups[groupId];
    if (!existingGroup) return;
    if (dx === 0 && dy === 0) return;
    if (opts.recordUndo) this.pushLayoutUndo();

    const nextRect = {
      ...existingGroup.rect,
      x: opts.snap ? snap(existingGroup.rect.x + dx) : existingGroup.rect.x + dx,
      y: opts.snap ? snap(existingGroup.rect.y + dy) : existingGroup.rect.y + dy,
    };
    const actualDx = nextRect.x - existingGroup.rect.x;
    const actualDy = nextRect.y - existingGroup.rect.y;
    const nextNodes: Record<string, LayoutEntry> = { ...this.state.nodes };
    const seen = new Set<string>();
    for (const uid of enclosedNodeUids) {
      if (seen.has(uid)) continue;
      seen.add(uid);
      const box = nextNodes[uid];
      if (!box) continue;
      nextNodes[uid] = {
        ...box,
        x: opts.snap ? snap(box.x + actualDx) : box.x + actualDx,
        y: opts.snap ? snap(box.y + actualDy) : box.y + actualDy,
      };
      if (opts.persist !== false) this.dirtyNodeUids.add(uid);
    }
    this.state = {
      ...this.state,
      nodes: nextNodes,
      groups: {
        ...this.state.groups,
        [groupId]: { ...existingGroup, rect: nextRect },
      },
    };
    if (opts.persist !== false) this.dirtyGroups = true;
    this.emit();
    if (opts.persist !== false) this.scheduleSave();
  }

  fit(): void {
    this.setViewport({ tx: 0, ty: 0, scale: 1 });
  }

  private scheduleSave(): void {
    this.dirty = true;
    if (!this.onSave) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.debounceMs);
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.dirty || !this.onSave) return;
    const flushingUids = new Set(this.dirtyNodeUids);
    const flushingGroups = this.state.groups;
    const snapshot = this.toLayout();
    this.dirty = false;
    await this.onSave(snapshot);
    for (const uid of flushingUids) {
      // 若保存期间该节点未再次被本地更新（坐标引用一致），则移出脏集
      if (this.state.nodes[uid] === snapshot.nodes[uid]) {
        this.dirtyNodeUids.delete(uid);
      }
    }
    if (this.state.groups === flushingGroups) {
      this.dirtyGroups = false;
    }
  }

  toLayout(): Layout {
    return {
      schemaVersion: 1,
      graphId: this.state.graphId ?? "",
      nodes: { ...this.state.nodes },
      groups: { ...this.state.groups },
      viewport: { ...this.state.viewport },
    };
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.listeners.clear();
  }
}
