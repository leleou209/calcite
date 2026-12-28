/**
 * Wave 10 · W10-2 统一多标签文件与媒体工作台编辑器（大浮窗 / 可全屏）。
 *
 * - 支持直接从左侧「资源引入器」点开任意文件（文本 / 代码 / Markdown / JSON / 图片 / 视频 / 音频）；
 * - 支持「新建文件」（指定文件名、类型模板、保存目录与子路径），原子落盘到 `@workspace` 或任意 RW 挂载；
 * - 文本与代码：CodeMirror 6（暖纸明镜主题、行号、折叠、语法高亮、`{{nodeUid.portId}}` 自动补全、`Ctrl+S` 存盘）；
 * - 图片工作室：缩放、左右 90° 旋转、水平翻转、鼠标拖拽裁剪（支持自由 / 16:9 / 1:1 / 4:3）并保存或另存到 `@workspace`；
 * - 音视频预览：原生播放器 + 倍速控制 + 分辨率/时长信息（为后续剪辑留好扩展位）；
 * - 同时兼容打开单个节点的脚本 / 核心指令进行大窗编辑。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { EditorView } from "@codemirror/view";
import type { DaemonTransport } from "../api/transport.ts";
import { buildMountRawUrl, writeMountFile } from "../api/daemon-client.ts";
import type { InteractionStore } from "../store/interaction-store.ts";
import type { MountEntry, NodeInstance, Prefab, Topology } from "../types.ts";
import { isExcalidrawFileName, isObsidianExcalidrawFileName } from "../lib/excalidraw-codec.ts";
import { isDesktopApp, notifyMountsChanged } from "../lib/desktop-bridge.ts";
import { appendCacheBuster, resolveMediaUrl } from "../lib/media-url.ts";
import { pickLocale, readLocale, useLocale } from "../lib/i18n.ts";
import { useBuiltinComponentsPrefs } from "../lib/use-builtin-components-prefs.ts";
import { useConfirmDialog } from "./ConfirmAction.tsx";
import { SelectionCardsBar } from "./annotations/SelectionCardsBar.tsx";
import type { SelectionCaptureInput, SelectionDraftState, SelectionRef } from "../lib/conversation-annotations.ts";
import {
  createEditorFileOnDisk,
  saveEditorTabCopy,
  saveNodeTabToGraph,
} from "../features/editors/editor-save-actions.ts";
import {
  detectLanguageFromName,
  type EditorExternalTarget,
  type EditorFileOpenRequest,
  type EditorLanguage,
  type EditorTab,
  type EditorTabKind,
} from "../features/editors/editor-modal-types.ts";
import { EditorBodyPanes } from "../features/editors/EditorBodyPanes.tsx";
import { EditorModalFooter, EditorModalHeader } from "../features/editors/EditorModalHeader.tsx";
import { useCodeMirrorMount } from "../features/editors/useCodeMirrorMount.ts";

export { detectLanguageFromName };
export type { EditorLanguage, EditorTabKind, EditorFileOpenRequest, EditorExternalTarget };

export interface WorkbenchEditorModalProps {
  open: boolean;
  /** 以内嵌整页模式渲染在「内置组件工作台」中（无遮罩、无 Portal、铺满父容器）。 */
  inline?: boolean;
  onClose: () => void;
  topology: Topology | null;
  prefabs: Prefab[];
  selectedNode?: NodeInstance;
  transport: DaemonTransport;
  baseUrl?: string;
  authToken?: string;
  mediaTicket?: string;
  interactionStore: InteractionStore;
  onRefresh: () => Promise<void>;
  /** 从资源库或节点触发打开的请求。 */
  openRequest?: EditorFileOpenRequest | null;
  externalTarget?: EditorExternalTarget | null;
  /** 会话标注草稿桥接（仅传回调与当前草稿视图，不扩张编辑器状态）。 */
  annotationDraft?: SelectionDraftState;
  annotationScopeUnbound?: boolean;
  annotationThreadTitle?: string;
  onAddSelection?: (capture: SelectionCaptureInput) => void;
  onRemoveSelection?: (id: string) => void;
  onUndoSelection?: () => void;
  onUpdateSelectionInstruction?: (id: string, instruction: string) => void;
  onInspectSelection?: (item: SelectionRef) => void;
  onGoToConversation?: () => void;
}

export function WorkbenchEditorModal(props: WorkbenchEditorModalProps): ReactNode {
  const { open, onClose, topology, prefabs, transport, baseUrl = "", authToken, mediaTicket, interactionStore, onRefresh, openRequest, externalTarget } = props;
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const confirm = useConfirmDialog();
  const [tabs, setTabs] = useState<EditorTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [newFileOpen, setNewFileOpen] = useState(false);
  const [newName, setNewName] = useState("untitled.md");
  const [newTypeId, setNewTypeId] = useState("md");
  const [newMountAlias, setNewMountAlias] = useState("workspace");
  const [newSubdir, setNewSubdir] = useState("");
  const [creating, setCreating] = useState(false);
  // Wave 14：自定义脚本编辑器内「喂假数据单步试跑沙箱」
  const [dryRunOpen, setDryRunOpen] = useState(false);
  const [dryRunInput, setDryRunInput] = useState(() => pickLocale(readLocale(), "示例输入文本", "Sample input text"));
  const [dryRunPortsJson, setDryRunPortsJson] = useState("{}");
  const [dryRunBusy, setDryRunBusy] = useState(false);
  const [dryRunResult, setDryRunResult] = useState<{
    ok: boolean;
    durationMs: number;
    content: string;
    portOutputs?: Record<string, { content: string }>;
    error?: string;
  } | null>(null);
  const [writableMounts, setWritableMounts] = useState<Array<{ alias: string; name?: string }>>([
    { alias: "workspace" },
  ]);
  const [saving, setSaving] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const saveRef = useRef<() => Promise<void>>(async () => undefined);
  const lastNonceRef = useRef<number>(-1);
  const desktop = isDesktopApp();
  const effectiveTicket = desktop ? undefined : mediaTicket;
  const [compPrefs] = useBuiltinComponentsPrefs();
  const editorPrefs = compPrefs.editor;

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? null,
    [tabs, activeTabId],
  );

  // 加载可写目录列表供「新建文件」选择保存位置
  useEffect(() => {
    if (!open) return;
    let alive = true;
    void transport.rpc<{ mounts?: MountEntry[] }>("mounts.list", {})
      .then((res) => {
        if (!alive) return;
        const rw = (res?.mounts ?? [])
          .filter((m) => m.enabled && m.access === "readwrite")
          .map((m) => ({ alias: m.alias, name: m.label || m.alias }));
        setWritableMounts([{ alias: "workspace" }, ...rw]);
      })
      .catch(() => {
        if (alive) setWritableMounts([{ alias: "workspace" }]);
      });
    return () => { alive = false; };
  }, [open, transport]);

  // 处理来自外部（资源树点击文件 / 节点点击编辑）的打开请求
  useEffect(() => {
    if (!open || !openRequest || openRequest.nonce === lastNonceRef.current) return;
    lastNonceRef.current = openRequest.nonce;
    setNewFileOpen(false);

    const id = openRequest.kind === "node" && openRequest.nodeUid
      ? `node:${openRequest.nodeUid}`
      : openRequest.alias && openRequest.relativePath
        ? `file:${openRequest.alias}/${openRequest.relativePath}`
        : `temp:${openRequest.title}:${openRequest.nonce}`;

    // 若该文件已在标签栏打开，直接切过去
    const existing = tabs.find((t) => t.id === id);
    if (existing && openRequest.kind !== "node") {
      setActiveTabId(existing.id);
      return;
    }

    // 1. 节点编辑标签（若是 Excalidraw 画板节点，直接进入 Excalidraw 工作室！）
    if (openRequest.kind === "node" && openRequest.nodeUid && topology) {
      const node = topology.nodes[openRequest.nodeUid];
      const prefab = node?.prefabId ? prefabs.find((p) => p.id === node.prefabId) : undefined;
      const merged = node ? { ...(prefab?.defaults ?? {}), ...node.overrides } : {};
      const label = String(merged.label ?? prefab?.name ?? openRequest.title);
      const boardRef = (merged.references ?? []).find((r) => isExcalidrawFileName(String(r)));
      const isBoardNode = node?.prefabId === "builtin:source-board" || Boolean(boardRef);
      if (isBoardNode) {
        let boardAlias = "workspace";
        let boardRel = `boards/${openRequest.nodeUid}.excalidraw`;
        if (boardRef && boardRef.startsWith("mount://")) {
          const rest = boardRef.slice("mount://".length);
          const slash = rest.indexOf("/");
          if (slash > 0) {
            boardAlias = rest.slice(0, slash);
            boardRel = rest.slice(slash + 1);
          }
        }
        const boardTab: EditorTab = {
          id,
          kind: "excalidraw",
          title: L(`画板 · ${label}`, `Board · ${label}`),
          alias: boardAlias,
          relativePath: boardRel,
          readonly: false,
          uri: `mount://${boardAlias}/${boardRel}`,
          language: "json",
          content: "",
          savedContent: "",
          docRevision: Date.now(),
          loading: true,
          nodeUid: openRequest.nodeUid,
        };
        setTabs((prev) => [...prev.filter((t) => t.id !== id), boardTab]);
        setActiveTabId(id);
        void transport.rpc<{ content?: string }>("mounts.read_text", {
          alias: boardAlias,
          relativePath: boardRel,
        })
          .then((res) => {
            const raw = String(res?.content ?? "");
            setTabs((prev) =>
              prev.map((t) => (t.id === id ? { ...t, content: raw, savedContent: raw, loading: false, docRevision: t.docRevision + 1 } : t)),
            );
          })
          .catch(() => {
            // 新画板尚未落盘时直接开空白画板
            setTabs((prev) => prev.map((t) => (t.id === id ? { ...t, loading: false } : t)));
          });
        return;
      }

      // Wave 12：照片 / 视频 / 音频素材节点，直接打开图片/音视频工作室而不是空文本编辑器
      const firstMedia = (merged.source?.attachments ?? []).find(
        (a) => a.kind === "image" || a.kind === "video" || a.kind === "audio",
      );
      if (node?.primitive === "source" && firstMedia) {
        let mediaAlias: string | undefined;
        let mediaRel: string | undefined;
        let mediaUrl: string | undefined;
        if (firstMedia.uri.startsWith("mount://")) {
          const rest = firstMedia.uri.slice("mount://".length);
          const slash = rest.indexOf("/");
          if (slash > 0) {
            mediaAlias = rest.slice(0, slash);
            mediaRel = rest.slice(slash + 1);
            try {
              mediaUrl = buildMountRawUrl(baseUrl, mediaAlias, mediaRel, effectiveTicket);
            } catch {
              mediaUrl = undefined;
            }
          }
        } else if (firstMedia.uri.startsWith("assets/")) {
          const encoded = firstMedia.uri.split("/").map((seg) => encodeURIComponent(seg)).join("/");
          const rawAsset = `${baseUrl.replace(/\/+$/, "")}/api/assets/${encodeURIComponent(topology.id)}/${encoded}`;
          mediaUrl = effectiveTicket ? `${rawAsset}?ticket=${encodeURIComponent(effectiveTicket)}` : rawAsset;
        } else {
          mediaUrl = resolveMediaUrl(firstMedia.uri, { baseUrl, ticket: effectiveTicket }) ?? undefined;
        }
        const mediaTab: EditorTab = {
          id,
          kind: firstMedia.kind as "image" | "video" | "audio",
          title: firstMedia.name || label,
          alias: mediaAlias,
          relativePath: mediaRel,
          readonly: mediaAlias ? mediaAlias !== "workspace" : true,
          uri: firstMedia.uri,
          sizeBytes: firstMedia.sizeBytes,
          mimeType: firstMedia.mimeType,
          language: "markdown",
          content: "",
          savedContent: "",
          docRevision: 1,
          loading: false,
          nodeUid: openRequest.nodeUid,
          mediaUrl,
        };
        setTabs((prev) => [...prev.filter((t) => t.id !== id), mediaTab]);
        setActiveTabId(id);
        return;
      }

      let mode: EditorTab["nodeMode"] = "persona";
      let lang: EditorLanguage = "markdown";
      let value = String(merged.persona ?? "");
      let runtime: string | undefined;
      if (node?.primitive === "script") {
        runtime = merged.script?.runtime ?? "command";
        if (runtime === "js" || runtime === "python") {
          mode = "script_code";
          lang = runtime === "js" ? "javascript" : "python";
          value = String(merged.script?.code ?? "");
        } else {
          mode = "script_command";
          value = String(merged.script?.command ?? "");
        }
      } else if (node?.primitive === "source") {
        mode = "source_content";
        value = String(merged.source?.defaultContent ?? "");
      }
      const nextTab: EditorTab = {
        id,
        kind: "node",
        title: L(`节点 · ${label}`, `Node · ${label}`),
        language: lang,
        content: value,
        savedContent: value,
        docRevision: Date.now(),
        loading: false,
        nodeUid: openRequest.nodeUid,
        nodeMode: mode,
        nodeRuntime: runtime,
      };
      setTabs((prev) => [...prev.filter((t) => t.id !== id), nextTab]);
      setActiveTabId(id);
      return;
    }

    // 2. Excalidraw 白板 / 图片标注标签
    if (openRequest.kind === "excalidraw" || isExcalidrawFileName(openRequest.title)) {
      const hasFile = Boolean(openRequest.alias && openRequest.relativePath);
      const hasContent = typeof openRequest.content === "string";
      const boardTab: EditorTab = {
        id,
        kind: "excalidraw",
        title: openRequest.title,
        alias: openRequest.alias,
        relativePath: openRequest.relativePath,
        readonly: openRequest.readonly,
        uri: openRequest.uri,
        sizeBytes: openRequest.sizeBytes,
        language: isObsidianExcalidrawFileName(openRequest.title) ? "markdown" : "json",
        content: openRequest.content ?? "",
        savedContent: openRequest.content ?? "",
        docRevision: Date.now(),
        loading: hasFile && !hasContent,
        nodeUid: openRequest.nodeUid,
        seedImageUrl: openRequest.seedImageUrl,
        seedImageName: openRequest.seedImageName,
      };
      setTabs((prev) => [...prev.filter((t) => t.id !== id), boardTab]);
      setActiveTabId(id);
      if (hasFile && !hasContent) {
        void transport.rpc<{ content?: string }>("mounts.read_text", {
          alias: openRequest.alias!,
          relativePath: openRequest.relativePath!,
        })
          .then((res) => {
            const raw = String(res?.content ?? "");
            setTabs((prev) =>
              prev.map((t) => (t.id === id ? { ...t, content: raw, savedContent: raw, loading: false, docRevision: t.docRevision + 1 } : t)),
            );
          })
          .catch(() => {
            setTabs((prev) => prev.map((t) => (t.id === id ? { ...t, loading: false } : t)));
          });
      }
      return;
    }

    // 3. 办公文档 / PDF / 表格标签
    if (openRequest.kind === "office") {
      const url = openRequest.alias && openRequest.relativePath
        ? buildMountRawUrl(baseUrl, openRequest.alias, openRequest.relativePath, effectiveTicket)
        : undefined;
      const officeTab: EditorTab = {
        id,
        kind: "office",
        title: openRequest.title,
        alias: openRequest.alias,
        relativePath: openRequest.relativePath,
        readonly: openRequest.readonly,
        uri: openRequest.uri,
        sizeBytes: openRequest.sizeBytes,
        mimeType: openRequest.mimeType,
        language: "markdown",
        content: "",
        savedContent: "",
        docRevision: 1,
        loading: false,
        mediaUrl: url,
      };
      setTabs((prev) => [...prev.filter((t) => t.id !== id), officeTab]);
      setActiveTabId(id);
      return;
    }

    // 4. 图片 / 视频 / 音频标签
    if (openRequest.kind === "image" || openRequest.kind === "video" || openRequest.kind === "audio") {
      const url = openRequest.alias && openRequest.relativePath
        ? buildMountRawUrl(baseUrl, openRequest.alias, openRequest.relativePath, effectiveTicket)
        : resolveMediaUrl(openRequest.uri, { baseUrl, ticket: effectiveTicket }) ?? undefined;
      const nextTab: EditorTab = {
        id,
        kind: openRequest.kind,
        title: openRequest.title,
        alias: openRequest.alias,
        relativePath: openRequest.relativePath,
        readonly: openRequest.readonly,
        uri: openRequest.uri,
        sizeBytes: openRequest.sizeBytes,
        mimeType: openRequest.mimeType,
        language: "markdown",
        content: "",
        savedContent: "",
        docRevision: 1,
        loading: false,
        mediaUrl: url,
      };
      setTabs((prev) => [...prev.filter((t) => t.id !== id), nextTab]);
      setActiveTabId(id);
      return;
    }

    // 3. 磁盘文本 / 代码文件标签
    const lang = openRequest.language ?? detectLanguageFromName(openRequest.title);
    const hasInitialContent = typeof openRequest.content === "string";
    const placeholder: EditorTab = {
      id,
      kind: "code",
      title: openRequest.title,
      alias: openRequest.alias,
      relativePath: openRequest.relativePath,
      readonly: openRequest.readonly,
      uri: openRequest.uri,
      sizeBytes: openRequest.sizeBytes,
      mimeType: openRequest.mimeType,
      language: lang,
      content: openRequest.content ?? "",
      savedContent: openRequest.content ?? "",
      docRevision: 1,
      loading: !hasInitialContent && Boolean(openRequest.alias && openRequest.relativePath),
    };
    setTabs((prev) => [...prev.filter((t) => t.id !== id), placeholder]);
    setActiveTabId(id);

    if (!hasInitialContent && openRequest.alias && openRequest.relativePath) {
      void transport.rpc<{ content?: string }>("mounts.read_text", {
        alias: openRequest.alias,
        relativePath: openRequest.relativePath,
      })
        .then((res) => {
          const text = String(res?.content ?? "");
          setTabs((prev) =>
            prev.map((t) =>
              t.id === id ? { ...t, content: text, savedContent: text, docRevision: t.docRevision + 1, loading: false } : t,
            ),
          );
        })
        .catch((err) => {
          interactionStore.notify(L(`读取文件失败：${(err as Error).message}`, `Failed to read file: ${(err as Error).message}`), "warn");
          setTabs((prev) => prev.map((t) => (t.id === id ? { ...t, loading: false } : t)));
        });
    }
  }, [L, open, openRequest, baseUrl, effectiveTicket, interactionStore, prefabs, tabs, topology, transport]);

  // 兼容旧 externalTarget 传入
  useEffect(() => {
    if (!open || !externalTarget) return;
    const id = `ext:${externalTarget.title}`;
    const nextTab: EditorTab = {
      id,
      kind: "code",
      title: externalTarget.title,
      readonly: externalTarget.readonly,
      language: externalTarget.language ?? detectLanguageFromName(externalTarget.title),
      content: externalTarget.content,
      savedContent: externalTarget.content,
      docRevision: Date.now(),
      loading: false,
    };
    setTabs((prev) => [...prev.filter((t) => t.id !== id), nextTab]);
    setActiveTabId(id);
    setNewFileOpen(false);
  }, [open, externalTarget]);

  // 打开编辑器但当前没有任何标签时，自动展示「新建文件」引导面板
  useEffect(() => {
    if (open && tabs.length === 0 && !openRequest && !externalTarget) {
      setNewFileOpen(true);
    }
  }, [open, tabs.length, openRequest, externalTarget]);

  const handleCreateFile = async (): Promise<void> => {
    const rawName = newName.trim();
    if (!rawName) {
      interactionStore.notify(L("请输入文件名", "Please enter a file name"), "warn");
      return;
    }
    setCreating(true);
    try {
      const { tab, relPath } = await createEditorFileOnDisk({
        rawName,
        typeId: newTypeId,
        subdir: newSubdir,
        mountAlias: newMountAlias,
        baseUrl,
        authToken,
      });
      setTabs((prev) => [...prev.filter((t) => t.id !== tab.id), tab]);
      setActiveTabId(tab.id);
      setNewFileOpen(false);
      interactionStore.notify(L(`已新建并打开 @${newMountAlias}/${relPath}`, `Created and opened @${newMountAlias}/${relPath}`), "success");
    } catch (err) {
      interactionStore.notify(L(`新建文件失败：${(err as Error).message}`, `Failed to create file: ${(err as Error).message}`), "error");
    } finally {
      setCreating(false);
    }
  };

  const handleSave = useCallback(async (): Promise<void> => {
    if (!activeTab || saving) return;
    if (activeTab.kind !== "code" && activeTab.kind !== "node") return;
    if (activeTab.readonly) {
      interactionStore.notify(L("当前文件位于只读挂载目录，请点击「另存到 @workspace」", "This file is in a read-only mount. Click \"Save Copy to @workspace\" instead."), "info");
      return;
    }
    setSaving(true);
    try {
      if (activeTab.kind === "node" && activeTab.nodeUid && topology) {
        const saved = await saveNodeTabToGraph({ tab: activeTab, topology, prefabs, transport });
        if (!saved) return;
        setTabs((prev) => prev.map((t) => (t.id === activeTab.id ? { ...t, savedContent: activeTab.content } : t)));
        await onRefresh();
        interactionStore.notify(L("已保存节点内容", "Node content saved"), "success");
      } else if (activeTab.alias && activeTab.relativePath) {
        const res = await writeMountFile({
          baseUrl,
          alias: activeTab.alias,
          relativePath: activeTab.relativePath,
          body: activeTab.content,
          contentType: "text/plain; charset=utf-8",
          token: authToken,
        });
        setTabs((prev) =>
          prev.map((t) =>
            t.id === activeTab.id ? { ...t, savedContent: activeTab.content, sizeBytes: res.sizeBytes } : t,
          ),
        );
        notifyMountsChanged();
        interactionStore.notify(L(`已保存 @${activeTab.alias}/${activeTab.relativePath}`, `Saved @${activeTab.alias}/${activeTab.relativePath}`), "success");
      }
    } catch (err) {
      interactionStore.notify(L(`保存失败：${(err as Error).message}`, `Save failed: ${(err as Error).message}`), "error");
    } finally {
      setSaving(false);
    }
  }, [L, activeTab, authToken, baseUrl, interactionStore, onRefresh, prefabs, saving, topology, transport]);

  const handleSaveCopyToWorkspace = async (): Promise<void> => {
    if (!activeTab) return;
    setSaving(true);
    try {
      const { rel, copyTab } = await saveEditorTabCopy({ tab: activeTab, baseUrl, authToken });
      setTabs((prev) => [...prev.filter((t) => t.id !== copyTab.id), copyTab]);
      setActiveTabId(copyTab.id);
      interactionStore.notify(L(`已另存为可写副本 @workspace/${rel}`, `Saved writable copy to @workspace/${rel}`), "success");
    } catch (err) {
      interactionStore.notify(L(`另存失败：${(err as Error).message}`, `Save copy failed: ${(err as Error).message}`), "error");
    } finally {
      setSaving(false);
    }
  };

  saveRef.current = handleSave;

  const isCodeTab = Boolean(activeTab && (activeTab.kind === "code" || activeTab.kind === "node"));
  useCodeMirrorMount({
    open,
    enabled: editorPrefs.enabled,
    codeMarkdownEnabled: editorPrefs.modules.codeMarkdown,
    lineNumbers: editorPrefs.lineNumbers,
    codeFolding: editorPrefs.codeFolding,
    wordWrap: editorPrefs.wordWrap,
    variableAutocomplete: editorPrefs.variableAutocomplete,
    tabSize: editorPrefs.tabSize,
    fontSize: editorPrefs.fontSize,
    newFileOpen,
    isCodeTab,
    activeTab,
    topology,
    L,
    hostRef,
    viewRef,
    saveRef,
    setTabs,
  });

  const isTabDirty = useCallback(
    (tab: EditorTab): boolean =>
      (tab.kind === "code" || tab.kind === "node") && !tab.readonly && tab.content !== tab.savedContent,
    [],
  );

  const requestClose = useCallback((): void => {
    const dirtyTabs = tabs.filter(isTabDirty);
    if (dirtyTabs.length > 0) {
      const names = dirtyTabs.map((t) => L(`「${t.title}」`, `"${t.title}"`)).join(L("、", ", "));
      confirm.ask({
        title: L("放弃未保存修改？", "Discard Unsaved Changes?"),
        message:
          dirtyTabs.length === 1
            ? L(`标签${names}还有尚未保存的改动，关闭后将永久丢失。`, `Tab ${names} has unsaved changes that will be lost if you close.`)
            : L(`共有 ${dirtyTabs.length} 个标签（${names}）还有尚未保存的改动，关闭后将永久丢失。`, `${dirtyTabs.length} tabs (${names}) have unsaved changes that will be lost if you close.`),
        confirmLabel: L("放弃并关闭", "Discard & Close"),
        tone: "danger",
        onConfirm: () => onClose(),
      });
      return;
    }
    onClose();
  }, [L, confirm, isTabDirty, onClose, tabs]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (event.isComposing || event.keyCode === 229) return;
      if (confirm.request) return;
      if (typeof document !== "undefined" && document.querySelector(".cm-tooltip-autocomplete")) return;
      const target = event.target as HTMLElement | null;
      const dialog = target?.closest('[role="alertdialog"], [role="dialog"]');
      if (dialog && !dialog.classList.contains("editor-modal-backdrop")) return;
      requestClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirm.request, open, requestClose]);

  if (!open || typeof document === "undefined") return null;

  const performCloseTab = (id: string): void => {
    setTabs((prev) => {
      const remaining = prev.filter((t) => t.id !== id);
      if (activeTabId === id) {
        setActiveTabId(remaining[remaining.length - 1]?.id ?? null);
        if (remaining.length === 0) setNewFileOpen(true);
      }
      return remaining;
    });
  };

  const closeTab = (id: string): void => {
    const target = tabs.find((t) => t.id === id);
    if (target && isTabDirty(target)) {
      confirm.ask({
        title: L("放弃未保存修改？", "Discard Unsaved Changes?"),
        message: L(`标签「${target.title}」还有尚未保存的改动，关闭后将永久丢失。`, `Tab "${target.title}" has unsaved changes that will be lost if you close.`),
        confirmLabel: L("放弃并关闭", "Discard & Close"),
        tone: "danger",
        onConfirm: () => performCloseTab(id),
      });
      return;
    }
    performCloseTab(id);
  };

  const dirty = Boolean(activeTab && isCodeTab && !activeTab.readonly && activeTab.content !== activeTab.savedContent);

  const shellNode = (
      <div
        className={`editor-modal-shell${maximized || props.inline ? " maximized" : ""}`}
        style={
          props.inline
            ? {
                width: "100%",
                height: "100%",
                maxWidth: "none",
                maxHeight: "none",
                borderRadius: 0,
                border: 0,
                boxShadow: "none",
              }
            : undefined
        }
      >
        <EditorModalHeader
          L={L}
          tabs={tabs}
          activeTab={activeTab}
          activeTabId={activeTabId}
          newFileOpen={newFileOpen}
          setNewFileOpen={setNewFileOpen}
          setActiveTabId={setActiveTabId}
          isTabDirty={isTabDirty}
          closeTab={closeTab}
          isCodeTab={isCodeTab}
          dirty={dirty}
          saving={saving}
          inline={props.inline}
          maximized={maximized}
          setMaximized={setMaximized}
          viewRef={viewRef}
          interactionStore={interactionStore}
          onAddSelection={props.onAddSelection}
          handleSaveCopyToWorkspace={handleSaveCopyToWorkspace}
          handleSave={handleSave}
          requestClose={requestClose}
        />

        <div className="editor-modal-body">
          <EditorBodyPanes
            L={L}
            newFileOpen={newFileOpen}
            setNewFileOpen={setNewFileOpen}
            activeTab={activeTab}
            tabs={tabs}
            setTabs={setTabs}
            setActiveTabId={setActiveTabId}
            newName={newName}
            setNewName={setNewName}
            newTypeId={newTypeId}
            setNewTypeId={setNewTypeId}
            writableMounts={writableMounts}
            newMountAlias={newMountAlias}
            setNewMountAlias={setNewMountAlias}
            newSubdir={newSubdir}
            setNewSubdir={setNewSubdir}
            creating={creating}
            handleCreateFile={handleCreateFile}
            editorPrefs={editorPrefs}
            excalidrawEnabled={compPrefs.excalidraw.enabled}
            baseUrl={baseUrl}
            authToken={authToken}
            effectiveTicket={effectiveTicket}
            topology={topology}
            transport={transport}
            interactionStore={interactionStore}
            onRefresh={onRefresh}
            annotationDraft={props.annotationDraft}
            onAddSelection={props.onAddSelection}
            onAskConfirm={confirm.ask}
            hostRef={hostRef}
            dryRunOpen={dryRunOpen}
            setDryRunOpen={setDryRunOpen}
            dryRunInput={dryRunInput}
            setDryRunInput={setDryRunInput}
            dryRunPortsJson={dryRunPortsJson}
            setDryRunPortsJson={setDryRunPortsJson}
            dryRunBusy={dryRunBusy}
            setDryRunBusy={setDryRunBusy}
            dryRunResult={dryRunResult}
            setDryRunResult={setDryRunResult}
            pendingOpenRequest={Boolean(openRequest && !activeTab && !newFileOpen)}
          />
        </div>

        {props.annotationDraft &&
          (props.annotationDraft.items.length > 0 || props.annotationDraft.undoStack.length > 0) && (
            <div className="ann-editor-footer" data-testid="editor-annotation-footer">
              <div style={{ flex: 1, minWidth: 0 }}>
                <SelectionCardsBar
                  compact
                  draft={props.annotationDraft}
                  unbound={props.annotationScopeUnbound}
                  targetThreadTitle={props.annotationThreadTitle}
                  onInspectItem={(item) => props.onInspectSelection?.(item)}
                  onUpdateInstruction={(id, instr) => props.onUpdateSelectionInstruction?.(id, instr)}
                  onRemoveItem={(id) => props.onRemoveSelection?.(id)}
                  onUndoRemove={() => props.onUndoSelection?.()}
                  onGoToConversation={props.onGoToConversation}
                />
              </div>
            </div>
          )}

        <EditorModalFooter L={L} newFileOpen={newFileOpen} activeTab={activeTab} isCodeTab={isCodeTab} />
      </div>
  );

  if (props.inline) {
    return (
      <div
        data-testid="workbench-editor-modal"
        style={{ display: "flex", flexDirection: "column", width: "100%", height: "100%", minHeight: 0 }}
      >
        {shellNode}
        {confirm.dialog}
      </div>
    );
  }

  return createPortal(
    <div
      className="editor-modal-backdrop"
      data-testid="workbench-editor-modal"
      role="dialog"
      aria-modal="true"
      aria-label={L("方解石文件与媒体编辑器", "Calcite File & Media Editor")}
      onClick={(e) => { if (e.target === e.currentTarget) requestClose(); }}
    >
      {shellNode}
      {confirm.dialog}
    </div>,
    document.body,
  ) as unknown as ReactNode;
}
