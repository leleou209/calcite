/**
 * @calcite/daemon · U01 宿主内核 —— RPC Ports 与 Vault 项目桥接装配器。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  assertSafeId,
  type BrowserBridge,
  type DesktopBridge,
  type DesktopControlSettings,
  type GraphDiagnostic,
  type SelectionBundle,
  type SystemOpName,
} from "@calcite/contract";
import {
  dryRunScript,
  fetchWebPage,
  type AppSpecialistRuntime,
  type CalciteDecisionService,
  type ControlledAppGateway,
  type GlobalVaultStore,
  type VirtualStageManager,
} from "@calcite/node-agent";
import {
  RpcInvalidArgumentError,
  RpcNotConfiguredError,
  type ArchivePort,
  type AssistantPort,
  type BlackboardPort,
  type BranchPort,
  type BrowserPort,
  type CollabTablePort,
  type ContextPort,
  type CopilotPort,
  type DesktopPort,
  type GovernancePort,
  type GraphPort,
  type MountPort,
  type PrefabPort,
  type RunPort,
  type ScriptPort,
  type SupervisePort,
  type TerminalPort,
  type ToolsMcpPort,
  type TriggerPort,
  type VcsPort,
  type WebPort,
  type WorkspacePort,
} from "@calcite/rpc";
import type { AssistantService, GraphCopilotService } from "@calcite/copilot";
import type { GraphPackageStore } from "@calcite/graph";
import type { CollabTableStore } from "../collab-table-store.ts";
import { readContextFile, writeContextFile } from "../context-files.ts";
import type { DaemonEventHub } from "../event-hub.ts";
import type { DaemonEnvironmentManagerHandle } from "../execution-environment-manager.ts";
import { createGovernanceRpc, type GovernanceRpcService } from "../governance-rpc.ts";
import type { GovernanceRuntime } from "../governance-runtime.ts";
import { createGraphGovernanceStreamForwarder } from "./executor-factory-assembler.ts";
import type { MountRegistry } from "../mount-registry.ts";
import type { DaemonRunController } from "../run-controller.ts";
import type { TerminalSessionManager } from "../terminal-session-manager.ts";
import type { ToolsMcpRegistry } from "../tools-mcp-registry.ts";
import type { WorkspaceTriggerManager } from "../triggers/manager.ts";

export interface ActiveWorkspacePortTarget {
  readonly workspaceDir: string;
  readonly controller: DaemonRunController;
  readonly copilotService: GraphCopilotService;
  readonly assistantService: AssistantService;
  readonly governance: GovernanceRuntime;
  readonly mounts: MountRegistry;
  readonly triggers: WorkspaceTriggerManager;
  readonly packageStore: GraphPackageStore;
}

export function createWorkspaceCorePorts(getActive: () => ActiveWorkspacePortTarget) {
  const workspace: WorkspacePort = {
    listGraphs: (filter) => getActive().controller.listGraphs(filter),
    createGraph: (input) => {
      const res = getActive().controller.createGraph(input);
      getActive().triggers.syncGraphTriggers("graph_created");
      return res;
    },
    cloneGraph: (from, to, name) => {
      const res = getActive().controller.cloneGraph(from, to, name);
      getActive().triggers.syncGraphTriggers("graph_cloned");
      return res;
    },
    exportGraph: (graphId, opts) => getActive().controller.exportGraph(graphId, opts),
    importGraph: (input) => {
      const res = getActive().controller.importGraph(input);
      getActive().triggers.syncGraphTriggers("graph_imported");
      return res;
    },
    deleteGraph: (graphId) => {
      const res = getActive().controller.deleteGraph(graphId);
      getActive().triggers.syncGraphTriggers("graph_deleted");
      return res;
    },
  };
  const prefab: PrefabPort = {
    list: (filter) => getActive().controller.prefabList(filter ?? {}),
    get: (prefabId) => getActive().controller.prefabGet(prefabId),
    save: (item) => getActive().controller.prefabSave(item),
    diffInstance: (prefabId, overrides) => getActive().controller.prefabDiffInstance(prefabId, overrides),
    previewApply: (prefabId, overrides, fields) => getActive().controller.prefabPreviewApply(prefabId, overrides, fields),
    applyFromInstance: (prefabId, overrides, fields, opts) =>
      getActive().controller.prefabApplyFromInstance(prefabId, overrides, fields, opts),
    revertInstance: (prefabId, overrides) => getActive().controller.prefabRevertInstance(prefabId, overrides),
    saveFromInstance: (prefabId, overrides, opts) =>
      getActive().controller.prefabSaveFromInstance(prefabId, overrides, opts),
  };
  const graph: GraphPort = {
    load: (graphId, version) => getActive().controller.graphLoad(graphId, version),
    versions: (graphId) => getActive().controller.graphVersions(graphId),
    validate: (g) => getActive().controller.graphValidate(g),
    apply: async (input) => {
      const res = await getActive().controller.graphApply(input);
      getActive().triggers.syncGraphTriggers("graph_applied");
      return res;
    },
    snapshot: (input) => getActive().controller.graphSnapshot(input),
    restoreVersion: async (input) => {
      const res = await getActive().controller.graphRestoreVersion(input);
      getActive().triggers.syncGraphTriggers("graph_restored");
      return res;
    },
    saveLayout: (graphId, layout) => getActive().controller.graphSaveLayout(graphId, layout),
    loadLayout: (graphId) => getActive().controller.graphLoadLayout(graphId),
  };
  const blackboard: BlackboardPort = {
    read: (graphId, branchId) => getActive().controller.blackboardRead(graphId, branchId),
    write: (graphId, key, value, branchId, expectedVersion) =>
      getActive().controller.blackboardWrite(graphId, key, value, branchId, expectedVersion),
  };
  const archive: ArchivePort = {
    staleness: (graphId, branchId) => getActive().controller.archiveStaleness(graphId, branchId),
    planPartial: (graphId, target, branchId) => getActive().controller.archivePlanPartial(graphId, target, branchId),
    getSlot: (graphId, nodeUid, entry, branchId) =>
      getActive().controller.archiveGetSlot(graphId, nodeUid, entry, branchId),
    getEntry: (graphId, nodeUid, entry, branchId) =>
      getActive().controller.archiveGetEntry(graphId, nodeUid, entry, branchId),
    getSlotsBatch: (graphId, branchId, nodeUids) =>
      getActive().controller.getSlotsBatch(graphId, branchId, nodeUids),
    listEntries: (graphId, nodeUid, branchId) =>
      getActive().controller.archiveListEntries(graphId, nodeUid, branchId),
    pin: (graphId, nodeUid, payload, note, sourceEntry, branchId) =>
      getActive().controller.archivePin(graphId, nodeUid, payload, note, sourceEntry, branchId),
    unpin: (graphId, nodeUid, branchId) => getActive().controller.archiveUnpin(graphId, nodeUid, branchId),
    clearNodes: (graphId, nodeUids, options, branchId) =>
      getActive().controller.archiveClearNodes(graphId, nodeUids, options, branchId),
    clearAll: (graphId, branchId) => getActive().controller.archiveClearAll(graphId, branchId),
    resetNodeSession: (graphId, nodeUid, branchId) =>
      getActive().controller.resetNodeSession(graphId, nodeUid, branchId),
  };
  const branch: BranchPort = {
    list: (graphId) => getActive().controller.branchList(graphId),
    fork: (graphId, from, at, name) => getActive().controller.branchFork(graphId, from, at, name),
    switch: (graphId, branchId) => getActive().controller.branchSwitch(graphId, branchId),
    diff: (graphId, a, b) => getActive().controller.branchDiff(graphId, a, b),
    promote: (graphId, branchId, apply) => getActive().controller.branchPromote(graphId, branchId, apply),
  };
  const vcs: VcsPort = {
    diffSnapshots: (a, b, path) => getActive().controller.vcsDiffSnapshots(a, b, path),
    restoreSnapshot: (ref) => getActive().controller.vcsRestoreSnapshot(ref),
  };
  const run: RunPort = {
    start: (input) => getActive().controller.start(input),
    pause: (runId) => getActive().controller.pause(runId),
    resume: (runId, grantExtraBudgetUsd) => getActive().controller.resume(runId, grantExtraBudgetUsd),
    cancel: (runId) => getActive().controller.cancel(runId),
    stop: (runId) => getActive().controller.stop(runId),
    emitSignal: (runId, signal) => getActive().controller.emitSignal(runId, signal),
    list: () => getActive().controller.runList(),
    view: (runId, asOfSeq) => getActive().controller.view(runId, asOfSeq),
    events: (runId, afterSeq, limit) => getActive().controller.events(runId, afterSeq, limit),
    tools: (runId) => getActive().controller.tools(runId),
    cost: (runId) => getActive().controller.cost(runId),
    metrics: (runId) => getActive().controller.runMetrics(runId),
    debugInEditor: (runId, focus) => getActive().controller.debugInEditor(runId, focus),
  };
  const supervise: SupervisePort = {
    pending: () => getActive().controller.pendingGates(),
    answerGate: (input) => getActive().controller.answerGate(input),
  };
  const copilot: CopilotPort = {
    propose: (graphId, prompt) => getActive().copilotService.proposeFromPrompt(graphId, prompt),
    repair: (graphId, diagnostics) =>
      getActive().copilotService.proposeRepair(graphId, (diagnostics ?? []) as GraphDiagnostic[]),
    explain: (graphId) => getActive().copilotService.explainGraph(graphId),
  };
  const assistant: AssistantPort = {
    listThreads: (graphId: string) => getActive().assistantService.listThreads(graphId),
    createThread: (graphId: string, title?: string) => getActive().assistantService.createThread(graphId, title),
    getThread: (graphId: string, threadId: string) => getActive().assistantService.getThread(graphId, threadId),
    renameThread: (graphId: string, threadId: string, title: string) =>
      getActive().assistantService.renameThread(graphId, threadId, title),
    deleteThread: async (graphId: string, threadId: string) => {
      assertSafeId(threadId, "threadId");
      let targetGraphId =
        typeof graphId === "string" && graphId.trim().length > 0 ? graphId.trim() : undefined;
      if (!targetGraphId) {
        const graphsRoot = join(getActive().workspaceDir, ".calcite", "graphs");
        if (existsSync(graphsRoot)) {
          for (const gid of readdirSync(graphsRoot)) {
            if (existsSync(join(graphsRoot, gid, "assistant", "threads", threadId))) {
              targetGraphId = gid;
              break;
            }
          }
        }
      }
      if (!targetGraphId) {
        return { ok: true, deleted: false };
      }
      const existed = getActive().assistantService.getThread(targetGraphId, threadId) !== undefined;
      await getActive().assistantService.deleteThread(targetGraphId, threadId);
      return { ok: true, deleted: existed };
    },
    sendMessage: (
      graphId: string,
      threadId: string,
      content: string,
      opts?: {
        contextRefs?: Array<{ nodeUid?: string; runId?: string; error?: string }>;
        modelOverride?: { provider?: string; model?: string };
        permissionTier?: "readonly" | "copilot" | "autonomous" | "bypass" | "autorder";
        attachments?: Array<{ uri: string; mimeType?: string; name?: string }>;
        selectionBundle?: SelectionBundle;
        ideEditorContext?: {
          filePath?: string;
          languageId?: string;
          selectionText?: string;
          startLine?: number;
          endLine?: number;
          diagnostics?: Array<{ message: string; severity?: string; line?: number }>;
        };
        branchId?: string;
      },
    ) => getActive().assistantService.sendMessage(graphId, threadId, content, opts),
    getSelectionImage: (graphId: string, threadId: string, messageId: string, digest: string) =>
      getActive().assistantService.getSelectionImage(graphId, threadId, messageId, digest),
    abortTurn: (threadId: string) => getActive().assistantService.abortTurn(threadId),
    markProposalApplied: (
      graphId: string,
      threadId: string,
      input: { proposalId: string; version?: number; fromVersion?: number; minor?: boolean },
    ) => getActive().assistantService.markProposalApplied(graphId, threadId, input),
    draftField: (graphId: string, nodeUid: string, field: "persona" | "acceptance" | "script", instruction?: string) =>
      getActive().assistantService.draftField(graphId, nodeUid, field, instruction),
  };
  const mount: MountPort = {
    list: () => getActive().mounts.list(),
    add: (input) => getActive().mounts.add(input),
    update: (input) => getActive().mounts.update(input),
    remove: (alias) => getActive().mounts.remove(alias),
    tree: (input) => getActive().mounts.tree(input),
    readText: (input) => getActive().mounts.readText(input),
    importLocalAsset: (input) => getActive().mounts.importLocalAsset(input),
    mkdir: (input) => getActive().mounts.mkdir(input),
    parseOffice: (input) => getActive().mounts.parseOffice(input),
  };
  const context: ContextPort = {
    read: (input) => readContextFile(getActive().workspaceDir, input),
    write: (input) => writeContextFile(getActive().workspaceDir, input),
  };
  const triggers: TriggerPort = {
    list: (o) => getActive().triggers.list(o),
    get: (id) => getActive().triggers.get(id),
    create: (input) => getActive().triggers.create(input as Parameters<WorkspaceTriggerManager["create"]>[0]),
    update: (id, patch) => getActive().triggers.update(id, patch as Parameters<WorkspaceTriggerManager["update"]>[1]),
    delete: (id) => getActive().triggers.delete(id),
    toggle: (id, enabled) => getActive().triggers.toggle(id, enabled),
    fireNow: (id, o) => getActive().triggers.fireNow(id, o),
    history: (filter) => getActive().triggers.history(filter),
    previewCron: (input) => getActive().triggers.previewCron(input as Parameters<WorkspaceTriggerManager["previewCron"]>[0]),
    rotateSecret: (id, o) => getActive().triggers.rotateSecret(id, o),
  };
  return {
    workspace, prefab, graph, blackboard, archive, branch, vcs,
    run, supervise, copilot, assistant, mount, context, triggers,
  };
}

export function createToolsPort(toolsRegistry: ToolsMcpRegistry): ToolsMcpPort {
  return {
    list: () => toolsRegistry.list(),
    upsertMcp: (input) => toolsRegistry.upsertMcp(input),
    toggleMcp: (id, enabled) => toolsRegistry.toggleMcp(id, enabled),
    removeMcp: (id) => toolsRegistry.removeMcp(id),
    testMcp: (id, timeoutMs) => toolsRegistry.testMcp(id, timeoutMs),
    importMcpJson: (rawJson) => toolsRegistry.importMcpJson(rawJson),
    updateToolMetadata: (input) => toolsRegistry.updateToolMetadata(input),
    updateDesktopSettings: (patch) =>
      toolsRegistry.updateDesktopSettings(patch as Partial<DesktopControlSettings>),
    upsertCliKit: (input) => toolsRegistry.upsertCliKit(input),
    toggleCliKit: (id, enabled) => toolsRegistry.toggleCliKit(id, enabled),
    removeCliKit: (id) => toolsRegistry.removeCliKit(id),
    testCliKit: (id, timeoutMs) => toolsRegistry.testCliKit(id, timeoutMs),
  };
}

export function createBrowserPort(browserBridge: BrowserBridge | undefined): BrowserPort {
  return {
    status: async () => {
      if (!browserBridge) {
        return {
          attached: false,
          url: "",
          title: "",
          loading: false,
          canGoBack: false,
          canGoForward: false,
        };
      }
      return browserBridge.getState();
    },
    action: async ({ action, params }) => {
      if (!browserBridge) throw new RpcNotConfiguredError("browser");
      const p = params ?? {};
      switch (action) {
        case "ensure_open": {
          const opened = await browserBridge.ensureOpen?.(
            typeof p.url === "string" ? { url: p.url } : undefined,
          );
          return { ok: true, action, opened: opened ?? true };
        }
        case "navigate": {
          const url = typeof p.url === "string" ? p.url.trim() : "";
          if (!url) throw new RpcInvalidArgumentError("browser.action navigate 需要非空 url");
          return browserBridge.navigate(url, {
            ...(p.waitUntil === "load" || p.waitUntil === "domcontentloaded"
              ? { waitUntil: p.waitUntil }
              : {}),
            ...(typeof p.timeoutMs === "number" ? { timeoutMs: p.timeoutMs } : {}),
          });
        }
        case "snapshot":
          return browserBridge.snapshot({
            ...(typeof p.maxChars === "number" ? { maxChars: p.maxChars } : {}),
            ...(typeof p.maxElements === "number" ? { maxElements: p.maxElements } : {}),
          });
        case "screenshot":
          return browserBridge.screenshot({
            ...(typeof p.fullPage === "boolean" ? { fullPage: p.fullPage } : {}),
          });
        case "click":
          return browserBridge.click({
            ...(typeof p.ref === "number" ? { ref: p.ref } : {}),
            ...(typeof p.selector === "string" ? { selector: p.selector } : {}),
            ...(typeof p.text === "string" ? { text: p.text } : {}),
          });
        case "type":
          return browserBridge.type({
            ...(typeof p.ref === "number" ? { ref: p.ref } : {}),
            ...(typeof p.selector === "string" ? { selector: p.selector } : {}),
            text: typeof p.text === "string" ? p.text : "",
            ...(typeof p.clear === "boolean" ? { clear: p.clear } : {}),
            ...(typeof p.pressEnter === "boolean" ? { pressEnter: p.pressEnter } : {}),
          });
        case "select":
          return browserBridge.select({
            ...(typeof p.ref === "number" ? { ref: p.ref } : {}),
            ...(typeof p.selector === "string" ? { selector: p.selector } : {}),
            value: typeof p.value === "string" ? p.value : "",
          });
        case "scroll":
          return browserBridge.scroll({
            ...(p.direction === "up" || p.direction === "down" || p.direction === "top" || p.direction === "bottom"
              ? { direction: p.direction }
              : {}),
            ...(typeof p.amount === "number" ? { amount: p.amount } : {}),
            ...(typeof p.ref === "number" ? { ref: p.ref } : {}),
          });
        case "wait":
          return browserBridge.wait({
            ...(typeof p.ms === "number" ? { ms: p.ms } : {}),
            ...(typeof p.selector === "string" ? { selector: p.selector } : {}),
            ...(typeof p.text === "string" ? { text: p.text } : {}),
            ...(typeof p.timeoutMs === "number" ? { timeoutMs: p.timeoutMs } : {}),
          });
        case "evaluate":
        case "eval": {
          const script = typeof p.script === "string" ? p.script : "";
          if (!script.trim()) throw new RpcInvalidArgumentError("browser.action evaluate 需要非空 script");
          return browserBridge.evaluate(script);
        }
        case "back":
        case "go_back":
          return browserBridge.goBack
            ? browserBridge.goBack()
            : { ok: false, action, error: "当前浏览器桥接不支持后退" };
        case "forward":
        case "go_forward":
          return browserBridge.goForward
            ? browserBridge.goForward()
            : { ok: false, action, error: "当前浏览器桥接不支持前进" };
        case "reload":
          return browserBridge.reload
            ? browserBridge.reload()
            : { ok: false, action, error: "当前浏览器桥接不支持刷新" };
        default:
          throw new RpcInvalidArgumentError(`未知浏览器动作：${action}`);
      }
    },
  };
}

export function createTerminalPort(
  terminalManager: TerminalSessionManager,
  getWorkspaceDir: () => string,
): TerminalPort {
  return {
    list: () => ({ sessions: terminalManager.list(), defaultWorkspaceDir: getWorkspaceDir() }),
    create: (input) => terminalManager.create({
      ...(input.title ? { title: input.title } : {}),
      ...(input.shell === "powershell" || input.shell === "cmd" || input.shell === "bash" ? { shell: input.shell } : {}),
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(typeof input.interactive === "boolean" ? { interactive: input.interactive } : {}),
      ...(typeof input.cols === "number" ? { cols: input.cols } : {}),
      ...(typeof input.rows === "number" ? { rows: input.rows } : {}),
    }),
    exec: (input) => terminalManager.exec(input),
    read: (input) => terminalManager.read(input.sessionId, input.afterSeq ?? 0),
    write: (input) => terminalManager.write(input.sessionId, input.data),
    resize: (input) => terminalManager.resize(input.sessionId, input.cols, input.rows),
    restart: (input) => terminalManager.restart(input.sessionId, {
      ...(input.shell === "powershell" || input.shell === "cmd" || input.shell === "bash" ? { shell: input.shell } : {}),
      ...(input.cwd ? { cwd: input.cwd } : {}),
    }),
    rename: (input) => terminalManager.rename(input.sessionId, input.title),
    broadcast: (input) => terminalManager.broadcast(input.sessionIds, input.data),
    clear: (input) => terminalManager.clear(input.sessionId),
    interrupt: (input) => terminalManager.interrupt(input.sessionId),
    close: (input) => terminalManager.close(input.sessionId),
  };
}

export function createCollabTablePort(collabTableStore: CollabTableStore): CollabTablePort {
  return {
    list: () => ({ tables: collabTableStore.list() }),
    get: ({ tableId }) => collabTableStore.get(tableId),
    create: (input) => collabTableStore.createSerialized({
      name: String(input.name ?? ""),
      ...(typeof input.id === "string" ? { id: input.id } : {}),
      ...(typeof input.description === "string" ? { description: input.description } : {}),
      ...(Array.isArray(input.columns) ? { columns: input.columns as never } : {}),
      ...(Array.isArray(input.rows) ? { rows: input.rows as never } : {}),
    }),
    upsertRow: (input) => collabTableStore.upsertRowSerialized({
      tableId: String(input.tableId ?? ""),
      ...(typeof input.rowId === "string" ? { rowId: input.rowId } : {}),
      cells: (input.cells ?? {}) as Record<string, string | number | boolean>,
      ...(typeof input.updatedBy === "string" ? { updatedBy: input.updatedBy } : {}),
    }),
    deleteRow: ({ tableId, rowId }) => collabTableStore.deleteRowSerialized(tableId, rowId),
    addColumn: (input) => collabTableStore.addColumnSerialized(String(input.tableId ?? ""), {
      name: String(input.name ?? ""),
      ...(typeof input.id === "string" ? { id: input.id } : {}),
      ...(typeof input.type === "string" ? { type: input.type as never } : {}),
      ...(Array.isArray(input.options) ? { options: input.options as string[] } : {}),
    }),
    deleteTable: ({ tableId }) => collabTableStore.deleteTableSerialized(tableId),
    importText: (input) => collabTableStore.importTextSerialized(input),
    exportText: ({ tableId, format }) => collabTableStore.exportText(tableId, format),
  };
}

export function createDesktopPort(params: {
  desktopDriver: DesktopBridge;
  appGateway: ControlledAppGateway;
  appSpecialists: AppSpecialistRuntime;
  stageManager: VirtualStageManager;
  daemonEnvManager: DaemonEnvironmentManagerHandle;
}): DesktopPort {
  return {
    status: () => params.desktopDriver.getStatus(),
    emergencyStop: (reason) => {
      params.desktopDriver.emergencyStop(reason);
      params.appGateway.rejectAllQueued(reason ?? "manual");
      params.appSpecialists.handleEmergencyStop(reason ?? "manual");
      void params.stageManager.unstageAll().catch(() => {});
      void params.daemonEnvManager.manager.emergencyStopAll(reason);
      return params.desktopDriver.getStatus();
    },
    resetStop: () => {
      params.desktopDriver.resetEmergencyStop();
      void params.daemonEnvManager.manager.resetEmergencyStop();
      return params.desktopDriver.getStatus();
    },
  };
}

export function createWebAndScriptPorts(params: {
  getActive: () => ActiveWorkspacePortTarget;
  effectiveAgentDir: string;
  browserBridge: BrowserBridge | undefined;
}): { web: WebPort; script: ScriptPort } {
  return {
    web: {
      fetchPreview: (input) =>
        fetchWebPage({
          url: input.url,
          ...(input.fetchMode ? { fetchMode: input.fetchMode } : {}),
          ...(input.waitSelector ? { waitSelector: input.waitSelector } : {}),
          ...(input.maxChars !== undefined ? { maxChars: input.maxChars } : {}),
          ...(input.includeScreenshot !== undefined ? { includeScreenshot: input.includeScreenshot } : {}),
          workspaceDir: params.getActive().workspaceDir,
          ...(params.browserBridge ? { browserBridge: params.browserBridge } : {}),
        }),
    },
    script: {
      dryRun: (input) =>
        dryRunScript({
          runtime: (input.runtime as "js" | "python" | "command" | "system") ?? "js",
          ...(typeof input.code === "string" ? { code: input.code } : {}),
          ...(typeof input.command === "string" ? { command: input.command } : {}),
          ...(typeof input.systemOp === "string" ? { systemOp: input.systemOp as SystemOpName } : {}),
          ...(input.systemParams && typeof input.systemParams === "object"
            ? { systemParams: input.systemParams as Record<string, unknown> }
            : {}),
          ...(typeof input.sampleInputText === "string" ? { sampleInputText: input.sampleInputText } : {}),
          ...(input.samplePorts && typeof input.samplePorts === "object"
            ? { samplePorts: input.samplePorts as Record<string, string> }
            : {}),
          ...(typeof input.timeoutMs === "number" ? { timeoutMs: input.timeoutMs } : {}),
          cwd: params.getActive().workspaceDir,
          agentDir: params.effectiveAgentDir,
          resolveMountUri: (uri: string, mode?: "read" | "write"): string | undefined => {
            try {
              return mode === "write"
                ? params.getActive().mounts.resolveUri(uri, "write", { allowNonExistent: true }).realPath
                : params.getActive().mounts.resolveUri(uri, "read").realPath;
            } catch {
              return undefined;
            }
          },
        }),
    },
  };
}

export function createDaemonGovernancePort(
  getActive: () => ActiveWorkspacePortTarget,
  hub: DaemonEventHub,
): GovernancePort & Pick<
  GovernanceRpcService,
  "reconcileModelCall" | "timeline" | "steer" | "boardPost" | "amendOrder" | "landWorktree" | "discardWorktree"
> {
  const forwardStream = createGraphGovernanceStreamForwarder(hub);
  try {
    getActive().governance.setStreamForwarder(forwardStream);
  } catch { /* 启动期尚未初始化 active 时由 executor-factory 兜底挂载 */ }
  return createGovernanceRpc({
    workspaceDir: () => getActive().workspaceDir,
    teamFor: (domain) => {
      getActive().governance.setStreamForwarder(forwardStream);
      return getActive().governance.teamFor(domain);
    },
    hasGraph: (rootGraphId) => {
      try { return getActive().packageStore.loadTopology(rootGraphId) !== undefined; } catch { return false; }
    },
    hasThread: (threadId, domain) => {
      try { return getActive().assistantService.getThread(domain.rootGraphId, threadId) !== undefined; } catch { return false; }
    },
    readTimeline: (input) => getActive().governance.readTimeline(input),
    steerOrder: (input) => getActive().governance.steerOrder(input),
    publish: (event) => {
      hub.publishGraphEvent(event.rootGraphId, {
        seq: 0, type: "governance_changed", timestamp: Date.now(),
        data: {
          rootGraphId: event.rootGraphId, branchId: event.branchId,
          seq: event.seq, orderId: event.orderId, revision: event.revision,
        },
      });
      getActive().governance.wake({ rootGraphId: event.rootGraphId, branchId: event.branchId });
    },
  });
}

export function createDecisionRouterPort(decisionService: CalciteDecisionService) {
  return {
    getStatus: () => decisionService.getStatus(),
    evaluateRouterGate: (req: {
      input: string;
      routes: string[];
      config: Record<string, unknown>;
      nodePersona?: string;
    }) =>
      decisionService.evaluateRouterGate({
        input: req.input,
        routes: req.routes,
        config: {
          enabled: true,
          mode: req.config.mode === "choice" ? "choice" : "sparse_noul",
          ...(typeof req.config.provider === "string" ? { provider: req.config.provider as any } : {}),
          ...(typeof req.config.model === "string" ? { model: req.config.model } : {}),
          ...(typeof req.config.threshold === "number" ? { threshold: req.config.threshold } : {}),
          ...(typeof req.config.topK === "number" ? { topK: req.config.topK } : {}),
          ...(typeof req.config.minConfidence === "number" ? { minConfidence: req.config.minConfidence } : {}),
          ...(typeof req.config.fallbackRoute === "string" ? { fallbackRoute: req.config.fallbackRoute } : {}),
          ...(typeof req.config.instructions === "string" ? { instructions: req.config.instructions } : {}),
          ...(req.config.branchCriteria && typeof req.config.branchCriteria === "object"
            ? { branchCriteria: req.config.branchCriteria as Record<string, string> }
            : {}),
        },
        ...(req.nodePersona ? { nodePersona: req.nodePersona } : {}),
      }),
  };
}

function formatMistakeBookMarkdown(
  rawText: string,
  heading: string,
): string {
  const parsed = JSON.parse(rawText) as
    | { entries?: Array<{ title?: string; content?: string; avoidRule?: string; tags?: string[] }> }
    | Array<{ title?: string; content?: string; avoidRule?: string; tags?: string[] }>;
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.entries) ? parsed.entries : [];
  return [
    heading,
    "",
    ...list.map((e, i) =>
      [
        `## ${i + 1}. ${e.title || "未命名记录"}`,
        e.content || "",
        e.avoidRule ? `> 避坑规则：${e.avoidRule}` : "",
        e.tags?.length ? e.tags.map((t) => `#${t}`).join(" ") : "",
        "",
      ]
        .filter(Boolean)
        .join("\n"),
    ),
  ].join("\n");
}

export function createVaultProjectBridge(
  getWorkspaceDir: () => string,
  vault: GlobalVaultStore,
  collabTableStore: CollabTableStore,
) {
  return {
    listProjectFiles: () => {
      const wsDir = getWorkspaceDir();
      const envRes = readContextFile(wsDir, { scope: "project", file: "environment.md" });
      const mistakeAbs = join(wsDir, ".calcite", "knowledge", "mistake-book.json");
      const mistakeExists = existsSync(mistakeAbs);
      let mistakeCount = 0;
      let mistakeUpdatedAt: number | null = null;
      let mistakeSize = 0;
      if (mistakeExists) {
        try {
          const st = statSync(mistakeAbs);
          mistakeSize = st.size;
          mistakeUpdatedAt = Math.round(st.mtimeMs);
          const raw = JSON.parse(readFileSync(mistakeAbs, "utf8")) as unknown;
          if (Array.isArray(raw)) mistakeCount = raw.length;
          else if (raw && typeof raw === "object" && Array.isArray((raw as { entries?: unknown[] }).entries)) {
            mistakeCount = (raw as { entries: unknown[] }).entries.length;
          }
        } catch {
          /* ignore */
        }
      }
      return [
        {
          id: "project-environment-md",
          title: "项目环境说明 (environment.md)",
          relPath: ".calcite/environment.md",
          format: "md" as const,
          exists: envRes.exists,
          sizeBytes: Buffer.byteLength(envRes.content, "utf8"),
          updatedAt: envRes.updatedAt,
          summary: envRes.exists
            ? envRes.content.split(/\r?\n/).find((l) => l.trim())?.slice(0, 100) || "项目共享环境文档"
            : "尚未创建，点击编辑即可生成",
        },
        {
          id: "project-mistake-book",
          title: "项目错题本 (mistake-book.json)",
          relPath: ".calcite/knowledge/mistake-book.json",
          format: "md" as const,
          exists: mistakeExists,
          sizeBytes: mistakeSize,
          updatedAt: mistakeUpdatedAt,
          summary: mistakeExists ? `包含 ${mistakeCount} 条项目错题/记忆记录` : "画布记忆节点写入后自动出现",
        },
      ];
    },
    readProjectFile: (relPath: string) => {
      const wsDir = getWorkspaceDir();
      if (relPath === ".calcite/environment.md") {
        const r = readContextFile(wsDir, { scope: "project", file: "environment.md" });
        return {
          relPath,
          title: "项目环境说明 (environment.md)",
          format: "md" as const,
          exists: r.exists,
          content: r.content,
          updatedAt: r.updatedAt,
        };
      }
      if (relPath === ".calcite/knowledge/mistake-book.json") {
        const abs = join(wsDir, ".calcite", "knowledge", "mistake-book.json");
        if (!existsSync(abs)) {
          return {
            relPath,
            title: "项目错题本 (mistake-book.json)",
            format: "md" as const,
            exists: false,
            content: "# 项目错题本\n\n尚未沉淀项目错题记录。",
            updatedAt: null,
          };
        }
        const rawText = readFileSync(abs, "utf8");
        const st = statSync(abs);
        try {
          return {
            relPath,
            title: "项目错题本 (mistake-book.json)",
            format: "md" as const,
            exists: true,
            content: formatMistakeBookMarkdown(rawText, "# 项目错题本"),
            updatedAt: Math.round(st.mtimeMs),
          };
        } catch {
          return {
            relPath,
            title: "项目错题本 (mistake-book.json)",
            format: "txt" as const,
            exists: true,
            content: rawText,
            updatedAt: Math.round(st.mtimeMs),
          };
        }
      }
      throw new Error(`unsupported_project_vault_file: ${relPath}`);
    },
    writeProjectFile: (relPath: string, content: string) => {
      const wsDir = getWorkspaceDir();
      if (relPath === ".calcite/environment.md") {
        const r = writeContextFile(wsDir, { scope: "project", file: "environment.md", content });
        return { ok: true as const, relPath, updatedAt: r.updatedAt };
      }
      throw new Error(
        "readonly_project_vault_file: 仅支持直接编辑 .calcite/environment.md，其余文件请「提升至全局仓库」编辑",
      );
    },
    promoteToGlobal: (input: { sourcePath: string; targetPath?: string; updatedBy?: string }) => {
      const wsDir = getWorkspaceDir();
      const projName = (wsDir.split(/[\\/]/).filter(Boolean).pop() || "project").replace(/[\\/:*?"<>|]/g, "-");
      if (input.sourcePath === ".calcite/environment.md") {
        const r = readContextFile(wsDir, { scope: "project", file: "environment.md" });
        const target = input.targetPath?.trim() || `项目提升/${projName}-环境说明.md`;
        return vault.write({
          path: target,
          content: r.content || `# ${projName} 环境说明\n`,
          format: "md",
          updatedBy: input.updatedBy || "用户提升",
          summary: `由项目 ${projName} 的 environment.md 提升`,
        });
      }
      if (input.sourcePath === ".calcite/knowledge/mistake-book.json") {
        const abs = join(wsDir, ".calcite", "knowledge", "mistake-book.json");
        const rawText = existsSync(abs) ? readFileSync(abs, "utf8") : "[]";
        const target = input.targetPath?.trim() || `错题与复盘/${projName}-错题本.md`;
        let md = rawText;
        try {
          md = formatMistakeBookMarkdown(rawText, `# ${projName} 错题与复盘`);
        } catch {
          /* keep raw */
        }
        return vault.write({
          path: target,
          content: md,
          format: "md",
          updatedBy: input.updatedBy || "用户提升",
          summary: `由项目 ${projName} 错题本提升`,
        });
      }
      throw new Error(`unsupported_promote_source: ${input.sourcePath}`);
    },
    promoteTableToGlobal: (input: { tableId: string; targetPath?: string; updatedBy?: string }) => {
      const wsDir = getWorkspaceDir();
      const projName = (wsDir.split(/[\\/]/).filter(Boolean).pop() || "project").replace(/[\\/:*?"<>|]/g, "-");
      const tbl = collabTableStore.get(input.tableId);
      const exported = collabTableStore.exportText(input.tableId, "csv");
      const safeName = (tbl.name || input.tableId).replace(/[\\/:*?"<>|]/g, "-");
      const target = input.targetPath?.trim() || `项目提升/${projName}-${safeName}.csv`;
      return vault.write({
        path: target,
        content: exported.content,
        format: "csv",
        updatedBy: input.updatedBy || "用户沉淀",
        summary: `由项目协同表「${tbl.name}」沉淀为全局 CSV`,
      });
    },
  };
}
