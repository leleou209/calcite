/**
 * @calcite/node-agent/app-specialist —— 应用专员并发工单调度与自主守门引擎（AppSpecialistRuntime）。
 *
 * 模式 4 核心架构：
 * - 每款受控应用独一专员实例（独立优先级队列 + 独立状态摘要 + 独立并发槽位），跨应用 100% 真并行；
 * - 同应用内部按优先级排队（high > normal > low，同级 FIFO），并与 ControlledAppGateway 事务锁联动；
 * - 专员自主安全守门：结合档案安全策略、控制手册与现场界面自主作出 `executed` / `needs_confirmation` / `refused` 裁决；
 * - 按工单运行短会话 + 精简 `lastStateSummary` 跨单接力，既记得窗口现场又彻底杜绝长对话膨胀；
 * - 后端执行器与观测器完全可插拔（默认宿主机 CUA，未来无缝接入 WSL2 / Docker / Remote Worker）。
 */
import { randomUUID } from "node:crypto";
import type {
  AppSpecialistBootstrapManualInput,
  AppSpecialistBootstrapManualResult,
  AppSpecialistInteractInput,
  AppSpecialistInteractResult,
  AppSpecialistObserveOptions,
  AppSpecialistObserveResult,
  AppSpecialistPort,
  AppSpecialistProbeInput,
  AppSpecialistProbeResult,
  AppSpecialistProfile,
  AppSpecialistRuntimeSnapshot,
  AppSpecialistStats,
  AppSpecialistTicket,
  AppSpecialistTicketEvidence,
  AppSpecialistTicketInput,
  AppTicketPriority,
  AppTicketVerdict,
  HostDiscoverableApp,
  HostDisplayInfo,
  StagedWindowRecord,
} from "@calcite/contract";
import type { ControlledAppGateway } from "../environment/controlled-app-gateway.ts";
import { AppSpecialistStore, sanitizeSpecialistAppId } from "./store.ts";
import type { VirtualStageManager } from "./virtual-stage.ts";
import type { SpecialistOnboardingService } from "./onboarding.ts";

export interface AppSpecialistTicketExecutionResult {
  verdict: AppTicketVerdict;
  summary: string;
  reasoning?: string;
  proposedAction?: string;
  nextStateSummary?: string;
  evidence?: AppSpecialistTicketEvidence;
  costUsd?: number;
}

export type AppSpecialistTicketRunner = (ctx: {
  profile: AppSpecialistProfile;
  ticket: AppSpecialistTicket;
  lastStateSummary?: string;
  signal?: AbortSignal;
}) => Promise<AppSpecialistTicketExecutionResult>;

export type AppSpecialistObserver = (
  profile: AppSpecialistProfile,
  options?: AppSpecialistObserveOptions,
) => Promise<AppSpecialistObserveResult>;

export interface AppSpecialistRuntimeOptions {
  store: AppSpecialistStore;
  appGateway?: ControlledAppGateway;
  stageManager?: VirtualStageManager;
  onboarding?: SpecialistOnboardingService;
  isEmergencyStopped?: () => boolean;
  executeTicket: AppSpecialistTicketRunner;
  observeApp?: AppSpecialistObserver;
  now?: () => number;
}

interface QueuedTicketEntry {
  ticket: AppSpecialistTicket;
  priorityRank: number;
  resolve: (ticket: AppSpecialistTicket) => void;
  reject: (err: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface PerAppChannelState {
  paused: boolean;
  running: Map<string, AppSpecialistTicket>;
  runningControllers: Map<string, AbortController>;
  queue: QueuedTicketEntry[];
  recent: AppSpecialistTicket[];
  lastStateSummary?: string;
  totalDurationMs: number;
  completedCount: number;
  stats: AppSpecialistStats;
}

const PRIORITY_RANK: Record<AppTicketPriority, number> = {
  high: 0,
  normal: 1,
  low: 2,
};

const MAX_RECENT_TICKETS = 25;

/** 构造专员系统提示词：注入角色定位、手册路径、安全准则与自主裁决 JSON 尾块规范。 */
export function buildAppSpecialistSystemPrompt(
  profile: AppSpecialistProfile,
  lastStateSummary?: string,
): string {
  const sp = profile.safetyPolicy;
  const allowText = sp.allowedTargets.length > 0 ? sp.allowedTargets.join("、") : "（无预设白名单）";
  const forbidText = sp.forbiddenActions.length > 0 ? sp.forbiddenActions.join("、") : "（无）";
  const db = profile.directBridge;
  const l0Parts: string[] = [];
  if (db?.enabled) {
    if (db.mcpServerIds.length > 0) l0Parts.push(`已绑定 MCP: ${db.mcpServerIds.join(", ")}`);
    if (db.urlSchemes.length > 0) l0Parts.push(`URL Scheme: ${db.urlSchemes.map((s) => `${s}://`).join(", ")}`);
    if (db.httpBaseUrl) l0Parts.push(`同源 HTTP 基址: ${db.httpBaseUrl}`);
    if (db.cliCommand) l0Parts.push(`CLI: ${db.cliCommand}`);
    if (db.notes) l0Parts.push(`说明: ${db.notes}`);
  }
  return [
    `你是方解石的「${profile.displayName}」（appId=${profile.appId}），全系统唯一负责控制「${profile.displayName}」（进程提示：${profile.processHint}${profile.launchTarget ? `，启动目标：${profile.launchTarget}` : ""}）的专职应用管家。`,
    "",
    "## 一、工作流程（掐头去尾标准闭环）",
    `1. **先查手册**：${profile.manualVaultPath ? `优先 vault_read("${profile.manualVaultPath}")` : "优先 vault_search 查应用控制说明"}${profile.kbBookId ? ` 与 kb_open_book(bookId="${profile.kbBookId}")` : ""}，并遵循《核心规范/应用无头操控总纲.md》。`,
    `2. **最优通道（L0 → L1 → L2 择优）**：当前偏好通道 \`${profile.preferredChannel}\`（若已配置 L0 直连工具/MCP/URL Scheme/HTTP，优先走 L0 毫秒级零鼠标直连；其次 L1 纯后台 UIA \`include_screenshot: false\`；最后 L2 自绘黑盒 WGC 截屏 \`include_accessibility_tree: false\`）。`,
    l0Parts.length > 0 ? `   - **已挂载 L0 合规直连能力**：${l0Parts.join("；")}。` : "",
    "3. **事务锁保护**：凡涉及改状态的多步写动作（切换会话、剪贴板粘贴、按键发送），先调 `app_lease_acquire`（需要剪贴板粘贴必设 `holdClipboard: true`），执行并调用 `get_window_state` 验真后立即 `app_lease_release`。",
    "4. **经验自进化**：若在实战中发现新的控件特性或避坑规律，用 `vault_append` 或 `kb_record` 回写进本应用手册。",
    profile.stage?.enabled
      ? `5. **虚拟副屏舞台与固定画幅肌肉记忆**：本专员支持虚拟副屏舞台（标准画幅 \`${profile.stage.targetWidth}×${profile.stage.targetHeight}\`）。**重要**：\`cua-driver\` 的 \`get_screen_size\` / \`get_desktop_state\` 仅能看到主屏，看不到虚拟副屏！凡涉及查看多屏、在虚拟副屏中截屏或把应用移入副屏，**必须使用 \`stage_list_displays\` / \`stage_capture_display\` / \`stage_stage_window\`**（以及对已知 \`window_id\` 使用 \`get_window_state\`）。沉淀锚点坐标时一律记录窗口内归一化相对比例 \`(rx, ry) ∈ [0, 1]\`。`
      : "",
    "",
    "## 二、自主安全守门职责（由你独立判断并负责）",
    `- 安全模式：\`${sp.mode}\`${sp.mode === "readonly" ? "（只读模式：禁止任何写/发送/修改操作！）" : "（自主守门：由你结合策略与当前界面上下文综合判断风险）"}`,
    `- 推荐白名单目标：${allowText}`,
    `- 明确禁止的高危行为：${forbidText}`,
    sp.customGuidance ? `- 专员守则：${sp.customGuidance}` : "",
    "- **铁律**：做写操作前必须先观察当前真实窗口/标题/状态；若发现当前界面与目标不一致、涉及非白名单真实联系人/外部影响且工单 `confirmed=false`、或存在误操作风险，**绝不盲目执行**，应停止动作并返回 `needs_confirmation`（写明你的风险判断和拟执行方案）；若命中明确禁止的高危行为，直接返回 `refused`。",
    lastStateSummary ? `\n## 三、上一工单交接的现场记忆\n${lastStateSummary}` : "",
    "",
    "## 四、最终交付格式（必须包含在回复末尾）",
    "在完成或裁决后，请在回复末尾附上一段标准 JSON 代码块（```json ... ```），字段如下：",
    "```json",
    "{",
    '  "verdict": "executed | needs_confirmation | refused | failed",',
    '  "summary": "给调用方的精炼中文结果摘要",',
    '  "reasoning": "你的安全判断依据或关键观察",',
    '  "proposedAction": "仅在 needs_confirmation 时填写：若用户确认后拟执行的具体动作与目标",',
    '  "nextStateSummary": "一句极简现场备忘供下一工单接力（如当前停在哪个页面/会话）",',
    '  "evidence": { "channel": "l0_protocol | l1_uia | l2_vision", "verified": true, "learnedManualUpdate": false, "windowTitle": "..." }',
    "}",
    "```",
  ]
    .filter(Boolean)
    .join("\n");
}

/** 从专员 LLM 回复中提取结构化自主裁决（兜底容错保证永不崩溃）。 */
export function parseSpecialistVerdict(
  rawText: string,
  fallbackChannel?: string,
): AppSpecialistTicketExecutionResult {
  const text = String(rawText ?? "").trim();
  const blocks = [...text.matchAll(/```json\s*([\s\S]*?)```/gi)];
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const body = blocks[i]?.[1]?.trim();
    if (!body) continue;
    try {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      const vRaw = String(parsed.verdict ?? "").trim().toLowerCase();
      const verdict: AppTicketVerdict =
        vRaw === "executed" ||
        vRaw === "needs_confirmation" ||
        vRaw === "refused" ||
        vRaw === "failed"
          ? vRaw
          : "executed";
      const ev =
        parsed.evidence && typeof parsed.evidence === "object" && !Array.isArray(parsed.evidence)
          ? (parsed.evidence as Record<string, unknown>)
          : undefined;
      return {
        verdict,
        summary: String(parsed.summary ?? "").trim() || text.slice(0, 400),
        ...(typeof parsed.reasoning === "string" && parsed.reasoning.trim()
          ? { reasoning: parsed.reasoning.trim() }
          : {}),
        ...(typeof parsed.proposedAction === "string" && parsed.proposedAction.trim()
          ? { proposedAction: parsed.proposedAction.trim() }
          : {}),
        ...(typeof parsed.nextStateSummary === "string" && parsed.nextStateSummary.trim()
          ? { nextStateSummary: parsed.nextStateSummary.trim() }
          : {}),
        evidence: {
          channel: typeof ev?.channel === "string" ? ev.channel : fallbackChannel,
          verified: typeof ev?.verified === "boolean" ? ev.verified : verdict === "executed",
          learnedManualUpdate: Boolean(ev?.learnedManualUpdate),
          ...(typeof ev?.windowTitle === "string" ? { windowTitle: ev.windowTitle } : {}),
        },
      };
    } catch (err) {
      console.debug("[app-specialist] parse verdict JSON block failed, trying prior block:", err);
    }
  }

  // 无 JSON 块时按自然语言兜底，但绝不丢失专员文本
  const lower = text.toLowerCase();
  const inferredVerdict: AppTicketVerdict =
    /needs_confirmation|需要确认|请示用户|人工确认/.test(lower)
      ? "needs_confirmation"
      : /refused|拒绝执行|违反红线|已拦截/.test(lower)
        ? "refused"
        : text.length > 0
          ? "executed"
          : "failed";
  return {
    verdict: inferredVerdict,
    summary: text.slice(0, 600) || "专员未返回内容",
    evidence: {
      channel: fallbackChannel,
      verified: inferredVerdict === "executed",
    },
  };
}

export class AppSpecialistRuntime implements AppSpecialistPort {
  private readonly opts: AppSpecialistRuntimeOptions;
  private readonly channels = new Map<string, PerAppChannelState>();

  constructor(opts: AppSpecialistRuntimeOptions) {
    this.opts = opts;
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private ensureChannel(appId: string): PerAppChannelState {
    const clean = sanitizeSpecialistAppId(appId);
    let ch = this.channels.get(clean);
    if (!ch) {
      ch = {
        paused: false,
        running: new Map(),
        runningControllers: new Map(),
        queue: [],
        recent: [],
        totalDurationMs: 0,
        completedCount: 0,
        stats: {
          totalTickets: 0,
          executed: 0,
          needsConfirmation: 0,
          refused: 0,
          failed: 0,
          avgDurationMs: 0,
        },
      };
      this.channels.set(clean, ch);
    }
    return ch;
  }

  listSnapshots(): AppSpecialistRuntimeSnapshot[] {
    return this.opts.store
      .list()
      .map((profile) => this.buildSnapshot(profile));
  }

  getSnapshot(appId: string): AppSpecialistRuntimeSnapshot | undefined {
    const profile = this.opts.store.get(appId);
    if (!profile) return undefined;
    return this.buildSnapshot(profile);
  }

  private buildSnapshot(profile: AppSpecialistProfile): AppSpecialistRuntimeSnapshot {
    const ch = this.ensureChannel(profile.appId);
    const emergency = Boolean(this.opts.isEmergencyStopped?.());
    const activeTicket = ch.running.values().next().value as AppSpecialistTicket | undefined;
    const state: AppSpecialistRuntimeSnapshot["state"] = emergency
      ? "emergency_stopped"
      : !profile.enabled
        ? "disabled"
        : ch.paused
          ? "paused"
          : ch.running.size > 0
            ? "busy"
            : "idle";

    const stagedWindow = this.opts.stageManager?.getStagedRecord(profile.appId);
    return {
      profile,
      state,
      ...(activeTicket ? { activeTicket: structuredClone(activeTicket) } : {}),
      queuedTickets: ch.queue.map((q) => structuredClone(q.ticket)),
      recentTickets: ch.recent.map((r) => structuredClone(r)),
      ...(ch.lastStateSummary ? { lastStateSummary: ch.lastStateSummary } : {}),
      ...(stagedWindow ? { stagedWindow } : {}),
      stats: { ...ch.stats },
    };
  }

  upsertProfile(input: Partial<AppSpecialistProfile> & { appId: string }): AppSpecialistProfile {
    const saved = this.opts.store.upsert(input);
    this.ensureChannel(saved.appId);
    this.pump(saved.appId);
    return saved;
  }

  deleteProfile(appId: string): boolean {
    const clean = sanitizeSpecialistAppId(appId);
    const ch = this.channels.get(clean);
    if (ch) {
      for (const controller of ch.runningControllers.values()) {
        try {
          if (!controller.signal.aborted) controller.abort("specialist_deleted");
        } catch (err) {
          console.debug("[app-specialist] abort controller on deleteProfile failed:", err);
        }
      }
      while (ch.queue.length > 0) {
        const entry = ch.queue.shift()!;
        entry.ticket.status = "cancelled";
        entry.ticket.finishedAt = this.now();
        entry.ticket.error = "专员已删除";
        entry.resolve(structuredClone(entry.ticket));
      }
      this.channels.delete(clean);
    }
    return this.opts.store.delete(clean);
  }

  pause(appId: string): boolean {
    const profile = this.opts.store.get(appId);
    if (!profile) return false;
    const ch = this.ensureChannel(profile.appId);
    ch.paused = true;
    return true;
  }

  resume(appId: string): boolean {
    const profile = this.opts.store.get(appId);
    if (!profile) return false;
    const ch = this.ensureChannel(profile.appId);
    ch.paused = false;
    this.pump(profile.appId);
    return true;
  }

  cancelTicket(ticketId: string): boolean {
    for (const ch of this.channels.values()) {
      const idx = ch.queue.findIndex((q) => q.ticket.ticketId === ticketId);
      if (idx >= 0) {
        const [entry] = ch.queue.splice(idx, 1);
        if (entry) {
          if (entry.signal && entry.onAbort) {
            entry.signal.removeEventListener("abort", entry.onAbort);
          }
          entry.ticket.status = "cancelled";
          entry.ticket.finishedAt = this.now();
          entry.ticket.durationMs = entry.ticket.finishedAt - entry.ticket.createdAt;
          this.pushRecent(ch, entry.ticket);
          entry.resolve(structuredClone(entry.ticket));
          return true;
        }
      }
    }
    return false;
  }

  /** 全局急停：立即中止所有运行中工单的 AbortController 并清空全部排队工单。 */
  handleEmergencyStop(reason = "emergency-stop"): number {
    let cancelled = 0;
    for (const ch of this.channels.values()) {
      for (const controller of ch.runningControllers.values()) {
        try {
          if (!controller.signal.aborted) {
            controller.abort(reason);
            cancelled += 1;
          }
        } catch (err) {
          console.debug("[app-specialist] abort controller on emergency stop failed:", err);
        }
      }
      while (ch.queue.length > 0) {
        const entry = ch.queue.shift()!;
        if (entry.signal && entry.onAbort) {
          entry.signal.removeEventListener("abort", entry.onAbort);
        }
        entry.ticket.status = "cancelled";
        entry.ticket.verdict = "failed";
        entry.ticket.error = `全局桌面急停已激活 (${reason})`;
        entry.ticket.finishedAt = this.now();
        this.pushRecent(ch, entry.ticket);
        entry.resolve(structuredClone(entry.ticket));
        cancelled += 1;
      }
    }
    return cancelled;
  }

  async observe(appId: string, options?: AppSpecialistObserveOptions): Promise<AppSpecialistObserveResult> {
    const profile = this.opts.store.get(appId);
    if (!profile) {
      return {
        ok: false,
        appId,
        channel: "none",
        summaryText: `未找到应用专员 "${appId}"`,
        observedAt: this.now(),
        error: "specialist_not_found",
      };
    }
    if (!this.opts.observeApp) {
      return {
        ok: false,
        appId: profile.appId,
        channel: "none",
        summaryText: "当前运行时未挂载实时观测后端",
        observedAt: this.now(),
        error: "observer_not_configured",
      };
    }
    const res = await this.opts.observeApp(profile, options);
    if (res.ok && res.summaryText) {
      const ch = this.ensureChannel(profile.appId);
      ch.lastStateSummary = res.summaryText.slice(0, 400);
    }
    return res;
  }

  async listDisplays(): Promise<{ displays: HostDisplayInfo[]; virtualDisplayCount: number; staleVirtualRegCount: number }> {
    if (!this.opts.stageManager) {
      return { displays: [], virtualDisplayCount: 0, staleVirtualRegCount: 0 };
    }
    return this.opts.stageManager.listDisplays();
  }

  async stageWindow(appId: string): Promise<{ ok: boolean; record?: StagedWindowRecord; detail: string; error?: string }> {
    const profile = this.opts.store.get(appId);
    if (!profile) {
      return { ok: false, detail: `未找到应用专员 "${appId}"`, error: "specialist_not_found" };
    }
    if (!this.opts.stageManager) {
      return { ok: false, detail: "当前运行时未挂载虚拟副屏舞台管理器", error: "stage_not_configured" };
    }
    return this.opts.stageManager.stageWindow(profile);
  }

  async unstageWindow(appId: string): Promise<{ ok: boolean; restored: boolean; detail: string }> {
    if (!this.opts.stageManager) {
      return { ok: true, restored: false, detail: "当前运行时未挂载虚拟副屏舞台管理器" };
    }
    return this.opts.stageManager.unstageWindow(sanitizeSpecialistAppId(appId));
  }

  async unstageAll(): Promise<{ restoredCount: number }> {
    if (!this.opts.stageManager) {
      return { restoredCount: 0 };
    }
    return this.opts.stageManager.unstageAll();
  }

  async interact(appId: string, input: AppSpecialistInteractInput): Promise<AppSpecialistInteractResult> {
    const profile = this.opts.store.get(appId);
    if (!profile) {
      return {
        ok: false,
        appId,
        kind: input.kind,
        detail: `未找到应用专员 "${appId}"`,
        error: "specialist_not_found",
      };
    }
    if (this.opts.isEmergencyStopped?.()) {
      return {
        ok: false,
        appId: profile.appId,
        kind: input.kind,
        detail: "全局桌面急停已激活，禁止舞台画布交互。",
        error: "desktop_emergency_stopped",
      };
    }
    if (!this.opts.stageManager) {
      return {
        ok: false,
        appId: profile.appId,
        kind: input.kind,
        detail: "当前运行时未挂载虚拟副屏舞台管理器",
        error: "stage_not_configured",
      };
    }
    return this.opts.stageManager.interactWindow(profile, input);
  }

  async vddStatus() {
    if (!this.opts.stageManager) {
      return {
        driverInstalled: false,
        driverRunning: false,
        installerAvailable: false,
        activeMounted: false,
        staleRegistryCount: 0,
      };
    }
    return this.opts.stageManager.getVddStatus();
  }

  async vddMount() {
    if (!this.opts.stageManager) {
      return { ok: false, detail: "未挂载虚拟副屏舞台管理器", error: "stage_not_configured" };
    }
    return this.opts.stageManager.mountVirtualDisplay();
  }

  async vddUnmount() {
    if (!this.opts.stageManager) {
      return { ok: true, unmounted: false, detail: "未挂载虚拟副屏舞台管理器" };
    }
    return this.opts.stageManager.unmountVirtualDisplay();
  }

  async vddInstall() {
    if (!this.opts.stageManager) {
      return { ok: false, detail: "未挂载虚拟副屏舞台管理器", error: "stage_not_configured" };
    }
    return this.opts.stageManager.launchVddInstaller();
  }

  async vddCleanRecords() {
    if (!this.opts.stageManager) {
      return { ok: false, removedCount: 0, detail: "未挂载虚拟副屏舞台管理器", error: "stage_not_configured" };
    }
    return this.opts.stageManager.cleanVddRegistryRecords();
  }

  async discoverApps(query?: string): Promise<{ apps: HostDiscoverableApp[] }> {
    if (!this.opts.stageManager) return { apps: [] };
    const apps = await this.opts.stageManager.discoverHostApps(query);
    return { apps };
  }

  async probeLaunch(input: AppSpecialistProbeInput): Promise<AppSpecialistProbeResult> {
    if (!this.opts.onboarding) {
      if (!this.opts.stageManager) {
        return {
          ok: false,
          launchTarget: input.launchTarget,
          launchedNewProcess: false,
          recommendedChannel: "auto",
          detail: "当前运行时未挂载应用建档探测服务",
          error: "onboarding_not_configured",
        };
      }
      const probe = await this.opts.stageManager.probeAndStageLaunch(input);
      return {
        ...probe,
        launchTarget: input.launchTarget,
        recommendedChannel: "auto",
      };
    }
    return this.opts.onboarding.probeLaunch(input);
  }

  async bootstrapManual(input: AppSpecialistBootstrapManualInput): Promise<AppSpecialistBootstrapManualResult> {
    if (!this.opts.onboarding) {
      return {
        ok: false,
        appId: input.appId,
        manualVaultPath: "",
        manualMarkdown: "",
        usedAi: false,
        detail: "当前运行时未挂载 AI 建档手册生成服务",
        error: "onboarding_not_configured",
      };
    }
    return this.opts.onboarding.bootstrapManual(input);
  }

  async dispatch(input: AppSpecialistTicketInput, signal?: AbortSignal): Promise<AppSpecialistTicket> {
    const cleanId = sanitizeSpecialistAppId(input.appId);
    const profile = this.opts.store.get(cleanId);
    const now = this.now();

    if (!profile) {
      throw new Error(`未找到应用专员 "${input.appId}"，请先调用 app_specialist_list 查看可用专员。`);
    }
    if (!profile.enabled) {
      return {
        ticketId: `tk_${randomUUID().slice(0, 8)}`,
        appId: profile.appId,
        callerId: input.callerId || "unknown",
        task: input.task,
        mode: input.mode ?? "read",
        priority: input.priority ?? "normal",
        ...(input.targetHint ? { targetHint: input.targetHint } : {}),
        confirmed: Boolean(input.confirmed),
        status: "refused",
        verdict: "refused",
        summary: `「${profile.displayName}」当前处于停用状态，未执行工单。`,
        reasoning: "specialist_disabled",
        createdAt: now,
        finishedAt: now,
        durationMs: 0,
      };
    }
    if (this.opts.isEmergencyStopped?.()) {
      return {
        ticketId: `tk_${randomUUID().slice(0, 8)}`,
        appId: profile.appId,
        callerId: input.callerId || "unknown",
        task: input.task,
        mode: input.mode ?? "read",
        priority: input.priority ?? "normal",
        ...(input.targetHint ? { targetHint: input.targetHint } : {}),
        confirmed: Boolean(input.confirmed),
        status: "cancelled",
        verdict: "failed",
        summary: "全局桌面急停已激活，拒绝派发应用工单。",
        error: "desktop_emergency_stopped",
        createdAt: now,
        finishedAt: now,
        durationMs: 0,
      };
    }

    const mode = input.mode ?? "read";
    const priority = input.priority ?? "normal";
    const ticket: AppSpecialistTicket = {
      ticketId: `tk_${randomUUID().slice(0, 8)}`,
      appId: profile.appId,
      callerId: input.callerId || "unknown",
      task: String(input.task ?? "").trim(),
      mode,
      priority,
      ...(input.targetHint ? { targetHint: input.targetHint.trim() } : {}),
      confirmed: Boolean(input.confirmed),
      status: "queued",
      createdAt: now,
    };

    const ch = this.ensureChannel(profile.appId);
    ch.stats.totalTickets += 1;

    // 若专员配置为只读模式且工单显式要求写操作，直接由专员快速拒绝（仍留审计记录）
    if (profile.safetyPolicy.mode === "readonly" && mode === "write") {
      ticket.status = "refused";
      ticket.verdict = "refused";
      ticket.summary = `「${profile.displayName}」当前处于只读保护模式，已拒绝写操作工单。`;
      ticket.reasoning = "专员安全策略 mode=readonly，禁止写/发送类操作。如需放行，请在「应用专员」面板切换为自主守门模式。";
      ticket.finishedAt = this.now();
      ticket.durationMs = 0;
      ch.stats.refused += 1;
      this.pushRecent(ch, ticket);
      return structuredClone(ticket);
    }

    if (signal?.aborted) {
      ticket.status = "cancelled";
      ticket.finishedAt = this.now();
      this.pushRecent(ch, ticket);
      return structuredClone(ticket);
    }

    return await new Promise<AppSpecialistTicket>((resolve, reject) => {
      const entry: QueuedTicketEntry = {
        ticket,
        priorityRank: PRIORITY_RANK[priority],
        resolve,
        reject,
        signal,
      };
      if (signal) {
        const onAbort = () => {
          const idx = ch.queue.indexOf(entry);
          if (idx >= 0) {
            ch.queue.splice(idx, 1);
            ticket.status = "cancelled";
            ticket.finishedAt = this.now();
            this.pushRecent(ch, ticket);
            resolve(structuredClone(ticket));
          }
        };
        entry.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }

      // 按优先级插入，同优先级 FIFO
      let insertIdx = ch.queue.length;
      for (let i = 0; i < ch.queue.length; i += 1) {
        if (entry.priorityRank < ch.queue[i]!.priorityRank) {
          insertIdx = i;
          break;
        }
      }
      ch.queue.splice(insertIdx, 0, entry);
      this.pump(profile.appId);
    });
  }

  private pump(appId: string): void {
    const profile = this.opts.store.get(appId);
    if (!profile || !profile.enabled) return;
    const ch = this.ensureChannel(profile.appId);
    if (ch.paused) return;
    if (this.opts.isEmergencyStopped?.()) {
      this.handleEmergencyStop("emergency-stop");
      return;
    }

    const maxConc = Math.max(1, profile.concurrency);
    while (ch.running.size < maxConc && ch.queue.length > 0) {
      const next = ch.queue.shift()!;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener("abort", next.onAbort);
      }
      if (next.signal?.aborted) {
        next.ticket.status = "cancelled";
        next.ticket.finishedAt = this.now();
        this.pushRecent(ch, next.ticket);
        next.resolve(structuredClone(next.ticket));
        continue;
      }
      void this.runTicketEntry(profile, ch, next);
    }
  }

  private async runTicketEntry(
    profile: AppSpecialistProfile,
    ch: PerAppChannelState,
    entry: QueuedTicketEntry,
  ): Promise<void> {
    const { ticket } = entry;
    ticket.status = "running";
    ticket.startedAt = this.now();
    ch.running.set(ticket.ticketId, ticket);

    const controller = new AbortController();
    ch.runningControllers.set(ticket.ticketId, controller);
    const onCallerAbort = (): void => {
      if (!controller.signal.aborted) {
        controller.abort(entry.signal?.reason ?? "caller_aborted");
      }
    };
    if (entry.signal) {
      if (entry.signal.aborted) {
        onCallerAbort();
      } else {
        entry.signal.addEventListener("abort", onCallerAbort, { once: true });
      }
    }

    const agentId = `specialist:${profile.appId}:${ticket.ticketId}`;
    try {
      const res = await this.opts.executeTicket({
        profile,
        ticket: structuredClone(ticket),
        lastStateSummary: ch.lastStateSummary,
        signal: controller.signal,
      });

      ticket.verdict = res.verdict;
      ticket.summary = res.summary;
      if (res.reasoning) ticket.reasoning = res.reasoning;
      if (res.proposedAction) ticket.proposedAction = res.proposedAction;
      if (res.evidence) ticket.evidence = res.evidence;
      if (res.costUsd !== undefined) ticket.costUsd = res.costUsd;
      if (res.nextStateSummary) {
        ch.lastStateSummary = res.nextStateSummary.slice(0, 400);
      }

      if (res.verdict === "executed") {
        ticket.status = "completed";
        ch.stats.executed += 1;
      } else if (res.verdict === "needs_confirmation") {
        ticket.status = "needs_confirmation";
        ch.stats.needsConfirmation += 1;
      } else if (res.verdict === "refused") {
        ticket.status = "refused";
        ch.stats.refused += 1;
      } else {
        ticket.status = "failed";
        ch.stats.failed += 1;
      }
    } catch (err) {
      ticket.status = "failed";
      ticket.verdict = "failed";
      ticket.error = err instanceof Error ? err.message : String(err);
      ticket.summary = `专员执行异常：${ticket.error}`;
      ch.stats.failed += 1;
    } finally {
      if (entry.signal) {
        entry.signal.removeEventListener("abort", onCallerAbort);
      }
      ch.runningControllers.delete(ticket.ticketId);
      this.opts.appGateway?.releaseAllForAgent(agentId);
      ticket.finishedAt = this.now();
      ticket.durationMs = Math.max(0, ticket.finishedAt - (ticket.startedAt ?? ticket.createdAt));
      ch.running.delete(ticket.ticketId);
      ch.totalDurationMs += ticket.durationMs;
      ch.completedCount += 1;
      ch.stats.avgDurationMs = Math.round(ch.totalDurationMs / ch.completedCount);
      this.pushRecent(ch, ticket);
      entry.resolve(structuredClone(ticket));
      this.pump(profile.appId);
    }
  }

  private pushRecent(ch: PerAppChannelState, ticket: AppSpecialistTicket): void {
    ch.recent.unshift(structuredClone(ticket));
    if (ch.recent.length > MAX_RECENT_TICKETS) {
      ch.recent.length = MAX_RECENT_TICKETS;
    }
  }
}
