/**
 * @calcite/node-agent/environment —— 受控单实例应用网关与事务租约调度器（ControlledAppGateway）。
 *
 * 解决多 Agent 并发控制同一个单实例桌面应用（如微信 / 网易云音乐 / ZCode）时的三大核心问题：
 * 1. **防交错发错人（事务级排他锁）**：
 *    按完整业务事务持有 `app:<appKey>` 排他写租约（支持优先级队列、同 Agent 可重入、TTL 自动释放、节点结束兜底释放），
 *    杜绝 Agent A 刚搜完会话、Agent B 插队切窗导致消息发错人；
 * 2. **防跨应用剪贴板/前台踩踏（分级锁键 + 规范锁序）**：
 *    - 跨应用后台 UIA（如 ZCode 与 网易云音乐）锁键互异，100% 真并行；
 *    - 仅在 `delivery_mode:"foreground"`、`bring_to_front`、`clipboard_write` 或 `holdClipboard:true` 事务期间，
 *      严格按规范顺序 `app:*` → `host:clipboard` → `host:win32-input` 申请全局键鼠/剪贴板锁，数学上杜绝死锁；
 * 3. **多读并发共享与短时帧合并（Shared Read Coalescing）**：
 *    多个只读观测 Agent 并发读同一窗口时，在短 TTL（默认 1200ms）内合并为单次真实 WGC/UIA 采集；
 *    任意写操作立即使目标应用读缓存失效，保证后验验真始终读到最新真实画面。
 */
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";

export type AppLeasePriority = "high" | "normal" | "low";

export interface AppLeaseRecord {
  leaseId: string;
  lockKey: string;
  appKey: string;
  agentId: string;
  reason?: string;
  priority: AppLeasePriority;
  holdClipboard: boolean;
  acquiredAt: number;
  expiresAt: number;
  explicit: boolean;
}

export interface AppGatewayAuditEvent {
  seq: number;
  at: number;
  kind:
    | "lease_acquired"
    | "lease_queued"
    | "lease_released"
    | "lease_expired"
    | "read_coalesced"
    | "cache_invalidated"
    | "rejected_emergency_stop";
  lockKey: string;
  agentId: string;
  detail?: string;
}

export interface ControlledAppGatewayOptions {
  /** 显式事务写租约默认 TTL（毫秒，默认 45_000）。 */
  defaultLeaseTtlMs?: number;
  /** 隐式单次写调用锁默认 TTL（毫秒，默认 30_000）。 */
  implicitLockTtlMs?: number;
  /** 只读观测合并缓存 TTL（毫秒，默认 1_200；设 0 可禁用）。 */
  readCacheTtlMs?: number;
  /** 全局急停探针（返回 true 时拒绝所有新写锁与排队写请求）。 */
  isEmergencyStopped?: () => boolean;
  /** 可选时钟注入（便于确定性单元测试）。 */
  now?: () => number;
}

export interface AcquireAppLeaseInput {
  app: string;
  agentId: string;
  reason?: string;
  priority?: AppLeasePriority;
  ttlMs?: number;
  /** 是否同时锁定宿主机剪贴板（微信等依赖 clipboard_write + Ctrl+V 的事务建议为 true）。 */
  holdClipboard?: boolean;
  signal?: AbortSignal;
}

export interface AppGatewayStatusSnapshot {
  activeLeases: AppLeaseRecord[];
  queues: Record<string, Array<{ agentId: string; priority: AppLeasePriority; enqueuedAt: number; reason?: string }>>;
  knownPidBindings: Record<string, string>;
  stats: {
    totalAcquires: number;
    totalQueued: number;
    totalCoalescedReads: number;
    totalCacheInvalidations: number;
    totalExpired: number;
  };
  recentAudit: AppGatewayAuditEvent[];
}

interface LockWaiter {
  lockKey: string;
  appKey: string;
  agentId: string;
  priority: AppLeasePriority;
  priorityRank: number;
  enqueuedAt: number;
  reason?: string;
  holdClipboard: boolean;
  ttlMs: number;
  explicit: boolean;
  resolve: (lease: AppLeaseRecord) => void;
  reject: (err: Error) => void;
  onAbort?: () => void;
  signal?: AbortSignal;
}

interface ReadCacheEntry {
  appKey: string;
  expiresAt: number;
  promise: Promise<unknown>;
  settled: boolean;
}

const PRIORITY_RANK: Record<AppLeasePriority, number> = {
  high: 0,
  normal: 1,
  low: 2,
};

const READ_ONLY_CUA_TOOLS = new Set([
  "list_apps",
  "list_windows",
  "get_window_state",
  "get_accessibility_tree",
  "get_desktop_state",
  "get_screen_size",
  "get_cursor_position",
  "parse_visual_regions",
  "verify_state",
  "health_report",
  "check_permissions",
  "get_config",
  "get_guide",
  "get_session",
  "list_sessions",
  "get_recording_state",
  "get_agent_cursor_state",
  "clipboard_read",
  "debug_window_info",
  "zoom",
  "page",
]);

const COALESCEABLE_READ_TOOLS = new Set([
  "list_windows",
  "get_window_state",
  "get_accessibility_tree",
]);

const MUTATING_CUA_TOOLS = new Set([
  "click",
  "double_click",
  "right_click",
  "drag",
  "type_text",
  "press_key",
  "hotkey",
  "set_value",
  "scroll",
  "invoke_menu",
  "run_steps",
  "run_script",
  "replay_trajectory",
  "bring_to_front",
  "set_window_frame",
  "launch_app",
  "kill_app",
  "clipboard_write",
  "move_cursor",
]);

const APP_ALIASES: Record<string, string> = {
  "微信": "weixin",
  "wechat": "weixin",
  "wechat4": "weixin",
  "weixin": "weixin",
  "weixin.exe": "weixin",
  "网易云音乐": "cloudmusic",
  "网易云": "cloudmusic",
  "netease": "cloudmusic",
  "netease-cloud-music": "cloudmusic",
  "cloudmusic": "cloudmusic",
  "cloudmusic.exe": "cloudmusic",
  "1f8b0f94.122165ae053f_j2p0p5q0044a6!cloudmusic": "cloudmusic",
  "zcode": "zcode",
  "zcode.exe": "zcode",
  "dev.zcode.app": "zcode",
  "方解石": "calcite",
  "calcite": "calcite",
};

/** 将应用名、进程名、AUMID 或中文别名归一化为稳定的 `appKey`（如 `weixin`、`cloudmusic`、`zcode`）。 */
export function normalizeAppKey(raw: string): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "unknown";
  const lower = trimmed.toLowerCase();
  const direct = APP_ALIASES[lower];
  if (direct) return direct;
  // 若传入路径，取文件名
  const base = lower.split(/[\\/]/).pop() ?? lower;
  if (APP_ALIASES[base]) return APP_ALIASES[base]!;
  const noExe = base.replace(/\.exe$/i, "");
  if (APP_ALIASES[noExe]) return APP_ALIASES[noExe]!;
  // 处理含 ! 的 AUMID（取后缀应用标识）
  if (noExe.includes("!")) {
    const suffix = noExe.split("!").pop() ?? noExe;
    if (APP_ALIASES[suffix]) return APP_ALIASES[suffix]!;
    return suffix.replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, "-") || "unknown";
  }
  const slug = noExe
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "unknown";
}

function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`).join(",")}}`;
}

function extractTextFromMcpRaw(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (!raw || typeof raw !== "object") return "";
  const rec = raw as { content?: Array<{ type?: string; text?: string }> };
  if (!Array.isArray(rec.content)) return "";
  return rec.content
    .filter((c) => c?.type === "text" && typeof c.text === "string")
    .map((c) => c.text!)
    .join("\n");
}

function needsForegroundInputLock(toolName: string, args: Record<string, unknown>): boolean {
  if (toolName === "bring_to_front") return true;
  if (args.delivery_mode === "foreground") return true;
  if (args.scope === "desktop") return true;
  if (toolName === "run_steps" && Array.isArray(args.steps)) {
    for (const step of args.steps) {
      if (!step || typeof step !== "object") continue;
      const s = step as Record<string, unknown>;
      const stepArgs = (s.args && typeof s.args === "object" ? (s.args as Record<string, unknown>) : s);
      if (stepArgs.delivery_mode === "foreground" || stepArgs.scope === "desktop") {
        return true;
      }
    }
  }
  return false;
}

export class ControlledAppGateway {
  private readonly opts: ControlledAppGatewayOptions;
  private readonly activeLeases = new Map<string, AppLeaseRecord>();
  private readonly expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly waitQueues = new Map<string, LockWaiter[]>();
  private readonly pidToApp = new Map<number, string>();
  private readonly windowToApp = new Map<number, string>();
  private readonly readCache = new Map<string, ReadCacheEntry>();
  private readonly auditLog: AppGatewayAuditEvent[] = [];
  private leaseSeq = 0;
  private auditSeq = 0;

  private totalAcquires = 0;
  private totalQueued = 0;
  private totalCoalescedReads = 0;
  private totalCacheInvalidations = 0;
  private totalExpired = 0;

  constructor(opts: ControlledAppGatewayOptions = {}) {
    this.opts = opts;
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private assertNotStopped(lockKey: string, agentId: string): void {
    if (this.opts.isEmergencyStopped?.()) {
      this.recordAudit("rejected_emergency_stop", lockKey, agentId, "desktop emergency stop active");
      throw new Error(`ControlledAppGateway: 全局桌面急停已激活，拒绝获取 ${lockKey} 写租约。`);
    }
  }

  private recordAudit(
    kind: AppGatewayAuditEvent["kind"],
    lockKey: string,
    agentId: string,
    detail?: string,
  ): void {
    this.auditLog.push({
      seq: ++this.auditSeq,
      at: this.now(),
      kind,
      lockKey,
      agentId,
      ...(detail ? { detail } : {}),
    });
    if (this.auditLog.length > 200) {
      this.auditLog.splice(0, this.auditLog.length - 200);
    }
  }

  /** 记录 pid / window_id 与归一化 appKey 的映射，供后续仅传 pid/window_id 的调用精准归属锁键。 */
  bindProcess(appNameOrKey: string, pid?: number, windowId?: number): string {
    const appKey = normalizeAppKey(appNameOrKey);
    if (appKey !== "unknown") {
      if (typeof pid === "number" && Number.isFinite(pid) && pid > 0) {
        this.pidToApp.set(pid, appKey);
      }
      if (typeof windowId === "number" && Number.isFinite(windowId) && windowId > 0) {
        this.windowToApp.set(windowId, appKey);
      }
    }
    return appKey;
  }

  /** 从 cua-driver 的 list_windows / launch_app 文本输出自动学习 pid & window_id → appKey 绑定。 */
  learnBindingsFromOutput(toolName: string, args: Record<string, unknown>, rawResult: unknown): void {
    const text = extractTextFromMcpRaw(rawResult);
    if (!text) return;
    if (toolName === "list_windows") {
      // 格式例：- Weixin.exe (pid 37244) "微信" [window_id: 58918686]
      const lineRe = /^-\s+([^\s(]+)\s+\(pid\s+(\d+)\).*?\[window_id:\s*(\d+)\]/gm;
      let m: RegExpExecArray | null;
      while ((m = lineRe.exec(text)) !== null) {
        this.bindProcess(m[1]!, Number(m[2]), Number(m[3]));
      }
    } else if (toolName === "launch_app") {
      // 格式例：✅ Launched 1F8B0F94...CLOUDMUSIC (pid 35056) in background.
      const m = text.match(/Launched\s+([^\s(]+)\s+\(pid\s+(\d+)\)/i);
      const hint = String(args.name ?? args.aumid ?? args.path ?? args.bundle_id ?? m?.[1] ?? "");
      if (m && hint) {
        this.bindProcess(hint, Number(m[2]));
      }
    }
  }

  /** 根据工具名与参数推导目标应用的归一化 appKey。 */
  resolveAppKeyFromCall(toolName: string, args: Record<string, unknown>, agentId: string): string {
    const directHint = args.app ?? args.name ?? args.aumid ?? args.bundle_id ?? args.path ?? args.window;
    if (typeof directHint === "string" && directHint.trim()) {
      return normalizeAppKey(directHint);
    }
    const target = args.target && typeof args.target === "object" ? (args.target as Record<string, unknown>) : undefined;
    const pid = typeof args.pid === "number" ? args.pid : typeof target?.pid === "number" ? target.pid : undefined;
    const wid =
      typeof args.window_id === "number"
        ? args.window_id
        : typeof target?.window_id === "number"
          ? target.window_id
          : undefined;
    if (wid !== undefined && this.windowToApp.has(wid)) {
      return this.windowToApp.get(wid)!;
    }
    if (pid !== undefined && this.pidToApp.has(pid)) {
      return this.pidToApp.get(pid)!;
    }
    if (pid !== undefined) {
      return `pid-${pid}`;
    }
    // 若调用方已持有某个显式 app:* 租约（例如在事务中调用 clipboard_write），复用该租约对应的 appKey
    for (const lease of this.activeLeases.values()) {
      if (lease.explicit && lease.agentId === agentId && lease.lockKey.startsWith("app:")) {
        return lease.appKey;
      }
    }
    if (toolName === "clipboard_write") return "clipboard";
    return "desktop";
  }

  /** 获取单个锁键的独占租约（同 Agent 已持有则可重入直接返回）。 */
  private async acquireLockKey(params: {
    lockKey: string;
    appKey: string;
    agentId: string;
    priority: AppLeasePriority;
    ttlMs: number;
    reason?: string;
    holdClipboard: boolean;
    explicit: boolean;
    signal?: AbortSignal;
  }): Promise<{ lease: AppLeaseRecord; reentrant: boolean }> {
    this.assertNotStopped(params.lockKey, params.agentId);

    const existing = this.activeLeases.get(params.lockKey);
    const now = this.now();
    if (existing && existing.expiresAt <= now) {
      this.expireLease(params.lockKey, existing.leaseId);
    }

    const current = this.activeLeases.get(params.lockKey);
    if (current && current.agentId === params.agentId) {
      // 同 Agent 重入：顺延租约过期时间，保持事务不断裂
      current.expiresAt = Math.max(current.expiresAt, now + params.ttlMs);
      this.armExpiryTimer(current);
      return { lease: { ...current }, reentrant: true };
    }

    if (!current) {
      const lease = this.grantLease(params);
      return { lease: { ...lease }, reentrant: false };
    }

    if (params.signal?.aborted) {
      throw new Error(`Aborted while waiting for lock ${params.lockKey}`);
    }

    this.totalQueued += 1;
    this.recordAudit(
      "lease_queued",
      params.lockKey,
      params.agentId,
      `waiting behind ${current.agentId} (priority=${params.priority})`,
    );

    const lease = await new Promise<AppLeaseRecord>((resolve, reject) => {
      const queue = this.waitQueues.get(params.lockKey) ?? [];
      const waiter: LockWaiter = {
        lockKey: params.lockKey,
        appKey: params.appKey,
        agentId: params.agentId,
        priority: params.priority,
        priorityRank: PRIORITY_RANK[params.priority],
        enqueuedAt: this.now(),
        reason: params.reason,
        holdClipboard: params.holdClipboard,
        ttlMs: params.ttlMs,
        explicit: params.explicit,
        resolve,
        reject,
        signal: params.signal,
      };
      if (params.signal) {
        const onAbort = () => {
          const q = this.waitQueues.get(params.lockKey);
          if (q) {
            const idx = q.indexOf(waiter);
            if (idx >= 0) q.splice(idx, 1);
          }
          reject(new Error(`Aborted while waiting for lock ${params.lockKey}`));
        };
        waiter.onAbort = onAbort;
        params.signal.addEventListener("abort", onAbort, { once: true });
      }
      // 按优先级插入，同优先级保持 FIFO
      let insertIdx = queue.length;
      for (let i = 0; i < queue.length; i += 1) {
        if (waiter.priorityRank < queue[i]!.priorityRank) {
          insertIdx = i;
          break;
        }
      }
      queue.splice(insertIdx, 0, waiter);
      this.waitQueues.set(params.lockKey, queue);
    });
    return { lease: { ...lease }, reentrant: false };
  }

  private grantLease(params: {
    lockKey: string;
    appKey: string;
    agentId: string;
    priority: AppLeasePriority;
    ttlMs: number;
    reason?: string;
    holdClipboard: boolean;
    explicit: boolean;
  }): AppLeaseRecord {
    const now = this.now();
    const lease: AppLeaseRecord = {
      leaseId: `al_${++this.leaseSeq}`,
      lockKey: params.lockKey,
      appKey: params.appKey,
      agentId: params.agentId,
      ...(params.reason ? { reason: params.reason } : {}),
      priority: params.priority,
      holdClipboard: params.holdClipboard,
      acquiredAt: now,
      expiresAt: now + Math.max(500, params.ttlMs),
      explicit: params.explicit,
    };
    this.activeLeases.set(params.lockKey, lease);
    this.totalAcquires += 1;
    this.armExpiryTimer(lease);
    this.recordAudit(
      "lease_acquired",
      params.lockKey,
      params.agentId,
      `${lease.leaseId}${params.reason ? ` (${params.reason})` : ""}`,
    );
    return lease;
  }

  private armExpiryTimer(lease: AppLeaseRecord): void {
    const prev = this.expiryTimers.get(lease.lockKey);
    if (prev) clearTimeout(prev);
    const delay = Math.max(50, lease.expiresAt - this.now());
    const timer = setTimeout(() => {
      this.expireLease(lease.lockKey, lease.leaseId);
    }, delay);
    timer.unref?.();
    this.expiryTimers.set(lease.lockKey, timer);
  }

  private expireLease(lockKey: string, leaseId: string): void {
    const cur = this.activeLeases.get(lockKey);
    if (!cur || cur.leaseId !== leaseId) return;
    this.totalExpired += 1;
    this.recordAudit("lease_expired", lockKey, cur.agentId, leaseId);
    this.releaseLockKey(lockKey, leaseId);
  }

  private releaseLockKey(lockKey: string, leaseId?: string, agentId?: string): boolean {
    const cur = this.activeLeases.get(lockKey);
    if (!cur) return false;
    if (leaseId && cur.leaseId !== leaseId) return false;
    if (agentId && cur.agentId !== agentId) return false;

    const timer = this.expiryTimers.get(lockKey);
    if (timer) {
      clearTimeout(timer);
      this.expiryTimers.delete(lockKey);
    }
    this.activeLeases.delete(lockKey);
    this.recordAudit("lease_released", lockKey, cur.agentId, cur.leaseId);
    this.pumpQueue(lockKey);
    return true;
  }

  private pumpQueue(lockKey: string): void {
    if (this.activeLeases.has(lockKey)) return;
    const queue = this.waitQueues.get(lockKey);
    if (!queue || queue.length === 0) return;

    while (queue.length > 0) {
      const next = queue.shift()!;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener("abort", next.onAbort);
      }
      if (next.signal?.aborted) {
        continue;
      }
      if (this.opts.isEmergencyStopped?.()) {
        this.recordAudit("rejected_emergency_stop", lockKey, next.agentId, "queued request rejected on emergency stop");
        next.reject(new Error(`ControlledAppGateway: 全局桌面急停已激活，排队锁 ${lockKey} 已中止。`));
        continue;
      }
      const granted = this.grantLease({
        lockKey: next.lockKey,
        appKey: next.appKey,
        agentId: next.agentId,
        priority: next.priority,
        ttlMs: next.ttlMs,
        reason: next.reason,
        holdClipboard: next.holdClipboard,
        explicit: next.explicit,
      });
      next.resolve(granted);
      return;
    }
  }

  /**
   * 显式申请某受控应用的事务级独占写租约（规范锁序：`app:<appKey>` → 可选 `host:clipboard`）。
   */
  async acquireAppLease(input: AcquireAppLeaseInput): Promise<AppLeaseRecord> {
    const appKey = normalizeAppKey(input.app);
    const lockKey = `app:${appKey}`;
    const priority = input.priority ?? "normal";
    const ttlMs = Math.max(1_000, Math.min(180_000, Math.round(input.ttlMs ?? this.opts.defaultLeaseTtlMs ?? 45_000)));
    const holdClipboard = Boolean(input.holdClipboard);

    const { lease, reentrant } = await this.acquireLockKey({
      lockKey,
      appKey,
      agentId: input.agentId,
      priority,
      ttlMs,
      reason: input.reason,
      holdClipboard,
      explicit: true,
      signal: input.signal,
    });

    if (holdClipboard) {
      try {
        await this.acquireLockKey({
          lockKey: "host:clipboard",
          appKey,
          agentId: input.agentId,
          priority,
          ttlMs,
          reason: `clipboard for ${lockKey}`,
          holdClipboard: true,
          explicit: true,
          signal: input.signal,
        });
        const live = this.activeLeases.get(lockKey);
        if (live) live.holdClipboard = true;
      } catch (err) {
        if (!reentrant) {
          this.releaseLockKey(lockKey, lease.leaseId);
        }
        throw err;
      }
    }

    return { ...(this.activeLeases.get(lockKey) ?? lease) };
  }

  /** 释放显式事务租约（同步释放该 Agent 持有的关联 `host:clipboard` 锁）。 */
  releaseAppLease(params: { agentId: string; app?: string; leaseId?: string }): { released: string[] } {
    const released: string[] = [];
    if (params.app) {
      const lockKey = `app:${normalizeAppKey(params.app)}`;
      const cur = this.activeLeases.get(lockKey);
      if (cur && cur.agentId === params.agentId && (!params.leaseId || cur.leaseId === params.leaseId)) {
        if (cur.holdClipboard) {
          if (this.releaseLockKey("host:clipboard", undefined, params.agentId)) {
            released.push("host:clipboard");
          }
        }
        if (this.releaseLockKey(lockKey, cur.leaseId)) {
          released.push(lockKey);
        }
      }
      return { released };
    }
    if (params.leaseId) {
      for (const [lockKey, cur] of [...this.activeLeases.entries()]) {
        if (cur.leaseId === params.leaseId && cur.agentId === params.agentId) {
          if (cur.holdClipboard && this.releaseLockKey("host:clipboard", undefined, params.agentId)) {
            released.push("host:clipboard");
          }
          if (this.releaseLockKey(lockKey, cur.leaseId)) {
            released.push(lockKey);
          }
        }
      }
      return { released };
    }
    return this.releaseAllForAgent(params.agentId);
  }

  /** 节点退出或崩溃时自动释放该 Agent 持有的全部锁，彻底杜绝死锁。 */
  releaseAllForAgent(agentId: string): { released: string[] } {
    const released: string[] = [];
    // 按锁序反序释放：host:win32-input → host:clipboard → app:*
    const keys = [...this.activeLeases.keys()].sort((a, b) => {
      const rank = (k: string) => (k === "host:win32-input" ? 0 : k === "host:clipboard" ? 1 : 2);
      return rank(a) - rank(b);
    });
    for (const lockKey of keys) {
      const cur = this.activeLeases.get(lockKey);
      if (cur && cur.agentId === agentId) {
        if (this.releaseLockKey(lockKey, cur.leaseId)) {
          released.push(lockKey);
        }
      }
    }
    return { released };
  }

  /** 全局急停触发时立刻拒绝全部排队中的写请求。 */
  rejectAllQueued(reason = "emergency-stop"): number {
    let rejected = 0;
    for (const [lockKey, queue] of this.waitQueues.entries()) {
      while (queue.length > 0) {
        const w = queue.shift()!;
        if (w.signal && w.onAbort) {
          w.signal.removeEventListener("abort", w.onAbort);
        }
        this.recordAudit("rejected_emergency_stop", lockKey, w.agentId, reason);
        w.reject(new Error(`ControlledAppGateway: 全局急停 (${reason})，已中止排队请求。`));
        rejected += 1;
      }
    }
    return rejected;
  }

  /** 使指定应用的短时只读缓存失效（传 "*" 清空全部）。 */
  invalidateReadCache(appKey: string, agentId: string): void {
    let removed = 0;
    for (const [cacheKey, entry] of this.readCache.entries()) {
      if (appKey === "*" || entry.appKey === appKey || entry.appKey === "*") {
        this.readCache.delete(cacheKey);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.totalCacheInvalidations += removed;
      this.recordAudit("cache_invalidated", `app:${appKey}`, agentId, `${removed} entry(s)`);
    }
  }

  /**
   * 拦截并协调单次 `cua-driver` MCP 工具调用：
   * - 只读调用：并发放行 + 短 TTL 合并；
   * - 写调用：按规范锁序自动持有 `app:<appKey>`（可重入）→ 可选 `host:clipboard` → 可选 `host:win32-input`，写后清缓存。
   */
  async runCuaTool<T>(params: {
    agentId: string;
    toolName: string;
    args: Record<string, unknown>;
    signal?: AbortSignal;
    invoke: () => Promise<T>;
  }): Promise<T> {
    const { agentId, toolName, args, signal, invoke } = params;
    const appKey = this.resolveAppKeyFromCall(toolName, args, agentId);

    // 1. 只读观测通道（并发不排队 + 短时帧/树合并）
    if (READ_ONLY_CUA_TOOLS.has(toolName)) {
      const readTtl = this.opts.readCacheTtlMs ?? 1_200;
      const canCoalesce = readTtl > 0 && COALESCEABLE_READ_TOOLS.has(toolName) && !args.since;
      if (canCoalesce) {
        const cacheKey = `${toolName}:${stableStringify(args)}`;
        const now = this.now();
        const hit = this.readCache.get(cacheKey);
        if (hit && hit.expiresAt > now) {
          this.totalCoalescedReads += 1;
          this.recordAudit("read_coalesced", `app:${appKey}`, agentId, toolName);
          return (await hit.promise) as T;
        }
        const pending = (async () => {
          const res = await invoke();
          this.learnBindingsFromOutput(toolName, args, res);
          return res;
        })();
        const entry: ReadCacheEntry = {
          appKey: toolName === "list_windows" ? "*" : appKey,
          expiresAt: now + readTtl,
          promise: pending,
          settled: false,
        };
        this.readCache.set(cacheKey, entry);
        pending
          .then(() => {
            entry.settled = true;
          })
          .catch(() => {
            if (this.readCache.get(cacheKey) === entry) {
              this.readCache.delete(cacheKey);
            }
          });
        return await pending;
      }

      const res = await invoke();
      this.learnBindingsFromOutput(toolName, args, res);
      return res;
    }

    // 2. 非明确写类且非只读的控制工具（如 set_config / start_session）直接透传
    if (!MUTATING_CUA_TOOLS.has(toolName)) {
      return await invoke();
    }

    // 3. 写/操控类通道：按规范锁序申请 app:* → host:clipboard → host:win32-input
    const implicitTtl = this.opts.implicitLockTtlMs ?? 30_000;
    const acquiredTemp: Array<{ lockKey: string; leaseId: string }> = [];
    const appLockKey = `app:${appKey}`;

    try {
      // 3a. 应用锁（clipboard_write 若未关联具体 app 则直接走 host:clipboard）
      if (appKey !== "clipboard") {
        const appAcquire = await this.acquireLockKey({
          lockKey: appLockKey,
          appKey,
          agentId,
          priority: "normal",
          ttlMs: implicitTtl,
          reason: `implicit ${toolName}`,
          holdClipboard: false,
          explicit: false,
          signal,
        });
        if (!appAcquire.reentrant) {
          acquiredTemp.push({ lockKey: appLockKey, leaseId: appAcquire.lease.leaseId });
        }
      }

      // 3b. 剪贴板锁（clipboard_write 或 ctrl+v 粘贴前保护系统剪贴板）
      if (toolName === "clipboard_write") {
        const cbAcquire = await this.acquireLockKey({
          lockKey: "host:clipboard",
          appKey,
          agentId,
          priority: "normal",
          ttlMs: implicitTtl,
          reason: `implicit ${toolName}`,
          holdClipboard: true,
          explicit: false,
          signal,
        });
        if (!cbAcquire.reentrant) {
          acquiredTemp.push({ lockKey: "host:clipboard", leaseId: cbAcquire.lease.leaseId });
        }
      }

      // 3c. 前台键鼠锁（仅当操作真的需要前台焦点或桌面坐标时才短暂持有）
      if (needsForegroundInputLock(toolName, args)) {
        const fgAcquire = await this.acquireLockKey({
          lockKey: "host:win32-input",
          appKey,
          agentId,
          priority: "normal",
          ttlMs: implicitTtl,
          reason: `foreground ${toolName}`,
          holdClipboard: false,
          explicit: false,
          signal,
        });
        if (!fgAcquire.reentrant) {
          acquiredTemp.push({ lockKey: "host:win32-input", leaseId: fgAcquire.lease.leaseId });
        }
      }

      const res = await invoke();
      this.learnBindingsFromOutput(toolName, args, res);
      // 写完成后立即失效该应用读缓存，确保后验验真读到最新真实状态
      this.invalidateReadCache(toolName === "launch_app" || toolName === "kill_app" ? "*" : appKey, agentId);
      return res;
    } finally {
      // 反序释放本次隐式申请的临时锁（保留显式事务租约直到 app_lease_release）
      for (let i = acquiredTemp.length - 1; i >= 0; i -= 1) {
        const item = acquiredTemp[i]!;
        this.releaseLockKey(item.lockKey, item.leaseId);
      }
    }
  }

  getStatus(filterApp?: string): AppGatewayStatusSnapshot {
    const filterKey = filterApp ? `app:${normalizeAppKey(filterApp)}` : undefined;
    const activeLeases = [...this.activeLeases.values()]
      .filter((l) => !filterKey || l.lockKey === filterKey || l.appKey === normalizeAppKey(filterApp!))
      .map((l) => ({ ...l }));
    const queues: AppGatewayStatusSnapshot["queues"] = {};
    for (const [k, q] of this.waitQueues.entries()) {
      if (q.length === 0) continue;
      if (filterKey && k !== filterKey) continue;
      queues[k] = q.map((w) => ({
        agentId: w.agentId,
        priority: w.priority,
        enqueuedAt: w.enqueuedAt,
        ...(w.reason ? { reason: w.reason } : {}),
      }));
    }
    const knownPidBindings: Record<string, string> = {};
    for (const [pid, appKey] of this.pidToApp.entries()) {
      knownPidBindings[String(pid)] = appKey;
    }
    return {
      activeLeases,
      queues,
      knownPidBindings,
      stats: {
        totalAcquires: this.totalAcquires,
        totalQueued: this.totalQueued,
        totalCoalescedReads: this.totalCoalescedReads,
        totalCacheInvalidations: this.totalCacheInvalidations,
        totalExpired: this.totalExpired,
      },
      recentAudit: this.auditLog.slice(-30),
    };
  }
}

/**
 * 为挂载了 `cua-driver` 的 Agent 节点注入轻量事务租约工具：
 * `app_lease_acquire` / `app_lease_release` / `app_lease_status`。
 */
export function buildControlledAppLeaseTools(params: {
  gateway: ControlledAppGateway;
  agentId: string;
}): ToolDefinition[] {
  const { gateway, agentId } = params;

  return [
    defineTool({
      name: "app_lease_acquire",
      label: "申请受控应用事务锁",
      description:
        "对单实例受控桌面应用（如 微信/weixin、网易云音乐/cloudmusic、ZCode/zcode）申请原子写事务排他租约。多 Agent 并发访问同一应用时自动按优先级排队，防止切换会话/剪贴板粘贴/发送交错踩踏。微信等需要剪贴板粘贴发送的事务请设 holdClipboard=true；只读观测无需申请此锁。",
      parameters: Type.Object({
        app: Type.String({ description: "目标应用名称或进程名，如 '微信' / 'weixin' / 'cloudmusic' / 'zcode'" }),
        reason: Type.Optional(Type.String({ description: "本次原子事务说明，如 '向文件传输助手发送验真回执'" })),
        priority: Type.Optional(
          Type.Union([Type.Literal("high"), Type.Literal("normal"), Type.Literal("low")], {
            description: "排队优先级（默认 normal）",
          }),
        ),
        ttlMs: Type.Optional(Type.Number({ description: "租约最长持有毫秒数（默认 45000，上限 180000）" })),
        holdClipboard: Type.Optional(
          Type.Boolean({ description: "是否同时独占宿主机剪贴板，防止其他应用覆盖 clipboard_write（默认 false）" }),
        ),
      }),
      async execute(_id, rawArgs, signal) {
        const lease = await gateway.acquireAppLease({
          app: rawArgs.app,
          agentId,
          reason: rawArgs.reason,
          priority: rawArgs.priority,
          ttlMs: rawArgs.ttlMs,
          holdClipboard: rawArgs.holdClipboard,
          signal,
        });
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: true, lease }, null, 2) }],
          details: { ok: true, lease },
        };
      },
    }),

    defineTool({
      name: "app_lease_release",
      label: "释放受控应用事务锁",
      description: "完成原子写事务并验真后立刻释放受控应用租约，唤醒队列中下一个等待的 Agent。",
      parameters: Type.Object({
        app: Type.Optional(Type.String({ description: "要释放的应用名（省略则释放当前 Agent 持有的全部租约）" })),
        leaseId: Type.Optional(Type.String({ description: "可选精确租约 ID" })),
      }),
      async execute(_id, rawArgs) {
        const res = gateway.releaseAppLease({
          agentId,
          ...(rawArgs.app ? { app: rawArgs.app } : {}),
          ...(rawArgs.leaseId ? { leaseId: rawArgs.leaseId } : {}),
        });
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: true, ...res }, null, 2) }],
          details: { ok: true, ...res },
        };
      },
    }),

    defineTool({
      name: "app_lease_status",
      label: "查看受控应用队列状态",
      description: "查询当前各受控应用的写租约持有者、排队队列、只读合并命中次数与最近审计轨迹。",
      parameters: Type.Object({
        app: Type.Optional(Type.String({ description: "可选过滤特定应用" })),
      }),
      async execute(_id, rawArgs) {
        const status = gateway.getStatus(rawArgs.app);
        return {
          content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
          details: { ok: true, activeCount: status.activeLeases.length },
        };
      },
    }),
  ];
}
