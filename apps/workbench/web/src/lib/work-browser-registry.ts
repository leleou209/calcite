/**
 * @calcite/workbench —— 工作浏览器（`builtin:work-browser`）挂载注册表。
 *
 * 设计目标：
 * 1. 纯 Web 模式与 Electron 桌面模式统一收敛：运行 SSE 的 `node_sustained` / `node_service_stopped`
 *    与可选桌面 IPC 全部写入同一份响应式注册表，不再依赖瞬时 `CustomEvent`；
 * 2. 彻底根治 `BrowserDock` 懒加载与主标签页切换时的挂载竞态：组件何时挂载都能立即同步当前存活的工作浏览器标签；
 * 3. 记录用户手动关闭的 `(runId, nodeUid)`，避免 `run.view` 轮询同步把刚关掉的标签重新弹出来。
 */

export type WorkBrowserDisplayMode = "dock_tab" | "standalone_window" | "headless";

export interface WorkBrowserTabEntry {
  tabId: string;
  nodeUid: string;
  url: string;
  title?: string;
  partition?: string;
  displayMode?: WorkBrowserDisplayMode;
  runId?: string;
  reloadSeq: number;
  mountedAt: number;
}

export interface WorkBrowserMountInput {
  nodeUid: string;
  tabId?: string;
  url: string;
  title?: string;
  partition?: string;
  displayMode?: WorkBrowserDisplayMode;
  runId?: string;
  /** 是否来自被动 `run.view` 状态同步（若用户已手动关闭则跳过自动重开）。 */
  fromViewSync?: boolean;
}

export type WorkBrowserRegistryListener = () => void;

const HTTP_URL_RE = /^https?:\/\//i;
const LOOPBACK_URL_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+(?:\/|$)/i;

function normalizeTabId(tabId: string | undefined, nodeUid: string): string {
  const clean = typeof tabId === "string" ? tabId.trim() : "";
  return clean || `work-browser:${nodeUid}`;
}

function dismissKey(runId: string | undefined, nodeUid: string): string {
  return `${runId ?? "*"}::${nodeUid}`;
}

/**
 * 判断某个 URL 是否属于「独立端口的本机回环地址」——适合在纯 Web 工作台里用
 * `sandbox="allow-scripts allow-same-origin ..."` 渲染交互式 `<iframe>`。
 *
 * 安全红线：严禁与工作台自身同 origin（同主机且同端口）的 URL 获得 `allow-same-origin`；
 * 不同端口在浏览器同源策略下天然与工作台跨域隔离，无法读取工作台 DOM / Cookie / Token，
 * 同时 iframe 内部可以正常调用自己同源的 `/__calcite_bridge__/*`（`window.calciteBridge`）。
 */
export function isCrossOriginLoopbackWorkBrowserUrl(
  rawUrl: string | undefined | null,
  hostOrigin?: string,
): boolean {
  const trimmed = String(rawUrl ?? "").trim();
  if (!LOOPBACK_URL_RE.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    const globalLoc = (globalThis as { location?: { origin?: string } }).location;
    const currentHostOrigin = hostOrigin ?? globalLoc?.origin;
    if (currentHostOrigin && parsed.origin === currentHostOrigin) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function extractWorkBrowserMountFromMeta(params: {
  runId?: string;
  nodeUid?: string;
  meta: unknown;
  fallbackTitle?: string;
}): WorkBrowserMountInput | null {
  const nodeUid = typeof params.nodeUid === "string" ? params.nodeUid.trim() : "";
  if (!nodeUid) return null;
  if (!params.meta || typeof params.meta !== "object") return null;
  const meta = params.meta as Record<string, unknown>;
  const rawUrl = typeof meta.url === "string" ? meta.url.trim() : "";
  if (!rawUrl || !HTTP_URL_RE.test(rawUrl)) return null;

  const isWorkBrowser =
    meta.kind === "work_browser" ||
    typeof meta.displayMode === "string" ||
    (typeof meta.tabId === "string" && meta.tabId.startsWith("work-browser:"));
  if (!isWorkBrowser) return null;

  const displayMode =
    meta.displayMode === "dock_tab" ||
    meta.displayMode === "standalone_window" ||
    meta.displayMode === "headless"
      ? meta.displayMode
      : "dock_tab";

  // 后台隐藏校验节点绝不自动弹出前台标签页
  if (displayMode === "headless") return null;

  const title =
    (typeof meta.title === "string" && meta.title.trim()) ||
    (typeof params.fallbackTitle === "string" && params.fallbackTitle.trim()) ||
    nodeUid;
  const partition =
    typeof meta.partition === "string" && meta.partition.trim() ? meta.partition.trim() : undefined;
  const tabId =
    typeof meta.tabId === "string" && meta.tabId.trim()
      ? meta.tabId.trim()
      : `work-browser:${nodeUid}`;

  return {
    nodeUid,
    tabId,
    url: rawUrl,
    title,
    displayMode,
    ...(partition ? { partition } : {}),
    ...(params.runId ? { runId: params.runId } : {}),
  };
}

class WorkBrowserRegistryStore {
  private readonly entries = new Map<string, WorkBrowserTabEntry>();
  private readonly dismissed = new Set<string>();
  private readonly listeners = new Set<WorkBrowserRegistryListener>();
  private snapshotCache: readonly WorkBrowserTabEntry[] = [];

  private emit(): void {
    this.snapshotCache = Array.from(this.entries.values());
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (err) {
        console.debug("[work-browser-registry] listener error:", err);
      }
    }
  }

  subscribe(listener: WorkBrowserRegistryListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  list(): readonly WorkBrowserTabEntry[] {
    return this.snapshotCache;
  }

  get(tabId: string): WorkBrowserTabEntry | undefined {
    return this.entries.get(tabId);
  }

  getByNodeUid(nodeUid: string): WorkBrowserTabEntry | undefined {
    const direct = this.entries.get(`work-browser:${nodeUid}`);
    if (direct) return direct;
    for (const entry of this.entries.values()) {
      if (entry.nodeUid === nodeUid) return entry;
    }
    return undefined;
  }

  mount(input: WorkBrowserMountInput): { entry: WorkBrowserTabEntry | null; opened: boolean } {
    const cleanUrl = input.url.trim();
    if (!HTTP_URL_RE.test(cleanUrl)) return { entry: null, opened: false };
    const tabId = normalizeTabId(input.tabId, input.nodeUid);
    const dKey = dismissKey(input.runId, input.nodeUid);

    if (input.fromViewSync && (this.dismissed.has(dKey) || this.dismissed.has(dismissKey(undefined, input.nodeUid)))) {
      return { entry: null, opened: false };
    }

    // 显式新挂载（如再次执行 / 热重载）解除此前的手动关闭标记
    if (!input.fromViewSync) {
      this.dismissed.delete(dKey);
      this.dismissed.delete(dismissKey(undefined, input.nodeUid));
    }

    const now = Date.now();
    const prev = this.entries.get(tabId);
    if (prev) {
      const sameUrl = prev.url === cleanUrl;
      const sameRun = !input.runId || !prev.runId || prev.runId === input.runId;
      const isDuplicateBurst = sameUrl && sameRun && now - prev.mountedAt < 1_500;
      const shouldReload = !input.fromViewSync && !isDuplicateBurst;
      const updated: WorkBrowserTabEntry = {
        ...prev,
        url: cleanUrl,
        ...(input.title ? { title: input.title } : {}),
        ...(input.partition ? { partition: input.partition } : {}),
        ...(input.displayMode ? { displayMode: input.displayMode } : {}),
        ...(input.runId ? { runId: input.runId } : {}),
        reloadSeq: shouldReload ? prev.reloadSeq + 1 : prev.reloadSeq,
        mountedAt: shouldReload ? now : prev.mountedAt,
      };
      const changed =
        updated.url !== prev.url ||
        updated.title !== prev.title ||
        updated.partition !== prev.partition ||
        updated.displayMode !== prev.displayMode ||
        updated.runId !== prev.runId ||
        updated.reloadSeq !== prev.reloadSeq;
      if (changed) {
        this.entries.set(tabId, updated);
        this.emit();
      }
      return { entry: updated, opened: false };
    }

    const created: WorkBrowserTabEntry = {
      tabId,
      nodeUid: input.nodeUid,
      url: cleanUrl,
      ...(input.title ? { title: input.title } : {}),
      ...(input.partition ? { partition: input.partition } : {}),
      ...(input.displayMode ? { displayMode: input.displayMode } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
      reloadSeq: 1,
      mountedAt: now,
    };
    this.entries.set(tabId, created);
    this.emit();
    return { entry: created, opened: true };
  }

  reload(tabIdOrNodeUid: string, url?: string): WorkBrowserTabEntry | null {
    const existing = this.entries.get(tabIdOrNodeUid) ?? this.getByNodeUid(tabIdOrNodeUid);
    if (!existing) return null;
    const nextUrl = typeof url === "string" && HTTP_URL_RE.test(url.trim()) ? url.trim() : existing.url;
    const updated: WorkBrowserTabEntry = {
      ...existing,
      url: nextUrl,
      reloadSeq: existing.reloadSeq + 1,
      mountedAt: Date.now(),
    };
    this.entries.set(existing.tabId, updated);
    this.emit();
    return updated;
  }

  unmount(tabIdOrNodeUid: string, opts?: { dismissedByUser?: boolean }): WorkBrowserTabEntry | null {
    const existing = this.entries.get(tabIdOrNodeUid) ?? this.getByNodeUid(tabIdOrNodeUid);
    if (!existing) return null;
    if (opts?.dismissedByUser) {
      this.dismissed.add(dismissKey(existing.runId, existing.nodeUid));
    }
    this.entries.delete(existing.tabId);
    this.emit();
    return existing;
  }

  clearForRun(runId: string): string[] {
    const removed: string[] = [];
    for (const [tabId, entry] of this.entries.entries()) {
      if (entry.runId === runId) {
        this.entries.delete(tabId);
        removed.push(tabId);
      }
    }
    for (const key of [...this.dismissed]) {
      if (key.startsWith(`${runId}::`)) this.dismissed.delete(key);
    }
    if (removed.length > 0) this.emit();
    return removed;
  }

  reset(): void {
    this.entries.clear();
    this.dismissed.clear();
    this.emit();
  }
}

export const workBrowserRegistry = new WorkBrowserRegistryStore();
