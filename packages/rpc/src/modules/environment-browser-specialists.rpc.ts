/**
 * @calcite/rpc v2 —— 浏览器 / 桌面操控 / 执行环境 / 独一应用专员域模块。
 */
import type {
  AppSpecialistInteractInput,
  AppSpecialistProfile,
  AppSpecialistTicketInput,
} from "@calcite/contract";
import { RpcInvalidArgumentError, RpcNotConfiguredError } from "../protocol-v2.ts";
import { need } from "./schemas.ts";
import type { RpcDomainModule } from "./types.ts";

export const environmentBrowserSpecialistsRpcModule: RpcDomainModule = {
  domain: "environment_browser_specialists",
  methods: {
    // ── browser ──
    "browser.status": {
      schema: {},
      handler: (_p, deps) => need("browser", deps.browser).status(),
    },
    "browser.action": {
      schema: {
        action: { type: "string" },
        params: { type: "object", optional: true },
      },
      handler: (p, deps) =>
        need("browser", deps.browser).action({
          action: p.action as string,
          ...(p.params && typeof p.params === "object" && !Array.isArray(p.params)
            ? { params: p.params as Record<string, unknown> }
            : {}),
        }),
    },

    // ── desktop ──
    "desktop.status": {
      schema: {},
      handler: (_p, deps) => need("desktop", deps.desktop).status(),
    },
    "desktop.emergency_stop": {
      schema: { reason: { type: "string", optional: true } },
      handler: (p, deps) => need("desktop", deps.desktop).emergencyStop(p.reason as string | undefined),
    },
    "desktop.reset_stop": {
      schema: {},
      handler: (_p, deps) => need("desktop", deps.desktop).resetStop(),
    },

    // ── env ──
    "env.list": {
      schema: {},
      handler: (_p, deps) => need("env", deps.env).list(),
    },
    "env.create": {
      schema: {
        kind: { type: "string" },
        name: { type: "string", optional: true },
        ownerAgentId: { type: "string", optional: true },
        runId: { type: "string", optional: true },
        windowScope: { type: "string", optional: true },
        initialUrl: { type: "string", optional: true },
        cookiePolicy: { type: "string", optional: true },
      },
      handler: (p, deps) => need("env", deps.env).create(p),
    },
    "env.observe": {
      schema: {
        envId: { type: "string" },
        windowTitle: { type: "string", optional: true },
        includeElements: { type: "boolean", optional: true },
      },
      handler: (p, deps) =>
        need("env", deps.env).observe({
          envId: p.envId as string,
          ...(typeof p.windowTitle === "string" ? { windowTitle: p.windowTitle } : {}),
          ...(typeof p.includeElements === "boolean" ? { includeElements: p.includeElements } : {}),
        }),
    },
    "env.pause": {
      schema: { envId: { type: "string" }, reason: { type: "string", optional: true } },
      handler: (p, deps) =>
        need("env", deps.env).pause({
          envId: p.envId as string,
          ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
        }),
    },
    "env.resume": {
      schema: { envId: { type: "string" } },
      handler: (p, deps) => need("env", deps.env).resume({ envId: p.envId as string }),
    },
    "env.takeover": {
      schema: { envId: { type: "string" }, reason: { type: "string", optional: true } },
      handler: (p, deps) =>
        need("env", deps.env).takeover({
          envId: p.envId as string,
          ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
        }),
    },
    "env.release_takeover": {
      schema: { envId: { type: "string" } },
      handler: (p, deps) => need("env", deps.env).releaseTakeover({ envId: p.envId as string }),
    },
    "env.dispose": {
      schema: { envId: { type: "string" } },
      handler: (p, deps) => need("env", deps.env).dispose({ envId: p.envId as string }),
    },

    // ── app_specialist ──
    "app_specialist.list": {
      schema: {},
      handler: (_p, deps) => ({
        specialists: need("app_specialist", deps.appSpecialists).listSnapshots(),
      }),
    },
    "app_specialist.get": {
      schema: { appId: { type: "string" } },
      handler: (p, deps) => {
        const snap = need("app_specialist", deps.appSpecialists).getSnapshot(String(p.appId));
        if (!snap) throw new RpcInvalidArgumentError(`未找到应用专员：${String(p.appId)}`);
        return { specialist: snap };
      },
    },
    "app_specialist.upsert": {
      schema: {
        appId: { type: "string" },
        displayName: { type: "string", optional: true },
        displayNameEn: { type: "string", optional: true },
        processHint: { type: "string", optional: true },
        launchTarget: { type: "string", optional: true },
        preferredChannel: { type: "string", optional: true },
        backend: { type: "string", optional: true },
        concurrency: { type: "number", optional: true },
        enabled: { type: "boolean", optional: true },
        manualVaultPath: { type: "string", optional: true },
        kbBookId: { type: "string", optional: true },
        modelOverride: { type: "object", optional: true },
        safetyPolicy: { type: "object", optional: true },
        stage: { type: "object", optional: true },
        directBridge: { type: "object", optional: true },
      },
      handler: (p, deps) => ({
        profile: need("app_specialist", deps.appSpecialists).upsertProfile(
          p as unknown as Partial<AppSpecialistProfile> & { appId: string },
        ),
      }),
    },
    "app_specialist.delete": {
      schema: { appId: { type: "string" } },
      handler: (p, deps) => ({
        deleted: need("app_specialist", deps.appSpecialists).deleteProfile(String(p.appId)),
      }),
    },
    "app_specialist.dispatch": {
      schema: {
        appId: { type: "string" },
        callerId: { type: "string", optional: true },
        task: { type: "string" },
        mode: { type: "string", optional: true },
        priority: { type: "string", optional: true },
        targetHint: { type: "string", optional: true },
        confirmed: { type: "boolean", optional: true },
        timeoutMs: { type: "number", optional: true },
      },
      handler: (p, deps) =>
        need("app_specialist", deps.appSpecialists).dispatch({
          appId: String(p.appId),
          callerId: typeof p.callerId === "string" && p.callerId.trim() ? p.callerId.trim() : "workbench",
          task: String(p.task),
          ...(p.mode === "read" || p.mode === "write" ? { mode: p.mode } : {}),
          ...(p.priority === "high" || p.priority === "normal" || p.priority === "low"
            ? { priority: p.priority }
            : {}),
          ...(typeof p.targetHint === "string" ? { targetHint: p.targetHint } : {}),
          ...(typeof p.confirmed === "boolean" ? { confirmed: p.confirmed } : {}),
          ...(typeof p.timeoutMs === "number" ? { timeoutMs: p.timeoutMs } : {}),
        } satisfies AppSpecialistTicketInput),
    },
    "app_specialist.pause": {
      schema: { appId: { type: "string" } },
      handler: (p, deps) => ({
        ok: need("app_specialist", deps.appSpecialists).pause(String(p.appId)),
      }),
    },
    "app_specialist.resume": {
      schema: { appId: { type: "string" } },
      handler: (p, deps) => ({
        ok: need("app_specialist", deps.appSpecialists).resume(String(p.appId)),
      }),
    },
    "app_specialist.cancel_ticket": {
      schema: { ticketId: { type: "string" } },
      handler: (p, deps) => ({
        cancelled: need("app_specialist", deps.appSpecialists).cancelTicket(String(p.ticketId)),
      }),
    },
    "app_specialist.observe": {
      schema: {
        appId: { type: "string" },
        fast: { type: "boolean", optional: true },
        nativeResolution: { type: "boolean", optional: true },
      },
      handler: (p, deps) =>
        need("app_specialist", deps.appSpecialists).observe(String(p.appId), {
          ...(typeof p.fast === "boolean" ? { fast: p.fast } : {}),
          ...(typeof p.nativeResolution === "boolean" ? { nativeResolution: p.nativeResolution } : {}),
        }),
    },
    "app_specialist.displays": {
      schema: {},
      handler: (_p, deps) => {
        const port = need("app_specialist", deps.appSpecialists);
        return port.listDisplays
          ? port.listDisplays()
          : { displays: [], virtualDisplayCount: 0, staleVirtualRegCount: 0 };
      },
    },
    "app_specialist.stage": {
      schema: { appId: { type: "string" } },
      handler: (p, deps) => {
        const port = need("app_specialist", deps.appSpecialists);
        if (!port.stageWindow) throw new RpcNotConfiguredError("app_specialist.stage");
        return port.stageWindow(String(p.appId));
      },
    },
    "app_specialist.unstage": {
      schema: { appId: { type: "string" } },
      handler: (p, deps) => {
        const port = need("app_specialist", deps.appSpecialists);
        if (!port.unstageWindow) throw new RpcNotConfiguredError("app_specialist.unstage");
        return port.unstageWindow(String(p.appId));
      },
    },
    "app_specialist.unstage_all": {
      schema: {},
      handler: (_p, deps) => {
        const port = need("app_specialist", deps.appSpecialists);
        return port.unstageAll ? port.unstageAll() : { restoredCount: 0 };
      },
    },
    "app_specialist.interact": {
      schema: {
        appId: { type: "string" },
        kind: { type: "string" },
        rx: { type: "number", optional: true },
        ry: { type: "number", optional: true },
        toRx: { type: "number", optional: true },
        toRy: { type: "number", optional: true },
        deltaX: { type: "number", optional: true },
        deltaY: { type: "number", optional: true },
        text: { type: "string", optional: true },
        keys: { type: "string", optional: true },
      },
      handler: (p, deps) => {
        const port = need("app_specialist", deps.appSpecialists);
        if (!port.interact) throw new RpcNotConfiguredError("app_specialist.interact");
        return port.interact(String(p.appId), {
          kind: (p.kind as AppSpecialistInteractInput["kind"]) || "click",
          ...(typeof p.rx === "number" ? { rx: p.rx } : {}),
          ...(typeof p.ry === "number" ? { ry: p.ry } : {}),
          ...(typeof p.toRx === "number" ? { toRx: p.toRx } : {}),
          ...(typeof p.toRy === "number" ? { toRy: p.toRy } : {}),
          ...(typeof p.deltaX === "number" ? { deltaX: p.deltaX } : {}),
          ...(typeof p.deltaY === "number" ? { deltaY: p.deltaY } : {}),
          ...(typeof p.text === "string" ? { text: p.text } : {}),
          ...(typeof p.keys === "string" ? { keys: p.keys } : {}),
        });
      },
    },
    "app_specialist.vdd_status": {
      schema: {},
      handler: (_p, deps) => {
        const port = need("app_specialist", deps.appSpecialists);
        return port.vddStatus
          ? port.vddStatus()
          : {
              driverInstalled: false,
              driverRunning: false,
              installerAvailable: false,
              activeMounted: false,
              staleRegistryCount: 0,
            };
      },
    },
    "app_specialist.vdd_mount": {
      schema: {},
      handler: (_p, deps) => {
        const port = need("app_specialist", deps.appSpecialists);
        if (!port.vddMount) throw new RpcNotConfiguredError("app_specialist.vdd_mount");
        return port.vddMount();
      },
    },
    "app_specialist.vdd_unmount": {
      schema: {},
      handler: (_p, deps) => {
        const port = need("app_specialist", deps.appSpecialists);
        if (!port.vddUnmount) throw new RpcNotConfiguredError("app_specialist.vdd_unmount");
        return port.vddUnmount();
      },
    },
    "app_specialist.vdd_install": {
      schema: {},
      handler: (_p, deps) => {
        const port = need("app_specialist", deps.appSpecialists);
        if (!port.vddInstall) throw new RpcNotConfiguredError("app_specialist.vdd_install");
        return port.vddInstall();
      },
    },
    "app_specialist.vdd_clean_records": {
      schema: {},
      handler: (_p, deps) => {
        const port = need("app_specialist", deps.appSpecialists);
        if (!port.vddCleanRecords) throw new RpcNotConfiguredError("app_specialist.vdd_clean_records");
        return port.vddCleanRecords();
      },
    },
    "app_specialist.discover_apps": {
      schema: { query: { type: "string", optional: true } },
      handler: (p, deps) => {
        const port = need("app_specialist", deps.appSpecialists);
        if (!port.discoverApps) throw new RpcNotConfiguredError("app_specialist.discover_apps");
        return port.discoverApps(typeof p.query === "string" ? p.query : undefined);
      },
    },
    "app_specialist.probe_launch": {
      schema: {
        appId: { type: "string", optional: true },
        displayName: { type: "string", optional: true },
        launchTarget: { type: "string" },
        processHint: { type: "string", optional: true },
        stageToVirtual: { type: "boolean", optional: true },
        targetWidth: { type: "number", optional: true },
        targetHeight: { type: "number", optional: true },
      },
      handler: (p, deps) => {
        const port = need("app_specialist", deps.appSpecialists);
        if (!port.probeLaunch) throw new RpcNotConfiguredError("app_specialist.probe_launch");
        return port.probeLaunch({
          ...(typeof p.appId === "string" ? { appId: p.appId } : {}),
          ...(typeof p.displayName === "string" ? { displayName: p.displayName } : {}),
          launchTarget: String(p.launchTarget ?? ""),
          ...(typeof p.processHint === "string" ? { processHint: p.processHint } : {}),
          ...(typeof p.stageToVirtual === "boolean" ? { stageToVirtual: p.stageToVirtual } : {}),
          ...(typeof p.targetWidth === "number" ? { targetWidth: p.targetWidth } : {}),
          ...(typeof p.targetHeight === "number" ? { targetHeight: p.targetHeight } : {}),
        });
      },
    },
    "app_specialist.bootstrap_manual": {
      schema: {
        appId: { type: "string" },
        displayName: { type: "string" },
        processHint: { type: "string" },
        launchTarget: { type: "string", optional: true },
        preferredChannel: { type: "string", optional: true },
        windowTitle: { type: "string", optional: true },
        uiaSummary: { type: "string", optional: true },
        discoveredUrlSchemes: { type: "array", optional: true },
        matchedMcpServerIds: { type: "array", optional: true },
        imageDataUrl: { type: "string", optional: true },
        allowSafeExplore: { type: "boolean", optional: true },
      },
      handler: (p, deps) => {
        const port = need("app_specialist", deps.appSpecialists);
        if (!port.bootstrapManual) throw new RpcNotConfiguredError("app_specialist.bootstrap_manual");
        return port.bootstrapManual({
          appId: String(p.appId ?? ""),
          displayName: String(p.displayName ?? ""),
          processHint: String(p.processHint ?? ""),
          ...(typeof p.launchTarget === "string" ? { launchTarget: p.launchTarget } : {}),
          ...(p.preferredChannel === "auto" ||
          p.preferredChannel === "l0_protocol" ||
          p.preferredChannel === "l1_uia" ||
          p.preferredChannel === "l2_vision"
            ? { preferredChannel: p.preferredChannel }
            : {}),
          ...(typeof p.windowTitle === "string" ? { windowTitle: p.windowTitle } : {}),
          ...(typeof p.uiaSummary === "string" ? { uiaSummary: p.uiaSummary } : {}),
          ...(Array.isArray(p.discoveredUrlSchemes)
            ? { discoveredUrlSchemes: p.discoveredUrlSchemes.map((s) => String(s)) }
            : {}),
          ...(Array.isArray(p.matchedMcpServerIds)
            ? { matchedMcpServerIds: p.matchedMcpServerIds.map((s) => String(s)) }
            : {}),
          ...(typeof p.imageDataUrl === "string" ? { imageDataUrl: p.imageDataUrl } : {}),
          ...(typeof p.allowSafeExplore === "boolean" ? { allowSafeExplore: p.allowSafeExplore } : {}),
        });
      },
    },
  },
};
