/**
 * 工作台编辑器主内容区（按媒介类型分发至 Excalidraw / Image / Office / AV / CodeMirror，U10）。
 */
import { Suspense, lazy, type MutableRefObject } from "react";
import type { DaemonTransport } from "../../api/transport.ts";
import { buildMountRawUrl } from "../../api/daemon-client.ts";
import type { InteractionStore } from "../../store/interaction-store.ts";
import type { Topology } from "../../types.ts";
import { appendAnnotationAttachment } from "../../lib/collection-logic.ts";
import { appendCacheBuster } from "../../lib/media-url.ts";
import type { ExcalidrawSavePayload } from "../../components/ExcalidrawStudioPane.tsx";
import { OfficeStudioPane } from "../../components/OfficeStudioPane.tsx";
import type { useConfirmDialog } from "../../components/ConfirmAction.tsx";
import type { SelectionCaptureInput, SelectionDraftState } from "../../lib/conversation-annotations.ts";
import { AudioVideoPane } from "./AudioVideoPane.tsx";
import { ImageStudioPane } from "./ImageStudioPane.tsx";
import {
  EditorDisabledNotice,
  EditorNewFilePanel,
  EditorScriptDryRunBar,
  type DryRunResult,
} from "./EditorNewFileAndDryRun.tsx";
import type { EditorTab } from "./editor-modal-types.ts";

const ExcalidrawStudioPane = lazy(() =>
  import("../../components/ExcalidrawStudioPane.tsx").then((m) => ({ default: m.ExcalidrawStudioPane })),
);

export interface EditorBodyPanesProps {
  L: (zh: string, en: string) => string;
  newFileOpen: boolean;
  setNewFileOpen: (v: boolean) => void;
  activeTab: EditorTab | null;
  tabs: EditorTab[];
  setTabs: (updater: (prev: EditorTab[]) => EditorTab[]) => void;
  setActiveTabId: (id: string) => void;
  newName: string;
  setNewName: (v: string | ((prev: string) => string)) => void;
  newTypeId: string;
  setNewTypeId: (id: string) => void;
  writableMounts: Array<{ alias: string; name?: string }>;
  newMountAlias: string;
  setNewMountAlias: (alias: string) => void;
  newSubdir: string;
  setNewSubdir: (v: string) => void;
  creating: boolean;
  handleCreateFile: () => Promise<void>;
  editorPrefs: {
    enabled: boolean;
    modules: {
      excalidrawTab: boolean;
      imageStudio: boolean;
      officePreview: boolean;
      mediaPlayer: boolean;
      codeMarkdown: boolean;
    };
  };
  excalidrawEnabled: boolean;
  baseUrl: string;
  authToken?: string;
  effectiveTicket?: string;
  topology: Topology | null;
  transport: DaemonTransport;
  interactionStore: InteractionStore;
  onRefresh: () => Promise<void>;
  annotationDraft?: SelectionDraftState;
  onAddSelection?: (capture: SelectionCaptureInput) => void;
  onAskConfirm: ReturnType<typeof useConfirmDialog>["ask"];
  hostRef: MutableRefObject<HTMLDivElement | null>;
  dryRunOpen: boolean;
  setDryRunOpen: (updater: (v: boolean) => boolean) => void;
  dryRunInput: string;
  setDryRunInput: (v: string) => void;
  dryRunPortsJson: string;
  setDryRunPortsJson: (v: string) => void;
  dryRunBusy: boolean;
  setDryRunBusy: (v: boolean) => void;
  dryRunResult: DryRunResult | null;
  setDryRunResult: (res: DryRunResult | null) => void;
  pendingOpenRequest?: boolean;
}

export function EditorBodyPanes(p: EditorBodyPanesProps) {
  const {
    L,
    newFileOpen,
    setNewFileOpen,
    activeTab,
    tabs,
    setTabs,
    setActiveTabId,
    editorPrefs,
    excalidrawEnabled,
    baseUrl,
    authToken,
    effectiveTicket,
    topology,
    transport,
    interactionStore,
    onRefresh,
    annotationDraft,
    onAddSelection,
    onAskConfirm,
    hostRef,
  } = p;

  if (p.pendingOpenRequest && !activeTab && !newFileOpen) {
    return (
      <div className="editor-loading" data-testid="editor-loading-pending">
        {L("正在载入文件…", "Loading file…")}
      </div>
    );
  }

  if (newFileOpen || !activeTab) {
    return (
      <EditorNewFilePanel
        L={L}
        newName={p.newName}
        setNewName={p.setNewName}
        newTypeId={p.newTypeId}
        setNewTypeId={p.setNewTypeId}
        writableMounts={p.writableMounts}
        newMountAlias={p.newMountAlias}
        setNewMountAlias={p.setNewMountAlias}
        newSubdir={p.newSubdir}
        setNewSubdir={p.setNewSubdir}
        hasTabs={tabs.length > 0}
        creating={p.creating}
        onBack={() => setNewFileOpen(false)}
        onCreate={p.handleCreateFile}
      />
    );
  }

  if (!editorPrefs.enabled) {
    return (
      <EditorDisabledNotice
        testId="editor-disabled-notice"
        title={L("编辑器已在设置中停用", "Editor is Disabled")}
        hint={L("请前往「设置 → 工作台工具 → 编辑器」重新开启。", "Re-enable it under Settings -> Workbench Tools -> Editor.")}
      />
    );
  }

  if (activeTab.kind === "excalidraw") {
    if (!editorPrefs.modules.excalidrawTab || !excalidrawEnabled) {
      return (
        <EditorDisabledNotice
          testId="editor-module-disabled-excalidraw"
          title={L("EL 画布功能块当前已关闭", "EL Canvas Module is Disabled")}
          hint={L("请在「设置 → 工作台工具」中重新启用 EL 画布或编辑器内 EL 画布标签页。", "Re-enable EL Canvas under Settings -> Workbench Tools.")}
        />
      );
    }
    if (activeTab.loading) {
      return <div className="editor-loading">{L("正在载入 Excalidraw 画板…", "Loading Excalidraw board…")}</div>;
    }
    return (
      <Suspense fallback={<div className="editor-loading">{L("正在启动 Excalidraw 白板引擎…", "Starting Excalidraw engine…")}</div>}>
        <ExcalidrawStudioPane
          key={`${activeTab.id}:${activeTab.docRevision}`}
          tabId={activeTab.id}
          title={activeTab.title}
          baseUrl={baseUrl}
          authToken={authToken}
          alias={activeTab.alias}
          relativePath={activeTab.relativePath}
          readonly={activeTab.readonly}
          rawText={activeTab.content}
          seedImageUrl={activeTab.seedImageUrl}
          seedImageName={activeTab.seedImageName}
          nodeUid={activeTab.nodeUid}
          uri={activeTab.uri}
          onAddSelection={onAddSelection}
          onSyncNode={async (payload: ExcalidrawSavePayload) => {
            if (!topology || !activeTab.nodeUid) return;
            const node = topology.nodes[activeTab.nodeUid];
            if (!node) return;
            const prevSource = node.overrides.source ?? { active: true, mode: "media" as const };
            const prevAttachments = prevSource.attachments ?? [];
            const annotation = payload.pngUri
              ? {
                  id: `board_${activeTab.nodeUid}`,
                  kind: "image" as const,
                  uri: payload.pngUri,
                  mimeType: "image/png",
                  name: `${activeTab.title.replace(/^(?:画板|Board) · /, "")}.png`,
                }
              : null;
            const attachments = appendAnnotationAttachment(prevAttachments, annotation);
            await transport.rpc("graph.apply", {
              graphId: topology.id,
              baseVersion: topology.version,
              idempotencyKey: `editor-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              commitMode: "draft",
              message: `同步 Excalidraw 画板 ${activeTab.nodeUid}`,
              ops: [
                {
                  op: "patch_node_overrides",
                  uid: activeTab.nodeUid,
                  patch: {
                    references: [payload.boardUri],
                    source: {
                      ...prevSource,
                      active: true,
                      mode: "media",
                      defaultContent: payload.semantics,
                      attachments,
                    },
                  },
                },
              ],
            });
            await onRefresh();
          }}
          onSavedFile={(payload) => {
            setTabs((prev) =>
              prev.map((t) =>
                t.id === activeTab.id
                  ? { ...t, alias: payload.alias, relativePath: payload.relativePath, uri: payload.boardUri, readonly: false }
                  : t,
              ),
            );
          }}
          onNotify={(msg, tone) => interactionStore.notify(msg, tone)}
        />
      </Suspense>
    );
  }

  if (activeTab.kind === "image") {
    if (!editorPrefs.modules.imageStudio) {
      return (
        <EditorDisabledNotice
          testId="editor-module-disabled-image"
          title={L("图片工作室功能块当前已关闭", "Image Studio Module is Disabled")}
          hint={L("请在「设置 → 工作台工具 → 编辑器」中重新勾选图片工作室。", "Re-enable Image Studio under Settings -> Workbench Tools -> Editor.")}
        />
      );
    }
    return (
      <ImageStudioPane
        tab={activeTab}
        baseUrl={baseUrl}
        authToken={authToken}
        existingSelections={(annotationDraft?.items ?? []).filter(
          (it) =>
            (it.origin.kind === "asset" && activeTab.uri && it.origin.uri === activeTab.uri) ||
            (it.origin.kind === "buffer" && it.origin.tabId === activeTab.id),
        )}
        onAddSelection={onAddSelection}
        onAskConfirm={onAskConfirm}
        onAnnotateInExcalidraw={() => {
          if (!activeTab.mediaUrl) return;
          const cleanBase = activeTab.title.replace(/\.[^.]+$/, "");
          const annotSuffix = L("标注", "annotated");
          const annotId = `annot:${cleanBase}:${Date.now()}`;
          const annotTab: EditorTab = {
            id: annotId,
            kind: "excalidraw",
            title: `${cleanBase}-${annotSuffix}.excalidraw`,
            alias: "workspace",
            relativePath: `boards/${cleanBase}-${annotSuffix}.excalidraw`,
            readonly: false,
            language: "json",
            content: "",
            savedContent: "",
            docRevision: Date.now(),
            loading: false,
            seedImageUrl: activeTab.mediaUrl,
            seedImageName: activeTab.title,
          };
          setTabs((prev) => [...prev, annotTab]);
          setActiveTabId(annotId);
        }}
        onSaved={(uri, alias, rel) => {
          const newUrl = appendCacheBuster(buildMountRawUrl(baseUrl, alias, rel, effectiveTicket), Date.now());
          const newId = `file:${alias}/${rel}`;
          const nextTab: EditorTab = {
            ...activeTab,
            id: newId,
            alias,
            relativePath: rel,
            title: rel.split("/").pop() ?? activeTab.title,
            readonly: false,
            uri,
            mediaUrl: newUrl,
          };
          setTabs((prev) => [...prev.filter((t) => t.id !== newId), nextTab]);
          setActiveTabId(newId);
        }}
        onNotify={(msg, tone) => interactionStore.notify(msg, tone)}
      />
    );
  }

  if (activeTab.kind === "office") {
    if (!editorPrefs.modules.officePreview) {
      return (
        <EditorDisabledNotice
          testId="editor-module-disabled-office"
          title={L("Office 文档预览功能块当前已关闭", "Office Preview Module is Disabled")}
          hint={L("请在「设置 → 工作台工具 → 编辑器」中重新勾选 Office 文档预览。", "Re-enable Office Preview under Settings -> Workbench Tools -> Editor.")}
        />
      );
    }
    return (
      <OfficeStudioPane
        title={activeTab.title}
        alias={activeTab.alias}
        relativePath={activeTab.relativePath}
        uri={activeTab.uri}
        readonly={activeTab.readonly}
        rawUrl={activeTab.mediaUrl}
        baseUrl={baseUrl}
        transport={transport}
        onAddSelection={onAddSelection}
        onOpenExtractedMarkdown={(mdTitle, mdAlias, mdRel, mdContent) => {
          const mdId = `file:${mdAlias}/${mdRel}`;
          const nextTab: EditorTab = {
            id: mdId,
            kind: "code",
            title: mdTitle,
            alias: mdAlias,
            relativePath: mdRel,
            readonly: false,
            uri: `mount://${mdAlias}/${mdRel}`,
            language: "markdown",
            content: mdContent,
            savedContent: mdContent,
            docRevision: Date.now(),
            loading: false,
          };
          setTabs((prev) => [...prev.filter((t) => t.id !== mdId), nextTab]);
          setActiveTabId(mdId);
        }}
        onNotify={(msg, tone) => interactionStore.notify(msg, tone)}
      />
    );
  }

  if (activeTab.kind === "video" || activeTab.kind === "audio") {
    if (!editorPrefs.modules.mediaPlayer) {
      return (
        <EditorDisabledNotice
          testId="editor-module-disabled-media"
          title={L("音视频预览器功能块当前已关闭", "Media Player Module is Disabled")}
          hint={L("请在「设置 → 工作台工具 → 编辑器」中重新勾选音视频预览器。", "Re-enable Media Player under Settings -> Workbench Tools -> Editor.")}
        />
      );
    }
    return <AudioVideoPane tab={activeTab} />;
  }

  if (activeTab.loading) {
    return <div className="editor-loading">{L("正在读取文件内容…", "Loading file content…")}</div>;
  }

  if (!editorPrefs.modules.codeMarkdown) {
    return (
      <EditorDisabledNotice
        testId="editor-module-disabled-code"
        title={L("代码与 Markdown 编辑器功能块当前已关闭", "Code & Markdown Module is Disabled")}
        hint={L("请在「设置 → 工作台工具 → 编辑器」中重新勾选代码与 Markdown 编辑器。", "Re-enable Code & Markdown under Settings -> Workbench Tools -> Editor.")}
      />
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      <div ref={hostRef} className="editor-cm-host" data-testid="codemirror-host" style={{ flex: 1, minHeight: 0 }} />
      {(activeTab.language === "javascript" || activeTab.language === "python") && (
        <EditorScriptDryRunBar
          L={L}
          activeTab={activeTab}
          transport={transport}
          dryRunOpen={p.dryRunOpen}
          setDryRunOpen={p.setDryRunOpen}
          dryRunInput={p.dryRunInput}
          setDryRunInput={p.setDryRunInput}
          dryRunPortsJson={p.dryRunPortsJson}
          setDryRunPortsJson={p.setDryRunPortsJson}
          dryRunBusy={p.dryRunBusy}
          setDryRunBusy={p.setDryRunBusy}
          dryRunResult={p.dryRunResult}
          setDryRunResult={p.setDryRunResult}
        />
      )}
    </div>
  );
}
