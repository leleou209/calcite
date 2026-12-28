/**
 * @calcite/node-agent/desktop —— 动作执行与视觉反馈闭环引擎（ActionFeedback）。
 *
 * 将“校验帧有效 → 检测人为动鼠标 → 坐标换算 / UIA直操 → 执行动作 → 等变化并稳定 → 回传最新画面”
 * 封装进统一管道，使电脑操控 Agent 每次操作自动获得最新视觉反馈与结构化差异。
 */
import type {
  ActionFeedbackResult,
  DesktopBridge,
  DesktopControlSettings,
  DesktopEnvironmentAction,
  DesktopFrame,
  DesktopUiPattern,
  StabilityWaitOptions,
} from "@calcite/contract";
import { checkFrameFreshness, mapFramePointToScreen } from "./coordinate-mapper.ts";
import type { DesktopPerceptionService } from "./perception-service.ts";
import { matchesDesktopWindowScope } from "./window-tracker.ts";

export interface ActionFeedbackRunnerOptions {
  envId: string;
  bridge: DesktopBridge;
  perception: DesktopPerceptionService;
  getSettings: () => DesktopControlSettings;
  windowScope?: string;
  /** 人为移动鼠标判定阈值（像素，默认 40px）。 */
  userMouseThresholdPx?: number;
}

export class ActionFeedbackRunner {
  private readonly envId: string;
  private readonly bridge: DesktopBridge;
  private readonly perception: DesktopPerceptionService;
  private readonly getSettings: () => DesktopControlSettings;
  private readonly windowScope?: string;
  private readonly userMouseThresholdPx: number;
  private lastAgentCursor: { x: number; y: number } | null = null;

  constructor(opts: ActionFeedbackRunnerOptions) {
    this.envId = opts.envId;
    this.bridge = opts.bridge;
    this.perception = opts.perception;
    this.getSettings = opts.getSettings;
    this.windowScope = opts.windowScope?.trim() || undefined;
    this.userMouseThresholdPx = opts.userMouseThresholdPx ?? 40;
  }

  /** 检测用户是否主动移动了鼠标（超过阈值则立即让权暂停）。 */
  async checkUserMouseInterference(): Promise<boolean> {
    const settings = this.getSettings();
    if (!settings.pauseOnUserMouseMove || !this.lastAgentCursor || !this.bridge.getCursorPosition) {
      return false;
    }
    const cur = await this.bridge.getCursorPosition();
    if (!cur) return false;
    const dist = Math.hypot(cur.x - this.lastAgentCursor.x, cur.y - this.lastAgentCursor.y);
    return dist > this.userMouseThresholdPx;
  }

  resetCursorTracking(): void {
    this.lastAgentCursor = null;
  }

  async execute(action: DesktopEnvironmentAction): Promise<{
    feedback: ActionFeedbackResult;
    afterFrame?: DesktopFrame;
    afterImageBase64?: string;
  }> {
    const startedAt = Date.now();
    const toolName = `desktop_${action.type}`;

    // 1. 检测人为动鼠标让权（非 focus_window / navigate 动作）
    if (action.type !== "focus_window" && action.type !== "navigate") {
      if (await this.checkUserMouseInterference()) {
        const obs = await this.perception.observe({ includeElements: false, prefix: "paused-mouse" });
        const feedback: ActionFeedbackResult = {
          ok: false,
          actionExecuted: false,
          envId: this.envId,
          tool: toolName,
          visualChanged: false,
          changeRatio: 0,
          changedRegions: [],
          stability: obs.ok ? obs.frame.stability : "unknown",
          windowChanged: false,
          pausedByUserMouse: true,
          elapsedMs: Date.now() - startedAt,
          error: "paused_by_user_mouse_move",
          message: "Paused because user moved the mouse cursor. Observe again and resume when user is idle.",
        };
        this.lastAgentCursor = null;
        return {
          feedback,
          ...(obs.ok ? { afterFrame: obs.frame, afterImageBase64: obs.imageBase64 } : {}),
        };
      }
    }

    // 2. 解析参考帧并做过期校验
    const refFrameId = "frameId" in action ? action.frameId : undefined;
    const beforeFrame = refFrameId
      ? this.perception.buffer.getMetadata(refFrameId)
      : this.perception.getLatestFrame();

    if (refFrameId && !beforeFrame) {
      const obs = await this.perception.observe({ prefix: "missing-frame" });
      return {
        feedback: {
          ok: false,
          actionExecuted: false,
          envId: this.envId,
          tool: toolName,
          beforeFrameId: refFrameId,
          afterFrameId: obs.ok ? obs.frame.frameId : undefined,
          visualChanged: false,
          changeRatio: 0,
          changedRegions: [],
          stability: obs.ok ? obs.frame.stability : "unknown",
          windowChanged: false,
          staleFrameRejected: true,
          elapsedMs: Date.now() - startedAt,
          error: "frame_not_found",
          message: `Frame "${refFrameId}" was not found. Returning a fresh observation instead.`,
        },
        ...(obs.ok ? { afterFrame: obs.frame, afterImageBase64: obs.imageBase64 } : {}),
      };
    }

    const allowStale = "allowStaleFrame" in action ? Boolean(action.allowStaleFrame) : false;
    const requestedWinTitle = "windowTitle" in action ? action.windowTitle : undefined;
    const targetWinQuery = requestedWinTitle ?? beforeFrame?.window?.handle ?? beforeFrame?.window?.title;

    if (beforeFrame && !allowStale && (action.type === "click" || action.type === "click_element" || action.type === "drag")) {
      const currentWin = await this.perception.tracker.findWindow(targetWinQuery);
      const freshness = checkFrameFreshness({
        frame: beforeFrame,
        currentWindow: currentWin,
      });
      if (!freshness.fresh) {
        const obs = await this.perception.observe({
          ...(targetWinQuery ? { windowTitle: targetWinQuery } : {}),
          prefix: "stale-refresh",
        });
        const feedback: ActionFeedbackResult = {
          ok: false,
          actionExecuted: false,
          envId: this.envId,
          tool: toolName,
          beforeFrameId: beforeFrame.frameId,
          afterFrameId: obs.ok ? obs.frame.frameId : undefined,
          visualChanged: true,
          changeRatio: 1,
          changedRegions: [],
          stability: obs.ok ? obs.frame.stability : "unknown",
          windowChanged: freshness.reason === "window_changed",
          staleFrameRejected: true,
          elapsedMs: Date.now() - startedAt,
          error: freshness.reason ?? "stale_frame",
          message: `${freshness.detail ?? "Frame is stale."} Refused blind input and returned a fresh frame.`,
        };
        return {
          feedback,
          ...(obs.ok ? { afterFrame: obs.frame, afterImageBase64: obs.imageBase64 } : {}),
        };
      }
    }

    // 3. 窗口作用域校验（写动作前必须确认目标前景或目标窗口合法）
    if (this.windowScope && action.type !== "focus_window" && action.type !== "navigate") {
      const activeWin = await this.perception.tracker.findWindow(requestedWinTitle);
      if (!matchesDesktopWindowScope(activeWin, this.windowScope)) {
        return {
          feedback: {
            ok: false,
            actionExecuted: false,
            envId: this.envId,
            tool: toolName,
            beforeFrameId: beforeFrame?.frameId,
            visualChanged: false,
            changeRatio: 0,
            changedRegions: [],
            stability: "unknown",
            windowChanged: false,
            elapsedMs: Date.now() - startedAt,
            error: "desktop_window_scope_violation",
            message: `Active window does not match windowScope "${this.windowScope}". Focus an allowed window first.`,
          },
        };
      }
    }

    // 4. 执行底层动作（支持 UIA Control Patterns 优先 + 坐标精准换算降级）
    let actionOk = false;
    let actionError: string | undefined;
    let usedUiaPattern: DesktopUiPattern | undefined;
    let mappedPoint: { x: number; y: number } | undefined;
    let actionSummary = toolName;
    let afterWindowQuery = targetWinQuery;

    if (action.type === "click") {
      const pt = mapFramePointToScreen(beforeFrame, action.x, action.y);
      mappedPoint = { x: pt.x, y: pt.y };
      actionSummary = `click(${pt.x}, ${pt.y}, ${action.button ?? "left"})`;
      const res = await this.bridge.click({
        x: pt.x,
        y: pt.y,
        button: action.button ?? "left",
        clicks: action.clicks ?? 1,
      });
      actionOk = res.ok;
      actionError = res.error;
      if (actionOk) this.lastAgentCursor = { x: pt.x, y: pt.y };
    } else if (action.type === "click_element") {
      const el = beforeFrame?.elements?.find((e) => e.id === action.elementId);
      if (!el) {
        return {
          feedback: {
            ok: false,
            actionExecuted: false,
            envId: this.envId,
            tool: toolName,
            beforeFrameId: beforeFrame?.frameId,
            visualChanged: false,
            changeRatio: 0,
            changedRegions: [],
            stability: "unknown",
            windowChanged: false,
            elapsedMs: Date.now() - startedAt,
            error: "element_not_found_in_frame",
            message: `Element "${action.elementId}" not found in frame "${action.frameId}". Call desktop_observe with includeElements=true.`,
          },
        };
      }
      actionSummary = `click_element(${el.id}:${el.name || el.role})`;
      // 优先尝试无焦点 UIA Control Pattern（invoke / toggle / selection）
      const supportsDirectPattern =
        this.bridge.invokeElement &&
        (!action.button || action.button === "left") &&
        (!action.clicks || action.clicks === 1) &&
        el.patterns &&
        el.patterns.some((p) => p === "invoke" || p === "toggle" || p === "selection");

      if (supportsDirectPattern && this.bridge.invokeElement) {
        const inv = await this.bridge.invokeElement({
          windowTitle: beforeFrame?.window?.handle || beforeFrame?.window?.title,
          name: el.name,
          automationId: el.automationId,
          controlType: el.role,
          action: el.patterns!.includes("invoke")
            ? "invoke"
            : el.patterns!.includes("toggle")
              ? "toggle"
              : "select",
        });
        if (inv.ok) {
          actionOk = true;
          usedUiaPattern = inv.patternUsed ?? "invoke";
        }
      }
      // 不支持 UIA Pattern 或触发失败 → 平滑降级至控件中心坐标点击
      if (!actionOk) {
        const cx = Math.round(el.screenBounds.x + el.screenBounds.width / 2);
        const cy = Math.round(el.screenBounds.y + el.screenBounds.height / 2);
        mappedPoint = { x: cx, y: cy };
        const res = await this.bridge.click({
          x: cx,
          y: cy,
          button: action.button ?? "left",
          clicks: action.clicks ?? 1,
        });
        actionOk = res.ok;
        actionError = res.error;
        if (actionOk) this.lastAgentCursor = { x: cx, y: cy };
      }
    } else if (action.type === "type") {
      actionSummary = `type(${action.text.length} chars)`;
      if (action.elementId && beforeFrame && this.bridge.invokeElement) {
        const el = beforeFrame.elements?.find((e) => e.id === action.elementId);
        if (el?.patterns?.includes("value")) {
          const inv = await this.bridge.invokeElement({
            windowTitle: beforeFrame.window?.handle || beforeFrame.window?.title,
            name: el.name,
            automationId: el.automationId,
            controlType: el.role,
            action: "set_value",
            value: action.text,
          });
          if (inv.ok) {
            actionOk = true;
            usedUiaPattern = "value";
          }
        }
        if (!actionOk && el) {
          const cx = Math.round(el.screenBounds.x + el.screenBounds.width / 2);
          const cy = Math.round(el.screenBounds.y + el.screenBounds.height / 2);
          await this.bridge.click({ x: cx, y: cy, button: "left", clicks: 1 });
          this.lastAgentCursor = { x: cx, y: cy };
        }
      }
      if (!actionOk) {
        const res = await this.bridge.typeText(action.text);
        actionOk = res.ok;
        actionError = res.error;
      }
      if (actionOk && action.pressEnter) {
        await this.bridge.hotkey(["enter"]);
      }
    } else if (action.type === "hotkey") {
      actionSummary = `hotkey(${action.keys.join("+")})`;
      const res = await this.bridge.hotkey(action.keys);
      actionOk = res.ok;
      actionError = res.error;
    } else if (action.type === "drag") {
      const fromPt = mapFramePointToScreen(beforeFrame, action.fromX, action.fromY);
      const toPt = mapFramePointToScreen(beforeFrame, action.toX, action.toY);
      mappedPoint = { x: toPt.x, y: toPt.y };
      actionSummary = `drag(${fromPt.x},${fromPt.y}->${toPt.x},${toPt.y})`;
      const res = await this.bridge.drag({
        fromX: fromPt.x,
        fromY: fromPt.y,
        toX: toPt.x,
        toY: toPt.y,
        durationMs: action.durationMs,
      });
      actionOk = res.ok;
      actionError = res.error;
      if (actionOk) this.lastAgentCursor = { x: toPt.x, y: toPt.y };
    } else if (action.type === "scroll") {
      let pt: { x: number; y: number } | undefined;
      if (action.x !== undefined && action.y !== undefined) {
        const mapped = mapFramePointToScreen(beforeFrame, action.x, action.y);
        pt = { x: mapped.x, y: mapped.y };
        mappedPoint = pt;
      }
      actionSummary = `scroll(${action.delta})`;
      const res = await this.bridge.scroll({
        delta: action.delta,
        ...(pt ? { x: pt.x, y: pt.y } : {}),
      });
      actionOk = res.ok;
      actionError = res.error;
      if (actionOk && pt) this.lastAgentCursor = pt;
    } else if (action.type === "focus_window") {
      actionSummary = `focus_window(${action.query})`;
      const res = await this.bridge.focusWindow(action.query);
      actionOk = res.ok;
      actionError = res.error;
      if (res.window) {
        afterWindowQuery = res.window.handle || res.window.title;
      }
    } else {
      actionOk = false;
      actionError = `Unsupported desktop action: ${(action as { type: string }).type}`;
    }

    if (!actionOk) {
      const feedback: ActionFeedbackResult = {
        ok: false,
        actionExecuted: false,
        envId: this.envId,
        tool: toolName,
        beforeFrameId: beforeFrame?.frameId,
        visualChanged: false,
        changeRatio: 0,
        changedRegions: [],
        stability: "unknown",
        windowChanged: false,
        ...(usedUiaPattern ? { usedUiaPattern } : {}),
        ...(mappedPoint ? { mappedPoint } : {}),
        elapsedMs: Date.now() - startedAt,
        error: actionError ?? "action_failed",
        message: actionError ?? "Desktop action failed.",
      };
      this.perception.history.record({
        timestamp: Date.now(),
        envId: this.envId,
        tool: toolName,
        summary: actionSummary,
        beforeFrameId: beforeFrame?.frameId,
        visualChanged: false,
        changeRatio: 0,
        changedRegions: [],
        stability: "unknown",
        ok: false,
        error: feedback.error,
      });
      return { feedback };
    }

    // 5. 动作后等待视觉变化并稳定，获取最新截图
    const stabilityOpts: StabilityWaitOptions = {
      initialDelayMs: 100,
      pollIntervalMs: 120,
      stableFramesRequired: 2,
      minStableDurationMs: 220,
      timeoutMs: 2500,
      requireChangeFirst: false,
      ...(action.stability ?? {}),
    };
    const settled = await this.perception.waitForStability({
      baselineFrame: beforeFrame,
      windowTitle: afterWindowQuery,
      stability: stabilityOpts,
      prefix: `after-${action.type}`,
    });

    const afterFrame = settled.ok ? settled.frame : undefined;
    const afterImageBase64 = settled.ok ? settled.imageBase64 : undefined;
    const windowChanged = Boolean(
      beforeFrame?.window?.handle &&
        afterFrame?.window?.handle &&
        beforeFrame.window.handle !== afterFrame.window.handle,
    );
    const visualChanged = Boolean(
      windowChanged ||
        (afterFrame && afterFrame.changeRatio >= (stabilityOpts.minChangeRatio ?? 0.002)) ||
        (beforeFrame && afterFrame && beforeFrame.contentHash !== afterFrame.contentHash),
    );

    const feedback: ActionFeedbackResult = {
      ok: true,
      actionExecuted: true,
      envId: this.envId,
      tool: toolName,
      ...(beforeFrame ? { beforeFrameId: beforeFrame.frameId } : {}),
      ...(afterFrame ? { afterFrameId: afterFrame.frameId } : {}),
      visualChanged,
      changeRatio: afterFrame?.changeRatio ?? 0,
      changedRegions: afterFrame?.changedRegions ?? [],
      stability: afterFrame?.stability ?? "unknown",
      windowChanged,
      ...(settled.ok && settled.timedOut ? { timedOut: true } : {}),
      ...(usedUiaPattern ? { usedUiaPattern } : {}),
      ...(mappedPoint ? { mappedPoint } : {}),
      elapsedMs: Date.now() - startedAt,
    };

    this.perception.history.record({
      timestamp: Date.now(),
      envId: this.envId,
      tool: toolName,
      summary: actionSummary,
      beforeFrameId: beforeFrame?.frameId,
      afterFrameId: afterFrame?.frameId,
      visualChanged,
      changeRatio: feedback.changeRatio,
      changedRegions: feedback.changedRegions,
      stability: feedback.stability,
      ok: true,
    });

    return {
      feedback,
      ...(afterFrame ? { afterFrame } : {}),
      ...(afterImageBase64 ? { afterImageBase64 } : {}),
    };
  }
}
