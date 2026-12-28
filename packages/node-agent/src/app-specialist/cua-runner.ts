/**
 * @calcite/node-agent/app-specialist —— 应用专员真实执行器与实时观测器（宿主机 CUA + Pi AgentSession）。
 *
 * 职责分离：
 * - `AppSpecialistRuntime` 负责并发排队、跨应用并行、暂停/急停与自主安全裁决账本；
 * - 本模块负责把每个工单落到真实 Pi 会话 + `cua-driver` MCP + 全局知识库（Vault / CTRL）+ `ControlledAppGateway` 事务锁，
 *   并在单工单结束时立即释放会话与子进程，确保零上下文膨胀与零句柄泄漏。
 */
import { relative, resolve } from "node:path";
import { Type } from "typebox";
import {
  createAgentSession,
  createExtensionRuntime,
  SessionManager,
  type ResourceLoader,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type {
  AppSpecialistObserveOptions,
  AppSpecialistObserveResult,
  AppSpecialistProfile,
  KnowledgeLibraryPort,
  ToolMetadataOverride,
  VaultPort,
} from "@calcite/contract";
import type { CalciteModelService } from "../model-service.ts";
import { buildControlledAppLeaseTools, type ControlledAppGateway } from "../environment/controlled-app-gateway.ts";
import { buildKnowledgeLibraryTools } from "../knowledge-tools.ts";
import { buildVaultTools } from "../vault-tools.ts";
import { connectMcpTools, type McpServerDescriptor } from "../mcp-bridge.ts";
import {
  buildAppSpecialistSystemPrompt,
  parseSpecialistVerdict,
  type AppSpecialistObserver,
  type AppSpecialistTicketRunner,
} from "./runtime.ts";
import type { FocusCursorSnapshot, VirtualStageManager } from "./virtual-stage.ts";
import { isPhysicalHostInputTool, type HostInputArbiter } from "./host-input-arbiter.ts";

export function buildStaticResourceLoader(systemPrompt: string): ResourceLoader {
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

function extractTextAndImage(
  result: { content?: Array<{ type?: string; text?: string; data?: string; mimeType?: string }> } | undefined,
): {
  text: string;
  imageDataUrl?: string;
} {
  const blocks = Array.isArray(result?.content) ? result!.content : [];
  const texts: string[] = [];
  let imageDataUrl: string | undefined;
  for (const b of blocks) {
    if (b?.type === "text" && typeof b.text === "string") {
      texts.push(b.text);
    } else if (b?.type === "image" && typeof b.data === "string" && b.data.length > 0 && !imageDataUrl) {
      const mime = typeof b.mimeType === "string" && b.mimeType.trim() ? b.mimeType.trim() : "image/png";
      imageDataUrl = `data:${mime};base64,${b.data}`;
    }
  }
  return { text: texts.join("\n"), ...(imageDataUrl ? { imageDataUrl } : {}) };
}

interface ParsedWindowInfo {
  windowId?: number;
  pid?: number;
  title?: string;
  appName?: string;
}

function parseMatchedWindow(rawText: string, processHint: string, displayName: string): ParsedWindowInfo | undefined {
  const hint = processHint.trim().toLowerCase();
  const disp = displayName.trim().toLowerCase();

  const candidates: Array<{
    windowId?: number;
    pid?: number;
    title: string;
    appName: string;
    visible: boolean;
  }> = [];

  try {
    const parsed = JSON.parse(rawText) as unknown;
    const arr: Record<string, unknown>[] = Array.isArray(parsed)
      ? (parsed as Record<string, unknown>[])
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { windows?: unknown }).windows)
        ? ((parsed as { windows: Record<string, unknown>[] }).windows)
        : [];
    for (const w of arr) {
      const winIdRaw = w.window_id ?? w.id ?? w.hwnd;
      const pidRaw = w.pid ?? w.process_id;
      candidates.push({
        ...(Number.isFinite(Number(winIdRaw)) ? { windowId: Number(winIdRaw) } : {}),
        ...(Number.isFinite(Number(pidRaw)) ? { pid: Number(pidRaw) } : {}),
        title: String(w.title ?? w.name ?? ""),
        appName: String(w.app_name ?? w.app ?? w.process_name ?? w.process ?? ""),
        visible: w.is_visible !== false && w.visible !== false,
      });
    }
  } catch {
    // cua-driver 原生文本行格式：`- ZCode.exe (pid 11228) "ZCode" [window_id: 3017410]`
    for (const rawLine of rawText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith("- ")) continue;
      const m = /^-\s+(.+?)\s+\(pid\s+(\d+)\)\s+"([^"]*)"(?:\s+\[window_id:\s*(\d+)\])?/i.exec(line);
      if (!m) continue;
      const appName = (m[1] ?? "").trim();
      const pid = Number(m[2]);
      const title = (m[3] ?? "").trim();
      const windowId = m[4] ? Number(m[4]) : undefined;
      candidates.push({
        appName,
        title,
        ...(Number.isFinite(pid) ? { pid } : {}),
        ...(windowId !== undefined && Number.isFinite(windowId) ? { windowId } : {}),
        visible: !/\[off-screen\]/i.test(line),
      });
    }
  }

  if (candidates.length === 0) return undefined;

  const scored = candidates
    .map((c) => {
      const hay = `${c.appName} ${c.title}`.toLowerCase();
      const matched = (hint && hay.includes(hint)) || (disp && hay.includes(disp));
      const score = (matched ? 10 : 0) + (c.visible ? 3 : 0) + (c.title.trim() ? 1 : 0);
      return { ...c, matched, score };
    })
    .sort((a, b) => b.score - a.score);

  const best = scored[0];
  if (best && (best.matched || scored.length === 1)) {
    return {
      ...(best.windowId !== undefined ? { windowId: best.windowId } : {}),
      ...(best.pid !== undefined ? { pid: best.pid } : {}),
      title: best.title || best.appName || displayName,
      appName: best.appName,
    };
  }

  return undefined;
}

/**
 * 创建中控台实时显示观测器（内部化 1:1 原生抓帧优先 + cua-driver 常驻复用回退）：
 * - 人类控屏画面与实时流优先走本机常驻 Win32 原生直出无损 PNG（不经 cua-driver 压缩，不抢占 AI 的 cua-driver 会话，延迟 ~30–50ms）；
 * - 若显式需要 L1 UIA 文本摘要或原生直出不可用（如最小化/空白帧），自动复用常驻 cua-driver MCP 连接并传 `max_image_dimension: 0` 拉取 1:1 原生画面。
 */
export type DisposableAppSpecialistObserver = AppSpecialistObserver & {
  dispose: () => Promise<void>;
};

export function createCuaSpecialistObserver(deps: {
  resolveCuaServer: () => McpServerDescriptor | undefined;
  appGateway: ControlledAppGateway;
  stageManager?: VirtualStageManager;
  getWorkspaceDir: () => string;
}): DisposableAppSpecialistObserver {
  type ConnectedMcp = Awaited<ReturnType<typeof connectMcpTools>>;
  let cachedMcp: { serverKey: string; connected: ConnectedMcp; timer: ReturnType<typeof setTimeout> | null } | null = null;
  let mcpConnectInFlight: Promise<ConnectedMcp> | null = null;
  let disposed = false;
  let exitListenerAttached = false;
  const windowCache = new Map<string, { matched: ParsedWindowInfo; at: number }>();

  const disposeCachedMcp = async () => {
    const cur = cachedMcp;
    cachedMcp = null;
    if (!cur) return;
    if (cur.timer) {
      clearTimeout(cur.timer);
      cur.timer = null;
    }
    await cur.connected.dispose().catch(() => {});
  };

  const onProcessExit = () => {
    exitListenerAttached = false;
    if (cachedMcp?.timer) {
      clearTimeout(cachedMcp.timer);
      cachedMcp.timer = null;
    }
  };
  process.once("exit", onProcessExit);
  exitListenerAttached = true;

  const dispose = async (): Promise<void> => {
    disposed = true;
    if (exitListenerAttached) {
      exitListenerAttached = false;
      try {
        process.removeListener("exit", onProcessExit);
      } catch (err) {
        console.debug("[cua-runner] remove exit listener failed:", err);
      }
    }
    windowCache.clear();
    const pending = mcpConnectInFlight;
    mcpConnectInFlight = null;
    await disposeCachedMcp().catch(() => {});
    if (pending) {
      await pending
        .then((connected) => connected.dispose().catch(() => {}))
        .catch(() => {});
    }
  };

  const getWarmMcp = async (cuaServer: McpServerDescriptor): Promise<ConnectedMcp> => {
    if (disposed) {
      throw new Error("cua_specialist_observer_disposed");
    }
    const serverKey = `${cuaServer.id}:${cuaServer.command ?? ""}:${(cuaServer.args ?? []).join(" ")}:${cuaServer.url ?? ""}`;
    if (cachedMcp && cachedMcp.serverKey === serverKey) {
      if (cachedMcp.timer) clearTimeout(cachedMcp.timer);
      cachedMcp.timer = setTimeout(() => void disposeCachedMcp(), 45_000);
      cachedMcp.timer.unref?.();
      return cachedMcp.connected;
    }
    if (cachedMcp) {
      await disposeCachedMcp();
    }
    if (mcpConnectInFlight) return mcpConnectInFlight;

    const connectPromise = connectMcpTools([cuaServer], {
      cwd: deps.getWorkspaceDir(),
      appGateway: deps.appGateway,
      agentId: "observer:shared",
      timeoutMs: 15_000,
    })
      .then(async (connected) => {
        if (disposed) {
          await connected.dispose().catch(() => {});
          throw new Error("cua_specialist_observer_disposed");
        }
        const timer = setTimeout(() => void disposeCachedMcp(), 45_000);
        timer.unref?.();
        cachedMcp = { serverKey, connected, timer };
        return connected;
      })
      .finally(() => {
        if (mcpConnectInFlight === connectPromise) {
          mcpConnectInFlight = null;
        }
      });
    mcpConnectInFlight = connectPromise;
    return connectPromise;
  };

  const observer: AppSpecialistObserver = async (
    profile: AppSpecialistProfile,
    options?: AppSpecialistObserveOptions,
  ): Promise<AppSpecialistObserveResult> => {
    const observedAt = Date.now();
    if (profile.backend !== "host_cua") {
      return {
        ok: false,
        appId: profile.appId,
        channel: "none",
        summaryText: `当前专员配置运行载体为「${profile.backend}」，本机实时预览目前仅支持宿主机 host_cua。`,
        observedAt,
        error: "unsupported_backend_for_host_observe",
      };
    }

    const fastMode = Boolean(options?.fast);
    const nativeRes = options?.nativeResolution !== false;
    const preferInternalFirst =
      Boolean(deps.stageManager) &&
      (fastMode || profile.preferredChannel === "l2_vision" || profile.preferredChannel === "auto");

    // 1) 内部化 1:1 原生高清直出（与 AI 的 cua-driver 彻底解耦，毫秒级无损 PNG）
    let internalCapture:
      | {
          ok: boolean;
          hwnd?: number;
          title?: string;
          width?: number;
          height?: number;
          method?: "copy_screen" | "print_window";
          imageDataUrl?: string;
          detail: string;
          error?: string;
        }
      | undefined;

    if (preferInternalFirst && deps.stageManager) {
      internalCapture = await deps.stageManager.captureWindow(profile);
      if (internalCapture.ok && internalCapture.imageDataUrl) {
        return {
          ok: true,
          appId: profile.appId,
          channel: "l2_vision",
          ...(internalCapture.title ? { windowTitle: internalCapture.title } : {}),
          ...(internalCapture.hwnd !== undefined ? { windowId: internalCapture.hwnd } : {}),
          summaryText: internalCapture.detail,
          imageDataUrl: internalCapture.imageDataUrl,
          observedAt: Date.now(),
        };
      }
    }

    // 2) 回退或 L1 UIA 文本探测：走常驻复用的 cua-driver MCP 连接 + 原生分辨率
    const cuaServer = deps.resolveCuaServer();
    if (!cuaServer) {
      return {
        ok: false,
        appId: profile.appId,
        channel: "none",
        summaryText:
          internalCapture?.detail ||
          "未启用 cua-driver MCP 服务且内部窗口抓帧未命中目标窗口，请确认应用已启动。",
        observedAt,
        error: internalCapture?.error || "cua_driver_not_enabled",
      };
    }

    try {
      const connected = await getWarmMcp(cuaServer);
      const listWinTool = connected.tools.find((t) => t.name.endsWith("__list_windows"));
      const getStateTool = connected.tools.find((t) => t.name.endsWith("__get_window_state"));
      if (!listWinTool || !getStateTool) {
        return {
          ok: false,
          appId: profile.appId,
          channel: "none",
          summaryText: "cua-driver 未暴露 list_windows / get_window_state 工具。",
          observedAt,
          error: "cua_tools_missing",
        };
      }

      const resolveMatched = async (forceRefresh = false): Promise<ParsedWindowInfo | undefined> => {
        if (!forceRefresh) {
          const hit = windowCache.get(profile.appId);
          if (hit && Date.now() - hit.at < 5_000) return hit.matched;
        }
        let listRes = await listWinTool.execute(
          `obs_lw_${observedAt}`,
          { app: profile.processHint } as never,
          undefined,
          undefined,
          {} as never,
        );
        let listText = extractTextAndImage(listRes as never).text;
        let matched = parseMatchedWindow(listText, profile.processHint, profile.displayName);

        if (!matched) {
          listRes = await listWinTool.execute(
            `obs_lw_all_${observedAt}`,
            {} as never,
            undefined,
            undefined,
            {} as never,
          );
          listText = extractTextAndImage(listRes as never).text;
          matched = parseMatchedWindow(listText, profile.processHint, profile.displayName);
        }
        if (matched) {
          windowCache.set(profile.appId, { matched, at: Date.now() });
        } else {
          windowCache.delete(profile.appId);
        }
        return matched;
      };

      const matched = await resolveMatched(false);
      if (!matched) {
        return {
          ok: false,
          appId: profile.appId,
          channel: "none",
          summaryText: `未在桌面找到「${profile.displayName}」（进程提示：${profile.processHint}）的活跃窗口。请确认该应用已启动。`,
          observedAt,
          error: "window_not_found",
        };
      }

      const targetParams: Record<string, unknown> = {
        ...(matched.windowId !== undefined ? { window_id: matched.windowId } : {}),
        ...(matched.pid !== undefined ? { pid: matched.pid } : {}),
        ...(matched.windowId === undefined && matched.pid === undefined ? { app: profile.processHint } : {}),
        ...(nativeRes ? { max_image_dimension: 0 } : {}),
      };

      const wantVisionOnly = fastMode || profile.preferredChannel === "l2_vision";
      let usedChannel: "l1_uia" | "l2_vision" = wantVisionOnly ? "l2_vision" : "l1_uia";

      let stateRes = await getStateTool.execute(
        `obs_ws_${observedAt}`,
        {
          ...targetParams,
          include_accessibility_tree: !wantVisionOnly,
          include_screenshot: true,
          ...(wantVisionOnly ? { display_only: true } : {}),
        } as never,
        undefined,
        undefined,
        {} as never,
      );
      let extracted = extractTextAndImage(stateRes as never);

      if (!wantVisionOnly && profile.preferredChannel === "auto" && extracted.text.trim().length < 180) {
        usedChannel = "l2_vision";
        stateRes = await getStateTool.execute(
          `obs_ws_vis_${observedAt}`,
          {
            ...targetParams,
            include_accessibility_tree: false,
            include_screenshot: true,
            display_only: true,
          } as never,
          undefined,
          undefined,
          {} as never,
        );
        extracted = extractTextAndImage(stateRes as never);
      }

      const compactText =
        extracted.text.trim().length > 1600
          ? `${extracted.text.trim().slice(0, 1600)}\n…（已截断，总长 ${extracted.text.trim().length} 字符）`
          : extracted.text.trim() ||
            (extracted.imageDataUrl
              ? `已通过 WGC 后台通道捕获「${matched.title || profile.displayName}」1:1 原生画面。`
              : `已探测窗口「${matched.title || profile.displayName}」。`);

      return {
        ok: true,
        appId: profile.appId,
        channel: usedChannel,
        ...(matched.title ? { windowTitle: matched.title } : {}),
        ...(matched.pid !== undefined ? { pid: matched.pid } : {}),
        ...(matched.windowId !== undefined ? { windowId: matched.windowId } : {}),
        summaryText: compactText,
        ...(extracted.imageDataUrl ? { imageDataUrl: extracted.imageDataUrl } : {}),
        observedAt: Date.now(),
      };
    } catch (err) {
      windowCache.delete(profile.appId);
      await disposeCachedMcp();
      return {
        ok: false,
        appId: profile.appId,
        channel: "none",
        summaryText: `实时观测异常：${err instanceof Error ? err.message : String(err)}`,
        observedAt: Date.now(),
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      deps.appGateway.releaseAllForAgent("observer:shared");
    }
  };
  return Object.assign(observer, { dispose });
}

export async function executeL0HttpRequest(
  baseUrl: string,
  baseOrigin: string,
  params: { path?: string; method?: string; body?: Record<string, unknown> },
): Promise<{ ok: boolean; status?: number; body?: string; error?: string; detail?: string }> {
  const rawPath = String(params.path ?? "/").trim();
  let targetUrl: URL;
  try {
    targetUrl = /^https?:\/\//i.test(rawPath)
      ? new URL(rawPath)
      : new URL(`${baseUrl}${rawPath.startsWith("/") ? "" : "/"}${rawPath}`);
  } catch {
    return { ok: false, error: "invalid_url" };
  }
  if (targetUrl.origin !== baseOrigin) {
    return {
      ok: false,
      error: "origin_mismatch",
      detail: `拒绝跨源请求：仅允许访问 ${baseOrigin}`,
    };
  }
  const method = params.method === "POST" || params.method === "PUT" ? params.method : "GET";
  const maxRedirects = 5;
  try {
    let currentUrl = targetUrl;
    let currentMethod = method;
    let currentBody = params.body && method !== "GET" ? JSON.stringify(params.body) : undefined;
    let resp: Response | undefined;
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      resp = await fetch(currentUrl.toString(), {
        method: currentMethod,
        headers: currentBody ? { "Content-Type": "application/json" } : undefined,
        body: currentBody,
        redirect: "manual",
        signal: AbortSignal.timeout(12_000),
      });
      if ([301, 302, 303, 307, 308].includes(resp.status)) {
        const loc = resp.headers.get("location");
        if (!loc) break;
        let nextUrl: URL;
        try {
          nextUrl = new URL(loc, currentUrl);
        } catch {
          try { await resp.body?.cancel(); } catch (cancelErr) { console.debug("[cua-runner] cancel invalid redirect body failed:", cancelErr); }
          return { ok: false, error: "invalid_redirect_url" };
        }
        if (nextUrl.origin !== baseOrigin) {
          try { await resp.body?.cancel(); } catch (cancelErr) { console.debug("[cua-runner] cancel cross-origin redirect body failed:", cancelErr); }
          return {
            ok: false,
            error: "origin_mismatch",
            detail: `拒绝跨源重定向：仅允许访问 ${baseOrigin}`,
          };
        }
        if (hop === maxRedirects) {
          try { await resp.body?.cancel(); } catch (cancelErr) { console.debug("[cua-runner] cancel max-redirect body failed:", cancelErr); }
          return { ok: false, error: "too_many_redirects" };
        }
        try { await resp.body?.cancel(); } catch (cancelErr) { console.debug("[cua-runner] cancel redirect hop body failed:", cancelErr); }
        currentUrl = nextUrl;
        if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && currentMethod === "POST")) {
          currentMethod = "GET";
          currentBody = undefined;
        }
        continue;
      }
      break;
    }
    const txt = (await resp!.text()).slice(0, 4000);
    return { ok: resp!.ok, status: resp!.status, body: txt };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** 创建基于真实 Pi AgentSession + L0 协议/MCP + cua-driver MCP + 全局物理输入时间片锁的专员工单执行器。 */
export function createPiSpecialistTicketRunner(deps: {
  modelService?: CalciteModelService;
  resolveCuaServer: () => McpServerDescriptor | undefined;
  listMcpServers?: () => McpServerDescriptor[];
  getToolMetadataOverrides?: () => Record<string, ToolMetadataOverride>;
  appGateway: ControlledAppGateway;
  stageManager?: VirtualStageManager;
  inputArbiter?: HostInputArbiter;
  knowledgeLibrary: KnowledgeLibraryPort;
  vault: VaultPort;
  agentDir: string;
  getWorkspaceDir: () => string;
}): AppSpecialistTicketRunner {
  return async ({ profile, ticket, lastStateSummary, signal }) => {
    if (profile.backend !== "host_cua") {
      return {
        verdict: "failed",
        summary: `专员「${profile.displayName}」当前绑定的后端为「${profile.backend}」，本机阶段尚未挂载该沙箱运行载体。请在「应用专员」面板切换为 host_cua，或在「设置 → 环境检测」查看容器就绪状态。`,
        reasoning: `backend_not_ready:${profile.backend}`,
      };
    }

    // 1) 若存在舞台管理器，先采集实时多屏拓扑；只要启用 autoLaunch 且配置了 launchTarget，无论只读或写工单都能自主拉起并载入固定画幅舞台
    let focusCursorSnap: FocusCursorSnapshot | null = null;
    const stageCfg = profile.stage;
    let liveDisplaysSummary = "";
    if (deps.stageManager && stageCfg?.enabled) {
      const existingWin = await deps.stageManager.findWindow(profile.processHint, profile.displayName);
      if (!existingWin && stageCfg.autoLaunch && profile.launchTarget) {
        await deps.stageManager.stageWindow(profile);
      } else if (existingWin && deps.stageManager.getStagedRecord(profile.appId)) {
        // 已被用户托管在舞台上的窗口，确保固定画幅不被意外改变
        if (
          Math.abs(existingWin.rect.width - stageCfg.targetWidth) > 24 ||
          Math.abs(existingWin.rect.height - stageCfg.targetHeight) > 24
        ) {
          await deps.stageManager.stageWindow(profile);
        }
      }
      // 采集宿主机实时多屏与当前停泊态，避免被 cua-driver 单主屏视角误导
      const dispInfo = await deps.stageManager.listDisplays().catch(() => null);
      const stagedRec = deps.stageManager.getStagedRecord(profile.appId);
      if (dispInfo && dispInfo.displays.length > 0) {
        const lines = dispInfo.displays.map(
          (d) =>
            `  - ${d.id}（${d.friendlyName}，${d.deviceName}，${d.isPrimary ? "主屏" : d.isVirtual ? "虚拟副屏" : "扩展副屏"}，物理区域 x=${d.bounds.x}, y=${d.bounds.y}, ${d.bounds.width}×${d.bounds.height}）`,
        );
        liveDisplaysSummary = [
          `- 宿主机实时显示器（共 ${dispInfo.displays.length} 块，${dispInfo.virtualDisplayCount > 0 ? "虚拟副屏已挂载就绪" : "当前仅单屏"}）：`,
          ...lines,
          stagedRec
            ? `- 本专员窗口停泊态：已停泊在 ${stagedRec.displayId}（onVirtualDisplay=${stagedRec.onVirtualDisplay}，hwnd=${stagedRec.hwnd}，区域 ${stagedRec.stagedRect.x},${stagedRec.stagedRect.y} ${stagedRec.stagedRect.width}×${stagedRec.stagedRect.height}）`
            : "- 本专员窗口停泊态：尚未移入舞台（如需操作应用并放入副屏，可调 stage_stage_window）",
        ].join("\n");
      }
      // 2) 写操作前执行用户键鼠空闲礼让 + 快照前台焦点与光标原位
      if (ticket.mode === "write") {
        if (stageCfg.idleYieldMs > 0) {
          await deps.stageManager.waitForHostIdle({
            minIdleMs: stageCfg.idleYieldMs,
            maxWaitMs: 6000,
            signal,
          });
        }
        if (stageCfg.restoreCursorAndFocus) {
          focusCursorSnap = await deps.stageManager.snapshotFocusAndCursor();
        }
      }
    }

    if (!deps.modelService) {
      return {
        verdict: "failed",
        summary: "当前未配置可用模型服务，无法启动应用专员智能体执行工单。",
        reasoning: "model_service_not_configured",
      };
    }

    const modelRes = deps.modelService.resolveModelForNode(
      profile.modelOverride
        ? {
            ...(profile.modelOverride.providerId ? { provider: profile.modelOverride.providerId } : {}),
            ...(profile.modelOverride.modelId ? { model: profile.modelOverride.modelId } : {}),
          }
        : {},
      "node",
    );
    if (!modelRes.ok) {
      return {
        verdict: "failed",
        summary: `专员「${profile.displayName}」模型解析失败：${modelRes.reason}`,
        reasoning: modelRes.reason,
      };
    }

    const cuaServer = deps.resolveCuaServer();
    const db = profile.directBridge;
    const boundMcpServers: McpServerDescriptor[] =
      db?.enabled && db.mcpServerIds.length > 0 && deps.listMcpServers
        ? deps
            .listMcpServers()
            .filter(
              (s) =>
                s.enabled &&
                db.mcpServerIds.some(
                  (want) => want.toLowerCase() === s.id.toLowerCase() || want.toLowerCase() === s.name.toLowerCase(),
                ),
            )
        : [];
    const hasL0Tools = Boolean(
      db?.enabled && (boundMcpServers.length > 0 || db.urlSchemes.length > 0 || Boolean(db.httpBaseUrl)),
    );

    if (!cuaServer && !hasL0Tools) {
      return {
        verdict: "failed",
        summary: "未启用 cua-driver MCP 服务且当前专员未配置 L0 直连通道，请先在「工具与 MCP」启用 cua-driver 或绑定 L0 MCP/接口。",
        reasoning: "cua_driver_not_enabled",
      };
    }

    const mcpServersToConnect: McpServerDescriptor[] = [];
    const seenServerIds = new Set<string>();
    for (const s of [...boundMcpServers, ...(cuaServer ? [cuaServer] : [])]) {
      if (seenServerIds.has(s.id)) continue;
      seenServerIds.add(s.id);
      mcpServersToConnect.push(s);
    }

    const cwd = deps.getWorkspaceDir();
    const agentId = `specialist:${profile.appId}:${ticket.ticketId}`;
    const connected =
      mcpServersToConnect.length > 0
        ? await connectMcpTools(mcpServersToConnect, {
            cwd,
            signal,
            appGateway: deps.appGateway,
            agentId,
            ...(deps.getToolMetadataOverrides ? { globalToolOverrides: deps.getToolMetadataOverrides() } : {}),
            timeoutMs: 20_000,
          })
        : { tools: [] as ToolDefinition[], dispose: async () => {} };

    // 对 cua-driver 物理键鼠/焦点写入类工具套上全局时间片互斥锁（读屏与 L0 工具 100% 无锁并行）
    const arbiter = deps.inputArbiter ?? deps.stageManager?.inputArbiter;
    const guardedMcpTools: ToolDefinition[] = connected.tools.map((tool) => {
      if (!arbiter || !isPhysicalHostInputTool(tool.name)) return tool;
      return {
        ...tool,
        execute: (toolCallId, params, toolSignal, onUpdate, ctx) =>
          arbiter.withLock(
            `cua:${profile.appId}:${tool.name}`,
            () => tool.execute(toolCallId, params, toolSignal, onUpdate, ctx),
            { signal: toolSignal ?? signal, timeoutMs: 30_000 },
          ),
      };
    });

    // 构建 L0 合规高速直连工具（白名单 URL Scheme 协议直达 + 同源受限 HTTP 请求）
    const l0Tools: ToolDefinition[] = [];
    if (db?.enabled && db.urlSchemes.length > 0 && deps.stageManager) {
      const allowedSchemes = [...db.urlSchemes];
      l0Tools.push({
        name: "l0_open_url_scheme",
        label: "L0 协议直达（URL Scheme 零鼠标跳转）",
        description: `通过应用已注册的合规 URL Scheme 直接跳转打开目标页面/文档/功能，零鼠标零抢焦点。允许的协议头白名单：${allowedSchemes.map((s) => `${s}://`).join(", ")}。`,
        parameters: Type.Object({
          uri: Type.String({ description: `完整 URI，例如 ${allowedSchemes[0]}://...` }),
        }),
        execute: async (_id, rawParams) => {
          const uri = String((rawParams as { uri?: string } | undefined)?.uri ?? "");
          const res = await deps.stageManager!.openUrlScheme(uri, allowedSchemes);
          return {
            content: [{ type: "text", text: JSON.stringify(res) }],
            details: {},
          };
        },
      });
    }
    if (db?.enabled && db.httpBaseUrl) {
      let baseOrigin = "";
      try {
        baseOrigin = new URL(db.httpBaseUrl).origin;
      } catch {
        baseOrigin = "";
      }
      if (baseOrigin) {
        const baseUrl = db.httpBaseUrl.replace(/\/+$/, "");
        l0Tools.push({
          name: "l0_http_request",
          label: "L0 合规 HTTP/Webhook 直连",
          description: `向该专员已授权的同源接口基址（${baseOrigin}）发送轻量 HTTP 请求（严禁跨源访问）。适用于本地插件 REST API 或官方 Bot Webhook。`,
          parameters: Type.Object({
            path: Type.String({ description: "相对路径（如 /api/status）或同源完整 URL" }),
            method: Type.Optional(Type.Union([Type.Literal("GET"), Type.Literal("POST"), Type.Literal("PUT")])),
            body: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
          }),
          execute: async (_id, rawParams) => {
            const p = (rawParams ?? {}) as { path?: string; method?: string; body?: Record<string, unknown> };
            const out = await executeL0HttpRequest(baseUrl, baseOrigin, p);
            return {
              content: [{ type: "text", text: JSON.stringify(out) }],
              details: {},
            };
          },
        });
      }
    }

    const stageTools: ToolDefinition[] = deps.stageManager
      ? [
          {
            name: "stage_list_displays",
            label: "列出宿主机全显示器与虚拟副屏舞台",
            description:
              "获取 Windows 宿主机全部显示器（含主屏与 Parsec 虚拟副屏的精确物理坐标、分辨率与 deviceName）以及本专员当前窗口停泊状态。注意：cua-driver 的 get_screen_size 只返回主屏，排查多屏/副屏必须用本工具。",
            parameters: Type.Object({}),
            execute: async () => {
              const disp = await deps.stageManager!.listDisplays();
              const vdd = await deps.stageManager!.getVddStatus();
              const staged = deps.stageManager!.getStagedRecord(profile.appId) ?? null;
              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify(
                      {
                        displays: disp.displays,
                        virtualDisplayCount: disp.virtualDisplayCount,
                        vdd: {
                          driverRunning: vdd.driverRunning,
                          activeMounted: vdd.activeMounted,
                        },
                        stagedWindow: staged,
                      },
                      null,
                      2,
                    ),
                  },
                ],
                details: {},
              };
            },
          },
          {
            name: "stage_capture_display",
            label: "截取虚拟副屏或指定显示器画面",
            description:
              "按真实多屏物理坐标直接截取虚拟副屏（默认 preferVirtual=true）或指定 displayId 的整屏画面，同时返回 PNG 图像供直接视觉读取；可选传入 savePath（相对工作区路径，如 virtual_screen.png）保存到磁盘。",
            parameters: Type.Object({
              displayId: Type.Optional(
                Type.String({
                  description:
                    '可选目标显示器标识，如 "virtual"、"secondary"、"primary"、"display-2"；不填则默认优先截取虚拟副屏。',
                }),
              ),
              preferVirtual: Type.Optional(
                Type.Boolean({ description: "是否优先截取虚拟副屏/扩展副屏（默认 true）。" }),
              ),
              savePath: Type.Optional(
                Type.String({
                  description: "可选保存路径（相对于当前工作区目录的文件名，如 screenshots/virtual.png）。",
                }),
              ),
            }),
            execute: async (_id, rawParams) => {
              const p = (rawParams ?? {}) as { displayId?: string; preferVirtual?: boolean; savePath?: string };
              let resolvedSave: string | undefined;
              if (typeof p.savePath === "string" && p.savePath.trim()) {
                const candidate = resolve(cwd, p.savePath.trim().replace(/^[/\\]+/, ""));
                const rel = relative(cwd, candidate);
                if (!rel.startsWith("..") && rel !== "") {
                  resolvedSave = candidate;
                }
              }
              const cap = await deps.stageManager!.captureDisplay({
                ...(p.displayId ? { displayId: p.displayId } : {}),
                preferVirtual: p.preferVirtual !== false,
                ...(resolvedSave ? { savePath: resolvedSave } : {}),
              });
              const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> =
                [
                  {
                    type: "text",
                    text: JSON.stringify(
                      {
                        ok: cap.ok,
                        detail: cap.detail,
                        display: cap.display,
                        width: cap.width,
                        height: cap.height,
                        savedPath: cap.savedPath,
                        error: cap.error,
                      },
                      null,
                      2,
                    ),
                  },
                ];
              if (cap.ok && cap.imageBase64) {
                content.push({
                  type: "image",
                  data: cap.imageBase64,
                  mimeType: cap.mimeType ?? "image/png",
                });
              }
              return { content, details: {} };
            },
          },
          {
            name: "stage_stage_window",
            label: "将本应用窗口移入虚拟副屏舞台",
            description:
              "将本专员的目标应用窗口热移入虚拟副屏并固定标准画幅（若应用未运行且开启了自动拉起会自动启动；若尚未挂载虚拟副屏会自动热挂载）。仅在写工单或需要把应用移入副屏时调用。",
            parameters: Type.Object({}),
            execute: async () => {
              if (ticket.mode === "read") {
                return {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        ok: false,
                        error: "readonly_mode",
                        detail:
                          "当前为只读感知工单（mode=read），不执行自动拉起或移动窗口；若需查看或截取副屏画面，请直接调用 stage_capture_display。",
                      }),
                    },
                  ],
                  details: {},
                };
              }
              const res = await deps.stageManager!.stageWindow(profile);
              return {
                content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
                details: {},
              };
            },
          },
        ]
      : [];

    const customTools: ToolDefinition[] = [
      ...l0Tools,
      ...stageTools,
      ...guardedMcpTools,
      ...buildControlledAppLeaseTools({ gateway: deps.appGateway, agentId }),
      ...buildVaultTools({
        vault: deps.vault,
        agentLabel: profile.displayName,
        readOnly: false,
      }),
      ...buildKnowledgeLibraryTools({
        library: deps.knowledgeLibrary,
        agentLabel: profile.displayName,
        readOnly: false,
        enableDesktopExecution: false,
      }),
    ];

    const systemPrompt = buildAppSpecialistSystemPrompt(profile, lastStateSummary);
    const created = await createAgentSession({
      cwd,
      agentDir: deps.agentDir,
      modelRuntime: deps.modelService.getRuntime(),
      model: modelRes.model,
      thinkingLevel: "off",
      resourceLoader: buildStaticResourceLoader(systemPrompt),
      sessionManager: SessionManager.inMemory(cwd),
      noTools: "builtin",
      tools: customTools.map((t) => t.name),
      customTools,
    });

    const session = created.session;
    let finalText = "";
    let totalCostUsd = 0;
    let toolCalls = 0;
    let assistantError: string | undefined;

    const unsubscribe = session.subscribe((ev: unknown) => {
      const e = ev as Record<string, unknown>;
      if (e.type === "tool_execution_start") {
        toolCalls += 1;
      } else if (e.type === "message_end") {
        const msg = e.message as Record<string, unknown> | undefined;
        if (msg?.role === "assistant") {
          const usage = msg.usage as { cost?: { total?: number } } | undefined;
          if (typeof usage?.cost?.total === "number" && Number.isFinite(usage.cost.total)) {
            totalCostUsd += usage.cost.total;
          }
          if (msg.stopReason === "error" && typeof msg.errorMessage === "string") {
            assistantError = msg.errorMessage;
          }
          const content = msg.content;
          if (Array.isArray(content)) {
            const parts = content
              .filter((c): c is { type: string; text?: string } => Boolean(c && typeof c === "object"))
              .filter((c) => c.type === "text" && typeof c.text === "string")
              .map((c) => c.text!);
            if (parts.length > 0) {
              finalText = parts.join("\n").trim();
            }
          } else if (typeof content === "string" && content.trim()) {
            finalText = content.trim();
          }
        }
      }
    });

    const timeoutMs = Math.max(10_000, Math.min(300_000, ticket.timeoutMs ?? 90_000));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void session.abort?.();
    }, timeoutMs);
    const onAbort = () => {
      void session.abort?.();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const ticketPrompt = [
        "【新工单已送达】",
        `- 工单号：${ticket.ticketId}`,
        `- 调用方：${ticket.callerId}`,
        `- 模式：${ticket.mode}（${ticket.mode === "read" ? "只读感知，请勿修改应用状态或发送消息" : "写/操作类，请严格执行自主安全守门并在行动前核实当前窗口与目标"}）`,
        `- 优先级：${ticket.priority}`,
        `- 目标提示：${ticket.targetHint || "（未指定）"}`,
        `- 用户已显式确认（confirmed）：${ticket.confirmed ? "true" : "false"}`,
        ...(liveDisplaysSummary ? ["", "### 宿主机多屏与虚拟副屏舞台实时快照", liveDisplaysSummary] : []),
        "",
        "### 任务内容",
        ticket.task,
        "",
        "请按你的专员工作流（查手册 → 观测/验真 → 自主安全守门判断 → 必要时加租约执行并验真）完成处理，并在回复末尾严格输出标准 JSON 裁决块。",
      ].join("\n");

      await session.prompt(ticketPrompt);

      if (timedOut) {
        return {
          verdict: "failed",
          summary: `工单执行超时（>${Math.round(timeoutMs / 1000)}s），已自动中止并释放租约。`,
          reasoning: "ticket_timeout",
          evidence: { channel: profile.preferredChannel, toolCalls, verified: false },
          costUsd: totalCostUsd,
        };
      }
      if (assistantError && !finalText) {
        return {
          verdict: "failed",
          summary: `专员模型调用报错：${assistantError}`,
          reasoning: assistantError,
          evidence: { channel: profile.preferredChannel, toolCalls, verified: false },
          costUsd: totalCostUsd,
        };
      }

      const parsed = parseSpecialistVerdict(finalText, profile.preferredChannel);
      return {
        ...parsed,
        evidence: {
          ...parsed.evidence,
          toolCalls,
        },
        costUsd: totalCostUsd,
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      try {
        unsubscribe();
        session.dispose?.();
      } catch (err) {
        console.debug("[cua-runner] session cleanup failed:", err);
      }
      deps.appGateway.releaseAllForAgent(agentId);
      await connected.dispose().catch(() => {});
      if (focusCursorSnap && deps.stageManager) {
        await deps.stageManager.restoreFocusAndCursor(focusCursorSnap).catch(() => {});
      }
    }
  };
}
