import { Suspense, lazy, useState } from "react";
import type { DaemonTransport } from "../api/transport.ts";
import type { ServerTruthState } from "../store/server-truth.ts";
import type { Topology } from "../types.ts";
import { interaction } from "../store/index.ts";
import { DEFAULT_PANEL_SIZES, rightDrawerSizeStyle, type WorkbenchPanelSizes } from "../lib/canvas-prefs.ts";
import { startPaneResizeDrag } from "../lib/pane-resize-drag.ts";
import { pickLocale, type LocaleId } from "../lib/i18n.ts";
import type { governanceDomainForCanvas } from "../lib/governance-wiring.ts";
import type { LocateResult, SelectionDraftController, SelectionRef, SelectionScope } from "../lib/conversation-annotations.ts";
import { RightDockModeSlider, type RightDockMode } from "../components/RightDockModeSlider.tsx";
import { PillarErrorBoundary } from "../components/PillarErrorBoundary.tsx";
import type { AssistantSubagentView, ExternalCliEntryView } from "../features/assistant/assistant-agents-api.ts";

const AssistantDrawer = lazy(() =>
  import("../components/AssistantDrawer.tsx").then((m) => ({ default: m.AssistantDrawer })),
);
const AssistantControlPanel = lazy(() =>
  import("../features/assistant/AssistantControlPanel.tsx").then((m) => ({ default: m.AssistantControlPanel })),
);
const GovernancePanel = lazy(() =>
  import("../components/GovernancePanel.tsx").then((m) => ({ default: m.GovernancePanel })),
);
const BrowserDock = lazy(() =>
  import("../components/BrowserDock.tsx").then((m) => ({ default: m.BrowserDock })),
);

export interface WorkbenchRightDockProps {
  locale: LocaleId;
  server: ServerTruthState;
  transport: DaemonTransport;
  authToken?: string;
  projectName?: string;
  browserMounted: boolean;
  browserOpen: boolean;
  browserInitialUrl: string | undefined;
  isComponentsRoute: boolean;
  isBrowserInlineActive?: boolean;
  pushLayout?: boolean;
  onCloseBrowser: () => void;
  onCreateWebSourceNode: (url: string) => void;
  onOpenBrowserSettings: () => void;
  governanceOpen: boolean;
  rightDockOpen: boolean;
  rightDockMode: RightDockMode;
  rightDrawerResizing: boolean;
  setRightDrawerResizing: (resizing: boolean) => void;
  panelSizes: WorkbenchPanelSizes;
  updatePanelSize: (patch: Partial<WorkbenchPanelSizes>) => void;
  assistantMounted: boolean;
  assistantPrefill: string | undefined;
  onPrefillConsumed: () => void;
  assistantRequestedThreadId: string | null;
  onRequestedThreadConsumed: () => void;
  assistantThreadId: string | null;
  onThreadChange: (id: string | null) => void;
  annotationController: SelectionDraftController;
  annotationScope: SelectionScope;
  onRevealSelection: (item: SelectionRef) => LocateResult;
  onSwitchDockMode: (mode: RightDockMode) => void;
  onOpenModelSettings: () => void;
  onOpenAssistant: (prefill?: string) => void;
  onCloseRightDock: () => void;
  governancePanelDomain: ReturnType<typeof governanceDomainForCanvas>;
  governanceRefreshSignal: number;
  governancePendingCount?: number;
  onRefresh: () => Promise<void>;
  onTopologyApplied?: (graph: Topology, meta?: { hash?: string; draft?: boolean }) => void;
  onLocateNode?: (nodeUid: string) => void;
  onOpenMissionRoom?: () => void;
  onOpenWorkspaceFile?: (relPath: string, line?: number) => void;
  onOpenWorkspaceDiff?: (relPath: string, staged?: boolean) => void;
}

export function WorkbenchRightDock(props: WorkbenchRightDockProps) {
  const [syncedAssistantAgents, setSyncedAssistantAgents] = useState<AssistantSubagentView[] | null>(null);
  const [syncedExternalClis, setSyncedExternalClis] = useState<ExternalCliEntryView[] | null>(null);
  const contextOpen = props.rightDockMode === "context";
  const assistantChatActive = !props.governanceOpen && !contextOpen;
  const activeGraphName =
    props.server.workspaceGraphs.find((g) => g.graphId === props.server.activeGraphId)?.name ||
    props.server.topology?.name ||
    null;
  const activeBranchName =
    props.server.branches.find((b) => b.id === props.server.activeBranchId)?.name ||
    props.server.activeBranchId ||
    "main";

  return (
    <>
      {props.browserMounted && !(props.isBrowserInlineActive ?? false) && (
        <Suspense fallback={null}>
          <BrowserDock
            open={props.browserOpen}
            initialUrl={props.browserInitialUrl}
            transport={props.transport}
            onClose={props.onCloseBrowser}
            onNotify={(msg, tone) => interaction.notify(msg, tone ?? "info")}
            onCreateWebSourceNode={props.onCreateWebSourceNode}
            onOpenSettings={props.onOpenBrowserSettings}
          />
        </Suspense>
      )}
      <aside
        className={`right-drawer ai-slide-drawer ${props.governanceOpen ? "governance-slide-drawer" : ""} ${props.pushLayout && props.rightDockOpen ? "is-push-dock" : ""} ${props.rightDockOpen ? "is-open" : "drawer-hidden"} ${props.rightDrawerResizing ? "is-resizing" : ""}`}
        data-testid="ai-assistant-drawer"
        data-dock-mode={props.rightDockMode}
        aria-hidden={!props.rightDockOpen || undefined}
        style={rightDrawerSizeStyle(props.panelSizes.rightDrawerWidth)}
      >
        <div
          className="pane-splitter-v left-edge"
          data-testid="splitter-assistant-drawer"
          title={pickLocale(props.locale, "拖拽调整右侧栏宽度（双击复位）", "Drag to resize right panel (double-click to reset)")}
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
          <div
            className={assistantChatActive ? "ui-pane-enter" : undefined}
            style={{
              display: assistantChatActive ? "flex" : "none",
              flex: 1,
              minHeight: 0,
              minWidth: 0,
              flexDirection: "column",
            }}
          >
            {props.assistantMounted && (
              <PillarErrorBoundary pillarId="ai-assistant" pillarLabel={props.locale === "en-US" ? "AI Assistant" : "AI 助手"} resetKey={props.assistantThreadId}>
                <Suspense fallback={null}>
                  <AssistantDrawer
                  open={props.rightDockOpen && assistantChatActive}
                  server={props.server}
                  topology={props.server.topology}
                  transport={props.transport}
                  authToken={props.authToken}
                  interactionStore={interaction}
                  onRefresh={props.onRefresh}
                  onTopologyApplied={props.onTopologyApplied}
                  prefill={props.assistantPrefill}
                  onPrefillConsumed={props.onPrefillConsumed}
                  requestedThreadId={props.assistantRequestedThreadId}
                  onRequestedThreadConsumed={props.onRequestedThreadConsumed}
                  onThreadChange={props.onThreadChange}
                  draftController={props.annotationController}
                  annotationScope={props.annotationScope}
                  onRevealSelection={props.onRevealSelection}
                  dockMode={props.rightDockMode}
                  onSwitchDockMode={props.onSwitchDockMode}
                  onOpenSettings={props.onOpenModelSettings}
                  onClose={props.onCloseRightDock}
                  projectName={props.projectName}
                  activeGraphName={activeGraphName}
                  activeBranchName={activeBranchName}
                  syncedAssistantAgents={syncedAssistantAgents}
                  syncedExternalClis={syncedExternalClis}
                  onOpenWorkspaceFile={props.onOpenWorkspaceFile}
                  onOpenWorkspaceDiff={props.onOpenWorkspaceDiff}
                  onOpenMissionRoom={props.onOpenMissionRoom}
                  />
                </Suspense>
              </PillarErrorBoundary>
            )}
          </div>
          {contextOpen && (
            <div
              className="ui-pane-enter"
              data-testid="assistant-context-drawer"
              style={{ display: "flex", flex: 1, minHeight: 0, minWidth: 0, flexDirection: "column" }}
            >
              <Suspense fallback={null}>
                <AssistantControlPanel
                  locale={props.locale}
                  server={props.server}
                  authToken={props.authToken}
                  activeGraphId={props.server.activeGraphId ?? props.server.topology?.id ?? "__workspace__"}
                  activeGraphName={activeGraphName}
                  activeThreadId={props.assistantThreadId}
                  dockSwitcher={
                    <RightDockModeSlider
                      mode="context"
                      onChange={props.onSwitchDockMode}
                      governancePendingCount={props.governancePendingCount ?? props.server.governancePendingCount}
                    />
                  }
                  onClose={props.onCloseRightDock}
                  onNotify={(msg, tone) => interaction.notify(msg, tone ?? "info")}
                  onOpenFile={props.onOpenWorkspaceFile}
                  onAgentsUpdated={setSyncedAssistantAgents}
                  onExternalClisUpdated={setSyncedExternalClis}
                />
              </Suspense>
            </div>
          )}
          {props.governanceOpen && (
            <div
              className="ui-pane-enter"
              data-testid="governance-drawer"
              style={{ display: "flex", flex: 1, minHeight: 0, minWidth: 0, flexDirection: "column" }}
            >
              <PillarErrorBoundary pillarId="governance" pillarLabel={props.locale === "en-US" ? "Governance" : "监督治理"} resetKey={props.governanceRefreshSignal}>
                <Suspense fallback={null}>
                  <GovernancePanel
                  transport={props.transport}
                  domain={props.governancePanelDomain}
                  refreshSignal={props.governanceRefreshSignal}
                  activeThreadId={props.assistantThreadId}
                  onOpenAssistant={() => props.onOpenAssistant()}
                  dockSwitcher={<RightDockModeSlider mode="governance" onChange={props.onSwitchDockMode} governancePendingCount={props.governancePendingCount ?? props.server.governancePendingCount} />}
                  onClose={props.onCloseRightDock}
                  onLocateNode={props.onLocateNode}
                  onOpenMissionRoom={props.onOpenMissionRoom}
                  projectName={props.projectName}
                  activeGraphName={activeGraphName}
                  activeBranchName={activeBranchName}
                  workspaceGraphs={props.server.workspaceGraphs}
                  branches={props.server.branches}
                  />
                </Suspense>
              </PillarErrorBoundary>
            </div>
          )}
        </div>
      </aside>
    </>
  );
}
