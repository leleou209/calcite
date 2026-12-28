/**
 * @calcite/copilot/commands —— `wait / hook` 多头监听与受控休眠唤醒引擎。
 *
 * 设计定位：
 * - 专供 `/goal` 防停滞自治循环与多步异步协作使用，避免 AI 遇到耗时任务时半途停滞或空转消耗 Token；
 * - 支持多头并发挂载 6 类本地只读监听钩子（文件变更、产线运行态、子智能体完成、终端输出、既有自动化触发器激发、本机健康端口）；
 * - `wait_for_hooks` 将「定时等待（timeoutSeconds）」与「多头 Hook 条件激发提前结束等待（mode=any|all）」合为一体，
 *   并在等待期同步 `<threadDir>/goal.json` 的 `waiting` 状态，支持 UI 一键「立即唤醒」而不杀回合。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AssistantInspectPorts } from "../tools/tool-helpers.ts";
import {
  AssistantGoalStore,
  type AssistantGoalStatus,
  type AssistantGoalWaitingState,
  type AssistantGoalWakeupRecord,
  type AssistantWaitHookKind,
  type AssistantWaitHookView,
} from "./goal-loop.ts";

export type WaitHookCondition =
  | "exists"
  | "modified"
  | "contains"
  | "completed"
  | "failed"
  | "paused"
  | "waiting_gate"
  | "any_terminal";

export interface WaitHookInputSpec {
  kind: AssistantWaitHookKind;
  target: string;
  label?: string;
  condition?: WaitHookCondition;
  matchPattern?: string;
  graphId?: string;
}

interface InternalHookRecord extends AssistantWaitHookView {
  condition?: WaitHookCondition;
  matchPattern?: string;
  graphId?: string;
  baseline: {
    fileExists?: boolean;
    fileMtimeMs?: number;
    fileSize?: number;
    terminalTextLen?: number;
    triggerCount?: number;
    triggerLastAt?: number;
    completedSubagentIds?: Set<string>;
  };
}

export interface WaitForHooksResult {
  ok: boolean;
  wokeBy: "hook" | "timeout" | "manual_wake" | "aborted";
  waitedMs: number;
  mode: "any" | "all";
  triggeredHooks: AssistantWaitHookView[];
  pendingHooks: AssistantWaitHookView[];
  message: string;
}

const MAX_WAIT_SECONDS = 300;
const MIN_WAIT_MS = 20;
const DEFAULT_POLL_INTERVAL_MS = 400;
const MAX_HOOKS_PER_THREAD = 24;
const MAX_FILE_INSPECT_BYTES = 256 * 1024;
const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "succeeded",
  "failed",
  "error",
  "aborted",
  "cancelled",
  "paused",
  "waiting_gate",
  "stopped",
]);
const SUBAGENT_TERMINAL_STATUSES = new Set(["completed", "failed", "aborted"]);

/** 会话级手动唤醒信号总线：允许 UI/Daemon 点击「立即唤醒」提前结束等待而不中止整个回合。 */
const manualWakeListeners = new Map<string, Set<() => void>>();

function threadWakeKey(graphId: string, threadId: string): string {
  return `${graphId}::${threadId}`;
}

export function wakeWaitHooksForThread(graphId: string, threadId: string): boolean {
  const key = threadWakeKey(graphId, threadId);
  const listeners = manualWakeListeners.get(key);
  if (!listeners || listeners.size === 0) return false;
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch (err) {
      console.debug("[wait-hooks] manual wake listener threw:", err);
    }
  }
  return true;
}

function registerManualWakeListener(graphId: string, threadId: string, fn: () => void): () => void {
  const key = threadWakeKey(graphId, threadId);
  let set = manualWakeListeners.get(key);
  if (!set) {
    set = new Set();
    manualWakeListeners.set(key, set);
  }
  set.add(fn);
  return () => {
    const cur = manualWakeListeners.get(key);
    if (!cur) return;
    cur.delete(fn);
    if (cur.size === 0) manualWakeListeners.delete(key);
  };
}

function resolveWorkspaceTargetPath(workspaceDir: string, rawTarget: string): string {
  const root = resolve(workspaceDir);
  const trimmed = rawTarget.trim();
  if (!trimmed) throw new Error("file_change 监听路径 target 不能为空");
  const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(root, trimmed);
  const rel = relative(root, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`安全拒绝：file_change 路径必须位于工作区目录内（${trimmed}）`);
  }
  return abs;
}

function assertLoopbackHttpUrl(rawTarget: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawTarget.trim());
  } catch {
    throw new Error(`无效的 http_health URL：${rawTarget}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`http_health 仅支持 http/https 协议（收到 ${parsed.protocol}）`);
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
    throw new Error(`安全拒绝：http_health 仅允许监听本机回环地址（127.0.0.1 / localhost），禁止访问 ${host}`);
  }
  return parsed.toString();
}

function matchPatternText(text: string, pattern: string): boolean {
  const clean = pattern.trim();
  if (!clean) return false;
  try {
    return new RegExp(clean, "i").test(text);
  } catch {
    return text.toLowerCase().includes(clean.toLowerCase());
  }
}

function readTerminalTextFromPort(
  terminals: NonNullable<AssistantInspectPorts["terminals"]>,
  targetSessionId: string,
): string {
  if (targetSessionId !== "any" && targetSessionId !== "*") {
    return extractTerminalText(terminals.read(targetSessionId, 0), targetSessionId);
  }
  const listed = terminals.list();
  const arr = Array.isArray(listed)
    ? listed
    : listed && typeof listed === "object" && Array.isArray((listed as { sessions?: unknown }).sessions)
      ? ((listed as { sessions: unknown[] }).sessions)
      : [];
  const parts: string[] = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const sid = String((item as Record<string, unknown>).id ?? (item as Record<string, unknown>).sessionId ?? "");
    if (!sid) continue;
    try {
      parts.push(extractTerminalText(terminals.read(sid, 0), sid));
    } catch (err) {
      console.debug("[wait-hooks] terminal session read failed:", err);
    }
  }
  return parts.join("\n");
}

function extractTerminalText(raw: unknown, targetSessionId: string): string {
  if (!raw || typeof raw !== "object") return "";
  const rec = raw as Record<string, unknown>;
  const sessions = Array.isArray(rec.sessions)
    ? rec.sessions
    : Array.isArray(rec.cells)
      ? rec.cells
      : Array.isArray(raw)
        ? raw
        : [raw];
  const chunks: string[] = [];
  for (const item of sessions) {
    if (!item || typeof item !== "object") continue;
    const s = item as Record<string, unknown>;
    const sid = String(s.id ?? s.sessionId ?? s.cellId ?? "");
    if (targetSessionId !== "any" && targetSessionId !== "*" && sid && sid !== targetSessionId) continue;
    for (const key of ["output", "data", "rawBuffer", "text", "preview"] as const) {
      if (typeof s[key] === "string") chunks.push(s[key] as string);
    }
    if (Array.isArray(s.chunks)) {
      for (const c of s.chunks) {
        if (c && typeof c === "object" && typeof (c as { data?: unknown }).data === "string") {
          chunks.push((c as { data: string }).data);
        }
      }
    }
  }
  return chunks.join("\n");
}

function extractTriggerHistoryStats(raw: unknown): { count: number; latestAt: number; latestSummary: string } {
  const arr = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { records?: unknown }).records)
      ? ((raw as { records: unknown[] }).records)
      : [];
  let latestAt = 0;
  let latestSummary = "";
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const ts = Number(r.firedAt ?? r.createdAt ?? r.timestamp ?? 0);
    if (Number.isFinite(ts) && ts >= latestAt) {
      latestAt = ts;
      latestSummary = `${String(r.triggerId ?? r.id ?? "trigger")} (${String(r.outcome ?? r.status ?? "fired")})`;
    }
  }
  return { count: arr.length, latestAt, latestSummary };
}

function toPublicHookView(rec: InternalHookRecord): AssistantWaitHookView {
  return {
    hookId: rec.hookId,
    kind: rec.kind,
    label: rec.label,
    target: rec.target,
    status: rec.status,
    createdAt: rec.createdAt,
    ...(rec.matchedAt !== undefined ? { matchedAt: rec.matchedAt } : {}),
    ...(rec.detail ? { detail: rec.detail } : {}),
  };
}

export interface AssistantWaitHookRegistryOptions {
  workspaceDir: string;
  graphId: string;
  threadId: string;
  goalStore: AssistantGoalStore;
  inspect?: AssistantInspectPorts;
  signal?: AbortSignal;
  pollIntervalMs?: number;
  now?: () => number;
}

export class AssistantWaitHookRegistry {
  private readonly opts: AssistantWaitHookRegistryOptions;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly hooks = new Map<string, InternalHookRecord>();
  private disposed = false;

  constructor(opts: AssistantWaitHookRegistryOptions) {
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
    this.pollIntervalMs = Math.max(15, opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  }

  register(spec: WaitHookInputSpec): AssistantWaitHookView {
    const armedCount = [...this.hooks.values()].filter((h) => h.status === "armed").length;
    if (armedCount >= MAX_HOOKS_PER_THREAD) {
      throw new Error(`单会话最多同时挂载 ${MAX_HOOKS_PER_THREAD} 个等待钩子，请先取消无用钩子。`);
    }
    const target = spec.target.trim();
    if (!target) throw new Error("target 不能为空");

    const baseline: InternalHookRecord["baseline"] = {};
    let normalizedTarget = target;
    let effectiveCondition = spec.condition;

    if (spec.kind === "file_change") {
      const abs = resolveWorkspaceTargetPath(this.opts.workspaceDir, target);
      if (existsSync(abs)) {
        const st = statSync(abs);
        baseline.fileExists = true;
        baseline.fileMtimeMs = st.mtimeMs;
        baseline.fileSize = st.size;
        effectiveCondition = effectiveCondition ?? (spec.matchPattern ? "contains" : "modified");
      } else {
        baseline.fileExists = false;
        effectiveCondition = effectiveCondition ?? (spec.matchPattern ? "contains" : "exists");
      }
      normalizedTarget = relative(resolve(this.opts.workspaceDir), abs).replace(/\\/g, "/");
    } else if (spec.kind === "http_health") {
      normalizedTarget = assertLoopbackHttpUrl(target);
    } else if (spec.kind === "terminal_output") {
      if (!spec.matchPattern?.trim()) {
        throw new Error("terminal_output 钩子必须提供 matchPattern（要匹配的关键词或正则）");
      }
      if (this.opts.inspect?.terminals) {
        try {
          baseline.terminalTextLen = readTerminalTextFromPort(this.opts.inspect.terminals, target).length;
        } catch (err) {
          console.debug("[wait-hooks] terminal baseline snapshot failed:", err);
        }
      }
    } else if (spec.kind === "trigger_fired") {
      try {
        const hist = this.opts.inspect?.triggers?.history({
          ...(target !== "any" && target !== "*" ? { triggerId: target } : {}),
          limit: 20,
        });
        const stats = extractTriggerHistoryStats(hist);
        baseline.triggerCount = stats.count;
        baseline.triggerLastAt = stats.latestAt;
      } catch (err) {
        console.debug("[wait-hooks] trigger baseline snapshot failed:", err);
      }
    } else if (spec.kind === "subagent_done") {
      const doneIds = new Set<string>();
      try {
        const runs = this.opts.inspect?.subagents?.listRuns(40) ?? [];
        for (const r of runs) {
          if (SUBAGENT_TERMINAL_STATUSES.has(r.status)) doneIds.add(r.runId);
        }
      } catch (err) {
        console.debug("[wait-hooks] subagent baseline snapshot failed:", err);
      }
      baseline.completedSubagentIds = doneIds;
    } else if (spec.kind === "run_status") {
      effectiveCondition = effectiveCondition ?? "any_terminal";
    }

    const hookId = `hk_${randomUUID().slice(0, 8)}`;
    const defaultLabel = `${spec.kind}:${normalizedTarget}`;
    const record: InternalHookRecord = {
      hookId,
      kind: spec.kind,
      label: spec.label?.trim() || defaultLabel,
      target: normalizedTarget,
      ...(effectiveCondition ? { condition: effectiveCondition } : {}),
      ...(spec.matchPattern?.trim() ? { matchPattern: spec.matchPattern.trim() } : {}),
      ...(spec.graphId?.trim() ? { graphId: spec.graphId.trim() } : {}),
      status: "armed",
      createdAt: this.now(),
      baseline,
    };
    this.hooks.set(hookId, record);
    return toPublicHookView(record);
  }

  list(): AssistantWaitHookView[] {
    return [...this.hooks.values()].map(toPublicHookView);
  }

  cancel(opts: { hookId?: string; cancelAll?: boolean }): { cancelledIds: string[]; remainingArmed: number } {
    const cancelledIds: string[] = [];
    if (opts.cancelAll) {
      for (const rec of this.hooks.values()) {
        if (rec.status === "armed") {
          rec.status = "cancelled";
          cancelledIds.push(rec.hookId);
        }
      }
    } else if (opts.hookId?.trim()) {
      const rec = this.hooks.get(opts.hookId.trim());
      if (rec && rec.status === "armed") {
        rec.status = "cancelled";
        cancelledIds.push(rec.hookId);
      }
    }
    const remainingArmed = [...this.hooks.values()].filter((h) => h.status === "armed").length;
    return { cancelledIds, remainingArmed };
  }

  private async evaluateHook(rec: InternalHookRecord): Promise<{ matched: boolean; detail?: string }> {
    if (rec.status !== "armed") return { matched: rec.status === "triggered", detail: rec.detail };

    if (rec.kind === "file_change") {
      const abs = resolveWorkspaceTargetPath(this.opts.workspaceDir, rec.target);
      const exists = existsSync(abs);
      if (!exists) return { matched: false };
      const st = statSync(abs);
      if (rec.condition === "exists") {
        return { matched: true, detail: `文件已就绪：${rec.target} (${st.size} B)` };
      }
      const changed =
        !rec.baseline.fileExists ||
        st.mtimeMs !== rec.baseline.fileMtimeMs ||
        st.size !== rec.baseline.fileSize;
      if (rec.condition === "contains" && rec.matchPattern) {
        const buf = readFileSync(abs);
        const text = buf.subarray(0, MAX_FILE_INSPECT_BYTES).toString("utf8");
        if (matchPatternText(text, rec.matchPattern)) {
          return { matched: true, detail: `文件 ${rec.target} 命中模式「${rec.matchPattern}」` };
        }
        return { matched: false };
      }
      if (changed) {
        if (rec.matchPattern) {
          const text = readFileSync(abs).subarray(0, MAX_FILE_INSPECT_BYTES).toString("utf8");
          if (!matchPatternText(text, rec.matchPattern)) return { matched: false };
        }
        return { matched: true, detail: `文件已变更：${rec.target} (${st.size} B)` };
      }
      return { matched: false };
    }

    if (rec.kind === "run_status") {
      const targetGraphId = rec.graphId || this.opts.graphId;
      let runId = rec.target;
      if ((runId === "latest" || runId === "*") && this.opts.inspect?.listRuns) {
        const listed = this.opts.inspect.listRuns(targetGraphId);
        const arr = Array.isArray(listed)
          ? listed
          : listed && typeof listed === "object" && Array.isArray((listed as { runs?: unknown }).runs)
            ? ((listed as { runs: unknown[] }).runs)
            : [];
        const first = arr[0] as Record<string, unknown> | undefined;
        if (first && typeof first.runId === "string") runId = first.runId;
      }
      if (!runId || runId === "latest" || runId === "*" || !this.opts.inspect?.runView) return { matched: false };
      try {
        const view = this.opts.inspect.runView(targetGraphId, runId) as Record<string, unknown> | null;
        const st = String(view?.status ?? "").toLowerCase();
        if (!st) return { matched: false };
        const cond = rec.condition ?? "any_terminal";
        const ok =
          cond === "any_terminal"
            ? TERMINAL_RUN_STATUSES.has(st)
            : st === cond || (cond === "completed" && st === "succeeded");
        if (ok) return { matched: true, detail: `产线运行 ${runId} 已进入状态 ${st}` };
      } catch (err) {
        console.debug("[wait-hooks] run_status inspect failed:", err);
      }
      return { matched: false };
    }

    if (rec.kind === "subagent_done") {
      const sub = this.opts.inspect?.subagents;
      if (!sub) return { matched: false };
      const runs = sub.listRuns(40);
      if (rec.target === "any" || rec.target === "*") {
        const newlyDone = runs.find(
          (r) => SUBAGENT_TERMINAL_STATUSES.has(r.status) && !rec.baseline.completedSubagentIds?.has(r.runId),
        );
        if (newlyDone) {
          return { matched: true, detail: `子智能体「${newlyDone.agentName}」(${newlyDone.runId}) 已${newlyDone.status}` };
        }
        return { matched: false };
      }
      const matchedByRun = runs.find((r) => r.runId === rec.target);
      if (matchedByRun) {
        if (SUBAGENT_TERMINAL_STATUSES.has(matchedByRun.status)) {
          return { matched: true, detail: `子智能体「${matchedByRun.agentName}」(${matchedByRun.runId}) 已${matchedByRun.status}` };
        }
        return { matched: false };
      }
      const teamRuns = runs.filter((r) => r.teamId === rec.target);
      if (teamRuns.length > 0 && teamRuns.every((r) => SUBAGENT_TERMINAL_STATUSES.has(r.status))) {
        return { matched: true, detail: `蜂群 ${rec.target} 全部 ${teamRuns.length} 名成员已结束` };
      }
      return { matched: false };
    }

    if (rec.kind === "terminal_output") {
      if (!this.opts.inspect?.terminals || !rec.matchPattern) return { matched: false };
      try {
        const text = readTerminalTextFromPort(this.opts.inspect.terminals, rec.target);
        if (matchPatternText(text, rec.matchPattern)) {
          return { matched: true, detail: `终端输出命中「${rec.matchPattern}」` };
        }
      } catch (err) {
        console.debug("[wait-hooks] terminal_output inspect failed:", err);
      }
      return { matched: false };
    }

    if (rec.kind === "trigger_fired") {
      if (!this.opts.inspect?.triggers) return { matched: false };
      try {
        const hist = this.opts.inspect.triggers.history({
          ...(rec.target !== "any" && rec.target !== "*" ? { triggerId: rec.target } : {}),
          limit: 20,
        });
        const stats = extractTriggerHistoryStats(hist);
        const prevCount = rec.baseline.triggerCount ?? 0;
        const prevAt = rec.baseline.triggerLastAt ?? 0;
        if (stats.count > prevCount || (stats.latestAt > 0 && stats.latestAt > prevAt)) {
          return { matched: true, detail: `自动化触发器已激发：${stats.latestSummary || rec.target}` };
        }
      } catch (err) {
        console.debug("[wait-hooks] trigger_fired inspect failed:", err);
      }
      return { matched: false };
    }

    if (rec.kind === "http_health") {
      try {
        const resp = await fetch(rec.target, { method: "GET", signal: AbortSignal.timeout(1200) });
        if (resp.status >= 200 && resp.status < 400) {
          return { matched: true, detail: `本机服务 ${rec.target} 已就绪（HTTP ${resp.status}）` };
        }
      } catch (err) {
        console.debug("[wait-hooks] http_health probe pending:", err);
      }
      return { matched: false };
    }

    return { matched: false };
  }

  private syncWaitingToGoalStore(
    waiting: AssistantGoalWaitingState | null,
    prevStatus?: AssistantGoalStatus,
    wakeup?: AssistantGoalWakeupRecord,
  ): AssistantGoalStatus | undefined {
    const existing = this.opts.goalStore.read(this.opts.graphId, this.opts.threadId);
    if (!existing) return prevStatus;
    if (waiting) {
      const remembered = existing.status === "waiting" ? (prevStatus ?? "running") : existing.status;
      this.opts.goalStore.write({
        ...existing,
        status: "waiting",
        waiting,
      });
      return remembered;
    }
    const { waiting: _drop, ...rest } = existing;
    const restoredStatus: AssistantGoalStatus =
      existing.status === "waiting" ? (prevStatus ?? "running") : existing.status;
    this.opts.goalStore.write({
      ...rest,
      status: restoredStatus,
      ...(wakeup ? { lastWakeup: wakeup } : {}),
    });
    return restoredStatus;
  }

  async waitForHooks(input: {
    timeoutSeconds?: number;
    timeoutMs?: number;
    hookIds?: string[];
    inlineHooks?: WaitHookInputSpec[];
    mode?: "any" | "all";
    reason?: string;
  }): Promise<WaitForHooksResult> {
    if (this.disposed || this.opts.signal?.aborted) {
      return {
        ok: true,
        wokeBy: "aborted",
        waitedMs: 0,
        mode: input.mode ?? "any",
        triggeredHooks: [],
        pendingHooks: [],
        message: "当前回合已中止，退出等待。",
      };
    }

    const mode: "any" | "all" = input.mode === "all" ? "all" : "any";
    const createdInlineIds: string[] = [];
    for (const spec of input.inlineHooks ?? []) {
      const created = this.register(spec);
      createdInlineIds.push(created.hookId);
    }

    const requestedIds = new Set<string>([
      ...(input.hookIds ?? []).map((id) => id.trim()).filter(Boolean),
      ...createdInlineIds,
    ]);
    const targets: InternalHookRecord[] =
      requestedIds.size > 0
        ? [...requestedIds]
            .map((id) => this.hooks.get(id))
            .filter((h): h is InternalHookRecord => Boolean(h && h.status === "armed"))
        : [...this.hooks.values()].filter((h) => h.status === "armed");

    const rawMs =
      typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs)
        ? Math.max(MIN_WAIT_MS, Math.min(MAX_WAIT_SECONDS * 1000, Math.round(input.timeoutMs)))
        : Math.max(
            MIN_WAIT_MS,
            Math.min(MAX_WAIT_SECONDS * 1000, Math.round((input.timeoutSeconds ?? 15) * 1000)),
          );
    const startedAt = this.now();
    const deadlineAt = startedAt + rawMs;
    const reason =
      input.reason?.trim() ||
      (targets.length > 0
        ? `多头监听 ${targets.length} 个 Hook 条件（${mode === "any" ? "任意命中即唤醒" : "全部命中唤醒"}）`
        : `定时等待 ${Math.round(rawMs / 1000)} 秒`);

    const prevStatus = this.syncWaitingToGoalStore({
      reason,
      mode,
      startedAt,
      deadlineAt,
      hooks: targets.map(toPublicHookView),
    });

    const triggered: InternalHookRecord[] = [];
    let wokeBy: WaitForHooksResult["wokeBy"] = "timeout";

    const checkOnce = async (): Promise<boolean> => {
      if (targets.length === 0) return false;
      const pendingTargets = targets.filter((t) => t.status === "armed");
      if (pendingTargets.length === 0) return true;
      const results = await Promise.all(
        pendingTargets.map(async (rec) => ({ rec, res: await this.evaluateHook(rec) })),
      );
      let newlyMatched = false;
      for (const { rec, res } of results) {
        if (res.matched && rec.status === "armed") {
          rec.status = "triggered";
          rec.matchedAt = this.now();
          if (res.detail) rec.detail = res.detail;
          triggered.push(rec);
          newlyMatched = true;
        }
      }
      if (newlyMatched) {
        this.syncWaitingToGoalStore(
          {
            reason,
            mode,
            startedAt,
            deadlineAt,
            hooks: targets.map(toPublicHookView),
          },
          prevStatus,
        );
      }
      if (mode === "any") return triggered.length > 0;
      return targets.every((t) => t.status === "triggered");
    };

    try {
      // 立即首检一次（若目标在调用 wait_for_hooks 前瞬间已达成，零延迟返回）
      if (await checkOnce()) {
        wokeBy = "hook";
      } else {
        wokeBy = await new Promise<WaitForHooksResult["wokeBy"]>((resolveWait) => {
          let settled = false;
          let polling = false;
          let pollTimer: NodeJS.Timeout | undefined;
          let deadlineTimer: NodeJS.Timeout | undefined;
          let unsubManual: (() => void) | undefined;

          const finish = (cause: WaitForHooksResult["wokeBy"]): void => {
            if (settled) return;
            settled = true;
            if (pollTimer) clearInterval(pollTimer);
            if (deadlineTimer) clearTimeout(deadlineTimer);
            if (unsubManual) unsubManual();
            this.opts.signal?.removeEventListener("abort", onAbort);
            resolveWait(cause);
          };

          const onAbort = (): void => finish("aborted");
          if (this.opts.signal?.aborted) {
            finish("aborted");
            return;
          }
          this.opts.signal?.addEventListener("abort", onAbort, { once: true });
          unsubManual = registerManualWakeListener(this.opts.graphId, this.opts.threadId, () => finish("manual_wake"));

          deadlineTimer = setTimeout(() => finish("timeout"), rawMs);
          if (targets.length > 0) {
            pollTimer = setInterval(() => {
              if (settled || polling) return;
              polling = true;
              void checkOnce()
                .then((done) => {
                  if (done) finish("hook");
                })
                .catch((err) => {
                  console.debug("[wait-hooks] poll cycle error:", err);
                })
                .finally(() => {
                  polling = false;
                });
            }, this.pollIntervalMs);
          }
        });
      }
    } finally {
      const waitedMs = Math.max(0, this.now() - startedAt);
      const summary =
        wokeBy === "hook"
          ? `Hook 条件激发唤醒：${triggered.map((h) => h.detail || h.label).join("；")}`
          : wokeBy === "manual_wake"
            ? "用户手动立即唤醒，提前结束等待"
            : wokeBy === "aborted"
              ? "等待被中止"
              : `定时等待 ${Math.round(waitedMs / 1000)}s 到期自动唤醒`;
      this.syncWaitingToGoalStore(null, prevStatus, {
        wokeBy,
        at: this.now(),
        waitedMs,
        summary,
      });
    }

    const waitedMs = Math.max(0, this.now() - startedAt);
    const triggeredViews = triggered.map(toPublicHookView);
    const pendingViews = targets.filter((t) => t.status === "armed").map(toPublicHookView);
    const message =
      wokeBy === "hook"
        ? `已由 Hook 条件激发提前结束等待（耗时 ${waitedMs}ms）：${triggeredViews.map((h) => h.detail || h.label).join("；")}`
        : wokeBy === "manual_wake"
          ? `用户触发了「立即唤醒」（已等待 ${waitedMs}ms），请立刻评估现状并继续推进。`
          : wokeBy === "aborted"
            ? `等待已被中止（已等待 ${waitedMs}ms）。`
            : `定时等待 ${waitedMs}ms 到期唤醒（${pendingViews.length} 个 Hook 尚未触发），请核查进展或继续等待。`;

    return {
      ok: true,
      wokeBy,
      waitedMs,
      mode,
      triggeredHooks: triggeredViews,
      pendingHooks: pendingViews,
      message,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.syncWaitingToGoalStore(null);
  }
}

const HookSpecParamSchema = Type.Object({
  kind: Type.Union(
    [
      Type.Literal("file_change"),
      Type.Literal("run_status"),
      Type.Literal("subagent_done"),
      Type.Literal("terminal_output"),
      Type.Literal("trigger_fired"),
      Type.Literal("http_health"),
    ],
    {
      description:
        "监听源类型：file_change(工作区文件出现/变更/命中内容) | run_status(画布产线终态/闸门) | subagent_done(子智能体或蜂群结束) | terminal_output(终端输出命中模式) | trigger_fired(既有 manage_triggers 定时/Webhook/文件触发器激发) | http_health(本机 127.0.0.1/localhost 服务端口就绪)",
    },
  ),
  target: Type.String({
    minLength: 1,
    description:
      "监听目标：file_change 填工作区相对路径；run_status 填 runId 或 'latest'；subagent_done 填 runId/teamId/'any'；terminal_output 填 sessionId 或 'any'；trigger_fired 填 triggerId 或 'any'；http_health 填 http://127.0.0.1:<port>/...",
  }),
  label: Type.Optional(Type.String({ description: "给用户展示的简短可读钩子名称（如：等待构建产物 dist/index.html）" })),
  condition: Type.Optional(
    Type.Union([
      Type.Literal("exists"),
      Type.Literal("modified"),
      Type.Literal("contains"),
      Type.Literal("completed"),
      Type.Literal("failed"),
      Type.Literal("paused"),
      Type.Literal("waiting_gate"),
      Type.Literal("any_terminal"),
    ]),
  ),
  matchPattern: Type.Optional(Type.String({ description: "可选：file_change(contains) 或 terminal_output 必填的正则/关键词" })),
  graphId: Type.Optional(Type.String({ description: "可选：run_status 监听非当前产线时指定 graphId" })),
});

export function createWaitHookTools(registry: AssistantWaitHookRegistry): ToolDefinition[] {
  const registerHook = defineTool({
    name: "register_wait_hook",
    label: "注册多头等待监听钩子",
    description:
      "在 wait/hook 工具组中注册一个监听条件钩子（可连续注册多个实现多头并发监听）。配合 `wait_for_hooks` 使用：进入定时休眠等待后，任意已注册钩子条件命中即立刻主动结束等待并唤醒你，避免空转轮询或在 /goal 循环中过早停滞。",
    parameters: HookSpecParamSchema,
    async execute(_id, params) {
      try {
        const created = registry.register({
          kind: params.kind,
          target: params.target,
          ...(params.label ? { label: params.label } : {}),
          ...(params.condition ? { condition: params.condition } : {}),
          ...(params.matchPattern ? { matchPattern: params.matchPattern } : {}),
          ...(params.graphId ? { graphId: params.graphId } : {}),
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ ok: true, hook: created }) }],
          details: {},
        };
      } catch (err) {
        return {
          content: [{ type: "text" as const, text: `ERROR: ${err instanceof Error ? err.message : String(err)}` }],
          details: {},
          isError: true,
        };
      }
    },
  });

  const waitForHooks = defineTool({
    name: "wait_for_hooks",
    label: "定时等待与多头 Hook 监听唤醒",
    description:
      "进入零 Token 受控等待态，同时执行「定时等待（timeoutSeconds 兜底）」与「多头 Hook 条件监听（支持预先 register_wait_hook 或通过 inlineHooks 一次挂多条）」；默认 mode='any' 下任意 Hook 条件激发即立刻主动结束等待并返回命中详情，适合 /goal 长程任务等待构建、产线试跑、子智能体、文件落盘或本机服务就绪。",
    parameters: Type.Object({
      timeoutSeconds: Type.Number({
        minimum: 1,
        maximum: MAX_WAIT_SECONDS,
        description: "定时等待最长秒数（1~300 秒）；到期即使 Hook 未触发也会自动唤醒",
      }),
      hookIds: Type.Optional(
        Type.Array(Type.String({ minLength: 1 }), {
          description: "可选：要监听的已注册 hookId 列表；省略则自动监听当前会话全部处于 armed 状态的钩子",
        }),
      ),
      inlineHooks: Type.Optional(
        Type.Array(HookSpecParamSchema, {
          maxItems: 8,
          description: "可选：一次性内联挂载多个监听钩子并立即开始并发等待",
        }),
      ),
      mode: Type.Optional(
        Type.Union([Type.Literal("any"), Type.Literal("all")], {
          description: "any(默认)=任一 Hook 条件激发即主动结束等待；all=等待全部监听 Hook 命中或超时",
        }),
      ),
      reason: Type.Optional(Type.String({ description: "向用户展示当前等待原因（显示在目标进度条等待态中）" })),
    }),
    async execute(_id, params) {
      try {
        const result = await registry.waitForHooks({
          timeoutSeconds: params.timeoutSeconds,
          ...(params.hookIds ? { hookIds: params.hookIds } : {}),
          ...(params.inlineHooks ? { inlineHooks: params.inlineHooks } : {}),
          ...(params.mode ? { mode: params.mode } : {}),
          ...(params.reason ? { reason: params.reason } : {}),
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
          details: {},
        };
      } catch (err) {
        return {
          content: [{ type: "text" as const, text: `ERROR: ${err instanceof Error ? err.message : String(err)}` }],
          details: {},
          isError: true,
        };
      }
    },
  });

  const listHooks = defineTool({
    name: "list_wait_hooks",
    label: "查看当前等待监听钩子",
    description: "列出当前助手会话已注册的全部 wait/hook 监听钩子（含 armed / triggered / cancelled 状态与触发详情）。",
    parameters: Type.Object({}),
    async execute() {
      const hooks = registry.list();
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              ok: true,
              total: hooks.length,
              armed: hooks.filter((h) => h.status === "armed").length,
              hooks,
            }),
          },
        ],
        details: {},
      };
    },
  });

  const cancelHook = defineTool({
    name: "cancel_wait_hook",
    label: "取消等待监听钩子",
    description: "取消指定 hookId 的监听钩子，或传 cancelAll=true 清空当前会话全部待触发钩子。",
    parameters: Type.Object({
      hookId: Type.Optional(Type.String({ minLength: 1 })),
      cancelAll: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params) {
      const res = registry.cancel({
        ...(params.hookId ? { hookId: params.hookId } : {}),
        ...(params.cancelAll ? { cancelAll: params.cancelAll } : {}),
      });
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ ok: true, ...res }) }],
        details: {},
      };
    },
  });

  return [registerHook, waitForHooks, listHooks, cancelHook];
}
