/**
 * Route B Stage 1 · Focused IDE Host Embed Shells (`canvas` / `assistant` / `missions`).
 *
 * Keeps `App.tsx` slim by hosting the 3 zero-redundant-chrome embedded VS Code layouts
 * while lazy-loading `AssistantDrawer` and `MissionRoomPage` so entry JS stays `< 1,100 KB`.
 */
import { Suspense, lazy, type ReactNode } from "react";
import type { DaemonTransport } from "../api/transport.ts";
import type { IdeEmbedMode } from "../api/ide-host-bridge.ts";
import type { LocaleId } from "../lib/i18n.ts";
import type { LocateResult, SelectionDraftController, SelectionRef, SelectionScope } from "../lib/conversation-annotations.ts";
import type { ServerTruthState } from "../store/server-truth.ts";
import { interaction } from "../store/index.ts";
import { ErrorBoundary } from "../components/ErrorBoundary.tsx";
import { IdeFusionStrip } from "./IdeFusionStrip.tsx";

const AssistantDrawer = lazy(() =>
  import("../components/AssistantDrawer.tsx").then((m) => ({ default: m.AssistantDrawer })),
);
const MissionRoomPage = lazy(() =>
  import("../features/governance/mission/MissionRoomPage.tsx").then((m) => ({ default: m.MissionRoomPage })),
);

export interface IdeEmbedFrameProps {
  embedMode: Exclude<IdeEmbedMode, "full">;
  locale: LocaleId;
  booting: boolean;
  server: ServerTruthState;
  transport: DaemonTransport;
  projectName?: string;
  activeGraphName?: string | null;
  activeBranchName?: string;
  readinessOk: boolean;
  blockingCount: number;
  assistantPrefill?: string;
  onPrefillConsumed: () => void;
  assistantRequestedThreadId: string | null;
  onRequestedThreadConsumed: () => void;
  onThreadChange: (id: string | null) => void;
  annotationController: SelectionDraftController;
  annotationScope: SelectionScope;
  onRevealSelection: (item: SelectionRef) => LocateResult;
  onOpenModelSettings: () => void;
  onOpenPlugins: () => void;
  onOpenGraphTab: (graphId: string) => void;
  onOpenAssistant: (prefill?: string) => void;
  onRefresh: () => Promise<void>;
  canvasWorkspace: ReactNode;
  bottomConsole: ReactNode;
  globalModals: ReactNode;
}

export function IdeEmbedFrame(props: IdeEmbedFrameProps) {
  const { embedMode, locale, server } = props;

  if (embedMode === "assistant") {
    return (
      <div className="ide-embed-root is-assistant" data-testid="ide-embed-assistant-root">
        <ErrorBoundary scope="pane" resetKey={`ide-assistant:${server.activeGraphId ?? "none"}`}>
          {props.booting ? (
            <div className="boot-screen"><span className="crystal-loader" /></div>
          ) : (
            <Suspense fallback={<div className="boot-screen"><span className="crystal-loader" /></div>}>
              <AssistantDrawer
                open={true}
                server={server}
                topology={server.topology}
                transport={props.transport}
                interactionStore={interaction}
                projectName={props.projectName}
                activeGraphName={props.activeGraphName}
                activeBranchName={props.activeBranchName}
                onRefresh={props.onRefresh}
                prefill={props.assistantPrefill}
                onPrefillConsumed={props.onPrefillConsumed}
                requestedThreadId={props.assistantRequestedThreadId}
                onRequestedThreadConsumed={props.onRequestedThreadConsumed}
                onThreadChange={props.onThreadChange}
                draftController={props.annotationController}
                annotationScope={props.annotationScope}
                onRevealSelection={props.onRevealSelection}
                onOpenSettings={props.onOpenModelSettings}
              />
            </Suspense>
          )}
        </ErrorBoundary>
        {props.globalModals}
      </div>
    );
  }

  if (embedMode === "missions") {
    return (
      <div className="ide-embed-root is-missions" data-testid="ide-embed-missions-root">
        <IdeFusionStrip
          locale={locale}
          activeMode="missions"
          title={props.projectName || props.activeGraphName}
          readinessOk={props.readinessOk}
          blockingCount={props.blockingCount}
          onOpenPlugins={props.onOpenPlugins}
        />
        <div className="ide-embed-body">
          <ErrorBoundary scope="pane" resetKey={`ide-missions:${server.activeGraphId ?? "none"}`}>
            {props.booting ? (
              <div className="boot-screen"><span className="crystal-loader" /></div>
            ) : (
              <Suspense fallback={<div className="boot-screen"><span className="crystal-loader" /></div>}>
                <MissionRoomPage
                  transport={props.transport}
                  server={server}
                  projectName={props.projectName}
                  onLocateNode={(uid) => interaction.selectNode(uid)}
                  onOpenGraphTab={props.onOpenGraphTab}
                  onOpenAssistant={props.onOpenAssistant}
                  onOpenSettings={props.onOpenPlugins}
                />
              </Suspense>
            )}
          </ErrorBoundary>
        </div>
        {props.globalModals}
      </div>
    );
  }

  // embedMode === "canvas": zero redundant left workspace sidebar & outer shell chrome
  return (
    <div className="ide-embed-root is-canvas" data-testid="ide-embed-canvas-root">
      <IdeFusionStrip
        locale={locale}
        activeMode="canvas"
        title={props.activeGraphName || props.projectName}
        readinessOk={props.readinessOk}
        blockingCount={props.blockingCount}
        onSelectCanvas={() => interaction.setSection("studio", "canvas")}
        onOpenPlugins={props.onOpenPlugins}
      />
      <div className="ide-embed-body">
        <div className="app-center-workspace">
          <div className="app-main-content" style={{ flex: 1, minWidth: 0, minHeight: 0, overflow: "hidden", position: "relative" }}>
            {props.canvasWorkspace}
          </div>
          {props.bottomConsole}
        </div>
      </div>
      {props.globalModals}
    </div>
  );
}
