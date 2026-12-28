/**
 * @calcite/node-agent —— 内置电脑控制与持续视觉感知（desktop_*）安全工具集（W1–W5 全面升级版）。
 *
 * 强制护栏与核心能力：
 * - 全局 `settings.enabled` 总开关与 `emergencyStopped` 急停状态校验；
 * - 有效 `windowScope`（`config.windowScope || settings.defaultWindowScope`）严格窗口作用域锁（禁止越界回退全屏）；
 * - 单节点 `maxSteps`（`config.maxSteps ?? settings.defaultMaxSteps ?? 30`）操控步数预算；
 * - 真正的多模态工具结果回传（`TextContent + ImageContent`），让 DeepSeek V4.1 Flash 等模型直接“看见”桌面；
 * - 动作-视觉反馈闭环（`frameId` 过期校验 → 坐标自动换算 / UIA Pattern 无焦点直操 → C# 内存级等待稳定 → 自动回传新图）；
 * - 绑定 `ExecutionEnvironmentManager` 时按 `inputLockKey` 自动持租约执行，确保共享宿主机互斥、独立环境真并行；
 * - 所有工具的 `description` 经 `resolveEffectiveToolAiPrompt` 解析，绝不混入人类注释。
 */
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  resolveEffectiveToolAiPrompt,
  type DesktopBridge,
  type DesktopControlSettings,
  type DesktopEnvironmentAction,
  type DesktopNodeConfig,
  type DesktopWindowInfo,
  type MediaAttachment,
  type StabilityWaitOptions,
  type ToolMetadataOverride,
} from "@calcite/contract";
import { ActionFeedbackRunner } from "./desktop/action-feedback.ts";
import { DesktopPerceptionService } from "./desktop/perception-service.ts";
import { buildVisualToolResult } from "./desktop/visual-tool-result.ts";
import { matchesDesktopWindowScope } from "./desktop/window-tracker.ts";
import type { ExecutionEnvironmentManager } from "./environment/environment-manager.ts";

/** 向后兼容导出：判断窗口是否命中给定的窗口作用域规则。 */
export function matchesWindowScope(
  win: { title?: string; processName?: string } | null | undefined,
  scope?: string,
): boolean {
  return matchesDesktopWindowScope(win, scope);
}

export interface DesktopToolsContext {
  bridge?: DesktopBridge;
  settings: DesktopControlSettings;
  config?: DesktopNodeConfig;
  workspaceDir: string;
  allowedToolIds: readonly string[];
  globalToolOverrides?: Record<string, ToolMetadataOverride>;
  nodeToolOverrides?: Record<string, string>;
  onAttachment?: (att: MediaAttachment) => void;
  /** W4–W5 可选执行环境管理器与绑定环境 ID（未传时退回单机直连感知服务）。 */
  environmentManager?: ExecutionEnvironmentManager;
  envId?: string;
  agentId?: string;
}

function jsonResult(payload: Record<string, unknown>, details?: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    details: details ?? payload,
  };
}

/**
 * 构建节点授权的 `desktop_*` 持续视觉感知与操控工具定义集合。
 */
export function buildDesktopTools(ctx: DesktopToolsContext): ToolDefinition[] {
  const wanted = new Set(ctx.allowedToolIds);
  const tools: ToolDefinition[] = [];

  const effectiveScope = ctx.config?.windowScope?.trim() || ctx.settings.defaultWindowScope?.trim() || "";
  const maxSteps = Math.max(1, Math.floor(ctx.config?.maxSteps ?? ctx.settings.defaultMaxSteps ?? 30));
  const captureEveryStep = ctx.config?.captureEveryStep ?? ctx.settings.captureEveryStep ?? true;
  const envId = ctx.envId?.trim() || "host-default";
  const agentId = ctx.agentId?.trim() || "desktop-agent";
  let stepsUsed = 0;

  // 若未由 EnvironmentManager 托管环境实例，则本地初始化专属持续视觉感知 + 动作反馈闭环
  const localPerception = ctx.bridge
    ? new DesktopPerceptionService({
        envId,
        bridge: ctx.bridge,
        workspaceDir: ctx.workspaceDir,
        windowScope: effectiveScope || undefined,
        preferBackgroundCapture: ctx.settings.executionVisibility !== "foreground_hud",
        onAttachment: ctx.onAttachment,
      })
    : null;

  const localActionRunner =
    ctx.bridge && localPerception
      ? new ActionFeedbackRunner({
          envId,
          bridge: ctx.bridge,
          perception: localPerception,
          getSettings: () => ctx.settings,
          windowScope: effectiveScope || undefined,
        })
      : null;

  const managedEnv = () => (ctx.environmentManager ? ctx.environmentManager.get(envId) : undefined);

  const promptFor = (toolId: string, fallback: string): string =>
    resolveEffectiveToolAiPrompt({
      toolKey: toolId,
      defaultPrompt: fallback,
      globalOverrides: ctx.globalToolOverrides,
      nodeOverrides: ctx.nodeToolOverrides,
    });

  const checkBaseGuard = (toolId: string) => {
    const env = managedEnv();
    if (!ctx.bridge && !env) {
      return jsonResult({
        ok: false,
        error: "desktop_bridge_unavailable",
        tool: toolId,
        message: "Desktop control bridge is not attached on this host.",
      });
    }
    if (ctx.environmentManager?.isEmergencyStopped()) {
      return jsonResult({
        ok: false,
        error: "desktop_emergency_stopped",
        tool: toolId,
        message: "Execution environments are halted by emergency stop. Reset emergency stop to resume.",
      });
    }
    if (ctx.bridge) {
      const status = ctx.bridge.getStatus();
      if (!status.supported && !env) {
        return jsonResult({
          ok: false,
          error: "desktop_platform_unsupported",
          platform: status.platform,
          message: `Desktop control is not supported on platform "${status.platform}".`,
        });
      }
      if (!ctx.settings.enabled || !status.enabled) {
        return jsonResult({
          ok: false,
          error: "desktop_control_disabled",
          tool: toolId,
          message: "Desktop control is disabled in Settings. Enable Desktop Control before calling desktop_* tools.",
        });
      }
      if (status.emergencyStopped) {
        return jsonResult({
          ok: false,
          error: "desktop_emergency_stopped",
          reason: status.emergencyStopReason ?? "manual",
          message: `Desktop control is halted by emergency stop (${status.emergencyStopReason ?? "manual"}). Reset emergency stop to resume.`,
        });
      }
    }
    return null;
  };

  const checkStepBudget = (toolId: string) => {
    if (stepsUsed >= maxSteps) {
      return jsonResult({
        ok: false,
        error: "desktop_max_steps_exceeded",
        tool: toolId,
        stepsUsed,
        maxSteps,
        message: `Desktop action step budget exhausted (${stepsUsed}/${maxSteps}).`,
      });
    }
    return null;
  };

  const runClosedLoopAction = async (
    toolId: string,
    action: DesktopEnvironmentAction,
  ) => {
    const guard = checkBaseGuard(toolId);
    if (guard) return guard;
    const budgetErr = checkStepBudget(toolId);
    if (budgetErr) return budgetErr;

    stepsUsed += 1;
    const env = managedEnv();
    const result = env && ctx.environmentManager
      ? await ctx.environmentManager.executeWithLease(envId, agentId, action)
      : await localActionRunner!.execute(action);

    const { feedback, afterFrame, afterImageBase64 } = result;
    const screenshotUri = afterFrame?.image.artifactUri;
    const includeImage = captureEveryStep && Boolean(afterImageBase64);

    return buildVisualToolResult({
      ok: feedback.ok,
      frame: afterFrame,
      imageBase64: includeImage ? afterImageBase64 : undefined,
      feedback,
      extra: {
        stepsUsed,
        maxSteps,
        ...(screenshotUri ? { screenshotUri } : {}),
        ...(feedback.error ? { error: feedback.error } : {}),
        ...(feedback.message ? { message: feedback.message } : {}),
      },
    });
  };

  // ── 感知类工具 ──────────────────────────────────────────────────────

  if (wanted.has("desktop_observe")) {
    tools.push(
      defineTool({
        name: "desktop_observe",
        label: "desktop_observe",
        description: promptFor(
          "desktop_observe",
          "Observe the target desktop window or environment and return a live image, frameId, bounds, stability, and optional UI elements.",
        ),
        parameters: Type.Object({
          windowTitle: Type.Optional(Type.String({ description: "Optional target window title, process name, or handle" })),
          includeElements: Type.Optional(Type.Boolean({ description: "Include UI Automation interactive elements (default true)" })),
          maxElements: Type.Optional(Type.Number({ description: "Maximum number of UI elements (default 80)" })),
          maxDepth: Type.Optional(Type.Number({ description: "Maximum UI tree depth (default 5)" })),
        }),
        async execute(_id, params) {
          const guard = checkBaseGuard("desktop_observe");
          if (guard) return guard;
          const env = managedEnv();
          if (env && ctx.environmentManager) {
            try {
              const obs = await ctx.environmentManager.observeAs(envId, agentId, {
                ...(params.windowTitle ? { windowTitle: params.windowTitle } : {}),
                includeElements: params.includeElements ?? true,
              });
              return buildVisualToolResult({
                ok: true,
                frame: obs.frame,
                imageBase64: obs.imageBase64,
                extra: { uri: obs.frame.image.artifactUri },
              });
            } catch (err) {
              return jsonResult({ ok: false, error: "observe_failed", message: (err as Error).message });
            }
          }
          const obs = await localPerception!.observe({
            ...(params.windowTitle ? { windowTitle: params.windowTitle } : {}),
            includeElements: params.includeElements ?? true,
            ...(params.maxElements !== undefined ? { maxElements: params.maxElements } : {}),
            ...(params.maxDepth !== undefined ? { maxDepth: params.maxDepth } : {}),
          });
          if (!obs.ok) {
            return jsonResult({ ok: false, error: obs.error, message: obs.message });
          }
          return buildVisualToolResult({
            ok: true,
            frame: obs.frame,
            imageBase64: obs.imageBase64,
            extra: { uri: obs.frame.image.artifactUri },
          });
        },
      }),
    );
  }

  if (wanted.has("desktop_list_windows")) {
    tools.push(
      defineTool({
        name: "desktop_list_windows",
        label: "desktop_list_windows",
        description: promptFor(
          "desktop_list_windows",
          "List visible desktop windows (title, processName, pid, bounds, isForeground).",
        ),
        parameters: Type.Object({}),
        async execute() {
          const guard = checkBaseGuard("desktop_list_windows");
          if (guard) return guard;
          const allWindows = await ctx.bridge!.listWindows();
          const windows = effectiveScope
            ? allWindows.filter((w) => matchesDesktopWindowScope(w, effectiveScope))
            : allWindows;
          return jsonResult({
            ok: true,
            envId,
            windowScope: effectiveScope || undefined,
            count: windows.length,
            windows,
          });
        },
      }),
    );
  }

  if (wanted.has("desktop_ui_tree")) {
    tools.push(
      defineTool({
        name: "desktop_ui_tree",
        label: "desktop_ui_tree",
        description: promptFor(
          "desktop_ui_tree",
          "Inspect the Windows UI Automation element tree of the foreground or named window.",
        ),
        parameters: Type.Object({
          windowTitle: Type.Optional(Type.String({ description: "Optional window title or process query" })),
          maxElements: Type.Optional(Type.Number({ description: "Maximum number of elements to return" })),
          maxDepth: Type.Optional(Type.Number({ description: "Maximum UI tree traversal depth" })),
        }),
        async execute(_id, params) {
          const guard = checkBaseGuard("desktop_ui_tree");
          if (guard) return guard;
          const resolved = await localPerception!.tracker.resolveTargetWindow(params.windowTitle);
          if (!resolved.ok) {
            return jsonResult({
              ok: false,
              error: resolved.error ?? "desktop_window_scope_violation",
              windowScope: effectiveScope || undefined,
              message: resolved.message,
            });
          }
          const tree = await ctx.bridge!.getUiTree({
            ...(resolved.query ? { windowTitle: resolved.query } : params.windowTitle ? { windowTitle: params.windowTitle } : {}),
            ...(params.maxElements !== undefined ? { maxElements: params.maxElements } : {}),
            ...(params.maxDepth !== undefined ? { maxDepth: params.maxDepth } : {}),
          });
          if (effectiveScope && tree.window && !matchesDesktopWindowScope(tree.window, effectiveScope)) {
            return jsonResult({
              ok: false,
              error: "desktop_window_scope_violation",
              windowScope: effectiveScope,
              message: `Inspected window "${tree.window.title}" is outside windowScope "${effectiveScope}".`,
            });
          }
          return jsonResult({
            ok: true,
            window: tree.window,
            elementCount: tree.elements.length,
            elements: tree.elements,
          });
        },
      }),
    );
  }

  if (wanted.has("desktop_screenshot")) {
    tools.push(
      defineTool({
        name: "desktop_screenshot",
        label: "desktop_screenshot",
        description: promptFor(
          "desktop_screenshot",
          "Capture a PNG screenshot of a named window or current environment and return both frame metadata and live image.",
        ),
        parameters: Type.Object({
          windowTitle: Type.Optional(Type.String({ description: "Optional window title, process query, or handle" })),
        }),
        async execute(_id, params) {
          const guard = checkBaseGuard("desktop_screenshot");
          if (guard) return guard;
          const env = managedEnv();
          if (env && ctx.environmentManager) {
            try {
              const obs = await ctx.environmentManager.observeAs(envId, agentId, {
                ...(params.windowTitle ? { windowTitle: params.windowTitle } : {}),
                includeElements: false,
              });
              return buildVisualToolResult({
                ok: true,
                frame: obs.frame,
                imageBase64: obs.imageBase64,
                extra: {
                  uri: obs.frame.image.artifactUri,
                  width: obs.frame.image.width,
                  height: obs.frame.image.height,
                  ...(obs.frame.window?.title ? { activeWindow: obs.frame.window.title } : {}),
                },
              });
            } catch (err) {
              return jsonResult({ ok: false, error: "screenshot_failed", message: (err as Error).message });
            }
          }
          const obs = await localPerception!.observe({
            ...(params.windowTitle ? { windowTitle: params.windowTitle } : {}),
            includeElements: false,
            prefix: "shot",
          });
          if (!obs.ok) {
            return jsonResult({ ok: false, error: obs.error, message: obs.message });
          }
          return buildVisualToolResult({
            ok: true,
            frame: obs.frame,
            imageBase64: obs.imageBase64,
            extra: {
              uri: obs.frame.image.artifactUri,
              width: obs.frame.image.width,
              height: obs.frame.image.height,
              ...(obs.frame.window?.title ? { activeWindow: obs.frame.window.title } : {}),
            },
          });
        },
      }),
    );
  }

  if (wanted.has("desktop_inspect_region")) {
    tools.push(
      defineTool({
        name: "desktop_inspect_region",
        label: "desktop_inspect_region",
        description: promptFor(
          "desktop_inspect_region",
          "Crop and zoom a region (x, y, width, height, zoom) of an existing frameId and return a high-detail image.",
        ),
        parameters: Type.Object({
          frameId: Type.String({ description: "Existing frameId from desktop_observe or a previous action" }),
          x: Type.Number({ description: "Region left X in frame pixels" }),
          y: Type.Number({ description: "Region top Y in frame pixels" }),
          width: Type.Number({ description: "Region width in frame pixels" }),
          height: Type.Number({ description: "Region height in frame pixels" }),
          zoom: Type.Optional(Type.Number({ description: "Magnification factor 1..3 (default 2)" })),
        }),
        async execute(_id, params) {
          const guard = checkBaseGuard("desktop_inspect_region");
          if (guard) return guard;
          const env = managedEnv();
          if (env) {
            try {
              const obs = await env.inspectRegion(params);
              return buildVisualToolResult({
                ok: true,
                frame: obs.frame,
                imageBase64: obs.imageBase64,
              });
            } catch (err) {
              return jsonResult({ ok: false, error: "inspect_region_failed", message: (err as Error).message });
            }
          }
          const res = await localPerception!.inspectRegion(params);
          if (!res.ok) {
            return jsonResult({ ok: false, error: res.error, message: res.message });
          }
          return buildVisualToolResult({
            ok: true,
            frame: res.frame,
            imageBase64: res.imageBase64,
          });
        },
      }),
    );
  }

  if (wanted.has("desktop_compare")) {
    tools.push(
      defineTool({
        name: "desktop_compare",
        label: "desktop_compare",
        description: promptFor(
          "desktop_compare",
          "Compare two frameIds locally and return visual diff ratio, changed regions, and window change status.",
        ),
        parameters: Type.Object({
          frameIdA: Type.String({ description: "Baseline frameId" }),
          frameIdB: Type.String({ description: "Target frameId to compare against baseline" }),
        }),
        async execute(_id, params) {
          const guard = checkBaseGuard("desktop_compare");
          if (guard) return guard;
          const env = managedEnv();
          const diff = env
            ? await env.compareFrames(params.frameIdA, params.frameIdB)
            : localPerception!.compareFrames(params.frameIdA, params.frameIdB);
          if (!diff) {
            return jsonResult({
              ok: false,
              error: "frame_not_found",
              message: `One or both frames (${params.frameIdA}, ${params.frameIdB}) were not found.`,
            });
          }
          return jsonResult({ ok: true, diff });
        },
      }),
    );
  }

  if (wanted.has("desktop_recall_frame")) {
    tools.push(
      defineTool({
        name: "desktop_recall_frame",
        label: "desktop_recall_frame",
        description: promptFor(
          "desktop_recall_frame",
          "Recall a previously captured frameId from the frame buffer or workspace artifacts and return its image.",
        ),
        parameters: Type.Object({
          frameId: Type.String({ description: "Historical frameId to recall" }),
        }),
        async execute(_id, params) {
          const guard = checkBaseGuard("desktop_recall_frame");
          if (guard) return guard;
          const env = managedEnv();
          const recalled = env ? await env.recallFrame(params.frameId) : localPerception!.recallFrame(params.frameId);
          if (!recalled) {
            return jsonResult({
              ok: false,
              error: "frame_not_found",
              message: `Frame "${params.frameId}" could not be recalled from buffer or artifacts.`,
            });
          }
          return buildVisualToolResult({
            ok: true,
            frame: recalled.frame,
            imageBase64: recalled.imageBase64,
            extra: { recalled: true },
          });
        },
      }),
    );
  }

  // ── 动作类工具（内置动作-视觉反馈闭环） ─────────────────────────────

  if (wanted.has("desktop_focus_window")) {
    tools.push(
      defineTool({
        name: "desktop_focus_window",
        label: "desktop_focus_window",
        description: promptFor(
          "desktop_focus_window",
          "Focus and bring a window matching title/process query to the foreground. Must satisfy windowScope if configured.",
        ),
        parameters: Type.Object({
          query: Type.String({ description: "Window title, process name, or handle substring" }),
        }),
        async execute(_id, params) {
          const guard = checkBaseGuard("desktop_focus_window");
          if (guard) return guard;
          if (effectiveScope && ctx.bridge) {
            const allWindows = await ctx.bridge.listWindows();
            const q = params.query.trim().toLowerCase();
            const candidate: DesktopWindowInfo | undefined = allWindows.find(
              (w) =>
                w.handle.toLowerCase() === q ||
                w.title.toLowerCase().includes(q) ||
                w.processName.toLowerCase().includes(q),
            );
            if (!candidate || !matchesDesktopWindowScope(candidate, effectiveScope)) {
              return jsonResult({
                ok: false,
                error: "desktop_window_scope_violation",
                windowScope: effectiveScope,
                query: params.query,
                message: `No window matching "${params.query}" satisfies windowScope "${effectiveScope}".`,
              });
            }
          }
          return runClosedLoopAction("desktop_focus_window", {
            type: "focus_window",
            query: params.query,
          });
        },
      }),
    );
  }

  if (wanted.has("desktop_click")) {
    tools.push(
      defineTool({
        name: "desktop_click",
        label: "desktop_click",
        description: promptFor(
          "desktop_click",
          "Click at (x, y) mapped via frameId (or screen coords), wait for visual stability, and return the updated image.",
        ),
        parameters: Type.Object({
          frameId: Type.Optional(Type.String({ description: "Reference frameId for accurate window/DPI/zoom coordinate mapping" })),
          x: Type.Number({ description: "X coordinate (frame pixels when frameId is provided, else screen pixels)" }),
          y: Type.Number({ description: "Y coordinate (frame pixels when frameId is provided, else screen pixels)" }),
          button: Type.Optional(
            Type.Union([Type.Literal("left"), Type.Literal("right"), Type.Literal("middle")]),
          ),
          clicks: Type.Optional(Type.Number({ description: "Number of clicks (1=single, 2=double)" })),
          allowStaleFrame: Type.Optional(Type.Boolean({ description: "Allow clicking even if frame age exceeds default limit" })),
          waitTimeoutMs: Type.Optional(Type.Number({ description: "Optional max wait ms for UI stability after click" })),
        }),
        async execute(_id, params) {
          return runClosedLoopAction("desktop_click", {
            type: "click",
            ...(params.frameId ? { frameId: params.frameId } : {}),
            x: params.x,
            y: params.y,
            ...(params.button ? { button: params.button } : {}),
            ...(params.clicks !== undefined ? { clicks: params.clicks } : {}),
            ...(params.allowStaleFrame !== undefined ? { allowStaleFrame: params.allowStaleFrame } : {}),
            ...(params.waitTimeoutMs !== undefined ? { stability: { timeoutMs: params.waitTimeoutMs } } : {}),
          });
        },
      }),
    );
  }

  if (wanted.has("desktop_click_element")) {
    tools.push(
      defineTool({
        name: "desktop_click_element",
        label: "desktop_click_element",
        description: promptFor(
          "desktop_click_element",
          "Click or invoke a UI element by frameId and elementId using UIA patterns when supported, then return updated image.",
        ),
        parameters: Type.Object({
          frameId: Type.String({ description: "frameId returned by desktop_observe (with includeElements=true)" }),
          elementId: Type.String({ description: "Element id such as 'e1', 'e12'" }),
          button: Type.Optional(
            Type.Union([Type.Literal("left"), Type.Literal("right"), Type.Literal("middle")]),
          ),
          clicks: Type.Optional(Type.Number({ description: "Number of clicks when falling back to mouse click" })),
          allowStaleFrame: Type.Optional(Type.Boolean()),
        }),
        async execute(_id, params) {
          return runClosedLoopAction("desktop_click_element", {
            type: "click_element",
            frameId: params.frameId,
            elementId: params.elementId,
            ...(params.button ? { button: params.button } : {}),
            ...(params.clicks !== undefined ? { clicks: params.clicks } : {}),
            ...(params.allowStaleFrame !== undefined ? { allowStaleFrame: params.allowStaleFrame } : {}),
          });
        },
      }),
    );
  }

  if (wanted.has("desktop_type")) {
    tools.push(
      defineTool({
        name: "desktop_type",
        label: "desktop_type",
        description: promptFor(
          "desktop_type",
          "Type text into the focused control or target elementId, wait for stability, and return the updated image.",
        ),
        parameters: Type.Object({
          text: Type.String({ description: "Unicode text to type" }),
          frameId: Type.Optional(Type.String({ description: "Optional frameId when targeting a specific elementId" })),
          elementId: Type.Optional(Type.String({ description: "Optional elementId to set value via UIA or focus before typing" })),
          pressEnter: Type.Optional(Type.Boolean({ description: "Press Enter after typing" })),
        }),
        async execute(_id, params) {
          return runClosedLoopAction("desktop_type", {
            type: "type",
            text: params.text,
            ...(params.frameId ? { frameId: params.frameId } : {}),
            ...(params.elementId ? { elementId: params.elementId } : {}),
            ...(params.pressEnter !== undefined ? { pressEnter: params.pressEnter } : {}),
          });
        },
      }),
    );
  }

  if (wanted.has("desktop_hotkey")) {
    tools.push(
      defineTool({
        name: "desktop_hotkey",
        label: "desktop_hotkey",
        description: promptFor(
          "desktop_hotkey",
          "Send a keyboard chord such as ['ctrl','s'] or ['enter'] to the active window and return the updated image.",
        ),
        parameters: Type.Object({
          keys: Type.Array(Type.String(), { description: "Key names in chord order, e.g. ['ctrl', 's']" }),
          frameId: Type.Optional(Type.String()),
        }),
        async execute(_id, params) {
          return runClosedLoopAction("desktop_hotkey", {
            type: "hotkey",
            keys: params.keys,
            ...(params.frameId ? { frameId: params.frameId } : {}),
          });
        },
      }),
    );
  }

  if (wanted.has("desktop_scroll")) {
    tools.push(
      defineTool({
        name: "desktop_scroll",
        label: "desktop_scroll",
        description: promptFor(
          "desktop_scroll",
          "Scroll the mouse wheel (positive=up, negative=down), optionally mapped via frameId (x, y), and return updated image.",
        ),
        parameters: Type.Object({
          delta: Type.Number({ description: "Scroll ticks (positive=up, negative=down)" }),
          frameId: Type.Optional(Type.String()),
          x: Type.Optional(Type.Number({ description: "Optional X coordinate" })),
          y: Type.Optional(Type.Number({ description: "Optional Y coordinate" })),
        }),
        async execute(_id, params) {
          return runClosedLoopAction("desktop_scroll", {
            type: "scroll",
            delta: params.delta,
            ...(params.frameId ? { frameId: params.frameId } : {}),
            ...(params.x !== undefined ? { x: params.x } : {}),
            ...(params.y !== undefined ? { y: params.y } : {}),
          });
        },
      }),
    );
  }

  if (wanted.has("desktop_drag")) {
    tools.push(
      defineTool({
        name: "desktop_drag",
        label: "desktop_drag",
        description: promptFor(
          "desktop_drag",
          "Drag with the left mouse button from (fromX, fromY) to (toX, toY) mapped via optional frameId and return updated image.",
        ),
        parameters: Type.Object({
          frameId: Type.Optional(Type.String()),
          fromX: Type.Number({ description: "Start X coordinate" }),
          fromY: Type.Number({ description: "Start Y coordinate" }),
          toX: Type.Number({ description: "End X coordinate" }),
          toY: Type.Number({ description: "End Y coordinate" }),
          durationMs: Type.Optional(Type.Number({ description: "Drag duration in milliseconds" })),
          allowStaleFrame: Type.Optional(Type.Boolean()),
        }),
        async execute(_id, params) {
          return runClosedLoopAction("desktop_drag", {
            type: "drag",
            ...(params.frameId ? { frameId: params.frameId } : {}),
            fromX: params.fromX,
            fromY: params.fromY,
            toX: params.toX,
            toY: params.toY,
            ...(params.durationMs !== undefined ? { durationMs: params.durationMs } : {}),
            ...(params.allowStaleFrame !== undefined ? { allowStaleFrame: params.allowStaleFrame } : {}),
          });
        },
      }),
    );
  }

  if (wanted.has("desktop_launch_app")) {
    tools.push(
      defineTool({
        name: "desktop_launch_app",
        label: "desktop_launch_app",
        description: promptFor(
          "desktop_launch_app",
          "Launch a local desktop application by executable name/path. Requires node desktop.allowLaunchApp=true.",
        ),
        parameters: Type.Object({
          target: Type.String({ description: "Executable name or full path" }),
          args: Type.Optional(Type.Array(Type.String(), { description: "Optional command-line arguments" })),
        }),
        async execute(_id, params) {
          const guard = checkBaseGuard("desktop_launch_app");
          if (guard) return guard;
          if (ctx.config?.allowLaunchApp !== true) {
            return jsonResult({
              ok: false,
              error: "desktop_launch_app_forbidden",
              message:
                "Launching local applications is disabled by node guardrails. Set desktop.allowLaunchApp=true to permit.",
            });
          }
          const budgetErr = checkStepBudget("desktop_launch_app");
          if (budgetErr) return budgetErr;
          stepsUsed += 1;
          const res = await ctx.bridge!.launchApp(params.target, params.args);
          return jsonResult({
            ...res,
            stepsUsed,
            maxSteps,
          });
        },
      }),
    );
  }

  if (wanted.has("desktop_clipboard")) {
    tools.push(
      defineTool({
        name: "desktop_clipboard",
        label: "desktop_clipboard",
        description: promptFor(
          "desktop_clipboard",
          "Read or write plain text on the system clipboard (action='read' or 'write').",
        ),
        parameters: Type.Object({
          action: Type.Union([Type.Literal("read"), Type.Literal("write")], {
            description: "Clipboard operation: 'read' or 'write'",
          }),
          text: Type.Optional(Type.String({ description: "Text to write when action='write'" })),
        }),
        async execute(_id, params) {
          const guard = checkBaseGuard("desktop_clipboard");
          if (guard) return guard;
          if (params.action === "read") {
            const text = await ctx.bridge!.clipboardRead();
            return jsonResult({ ok: true, action: "read", text });
          }
          const res = await ctx.bridge!.clipboardWrite(params.text ?? "");
          return jsonResult({ ok: res.ok, action: "write" });
        },
      }),
    );
  }

  // ── 等待类工具（本地轮询，稳定后单次返回关键帧） ────────────────────

  const buildWaitTool = (
    toolName: "desktop_wait_for_change" | "desktop_wait_for_stable" | "desktop_wait_for_element" | "desktop_wait_for_window",
    mode: "change" | "stable" | "element" | "window",
    defaultDesc: string,
  ) => {
    if (!wanted.has(toolName)) return;
    tools.push(
      defineTool({
        name: toolName,
        label: toolName,
        description: promptFor(toolName, defaultDesc),
        parameters: Type.Object({
          query: Type.Optional(Type.String({ description: "Target element or window query (for element/window wait)" })),
          baselineFrameId: Type.Optional(Type.String({ description: "Optional baseline frameId to detect change against" })),
          windowTitle: Type.Optional(Type.String({ description: "Optional target window title/handle" })),
          timeoutMs: Type.Optional(Type.Number({ description: "Maximum wait timeout in ms (default 3000-5000)" })),
          pollIntervalMs: Type.Optional(Type.Number({ description: "Polling interval in ms (default 150-250)" })),
        }),
        async execute(_id, params) {
          const guard = checkBaseGuard(toolName);
          if (guard) return guard;
          const stability: StabilityWaitOptions = {
            ...(params.windowTitle ? { windowTitle: params.windowTitle } : {}),
            ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
            ...(params.pollIntervalMs !== undefined ? { pollIntervalMs: params.pollIntervalMs } : {}),
          };
          const env = managedEnv();
          const res = env
            ? await env.waitFor({
                mode,
                ...(params.query ? { query: params.query } : {}),
                ...(params.baselineFrameId ? { baselineFrameId: params.baselineFrameId } : {}),
                stability,
              })
            : await localPerception!.waitForCondition({
                mode,
                ...(params.query ? { query: params.query } : {}),
                ...(params.baselineFrameId ? { baselineFrameId: params.baselineFrameId } : {}),
                stability,
              });

          return buildVisualToolResult({
            ok: res.matched,
            frame: res.frame,
            imageBase64: res.imageBase64,
            extra: {
              matched: res.matched,
              timedOut: res.timedOut,
              elapsedMs: res.elapsedMs,
              ...("error" in res && res.error ? { error: res.error } : {}),
            },
          });
        },
      }),
    );
  };

  buildWaitTool(
    "desktop_wait_for_change",
    "change",
    "Wait locally until the observed window changes meaningfully from baselineFrameId and stabilizes, returning the new image.",
  );
  buildWaitTool(
    "desktop_wait_for_stable",
    "stable",
    "Wait until the target window stops changing for the required stability window and return the settled image.",
  );
  buildWaitTool(
    "desktop_wait_for_element",
    "element",
    "Wait until a UI Automation element matching query appears in the target window, then return the observed image.",
  );
  buildWaitTool(
    "desktop_wait_for_window",
    "window",
    "Wait until a visible window matching query appears within windowScope, then return its window info and image.",
  );

  return tools;
}
