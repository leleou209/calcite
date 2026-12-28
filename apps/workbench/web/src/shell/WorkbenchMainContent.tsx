import { Suspense, lazy, type Dispatch, type ReactNode, type SetStateAction } from "react";
import type { AppSpecialistProfile } from "@calcite/contract";
import { activeProjectOf, type DaemonTransport, type ProjectListResult } from "../api/transport.ts";
import type { WorkspaceEditorConfig, WorkspaceIdeClient } from "../api/workspace-ide-client.ts";
import type {
  CodeInsertFilePayload,
  CodeSelectionPayload,
} from "../features/workbench-dock/CodeDocumentSurface.tsx";
import type { EditorDocStripState } from "../features/workbench-dock/editor-doc-strip-state.ts";
import type { TopLevelDockState } from "../features/workbench-dock/top-level-dock-state.ts";
import type {
  EdgeDef,
  MediaAttachment,
  ModelCatalogItem,
  NodeInstance,
  Prefab,
  ProviderSummary,
  RunView,
  SlotMeta,
  Topology,
} from "../types.ts";
import type { ServerTruthState } from "../store/server-truth.ts";
import type { BuiltinComponentTab } from "../store/interaction-store.ts";
import { interaction, layoutStore } from "../store/index.ts";
import { DEFAULT_PANEL_SIZES, rightDrawerSizeStyle, type WorkbenchPanelSizes } from "../lib/canvas-prefs.ts";
import { startPaneResizeDrag } from "../lib/pane-resize-drag.ts";
import { isDesktopApp } from "../lib/desktop-bridge.ts";
import { pickLocale, type LocaleId } from "../lib/i18n.ts";
import { useStableCallback } from "../lib/use-stable-callback.ts";
import type { AnyWorkbenchTabKind, WorkbenchTab, WorkbenchTabState } from "../lib/workbench-tabs.ts";
import type { PersistedDocViewState } from "../lib/workbench-tab-persistence.ts";
import type { SelectionCaptureInput, SelectionDraftController, SelectionScope } from "../lib/conversation-annotations.ts";
import type { CanvasServerView } from "../components/FlowCanvas.tsx";
import { RunFailureBanner } from "../components/RunFailureBanner.tsx";
import { WorkbenchEmptyView } from "../components/WorkbenchEmptyView.tsx";
import type { DataKnowledgeSubtab } from "../components/DataKnowledgeHub.tsx";
import type { ConsoleTab } from "../components/BottomConsole.tsx";
import type { TriggersHubInitialFocus } from "../components/TriggersHubPage.tsx";
import type { EditorExternalTarget, EditorFileOpenRequest } from "../components/WorkbenchEditorModal.tsx";
import type { PageProps } from "../components/Pages.tsx";

const FlowCanvas = lazy(() =>
  import("../components/FlowCanvas.tsx").then((m) => ({ default: m.FlowCanvas })),
);
const DataKnowledgeHub = lazy(() =>
  import("../components/DataKnowledgeHub.tsx").then((m) => ({ default: m.DataKnowledgeHub })),
);
const AppSpecialistsHub = lazy(() =>
  import("../components/AppSpecialistsHub.tsx").then((m) => ({ default: m.AppSpecialistsHub })),
);

const WorkbenchEditorModal = lazy(() =>
  import("../components/WorkbenchEditorModal.tsx").then((m) => ({ default: m.WorkbenchEditorModal })),
);
const Inspector = lazy(() =>
  import("../components/Inspector.tsx").then((m) => ({ default: m.Inspector })),
);
const PrefabFactory = lazy(() =>
  import("../components/PrefabFactory.tsx").then((m) => ({ default: m.PrefabFactory })),
);
const TriggersHubPage = lazy(() =>
  import("../components/TriggersHubPage.tsx").then((m) => ({ default: m.TriggersHubPage })),
);
const MissionRoomPage = lazy(() =>
  import("../features/governance/mission/MissionRoomPage.tsx").then((m) => ({ default: m.MissionRoomPage })),
);
const BrowserDock = lazy(() =>
  import("../components/BrowserDock.tsx").then((m) => ({ default: m.BrowserDock })),
);
const TerminalDock = lazy(() =>
  import("../components/TerminalDock.tsx").then((m) => ({ default: m.TerminalDock })),
);
const EnvironmentMonitorPanel = lazy(() =>
  import("../components/EnvironmentMonitorPanel.tsx").then((m) => ({ default: m.EnvironmentMonitorPanel })),
);
const TopLevelTabDockHost = lazy(() =>
  import("../features/workbench-dock/TopLevelTabDockHost.tsx").then((m) => ({ default: m.TopLevelTabDockHost })),
);
const EditorWorkbenchSurface = lazy(() =>
  import("../features/workbench-dock/EditorWorkbenchSurface.tsx").then((m) => ({ default: m.EditorWorkbenchSurface })),
);
const CustomAppDocumentSurface = lazy(() =>
  import("../features/workbench-dock/MediaAndAppSurfaces.tsx").then((m) => ({ default: m.CustomAppDocumentSurface })),
);
const EmptyWorkspace = lazy(() =>
  import("../features/graphs/ProjectStripAndOnboarding.tsx").then((m) => ({ default: m.EmptyWorkspace })),
);
const GraphManagementHub = lazy(() =>
  import("../features/graphs/GraphManagementHub.tsx").then((m) => ({ default: m.GraphManagementHub })),
);
const SettingsPage = lazy(() =>
  import("../features/graphs/SettingsWorkspacePages.tsx").then((m) => ({ default: m.SettingsPage })),
);

export interface WorkbenchMainContentProps {
  locale: LocaleId;
  booting: boolean;
  server: ServerTruthState;
  scopedServer: ServerTruthState;
  activeTopology: Topology | null;
  canvasPrefabs: Prefab[];
  canvasServer: CanvasServerView;
  canvasMode: "studio" | "run";
  canvasActiveRunStatus: RunView["status"] | null;
  displayedRunView: RunView | null;
  timeTravelView: RunView | null;
  timeTravelSeq: number | null;
  onTimeTravelViewChange: (view: RunView | null, seq?: number | null) => void;
  onTimeTravelSeqChange: (seq: number | null, nodeUid?: string | null) => void;
  onReplayFromStep: (nodeUid: string | null, seq: number) => void;
  dismissedBannerRunId: string | null;
  setDismissedBannerRunId: (id: string | null) => void;
  section: string;
  subpage: string;
  selectedNodeUid: string | null;
  inspNode: NodeInstance | null;
  inspEdge: EdgeDef | null;
  selectedNode: NodeInstance | undefined;
  inspectorVisible: boolean;
  rightDockOpen: boolean;
  rightPanelVisible: boolean;
  rightDrawerResizing: boolean;
  setRightDrawerResizing: (resizing: boolean) => void;
  panelSizes: WorkbenchPanelSizes;
  updatePanelSize: (patch: Partial<WorkbenchPanelSizes>) => void;
  transport: DaemonTransport;
  authToken: string;
  mediaTicket: string | undefined;
  project: ProjectListResult;
  tabState: WorkbenchTabState;
  pageProps: PageProps;
  hasDraftChanges: boolean;
  savingSnapshot: boolean;
  chamberPath: string[];
  setChamberPath: Dispatch<SetStateAction<string[]>>;
  chamberRunView: RunView | null;
  chamberSlotMetaMap: Record<string, SlotMeta>;
  activeChamberGraphId: string | null;
  chamberOutputPinSinkUids: Record<string, string>;
  pendingPlacePrefabId: string | null;
  factoryPrefabId: string | null;
  setFactoryPrefabId: (id: string | null) => void;
  dataKnowledgeSubtab: DataKnowledgeSubtab;
  triggersHubFocus: TriggersHubInitialFocus | null;
  focusedSpecialistAppId: string | null;
  browserInitialUrl: string | undefined;
  editorRequest: EditorFileOpenRequest | null;
  editorExternal: EditorExternalTarget | null;
  annotationDraft: ReturnType<SelectionDraftController["getDraft"]>;
  annotationScope: SelectionScope;
  annotationScopeUnbound: boolean;
  annotationController: SelectionDraftController;
  governanceOverlayOn: boolean;
  onRefresh: () => Promise<void>;
  onRefreshLight: () => Promise<void>;
  onTopologyApplied: (graph: Topology, meta?: { hash?: string; draft?: boolean }) => void;
  onDraftDirty: () => void;
  onGraphChange: (id: string) => void;
  onBranchChange: (id: string) => void;
  onOpenAssistant: (prefill?: string) => void;
  onOpenInspector: (nodeUid?: string | null, tab?: "config" | "io" | "slots") => void;
  onOpenEdgeInspector: (edgeId: string) => void;
  onToggleGovernanceOverlay: () => void;
  onCloseInspector: () => void;
  onOpenInFactory: (prefabId: string) => void;
  onPlacePrefabOnCanvas: (prefab: Prefab) => void;
  onConsumePendingPlacePrefab: () => void;
  onResumeRun: (runId?: string) => void;
  onStopRun: () => void;
  onRetryFromNode: (nodeUid: string) => void;
  onSaveSnapshot: () => void;
  onOpenEditor: (nodeUid?: string) => void;
  onAnnotateNodeImage: (args: { nodeUid: string; imageUrl: string; title: string }) => void;
  onAnswerGate: (gateId: string, answer: { action: string; comment?: string; chosenOption?: string; editedPayload?: string }) => Promise<void>;
  onToggleConsole: (tab?: ConsoleTab) => void;
  onStartChamberTestRun: (opts: {
    chamberPath: string[];
    chamberInputs?: Record<string, string | { content?: string; attachments?: MediaAttachment[] }>;
    target?: { mode: "full" | "run_single_node" | "run_to_node"; nodeUid?: string };
  }) => Promise<{ runId: string; chamberGraphId: string; outputPinSinkUids?: Record<string, string> } | null>;
  onStopChamberTestRun: () => Promise<void>;
  onClearChamberTestArchive: () => Promise<void>;
  onUndoTopology: () => Promise<boolean>;
  onRedoTopology: () => Promise<boolean>;
  onOpenSettingsTab: (tab: "models" | "tools" | "components" | "network" | "environment" | "appearance" | "habits") => void;
  onOpenBrowserDock: () => void;
  onCreateTemplate: () => Promise<void>;
  onOpenGraphTab: (graphId: string) => void;
  onOpenKindTab: (kind: Exclude<AnyWorkbenchTabKind, "canvas" | "versions">, subtabArg?: string) => void;
  onCloseTab: (tabId: string) => void;
  onLocateCanvasTrigger: (graphId: string, nodeUid: string) => void;
  onSetAssistantOpen: (open: boolean) => void;
  onAddAnnotationSelection: (capture: SelectionCaptureInput) => void;
  onCreateWebSourceNode: (url: string) => void;
  onPlaceSpecialistCard: (profile: AppSpecialistProfile) => Promise<void>;
  onConnectLive: (baseUrl: string, token: string) => Promise<boolean>;
  onModelsSynced: (providers: ProviderSummary[], models: ModelCatalogItem[]) => void;
  /** Top-level tab free-docking & internal Editor Document Strip integration (Track D2). */
  topLevelDock?: TopLevelDockState;
  splitActive?: boolean;
  onFocusDockPane?: (tabId: string) => void;
  onRemoveDockPane?: (tabId: string) => void;
  onMergeDockToSingle?: () => void;
  workspaceIdeClient?: WorkspaceIdeClient;
  workspaceEditorConfig?: Partial<WorkspaceEditorConfig>;
  editorDocs?: {
    state: EditorDocStripState;
    docViews?: Record<string, PersistedDocViewState>;
    focus: (docId: string) => void;
    close: (docId: string) => void;
    closeOthers: (keepId: string) => void;
    closeRight?: (pivotId: string) => void;
    closeAll: () => void;
    togglePin?: (docId: string) => void;
    reorder?: (fromId: string, toId: string) => void;
    toggleSplit: (targetDocId?: string) => void;
    clearSplit: () => void;
    setDirty: (docId: string, dirty: boolean) => void;
    updateDocView?: (docId: string, patch: Partial<PersistedDocViewState>) => void;
  };
  onOpenFileTab?: (path: string, opts?: { line?: number; mountAlias?: string; readonly?: boolean }) => void;
  onOpenDiffTab?: (path: string, staged?: boolean) => void;
  onOpenQuickOpen?: () => void;
  onOpenResourcesSidebar?: () => void;
  onOpenSearchSidebar?: () => void;
  onEditorFileSaved?: (path: string) => void;
  onStageDiff?: (path: string) => void | Promise<void>;
  onUnstageDiff?: (path: string) => void | Promise<void>;
  onDiscardDiff?: (path: string) => void | Promise<void>;
  onSendSelectionToAssistant?: (payload: CodeSelectionPayload) => void;
  onInsertFileToCanvas?: (payload: CodeInsertFilePayload) => void;
  onOpenCustomApp?: (app: { id: string; name: string; entryUiPath?: string }) => void;
  onOpenCustomAppResource?: (uri: string) => void;
}

export function WorkbenchMainContent(props: WorkbenchMainContentProps) {
  const { locale, server, activeTopology } = props;
  const activeProjectName = activeProjectOf(props.project)?.name;
  const handleFlowOpenModelSettings = useStableCallback(() => props.onOpenSettingsTab("models"));
  const handleFlowOpenFactoryTab = useStableCallback(() => props.onOpenKindTab("factory"));
  const handleFlowResumeRun = useStableCallback(() => props.onResumeRun());
  const handleFlowOpenMissionRoom = useStableCallback(() => props.onOpenKindTab("missions"));

  const renderFlowCanvas = () => (
    <FlowCanvas
      topology={server.topology!}
      projectName={activeProjectName}
      prefabs={props.canvasPrefabs}
      server={props.canvasServer}
      transport={props.transport}
      layoutStore={layoutStore}
      interactionStore={interaction}
      mode={props.canvasMode}
      mediaRevision={server.mediaRevision}
      onRefresh={props.onRefresh}
      onRefreshLight={props.onRefreshLight}
      onTopologyApplied={props.onTopologyApplied}
      onDraftDirty={props.onDraftDirty}
      chamberPath={props.chamberPath}
      onChamberPathChange={props.setChamberPath}
      onGraphChange={props.onGraphChange}
      onBranchChange={props.onBranchChange}
      onOpenAssistant={props.onOpenAssistant}
      onOpenInspector={props.onOpenInspector}
      onOpenEdgeInspector={props.onOpenEdgeInspector}
      onToggleGovernanceOverlay={props.onToggleGovernanceOverlay}
      onOpenModelSettings={handleFlowOpenModelSettings}
      onOpenInFactory={props.onOpenInFactory}
      onOpenFactoryTab={handleFlowOpenFactoryTab}
      pendingPlacePrefabId={props.pendingPlacePrefabId}
      onConsumePendingPlacePrefab={props.onConsumePendingPlacePrefab}
      inspectorVisible={props.inspectorVisible || props.rightDockOpen}
      activeRunStatus={props.canvasActiveRunStatus}
      onResumeRun={handleFlowResumeRun}
      onStopRun={props.onStopRun}
      hasDraftChanges={props.hasDraftChanges}
      savingSnapshot={props.savingSnapshot}
      onSaveSnapshot={props.onSaveSnapshot}
      onOpenEditor={props.onOpenEditor}
      onAnnotateNodeImage={props.onAnnotateNodeImage}
      onAnswerGate={props.onAnswerGate}
      onToggleConsole={props.onToggleConsole}
      chamberRunView={props.chamberRunView}
      chamberSlotMetaMap={props.chamberSlotMetaMap}
      chamberGraphId={props.activeChamberGraphId}
      chamberOutputPinSinkUids={props.chamberOutputPinSinkUids}
      onStartChamberTestRun={props.onStartChamberTestRun}
      onStopChamberTestRun={props.onStopChamberTestRun}
      onClearChamberTestArchive={props.onClearChamberTestArchive}
      onUndoTopology={props.onUndoTopology}
      onRedoTopology={props.onRedoTopology}
      governanceOverlay={props.governanceOverlayOn}
      governanceFocusedNodeUid={props.selectedNodeUid}
      onOpenMissionRoom={handleFlowOpenMissionRoom}
      timeTravelView={props.timeTravelView}
      onTimeTravelViewChange={props.onTimeTravelViewChange}
      onTimeTravelSeqChange={props.onTimeTravelSeqChange}
      onReplayFromStep={props.onReplayFromStep}
    />
  );

  const unifiedCanvas = server.topology ? (
    <div className={`workspace-body ${props.rightPanelVisible ? "drawer-open" : "drawer-closed"}`}>
      <div className="canvas-column">
        {props.displayedRunView &&
          (props.displayedRunView.status === "failed" ||
            props.displayedRunView.status === "blocked" ||
            props.displayedRunView.status === "interrupted" ||
            props.displayedRunView.status === "paused") &&
          props.dismissedBannerRunId !== `${props.displayedRunView.runId}:${props.displayedRunView.status}` && (
            <RunFailureBanner
              runView={props.displayedRunView}
              topology={activeTopology}
              locale={locale}
              onOpenSettingsModel={() => props.onOpenSettingsTab("models")}
              onOpenSettingsTools={() => props.onOpenSettingsTab("tools")}
              onOpenBrowserDock={props.onOpenBrowserDock}
              onFocusNode={(nodeUid, tab) => props.onOpenInspector(nodeUid, tab ?? "slots")}
              onRetryFromNode={props.chamberPath.length === 0 ? (nodeUid) => props.onRetryFromNode(nodeUid) : undefined}
              onReloadGraph={() => void props.onRefresh()}
              onOpenConsole={() => props.onToggleConsole("vars")}
              onAskAiDiagnose={(prompt) => props.onOpenAssistant(prompt)}
              onResumeRun={(runId) => props.onResumeRun(runId)}
              onStopRun={props.onStopRun}
              onDismiss={() => props.setDismissedBannerRunId(`${props.displayedRunView!.runId}:${props.displayedRunView!.status}`)}
            />
          )}
        <div className="canvas-holder">
          {renderFlowCanvas()}
        </div>
      </div>
      <aside
        className={`right-drawer inspector-slide-drawer ${props.inspectorVisible ? "is-open" : "drawer-hidden"} ${props.rightDrawerResizing ? "is-resizing" : ""}`}
        data-testid="right-drawer"
        aria-hidden={!props.inspectorVisible || undefined}
        style={rightDrawerSizeStyle(props.panelSizes.rightDrawerWidth)}
      >
        <div
          className="pane-splitter-v left-edge"
          data-testid="splitter-right-drawer"
          title={pickLocale(locale, "拖拽调整右侧栏宽度（双击复位）", "Drag to resize right panel (double-click to reset)")}
          onDoubleClick={() => props.updatePanelSize({ rightDrawerWidth: DEFAULT_PANEL_SIZES.rightDrawerWidth })}
          onPointerDown={(event) => {
            const startW = props.panelSizes.rightDrawerWidth;
            startPaneResizeDrag(event, {
              onStart: () => props.setRightDrawerResizing(true),
              onMove: ({ dx }) => {
                const maxW = Math.min(960, Math.max(280, window.innerWidth - 260));
                props.updatePanelSize({ rightDrawerWidth: Math.min(maxW, Math.max(280, startW - dx)) });
              },
              onEnd: () => props.setRightDrawerResizing(false),
            });
          }}
        />
        <div className="drawer-pane">
          {(props.inspNode || props.inspEdge) && activeTopology ? (
            <Suspense fallback={null}>
              <Inspector
                server={props.scopedServer}
                topology={activeTopology}
                rootTopology={server.topology}
                chamberPath={props.chamberPath}
                chamberGraphId={props.activeChamberGraphId}
                prefabs={props.canvasPrefabs}
                selectedNode={props.inspNode ?? undefined}
                transport={props.transport}
                interactionStore={interaction}
                onRefresh={props.onRefresh}
                onRefreshLight={props.onRefreshLight}
                onTopologyApplied={props.onTopologyApplied}
                onDraftDirty={props.onDraftDirty}
                displayedRunView={props.displayedRunView}
                timeTravelSeq={props.timeTravelSeq}
                authToken={props.authToken}
                mediaTicket={props.mediaTicket}
                onClose={props.onCloseInspector}
                onOpenEditor={(uid) => props.onOpenEditor(uid)}
                onOpenInFactory={props.onOpenInFactory}
              />
            </Suspense>
          ) : null}
        </div>
      </aside>
    </div>
  ) : (
    <div className="empty-box">
      {pickLocale(locale, "当前没有图。请到图库新建，或从空工作区选择模板。", "No graph loaded. Create one in Graphs or pick a template from Empty Workspace.")}
    </div>
  );

  const renderCustomAppSurface = (tab: WorkbenchTab): ReactNode => {
    const appId = tab.params?.customAppId ?? tab.id.replace(/^app:/, "");
    const title = tab.params?.customAppTitle || tab.title || appId;
    return (
      <div className="wb-builtin-tab-host" data-testid={`builtin-tab-custom-app-${appId}`}>
        <Suspense fallback={null}>
          <CustomAppDocumentSurface
            appId={appId}
            title={title}
            uiEntry={tab.params?.customAppUiEntry}
            client={props.workspaceIdeClient}
            onOpenResource={props.onOpenCustomAppResource}
            onNotify={(msg, tone) => interaction.notify(msg, tone ?? "info")}
          />
        </Suspense>
      </div>
    );
  };

  const renderTabContent = (tab: WorkbenchTab, insideDock = false): ReactNode => {
    const wrapScroll = (node: ReactNode): ReactNode =>
      insideDock ? <div className="top-level-dock-pane-scroll">{node}</div> : node;

    if (tab.kind === "canvas") return unifiedCanvas;
    if (tab.kind === "versions") {
      const activeSubpage =
        props.subpage === "branches" || props.subpage === "gallery" || props.subpage === "versions"
          ? props.subpage
          : "versions";
      return wrapScroll(
        <Suspense fallback={null}>
          <GraphManagementHub {...props.pageProps} activeSubpage={activeSubpage} />
        </Suspense>,
      );
    }
    if (tab.kind === "factory") {
      return wrapScroll(
        <Suspense fallback={null}>
          <PrefabFactory
            {...props.pageProps}
            initialPrefabId={props.factoryPrefabId}
            onClearInitialPrefabId={() => props.setFactoryPrefabId(null)}
            onPlaceOnCanvas={props.onPlacePrefabOnCanvas}
          />
        </Suspense>,
      );
    }
    if (tab.kind === "missions") {
      return wrapScroll(
        <Suspense fallback={null}>
          <MissionRoomPage
            transport={props.transport}
            server={props.server}
            projectName={activeProjectName}
            onLocateNode={(nodeUid) => {
              if (server.activeGraphId) props.onOpenGraphTab(server.activeGraphId);
              interaction.selectNode(nodeUid);
            }}
            onOpenGraphTab={props.onOpenGraphTab}
            onOpenAssistant={props.onOpenAssistant}
          />
        </Suspense>,
      );
    }
    if (tab.kind === "data-knowledge") {
      const subtab = (tab.params?.subtab as DataKnowledgeSubtab | undefined) ?? props.dataKnowledgeSubtab;
      return wrapScroll(
        <Suspense fallback={null}>
          <DataKnowledgeHub
            transport={props.transport}
            initialSubtab={subtab}
            onClose={() => props.onCloseTab(tab.id)}
            onNotify={(msg, tone) => interaction.notify(msg, tone ?? "info")}
          />
        </Suspense>,
      );
    }
    if (tab.kind === "triggers") {
      return wrapScroll(
        <Suspense fallback={null}>
          <TriggersHubPage
            transport={props.transport}
            graphs={server.workspaceGraphs}
            activeGraphId={server.activeGraphId}
            initialFocus={props.triggersHubFocus}
            onLocateCanvasTrigger={props.onLocateCanvasTrigger}
            onOpenGraphRun={(gid) => props.onOpenGraphTab(gid)}
            onOpenAssistantThread={(gid) => {
              if (gid && gid !== server.activeGraphId) props.onOpenGraphTab(gid);
              props.onSetAssistantOpen(true);
            }}
          />
        </Suspense>,
      );
    }
    if (tab.kind === "editor") {
      if (props.workspaceIdeClient && props.editorDocs) {
        return (
          <Suspense fallback={null}>
            <EditorWorkbenchSurface
              stripState={props.editorDocs.state} onFocusDoc={props.editorDocs.focus} onCloseDoc={props.editorDocs.close}
              onCloseOtherDocs={props.editorDocs.closeOthers} onCloseRightDocs={props.editorDocs.closeRight} onCloseAllDocs={props.editorDocs.closeAll}
              onTogglePinDoc={props.editorDocs.togglePin} onReorderDocs={props.editorDocs.reorder}
              onToggleSplit={props.editorDocs.toggleSplit} onClearSplit={props.editorDocs.clearSplit} onDocDirtyChange={props.editorDocs.setDirty}
              docViews={props.editorDocs.docViews} onUpdateDocView={props.editorDocs.updateDocView}
              onOpenFile={(path, openOpts) => props.onOpenFileTab?.(path, openOpts)} onOpenDiff={(path, staged) => props.onOpenDiffTab?.(path, staged)}
              client={props.workspaceIdeClient} transport={props.transport} topology={activeTopology ?? server.topology}
              prefabs={props.canvasPrefabs} interactionStore={interaction} baseUrl={server.connection.baseUrl}
              authToken={props.authToken} mediaTicket={props.mediaTicket} editorConfig={props.workspaceEditorConfig}
              externalTarget={props.editorExternal} onRefresh={props.onRefresh} onOpenQuickOpen={props.onOpenQuickOpen}
              onOpenResourcesSidebar={props.onOpenResourcesSidebar} onOpenSearchSidebar={props.onOpenSearchSidebar}
              onFileSaved={props.onEditorFileSaved} onStageDiff={props.onStageDiff} onUnstageDiff={props.onUnstageDiff}
              onDiscardDiff={props.onDiscardDiff} onSendSelectionToAssistant={props.onSendSelectionToAssistant}
              onInsertFileToCanvas={props.onInsertFileToCanvas} onNotify={(msg, tone) => interaction.notify(msg, tone ?? "info")}
              annotationDraft={props.annotationDraft} annotationScopeUnbound={props.annotationScopeUnbound}
              onAddSelection={props.onAddAnnotationSelection} onRemoveSelection={(id) => props.annotationController.remove(props.annotationScope, id)}
              onUndoSelection={() => props.annotationController.undo(props.annotationScope)}
              onUpdateSelectionInstruction={(id, instr) => props.annotationController.updateInstruction(props.annotationScope, id, instr)}
              onGoToConversation={() => props.onSetAssistantOpen(true)}
            />
          </Suspense>
        );
      }
      return (
        <div className="wb-builtin-tab-host" data-testid="builtin-tab-editor">
          <Suspense fallback={null}>
            <WorkbenchEditorModal
              open
              inline
              onClose={() => props.onCloseTab(tab.id)}
              topology={server.topology}
              prefabs={props.canvasPrefabs}
              selectedNode={props.selectedNode}
              transport={props.transport}
              baseUrl={server.connection.baseUrl}
              authToken={props.authToken}
              mediaTicket={props.mediaTicket}
              interactionStore={interaction}
              onRefresh={props.onRefresh}
              openRequest={props.editorRequest}
              externalTarget={props.editorExternal}
              annotationDraft={props.annotationDraft}
              annotationScopeUnbound={props.annotationScopeUnbound}
              onAddSelection={props.onAddAnnotationSelection}
              onRemoveSelection={(id) => props.annotationController.remove(props.annotationScope, id)}
              onUndoSelection={() => props.annotationController.undo(props.annotationScope)}
              onUpdateSelectionInstruction={(id, instr) => props.annotationController.updateInstruction(props.annotationScope, id, instr)}
              onGoToConversation={() => {
                interaction.setSection("studio", "canvas");
                props.onSetAssistantOpen(true);
              }}
            />
          </Suspense>
        </div>
      );
    }
    if (tab.kind === "browser") {
      return (
        <div className="wb-builtin-tab-host" data-testid="builtin-tab-browser">
          <Suspense fallback={null}>
            <BrowserDock
              open
              inline
              initialUrl={props.browserInitialUrl}
              transport={props.transport}
              onClose={() => props.onCloseTab(tab.id)}
              onNotify={(msg, tone) => interaction.notify(msg, tone ?? "info")}
              onCreateWebSourceNode={props.onCreateWebSourceNode}
              onOpenSettings={() => props.onOpenKindTab("settings", "components")}
            />
          </Suspense>
        </div>
      );
    }
    if (tab.kind === "terminal") {
      return (
        <div className="wb-builtin-tab-host" data-testid="builtin-tab-terminal">
          <Suspense fallback={null}>
            <TerminalDock
              open
              inline
              transport={props.transport}
              onClose={() => props.onCloseTab(tab.id)}
              onNotify={(msg, tone) => interaction.notify(msg, tone ?? "info")}
            />
          </Suspense>
        </div>
      );
    }
    if (tab.kind === "app-specialists") {
      if (tab.params?.customAppId) return renderCustomAppSurface(tab);
      return (
        <div className="wb-builtin-tab-host" data-testid="builtin-tab-app-specialists">
          <Suspense fallback={null}>
            <AppSpecialistsHub
              transport={props.transport}
              initialAppId={props.focusedSpecialistAppId ?? undefined}
              onNotify={(msg, tone) => interaction.notify(msg, tone ?? "info")}
              onOpenEnvSettings={() => props.onOpenKindTab("settings", "environment")}
              onOpenVaultManual={() => props.onOpenKindTab("data-knowledge", "vault")}
              onPlaceCanvasCard={(profile) => void props.onPlaceSpecialistCard(profile)}
            />
          </Suspense>
        </div>
      );
    }
    if (tab.kind === "desktop") {
      return (
        <div className="wb-builtin-tab-host" data-testid="builtin-tab-desktop">
          <Suspense fallback={null}>
            <EnvironmentMonitorPanel transport={props.transport} interactionStore={interaction} />
          </Suspense>
        </div>
      );
    }
    return wrapScroll(
      <Suspense fallback={null}>
        <SettingsPage
          {...props.pageProps}
          onConnect={props.onConnectLive}
          onModelsSynced={props.onModelsSynced}
          onOpenAssistant={props.onOpenAssistant}
          onOpenCustomApp={props.onOpenCustomApp}
        />
      </Suspense>,
    );
  };

  if (props.booting) {
    return (
      <div className="boot-screen">
        <span className="crystal-loader" />
        <p>{pickLocale(locale, "正在装载工作区…", "Loading workspace…")}</p>
      </div>
    );
  }
  if (!server.connection.connected && props.section !== "settings") {
    if (isDesktopApp()) {
      return (
        <div className="boot-screen">
          <span className="crystal-loader" />
          <p>{pickLocale(locale, "正在启动方解石本地引擎…", "Starting Calcite local daemon…")}</p>
        </div>
      );
    }
    return (
      <div className="page empty-workspace">
        <header className="page-head">
          <div>
            <span className="eyebrow">LOCAL DAEMON / DISCONNECTED</span>
            <h1>{pickLocale(locale, "尚未连接本机方解石 Daemon", "Not connected to local Calcite Daemon")}</h1>
            <p>{pickLocale(locale, "方解石全程直连你的真实本地工作区与持久化模型配置（位于 ~/.calcite/agent），所有草图与配置均直接落盘保存。", "Calcite connects directly to your local workspace and persistent model config (~/.calcite/agent), saving all drafts and settings locally.")}</p>
          </div>
        </header>
        <div className="paper-panel" style={{ maxWidth: 620, display: "grid", gap: 10 }}>
          <p style={{ margin: 0, fontSize: 13 }}>
            {locale === "en-US" ? (
              <>Open the passwordless bootstrap URL printed by <span className="mono">calcite up</span>, or enter your persistent token below (stored in <span className="mono">~/.calcite/agent/daemon.token</span> across restarts).</>
            ) : (
              <>请使用 <span className="mono">calcite up</span> 输出的免密引导链接打开，或点击下方填入持久化 Token（保存在 <span className="mono">~/.calcite/agent/daemon.token</span>，填一次即可跨重启永久记住）。</>
            )}
          </p>
          <div className="row-actions">
            <button className="btn primary" onClick={() => interaction.openModal("connect")}>{pickLocale(locale, "填入 Token 连接 Daemon", "Enter Token to Connect")}</button>
            <button className="btn" onClick={() => interaction.setSection("settings", "connection")}>{pickLocale(locale, "查看连接设置", "Connection Settings")}</button>
          </div>
        </div>
      </div>
    );
  }
  if (props.tabState.tabs.length === 0 && props.tabState.explicitEmpty) {
    return (
      <WorkbenchEmptyView
        projectName={activeProjectOf(props.project)?.name}
        graphs={server.workspaceGraphs.map((g) => ({ graphId: g.graphId, name: g.name }))}
        onNewGraph={(template) => interaction.openModal("new-graph", template ? { template } : undefined)}
        onOpenGraphTab={props.onOpenGraphTab}
        onOpenKindTab={(kind) => props.onOpenKindTab(kind)}
      />
    );
  }
  if (
    !server.activeGraphId &&
    server.workspaceGraphs.length === 0 &&
    ((props.section === "studio" && !["gallery", "prefabs", "missions", "versions", "branches", "knowledge", "triggers"].includes(props.subpage)) ||
      (props.section === "run" && !["launch", "diff", "history"].includes(props.subpage)))
  ) {
    return (
        <EmptyWorkspace
          pageProps={props.pageProps}
          onNew={() => interaction.openModal("new-graph")}
          onTemplate={() => void props.onCreateTemplate()}
        />
    );
  }
  if (
    props.splitActive &&
    props.topLevelDock &&
    props.topLevelDock.active &&
    props.topLevelDock.panes.length >= 2
  ) {
    return (
      <Suspense fallback={unifiedCanvas}>
        <TopLevelTabDockHost
          tabs={props.tabState.tabs}
          dockState={props.topLevelDock}
          renderTabContent={(tab) => renderTabContent(tab, true)}
          onFocusPane={(tabId) => props.onFocusDockPane?.(tabId)}
          onRemovePane={(tabId) => props.onRemoveDockPane?.(tabId)}
          onMergeAll={props.onMergeDockToSingle}
        />
      </Suspense>
    );
  }
  const activeTab = props.tabState.tabs.find((t) => t.id === props.tabState.activeTabId);
  if (activeTab?.kind === "app-specialists" && activeTab.params?.customAppId) {
    return renderCustomAppSurface(activeTab);
  }
  if (activeTab?.kind === "editor" && props.section === "components") {
    return renderTabContent(activeTab, false);
  }
  if (props.section === "studio") {
    switch (props.subpage) {
      case "gallery":
      case "versions":
      case "branches":
        return <GraphManagementHub {...props.pageProps} activeSubpage={props.subpage} />;
      case "prefabs":
        return (
          <PrefabFactory
            {...props.pageProps}
            initialPrefabId={props.factoryPrefabId}
            onClearInitialPrefabId={() => props.setFactoryPrefabId(null)}
            onPlaceOnCanvas={props.onPlacePrefabOnCanvas}
          />
        );
      case "missions":
        return renderTabContent({ id: "missions", kind: "missions", title: "" }, false);
      case "knowledge":
        return renderTabContent({ id: "data-knowledge", kind: "data-knowledge", title: "", params: { subtab: props.dataKnowledgeSubtab } }, false);
      case "triggers":
        return renderTabContent({ id: "triggers", kind: "triggers", title: "" }, false);
      default:
        return unifiedCanvas;
    }
  }
  if (props.section === "run" || props.section === "supervise" || props.section === "artifacts") {
    return unifiedCanvas;
  }
  if (props.section === "components") {
    const rawTab = props.subpage;
    const activeBuiltinTab: BuiltinComponentTab =
      rawTab === "browser" || rawTab === "terminal" || rawTab === "collab-table" || rawTab === "app-specialists" || rawTab === "desktop"
        ? rawTab
        : "editor";
    if (activeBuiltinTab === "collab-table") {
      return renderTabContent({ id: "data-knowledge", kind: "data-knowledge", title: "", params: { subtab: "tables" } }, false);
    }
    return renderTabContent({ id: activeBuiltinTab, kind: activeBuiltinTab, title: "" }, false);
  }
  return renderTabContent({ id: "settings", kind: "settings", title: "" }, false);
}
