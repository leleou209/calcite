/**
 * Wave 11 · W11-2 Excalidraw 白板 / 标注 / Visual PKM 工作室组件（独立懒加载 Chunk）。
 *
 * - 支持三种模式无缝统一：
 *   1) 编辑 `.excalidraw` 与 Obsidian `.excalidraw.md` 磁盘文件（双向兼容读取与写出）；
 *   2) 图片标注模式：传入 `seedImageUrl` 自动把截图铺入白板，支持画红圈、箭头、批注与多图拼板；
 *   3) 图流画板节点模式（`nodeUid`）：保存时同时写出 `.excalidraw` 源文件 + 导出高清 PNG + 提炼语义文本，
 *      一键同步回画布节点（实时更新节点缩略图，运行图流时双轨喂给下游多模态与推理 AI）。
 */
import "../lib/excalidraw-asset-path.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import { Excalidraw, exportToBlob } from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import {
  createEmptyExcalidrawScene,
  extractExcalidrawSemantics,
  isObsidianExcalidrawFileName,
  parseExcalidrawFile,
  serializeExcalidrawFile,
  type ExcalidrawElementLike,
  type ExcalidrawSceneData,
} from "../lib/excalidraw-codec.ts";
import { writeMountFile } from "../api/daemon-client.ts";
import { notifyMountsChanged } from "../lib/desktop-bridge.ts";
import { useBuiltinComponentsPrefs } from "../lib/use-builtin-components-prefs.ts";
import { useThemePrefs } from "../lib/theme-prefs.ts";
import { sha256HexSync, type SelectionCaptureInput } from "../lib/conversation-annotations.ts";
import { encodeBlobAsMarkupEvidence } from "../lib/image-annotation-capture.ts";

export interface ExcalidrawSavePayload {
  boardUri: string;
  pngUri?: string;
  semantics: string;
  alias: string;
  relativePath: string;
}

export interface ExcalidrawStudioPaneProps {
  tabId: string;
  title: string;
  baseUrl: string;
  authToken?: string;
  alias?: string;
  relativePath?: string;
  readonly?: boolean;
  /** 原始 `.excalidraw` 或 `.excalidraw.md` 文件文本。 */
  rawText?: string;
  /** 若从图片工作室点击「用 Excalidraw 标注」，自动把该图嵌为底图元素。 */
  seedImageUrl?: string;
  seedImageName?: string;
  /** 若绑定到图流节点，保存时自动导出 PNG + 语义文本并回调同步节点。 */
  nodeUid?: string;
  uri?: string;
  onSyncNode?: (payload: ExcalidrawSavePayload) => Promise<void>;
  onSavedFile?: (payload: ExcalidrawSavePayload) => void;
  /** 会话标注：仅导出所选元素加入会话草稿，不保存文件、不同步节点（§2 / §5.1.5）。 */
  onAddSelection?: (capture: SelectionCaptureInput) => void;
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

async function fetchImageAsDataUrl(url: string): Promise<{ dataUrl: string; mimeType: string; width: number; height: number }> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`加载底图失败（HTTP ${res.status}）`);
  const blob = await res.blob();
  const mimeType = blob.type || "image/png";
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("读取图片字节失败"));
    reader.readAsDataURL(blob);
  });
  const dims = await new Promise<{ width: number; height: number }>((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth || 640, height: img.naturalHeight || 400 });
    img.onerror = () => resolve({ width: 640, height: 400 });
    img.src = dataUrl;
  });
  return { dataUrl, mimeType, ...dims };
}

export function ExcalidrawStudioPane(props: ExcalidrawStudioPaneProps) {
  const {
    tabId,
    title,
    baseUrl,
    authToken,
    alias,
    relativePath,
    readonly,
    rawText,
    seedImageUrl,
    seedImageName,
    nodeUid,
    uri,
    onSyncNode,
    onSavedFile,
    onAddSelection,
    onNotify,
  } = props;

  const [compPrefs] = useBuiltinComponentsPrefs();
  const elPrefs = compPrefs.excalidraw;
  const resolvedTheme = useThemePrefs();
  const isDarkTheme =
    resolvedTheme.colorScheme === "dark" ||
    (typeof document !== "undefined" && document.documentElement.dataset.colorScheme === "dark");

  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const excalidrawWrapRef = useRef<HTMLDivElement | null>(null);
  const seededRef = useRef<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [elementCount, setElementCount] = useState(0);
  const [apiReady, setApiReady] = useState(false);

  const initialScene = useRef<ExcalidrawSceneData>(
    rawText ? parseExcalidrawFile(rawText) : createEmptyExcalidrawScene(),
  );

  // 统一滚轮范式：画板滚轮 = 缩放，不再把滚轮交给 Excalidraw 做上下滚动。
  useEffect(() => {
    if (!apiReady) return;
    const wrap = excalidrawWrapRef.current;
    if (!wrap) return;
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault();
      event.stopPropagation();
      const api = apiRef.current;
      if (!api) return;
      const current = Number(api.getAppState().zoom?.value ?? 1);
      const next = Math.max(0.1, Math.min(8, current * (event.deltaY < 0 ? 1.1 : 0.9)));
      api.updateScene({ appState: { zoom: { value: next as never } } });
    };
    wrap.addEventListener("wheel", onWheel, { passive: false, capture: true });
    return () => wrap.removeEventListener("wheel", onWheel, { capture: true });
  }, [apiReady]);

  // 若传入 seedImageUrl（从截图/图片点「用 Excalidraw 标注」），在 API 就绪后自动把底图嵌入画板
  useEffect(() => {
    if (!apiReady || !seedImageUrl || !apiRef.current) return;
    if (seededRef.current === `${tabId}:${seedImageUrl}`) return;
    seededRef.current = `${tabId}:${seedImageUrl}`;
    const api = apiRef.current;
    void fetchImageAsDataUrl(seedImageUrl)
      .then(({ dataUrl, mimeType, width, height }) => {
        const fileId = `seed_${Date.now().toString(36)}` as unknown as import("@excalidraw/excalidraw/element/types").FileId;
        const maxW = 720;
        const maxH = 420;
        const scale = Math.min(1, maxW / width, maxH / height);
        const drawW = Math.round(width * scale);
        const drawH = Math.round(height * scale);
        const existing = api.getSceneElements();
        const imgElement = {
          id: `el_img_${Date.now().toString(36)}`,
          type: "image",
          x: 80,
          y: 100,
          width: drawW,
          height: drawH,
          angle: 0,
          strokeColor: "transparent",
          backgroundColor: "transparent",
          fillStyle: "solid",
          strokeWidth: 1,
          strokeStyle: "solid",
          roughness: 0,
          opacity: 100,
          groupIds: [],
          frameId: null,
          roundness: null,
          seed: Math.floor(Math.random() * 1e9),
          version: 1,
          versionNonce: Math.floor(Math.random() * 1e9),
          isDeleted: false,
          boundElements: null,
          updated: Date.now(),
          link: null,
          locked: false,
          status: "saved",
          fileId,
          scale: [1, 1],
          crop: null,
        } as unknown as import("@excalidraw/excalidraw/element/types").ExcalidrawElement;
        // 必须先 updateScene 写入 image 元素，再 addFiles 触发 Excalidraw addNewImagesToImageCache 解码渲染真实像素！
        api.updateScene({
          elements: [...existing, imgElement],
        });
        api.addFiles([
          {
            id: fileId,
            dataURL: dataUrl as unknown as import("@excalidraw/excalidraw/types").DataURL,
            mimeType: mimeType as "image/png" | "image/jpeg" | "image/webp" | "image/svg+xml" | "image/gif",
            created: Date.now(),
          },
        ]);
        api.scrollToContent([imgElement], { fitToContent: false });
        setElementCount(existing.length + 1);
        onNotify(`已将「${seedImageName ?? "图片"}」置入画板，现在可自由画红圈、箭头与文字批注`, "info");
      })
      .catch((err) => {
        onNotify(`嵌入底图失败：${(err as Error).message}`, "warn");
      });
  }, [apiReady, seedImageUrl, seedImageName, tabId, onNotify]);

  const collectScene = useCallback((): ExcalidrawSceneData => {
    const api = apiRef.current;
    if (!api) return initialScene.current;
    const elements = api.getSceneElements() as unknown as ExcalidrawElementLike[];
    const appState = api.getAppState() as unknown as Record<string, unknown>;
    const files = (api.getFiles() ?? {}) as Record<string, unknown>;
    return {
      type: "excalidraw",
      version: 2,
      source: "calcite-workbench",
      elements,
      appState: {
        viewBackgroundColor: appState.viewBackgroundColor ?? "#FAF8F3",
        gridSize: appState.gridSize ?? 20,
      },
      files,
    };
  }, []);

  const saveBoard = useCallback(
    async (opts: { exportPng: boolean; forceWorkspaceCopy?: boolean; obsidianFormat?: boolean }): Promise<void> => {
      const api = apiRef.current;
      if (!api || saving) return;
      setSaving(true);
      try {
        const scene = collectScene();
        const targetAlias = opts.forceWorkspaceCopy || readonly || !alias ? "workspace" : alias;
        const saveDir = (elPrefs.defaultSaveDir || "boards").replace(/^\/+|\/+$/g, "") || "boards";
        const defaultBase = nodeUid
          ? `${saveDir}/${nodeUid}`
          : `${saveDir}/${(title || "board").replace(/(\.excalidraw(\.md)?|\.[^.]+)$/i, "")}-${Date.now().toString().slice(-4)}`;
        const isObsidian =
          opts.obsidianFormat ??
          (relativePath
            ? isObsidianExcalidrawFileName(relativePath)
            : title.includes(".excalidraw")
              ? isObsidianExcalidrawFileName(title)
              : elPrefs.defaultFileFormat === "obsidian_md");
        const targetRel =
          !opts.forceWorkspaceCopy && !readonly && alias && relativePath
            ? relativePath
            : `${defaultBase}${isObsidian ? ".excalidraw.md" : ".excalidraw"}`;

        const serialized = serializeExcalidrawFile(scene, isObsidian ? "obsidian-md" : "json");
        const savedBoard = await writeMountFile({
          baseUrl,
          alias: targetAlias,
          relativePath: targetRel,
          body: serialized,
          contentType: isObsidian ? "text/markdown; charset=utf-8" : "application/json; charset=utf-8",
          token: authToken,
        });

        let pngUri: string | undefined;
        const liveElements = api.getSceneElements().filter((el) => !el.isDeleted);
        if (opts.exportPng && liveElements.length > 0) {
          const blob = await exportToBlob({
            elements: liveElements,
            appState: {
              ...api.getAppState(),
              exportScale: elPrefs.exportScale,
              exportBackground: elPrefs.exportWithBackground,
              viewBackgroundColor: String(api.getAppState().viewBackgroundColor || "#FAF8F3"),
            },
            files: api.getFiles(),
            mimeType: "image/png",
          });
          const pngRel = targetRel.replace(/\.excalidraw(\.md)?$/i, "") + ".png";
          const savedPng = await writeMountFile({
            baseUrl,
            alias: targetAlias,
            relativePath: pngRel,
            body: blob,
            contentType: "image/png",
            token: authToken,
          });
          pngUri = savedPng.uri;
        }

        const semantics = extractExcalidrawSemantics(scene, title);
        notifyMountsChanged();
        const payload: ExcalidrawSavePayload = {
          boardUri: savedBoard.uri,
          ...(pngUri ? { pngUri } : {}),
          semantics,
          alias: targetAlias,
          relativePath: targetRel,
        };
        if (nodeUid && onSyncNode) {
          await onSyncNode(payload);
        }
        onSavedFile?.(payload);
        onNotify(
          nodeUid
            ? `画板已保存并同步到画布节点（${pngUri ? "PNG 图像 + 语义文本" : "源文件"}）`
            : `已保存白板至 @${targetAlias}/${targetRel}${pngUri ? "（已同步导出 PNG）" : ""}`,
          "success",
        );
      } catch (err) {
        onNotify(`保存白板失败：${(err as Error).message}`, "error");
      } finally {
        setSaving(false);
      }
    },
    [alias, authToken, baseUrl, collectScene, elPrefs.defaultFileFormat, elPrefs.defaultSaveDir, elPrefs.exportScale, elPrefs.exportWithBackground, nodeUid, onNotify, onSavedFile, onSyncNode, readonly, relativePath, saving, title],
  );

  // Ctrl+S 快捷保存（有图形时自动同步导出高清 PNG，确保画布节点立即呈现画板内容）
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void saveBoard({ exportPng: true });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [saveBoard]);

  const handleInsertLocalImage = (): void => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file || !apiRef.current) return;
      const url = URL.createObjectURL(file);
      const api = apiRef.current;
      void fetchImageAsDataUrl(url)
        .then(({ dataUrl, mimeType, width, height }) => {
          URL.revokeObjectURL(url);
          const fileId = `paste_${Date.now().toString(36)}` as unknown as import("@excalidraw/excalidraw/element/types").FileId;
          const maxW = 520;
          const scale = width > maxW ? maxW / width : 1;
          const existing = api.getSceneElements();
          const imgEl = {
            id: `el_ins_${Date.now().toString(36)}`,
            type: "image",
            x: 120 + (existing.length % 5) * 32,
            y: 110 + (existing.length % 5) * 28,
            width: Math.round(width * scale),
            height: Math.round(height * scale),
            angle: 0,
            strokeColor: "transparent",
            backgroundColor: "transparent",
            fillStyle: "solid",
            strokeWidth: 1,
            strokeStyle: "solid",
            roughness: 0,
            opacity: 100,
            groupIds: [],
            frameId: null,
            roundness: null,
            seed: Math.floor(Math.random() * 1e9),
            version: 1,
            versionNonce: Math.floor(Math.random() * 1e9),
            isDeleted: false,
            boundElements: null,
            updated: Date.now(),
            link: null,
            locked: false,
            status: "saved",
            fileId,
            scale: [1, 1],
            crop: null,
          } as unknown as import("@excalidraw/excalidraw/element/types").ExcalidrawElement;
          api.updateScene({
            elements: [...existing, imgEl],
          });
          api.addFiles([
            {
              id: fileId,
              dataURL: dataUrl as unknown as import("@excalidraw/excalidraw/types").DataURL,
              mimeType: mimeType as "image/png" | "image/jpeg" | "image/webp" | "image/svg+xml" | "image/gif",
              created: Date.now(),
            },
          ]);
          setElementCount(existing.length + 1);
          onNotify(`已贴入图片「${file.name}」到白板`, "success");
        })
        .catch(() => URL.revokeObjectURL(url));
    };
    input.click();
  };

  const [capturingSelection, setCapturingSelection] = useState(false);

  const handleAddSelectedToConversation = useCallback(async (): Promise<void> => {
    const api = apiRef.current;
    if (!api || !onAddSelection || capturingSelection) return;
    const allLive = api.getSceneElements().filter((el) => !el.isDeleted);
    const selectedMap = (api.getAppState().selectedElementIds ?? {}) as Record<string, boolean>;
    const selectedIds = new Set(Object.keys(selectedMap).filter((k) => selectedMap[k]));
    if (selectedIds.size === 0) {
      onNotify("请先在画板中框选或点选至少一个元素，再加入会话", "warn");
      return;
    }
    setCapturingSelection(true);
    try {
      // 自动带入必要的绑定文字与关联元素，仅导出所选子集（§5.1.5）
      const expandedIds = new Set(selectedIds);
      for (const el of allLive) {
        const containerId = (el as { containerId?: string | null }).containerId;
        if (containerId && selectedIds.has(containerId)) expandedIds.add(el.id);
        const bound = (el as { boundElements?: Array<{ id: string }> | null }).boundElements;
        if (selectedIds.has(el.id) && Array.isArray(bound)) {
          for (const b of bound) expandedIds.add(b.id);
        }
      }
      const chosen = allLive.filter((el) => expandedIds.has(el.id));
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const el of chosen) {
        minX = Math.min(minX, el.x);
        minY = Math.min(minY, el.y);
        maxX = Math.max(maxX, el.x + Math.max(1, el.width));
        maxY = Math.max(maxY, el.y + Math.max(1, el.height));
      }
      const sceneBounds = [
        minX,
        minY,
        Math.max(1, maxX - minX),
        Math.max(1, maxY - minY),
      ] as const;

      const allFiles = api.getFiles() ?? {};
      const usedFiles: Record<string, unknown> = {};
      for (const el of chosen) {
        const fid = (el as { fileId?: string | null }).fileId;
        if (fid && allFiles[fid]) usedFiles[fid] = allFiles[fid];
      }
      const blob = await exportToBlob({
        elements: chosen,
        appState: {
          exportWithDarkMode: false,
          exportBackground: true,
          viewBackgroundColor: String(api.getAppState().viewBackgroundColor ?? "#FAF8F3"),
        },
        files: usedFiles as unknown as import("@excalidraw/excalidraw/types").BinaryFiles,
        mimeType: "image/png",
      });
      const encoded = await encodeBlobAsMarkupEvidence(blob);
      const semantics = extractExcalidrawSemantics({
        type: "excalidraw",
        version: 2,
        source: "calcite-workbench",
        elements: chosen as unknown as ExcalidrawElementLike[],
        appState: {},
        files: usedFiles,
      });
      const origin = uri
        ? ({ kind: "asset", uri, ...(nodeUid ? { nodeUid } : {}) } as const)
        : ({ kind: "buffer", tabId, label: title } as const);
      onAddSelection({
        origin,
        revision: sha256HexSync(JSON.stringify(chosen.map((e) => [e.id, e.version, e.x, e.y, e.width, e.height]))),
        target: { kind: "drawing", elementIds: chosen.map((e) => e.id), sceneBounds },
        snapshot: {
          label: `${title} · 画板选区 (${chosen.length} 元素)`,
          ...(semantics.trim() ? { excerpt: semantics.trim() } : {}),
          images: [encoded.evidence],
        },
        blobs: { [encoded.evidence.digest]: encoded.base64 },
      });
      onNotify(`已将 ${chosen.length} 个画板元素加入会话草稿（未改动源文件）`, "success");
    } catch (err) {
      onNotify(`导出画板选区失败：${(err as Error).message}`, "error");
    } finally {
      setCapturingSelection(false);
    }
  }, [capturingSelection, nodeUid, onAddSelection, onNotify, tabId, title, uri]);

  if (!elPrefs.enabled) {
    return (
      <div
        className="editor-excalidraw-pane"
        data-testid="editor-excalidraw-disabled"
        style={{ display: "grid", placeItems: "center", padding: 28, textAlign: "center", color: "var(--text-2)" }}
      >
        <div style={{ display: "grid", gap: 8, maxWidth: 360 }}>
          <strong style={{ color: "var(--text-1)", fontSize: 14 }}>EL 画布已在设置中停用</strong>
          <span style={{ fontSize: 12.5, lineHeight: 1.55 }}>
            如需编辑 Excalidraw 白板或进行截图批注，请前往「设置 → 内置组件 → EL 画布」重新启用。
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className="editor-excalidraw-pane" data-testid="editor-excalidraw-pane">
      <div className="editor-media-toolbar">
        <div className="editor-media-group">
          <span className="eyebrow" style={{ margin: 0 }}>
            EXCALIDRAW · {nodeUid ? "图流画板节点（图+语义双输出）" : "Visual PKM 白板"}
          </span>
          <span className="mono subtle" style={{ fontSize: 10.5 }}>
            {elementCount} 个元素
          </span>
        </div>
        <div className="editor-media-group">
          {onAddSelection && (
            <button
              type="button"
              className="btn tiny primary"
              data-testid="excalidraw-add-selection-btn"
              disabled={capturingSelection}
              onClick={() => void handleAddSelectedToConversation()}
              title="仅导出当前选中元素加入当前会话草稿，不保存文件也不修改节点"
            >
              {capturingSelection ? "采集中…" : "选区加入会话"}
            </button>
          )}
          <button type="button" className="btn tiny" onClick={handleInsertLocalImage} title="从本地插入图片到白板拼板（也支持 Ctrl+V 直接粘贴截图）">
            + 贴入图片
          </button>
          <button
            type="button"
            className="btn tiny"
            data-testid="excalidraw-export-png-btn"
            disabled={saving}
            onClick={() => void saveBoard({ exportPng: true })}
            title="保存白板并同步导出高清 PNG 到工作区"
          >
            保存并导出 PNG
          </button>
          <button
            type="button"
            className="btn tiny"
            disabled={saving}
            onClick={() => void saveBoard({ exportPng: false, forceWorkspaceCopy: true, obsidianFormat: true })}
            title="导出为 Obsidian Excalidraw 兼容的 .excalidraw.md"
          >
            另存 .excalidraw.md
          </button>
          <button
            type="button"
            className="btn tiny primary"
            data-testid="excalidraw-save-btn"
            disabled={saving}
            onClick={() => void saveBoard({ exportPng: Boolean(nodeUid) })}
          >
            {saving ? "保存中…" : nodeUid ? "保存并同步节点 (Ctrl+S)" : "保存白板 (Ctrl+S)"}
          </button>
        </div>
      </div>

      <div
        ref={excalidrawWrapRef}
        className="editor-excalidraw-canvas-wrap"
        title="滚轮缩放画板（不会上下滚动）；按住 Space 拖拽平移"
      >
        <Excalidraw
          excalidrawAPI={(api) => {
            apiRef.current = api;
            setApiReady(true);
            setElementCount(api.getSceneElements().filter((el) => !el.isDeleted).length);
          }}
          initialData={{
            elements: initialScene.current.elements as unknown as import("@excalidraw/excalidraw/element/types").ExcalidrawElement[],
            appState: {
              viewBackgroundColor: String(initialScene.current.appState?.viewBackgroundColor ?? "#FAF8F3"),
              gridSize: Number(initialScene.current.appState?.gridSize ?? 20),
            },
            files: initialScene.current.files as unknown as import("@excalidraw/excalidraw/types").BinaryFiles,
          }}
          langCode="zh-CN"
          gridModeEnabled={elPrefs.showGrid}
          theme={elPrefs.followTheme && isDarkTheme ? "dark" : "light"}
          onChange={(elements) => {
            const count = elements.filter((el) => !el.isDeleted).length;
            setElementCount((prev) => (prev === count ? prev : count));
          }}
          UIOptions={{
            canvasActions: {
              loadScene: false,
              saveToActiveFile: false,
              toggleTheme: false,
            },
          }}
        />
      </div>
    </div>
  );
}
