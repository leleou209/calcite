import { Suspense, lazy, useEffect, useState } from "react";
import { countLoadedModels, type DaemonTransport, type ProjectListResult } from "../api/transport.ts";
import type { WorkbenchTabKind } from "../lib/workbench-tabs.ts";
import type { ConsoleTab } from "../components/BottomConsole.tsx";
import type { GraphTemplateId, NodeInstance, RunView, Topology } from "../types.ts";
import type { ServerTruthState } from "../store/server-truth.ts";
import type { BuiltinComponentTab, InteractionStore } from "../store/interaction-store.ts";
import { useInteractionSelector } from "../store/hooks.ts";
import { interaction } from "../store/index.ts";
import { pickLocale, type LocaleId } from "../lib/i18n.ts";
import type { SelectionCaptureInput, SelectionDraftController, SelectionScope } from "../lib/conversation-annotations.ts";
import { ConflictModal, ModalHost } from "../components/Modals.tsx";
import type { ProjectModalTab } from "../components/ProjectModal.tsx";
import type { EditorExternalTarget, EditorFileOpenRequest } from "../components/WorkbenchEditorModal.tsx";
import type { ModelNotConfiguredDetail } from "../components/wave3-ui-logic.ts";
import { resolveNodeDisplayName } from "../lib/ui-labels.ts";
import { humanizeRunFailureText } from "../lib/error-diagnostics-ui.ts";
import type { Prefab } from "../types.ts";
import {
  QUICK_CONNECT_OPEN_EVENT,
  dispatchOpenQuickConnect,
  type QuickConnectOpenDetail,
  type QuickConnectProviderMode,
} from "../features/models/quick-connect-helpers.ts";
import { SCENARIO_STARTERS, type ScenarioStarterId } from "../features/graphs/scenario-templates.ts";

export function humanizeRunFailureError(raw: string): { message: string; isModelOrNetworkError: boolean } {
  return humanizeRunFailureText(raw);
}

export function formatMissingModelNodes(
  missingNodes: ReadonlyArray<{ nodeUid?: string; label?: string; reason?: string }> | undefined,
  topology?: Topology | null,
  prefabs?: Record<string, Prefab> | readonly Prefab[] | null,
): string {
  if (!missingNodes || missingNodes.length === 0) return "";
  const seenKeys = new Set<string>();
  const resolved: Array<{ uid: string; name: string }> = [];
  for (const item of missingNodes) {
    const uid = typeof item.nodeUid === "string" ? item.nodeUid.trim() : "";
    let rawLabel = typeof item.label === "string" ? item.label.trim() : "";
    if (uid && rawLabel) {
      const escapedUid = uid.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      rawLabel = rawLabel.replace(new RegExp(`\\s*[（(]${escapedUid}[)）]\\s*$`), "").trim();
    }
    const dedupKey = uid || rawLabel;
    if (!dedupKey || seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);
    const fromTopo = uid ? resolveNodeDisplayName(uid, topology, prefabs) : "";
    const humanName = (rawLabel && rawLabel !== uid ? rawLabel : "") || (fromTopo && fromTopo !== uid ? fromTopo : "") || rawLabel || uid || "?";
    resolved.push({ uid, name: humanName });
  }
  const counts = new Map<string, number>();
  for (const item of resolved) counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
  return resolved.map((item) => ((counts.get(item.name) ?? 0) > 1 && item.uid && item.uid !== item.name ? `${item.name} (${item.uid})` : item.name)).join(" / ");
}

const WorkbenchEditorModal = lazy(() =>
  import("../components/WorkbenchEditorModal.tsx").then((m) => ({ default: m.WorkbenchEditorModal })),
);
const SnapshotModal = lazy(() =>
  import("../components/SnapshotModal.tsx").then((m) => ({ default: m.SnapshotModal })),
);
const TerminalDock = lazy(() =>
  import("../components/TerminalDock.tsx").then((m) => ({ default: m.TerminalDock })),
);
const CollabTableModal = lazy(() =>
  import("../components/CollabTableModal.tsx").then((m) => ({ default: m.CollabTableModal })),
);
const ProjectModal = lazy(() =>
  import("../components/ProjectModal.tsx").then((m) => ({ default: m.ProjectModal })),
);
const QuickStartGuide = lazy(() =>
  import("../components/QuickStartGuide.tsx").then((m) => ({ default: m.QuickStartGuide })),
);
const QuickConnectSetupDrawer = lazy(() =>
  import("../features/models/QuickConnectSetupDrawer.tsx").then((m) => ({ default: m.QuickConnectSetupDrawer })),
);

function ToastHost({ interactionStore }: { interactionStore: InteractionStore }) {
  const toast = useInteractionSelector(interactionStore, (s) => s.toast);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => interactionStore.clearToast(), 2800);
    return () => clearTimeout(timer);
  }, [interactionStore, toast]);
  if (!toast) return null;
  return (
    <div className={`toast ${toast.tone ?? "info"}`} role="status">
      {toast.text}
    </div>
  );
}

export interface GlobalModalsHostProps {
  locale: LocaleId;
  transport: DaemonTransport;
  server: ServerTruthState;
  activeTopology: Topology | null;
  selectedNode: NodeInstance | undefined;
  project: ProjectListResult;
  authToken: string;
  mediaTicket: string | undefined;
  hasDraftChanges: boolean;
  savingSnapshot: boolean;
  snapshotModalOpen: boolean;
  setSnapshotModalOpen: (open: boolean) => void;
  saveSnapshot: (message?: string) => Promise<void>;
  onRefresh: () => Promise<void>;
  onGraphChange: (id: string) => void;
  onConnect: (baseUrl: string, token: string) => Promise<boolean>;
  onRunStarted: (run: RunView) => void;
  guideOpen: boolean;
  setGuideOpen: (open: boolean) => void;
  activeTabKind: WorkbenchTabKind | null;
  openProjectModal: (tab?: ProjectModalTab) => void;
  createTemplate: (opts?: { template?: GraphTemplateId; name?: string }) => Promise<void>;
  onOpenCanvas: () => void;
  onOpenVersions: () => void;
  onOpenFactory: () => void;
  onOpenMissions: () => void;
  onOpenTriggers: () => void;
  onOpenConsole: (tab?: ConsoleTab) => void;
  onOpenSettings: () => void;
  projectModalOpen: boolean;
  projectModalTab: ProjectModalTab;
  setProjectModalOpen: (open: boolean) => void;
  reloadProjectWorkspace: () => Promise<void>;
  refreshProjectListOnly: () => Promise<void>;
  modelNotice: ModelNotConfiguredDetail | null;
  setModelNotice: (n: ModelNotConfiguredDetail | null) => void;
  isCanvasRoute: boolean;
  isComponentsRoute: boolean;
  editorMounted: boolean;
  editorOpen: boolean;
  setEditorOpen: (open: boolean) => void;
  editorRequest: EditorFileOpenRequest | null;
  editorExternal: EditorExternalTarget | null;
  annotationDraft: ReturnType<SelectionDraftController["getDraft"]>;
  annotationScope: SelectionScope;
  annotationScopeUnbound: boolean;
  annotationController: SelectionDraftController;
  onAddAnnotationSelection: (capture: SelectionCaptureInput) => void;
  onOpenAssistantFromEditor: () => void;
  terminalMounted: boolean;
  terminalOpen: boolean;
  setTerminalOpen: (open: boolean) => void;
  openBuiltinComponentPage: (tab: BuiltinComponentTab) => void;
  collabTableOpen: boolean;
  setCollabTableOpen: (open: boolean) => void;
}

export function GlobalModalsHost(props: GlobalModalsHostProps) {
  const { locale, server } = props;
  const [quickConnectOpen, setQuickConnectOpen] = useState(false);
  const [quickConnectMode, setQuickConnectMode] = useState<QuickConnectProviderMode>("deepseek");

  useEffect(() => {
    const onOpenQuickConnect = (event: Event): void => {
      const detail = (event as CustomEvent<QuickConnectOpenDetail>).detail;
      setQuickConnectMode(detail?.mode ?? "deepseek");
      setQuickConnectOpen(true);
    };
    window.addEventListener(QUICK_CONNECT_OPEN_EVENT, onOpenQuickConnect);
    return () => window.removeEventListener(QUICK_CONNECT_OPEN_EVENT, onOpenQuickConnect);
  }, []);

  const handleLaunchScenarioFromQuickConnect = async (scenarioId: ScenarioStarterId): Promise<void> => {
    if (!server.topology) {
      const spec = SCENARIO_STARTERS.find((item) => item.id === scenarioId);
      const name = spec ? pickLocale(locale, spec.titleZh, spec.titleEn) : undefined;
      await props.createTemplate({ template: "blank", ...(name ? { name } : {}) });
    }
    props.onOpenCanvas();
    window.setTimeout(() => {
      window.dispatchEvent(new CustomEvent("calcite:insert-scenario", { detail: { scenarioId } }));
    }, 120);
  };

  return (
    <>
      {props.snapshotModalOpen && (
        <Suspense fallback={null}>
          <SnapshotModal
            open={props.snapshotModalOpen}
            topology={server.topology}
            graphName={server.workspaceGraphs.find((g) => g.graphId === server.activeGraphId)?.name ?? server.topology?.name}
            hasDraftChanges={props.hasDraftChanges}
            busy={props.savingSnapshot}
            onCancel={() => props.setSnapshotModalOpen(false)}
            onConfirm={async (message) => {
              await props.saveSnapshot(message);
              props.setSnapshotModalOpen(false);
            }}
          />
        </Suspense>
      )}
      <ModalHost
        transport={props.transport}
        server={server}
        interactionStore={interaction}
        project={props.project}
        onRefresh={props.onRefresh}
        onGraphChange={props.onGraphChange}
        onConnect={props.onConnect}
        onRunStarted={props.onRunStarted}
      />
      <ConflictModal
        transport={props.transport}
        server={server}
        interactionStore={interaction}
        onRefresh={props.onRefresh}
        onGraphChange={props.onGraphChange}
        onConnect={props.onConnect}
        onRunStarted={props.onRunStarted}
      />
      {props.guideOpen && (() => {
        const prefabList = Object.values(server.prefabs);
        const activeGraphSummary = server.workspaceGraphs.find((g) => g.graphId === server.activeGraphId);
        const activeTopo = props.activeTopology ?? server.topology;
        const activeGraph = activeTopo
          ? {
              graphId: activeTopo.id,
              name: activeGraphSummary?.name ?? activeTopo.name ?? activeTopo.id,
              version: activeTopo.version,
              nodeCount: Object.values(activeTopo.nodes).filter((n) => n.lifecycle === "active").length,
            }
          : activeGraphSummary
            ? {
                graphId: activeGraphSummary.graphId,
                name: activeGraphSummary.name,
                version: activeGraphSummary.version,
                nodeCount: 0,
              }
            : null;
        return (
          <Suspense fallback={null}>
            <QuickStartGuide
              mode={props.transport.mode}
              project={props.project}
              loadedModelCount={countLoadedModels(server.models)}
              configuredProviderCount={server.providers.filter((provider) => provider.configured).length}
              graphCount={server.workspaceGraphs.length}
              activeGraph={activeGraph}
              versionCount={server.versions.length}
              branchCount={Math.max(1, server.branches.length)}
              customPrefabCount={prefabList.filter((p) => !p.builtin).length}
              builtinPrefabCount={prefabList.filter((p) => Boolean(p.builtin)).length}
              runCount={server.runSummaries.length}
              pendingGateCount={server.pendingGates.length}
              activeTabKind={props.activeTabKind}
              onClose={() => props.setGuideOpen(false)}
              onOpenProject={(tab) => {
                props.setGuideOpen(false);
                props.openProjectModal(tab ?? "workspace");
              }}
              onCreateTemplate={() => {
                props.setGuideOpen(false);
                void props.createTemplate();
              }}
              onCreateBlank={() => {
                props.setGuideOpen(false);
                interaction.openModal("new-graph");
              }}
              onOpenCanvas={() => {
                props.setGuideOpen(false);
                props.onOpenCanvas();
              }}
              onOpenVersions={() => {
                props.setGuideOpen(false);
                props.onOpenVersions();
              }}
              onOpenFactory={() => {
                props.setGuideOpen(false);
                props.onOpenFactory();
              }}
              onOpenMissions={() => {
                props.setGuideOpen(false);
                props.onOpenMissions();
              }}
              onOpenTriggers={() => {
                props.setGuideOpen(false);
                props.onOpenTriggers();
              }}
              onOpenConsole={(tab) => {
                props.setGuideOpen(false);
                props.onOpenConsole(tab);
              }}
              onOpenSettings={() => {
                props.setGuideOpen(false);
                props.onOpenSettings();
              }}
              onOpenBuiltinTab={(tab) => {
                props.setGuideOpen(false);
                props.openBuiltinComponentPage(tab);
              }}
            />
          </Suspense>
        );
      })()}
      {props.projectModalOpen && (
        <Suspense fallback={null}>
          <ProjectModal
            transport={props.transport}
            project={props.project}
            graphCount={server.workspaceGraphs.length}
            customPrefabCount={Object.values(server.prefabs).filter((p) => !p.builtin).length}
            initialTab={props.projectModalTab}
            onClose={() => props.setProjectModalOpen(false)}
            onProjectChanged={props.reloadProjectWorkspace}
            onProjectListRefresh={props.refreshProjectListOnly}
            onNotify={(text, tone) => interaction.notify(text, tone ?? "info")}
          />
        </Suspense>
      )}
      {props.modelNotice && props.isCanvasRoute && (() => {
        const missingNodeNames = formatMissingModelNodes(props.modelNotice.missingNodes, props.activeTopology ?? server.topology, server.prefabs);
        const calloutBody = missingNodeNames
          ? pickLocale(locale, `以下节点尚未配置模型：${missingNodeNames}。请前往配置提供商，或选中节点按 Ctrl+B 旁路跳过。`, `Models not configured for: ${missingNodeNames}. Configure a provider in Settings or press Ctrl+B to bypass selected nodes.`)
          : pickLocale(locale, "当前流程包含未配置模型的 AI 节点，请前往配置提供商或按 Ctrl+B 旁路跳过。", "This graph contains AI nodes without a configured model. Configure a provider in Settings or bypass them with Ctrl+B.");
        return (
          <div className="model-config-callout" data-testid="model-config-callout" role="alert">
            <div className="model-config-copy">
              <b>{pickLocale(locale, "模型未配置 · 422 MODEL_NOT_CONFIGURED", "Model Not Configured · 422 MODEL_NOT_CONFIGURED")}</b>
              <p data-testid="model-config-missing-nodes">{calloutBody}</p>
            </div>
            <div className="row-actions">
              <button
                type="button"
                className="btn small primary"
                data-testid="model-callout-quick-connect-btn"
                onClick={() => {
                  props.setModelNotice(null);
                  dispatchOpenQuickConnect({ mode: "deepseek" });
                }}
              >
                {pickLocale(locale, "15秒快配 DeepSeek", "15s Quick Connect DeepSeek")}
              </button>
              <button className="btn small" onClick={() => { props.setModelNotice(null); interaction.setSection("settings", "connection"); }}>
                {pickLocale(locale, "前往配置 Provider →", "Configure Provider →")}
              </button>
              <button className="btn small ghost" onClick={() => props.setModelNotice(null)}>
                {pickLocale(locale, "关闭", "Close")}
              </button>
            </div>
          </div>
        );
      })()}
      {props.editorMounted && (
        <Suspense fallback={null}>
          <WorkbenchEditorModal
            open={props.editorOpen && !props.isComponentsRoute}
            onClose={() => props.setEditorOpen(false)}
            topology={server.topology}
            prefabs={Object.values(server.prefabs)}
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
            onGoToConversation={props.onOpenAssistantFromEditor}
          />
        </Suspense>
      )}
      {props.terminalMounted && (
        <Suspense fallback={null}>
          <TerminalDock
            open={props.terminalOpen && !props.isComponentsRoute}
            transport={props.transport}
            onClose={() => props.setTerminalOpen(false)}
            onOpenInPage={() => props.openBuiltinComponentPage("terminal")}
            onNotify={(msg, tone) => interaction.notify(msg, tone ?? "info")}
          />
        </Suspense>
      )}
      {props.collabTableOpen && !props.isComponentsRoute && (
        <Suspense fallback={null}>
          <CollabTableModal
            open
            transport={props.transport}
            onClose={() => props.setCollabTableOpen(false)}
            onNotify={(msg, tone) => interaction.notify(msg, tone ?? "info")}
          />
        </Suspense>
      )}
      {quickConnectOpen && (
        <Suspense fallback={null}>
          <QuickConnectSetupDrawer
            open={quickConnectOpen}
            initialMode={quickConnectMode}
            locale={locale}
            transport={props.transport}
            providers={server.providers}
            models={server.models}
            onClose={() => setQuickConnectOpen(false)}
            onRefreshModels={props.onRefresh}
            onOpenFullSettings={props.onOpenSettings}
            onLaunchScenario={handleLaunchScenarioFromQuickConnect}
            onNotify={(msg, tone) => interaction.notify(msg, tone ?? "info")}
          />
        </Suspense>
      )}
      <ToastHost interactionStore={interaction} />
    </>
  );
}
