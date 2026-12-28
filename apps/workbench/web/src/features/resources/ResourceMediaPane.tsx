/**
 * 资源引入器媒体网格、灯箱预览与折叠目录图标（U09 内部拆分）。
 */
import type { DragEvent } from "react";
import type { MountEntry, MountTreeEntry } from "../../types.ts";
import { ElementIcon, UiIcon } from "../../components/icons.tsx";
import {
  entryKey,
  formatBytes,
  parentFolderOf,
  resolveEntryMediaKind,
} from "./resource-tree-state.ts";

export function FolderSvg({ open = false, size = 14 }: { open?: boolean; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={open ? "#F5D27A" : "#EBC25E"}
      stroke="#A16207"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flex: "none" }}
    >
      {open ? (
        <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v1H5.5a2 2 0 0 0-1.9 1.4L2.5 18A2 2 0 0 0 4.4 20h14.4a2 2 0 0 0 1.9-1.4L22 12H6" />
      ) : (
        <path d="M3 6a2 2 0 0 1 2-2h4.2l2 2H19a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6z" />
      )}
    </svg>
  );
}

export interface ResourceMediaPaneProps {
  L: (zh: string, en: string) => string;
  allRoots: MountEntry[];
  selectedAlias: string;
  setSelectedAlias: (alias: string) => void;
  mediaSubPath: string;
  setMediaSubPath: (path: string) => void;
  breadcrumbSegments: string[];
  includeSubdirs: boolean;
  setIncludeSubdirs: (updater: (v: boolean) => boolean) => void;
  mediaDirs: MountTreeEntry[];
  mediaFiles: MountTreeEntry[];
  mediaLoading: boolean;
  loading: boolean;
  hasActiveFilter: boolean;
  resetFilters: () => void;
  rawUrl: (alias: string, relativePath: string) => string | null;
  onDragStart: (event: DragEvent<HTMLElement>, alias: string, entry: MountTreeEntry) => void;
  openEntry: (entry: MountTreeEntry, alias: string) => Promise<void>;
}

export function ResourceMediaPane({
  L,
  allRoots,
  selectedAlias,
  setSelectedAlias,
  mediaSubPath,
  setMediaSubPath,
  breadcrumbSegments,
  includeSubdirs,
  setIncludeSubdirs,
  mediaDirs,
  mediaFiles,
  mediaLoading,
  loading,
  hasActiveFilter,
  resetFilters,
  rawUrl,
  onDragStart,
  openEntry,
}: ResourceMediaPaneProps) {
  return (
    <div className="resource-media-shell">
      <div className="resource-media-nav">
        <div className="resource-media-roots">
          {allRoots.map((root) => (
            <button
              key={root.alias}
              type="button"
              className={`resource-chip-btn ${selectedAlias === root.alias ? "active" : ""}`}
              onClick={() => {
                setSelectedAlias(root.alias);
                setMediaSubPath("");
              }}
            >
              @{root.alias}
            </button>
          ))}
        </div>
        <div className="resource-breadcrumb-bar" data-testid="media-breadcrumb">
          <div className="resource-breadcrumbs">
            <button
              type="button"
              className={`resource-crumb ${mediaSubPath === "" ? "current" : ""}`}
              onClick={() => setMediaSubPath("")}
            >
              @{selectedAlias}
            </button>
            {breadcrumbSegments.map((seg, idx) => {
              const target = breadcrumbSegments.slice(0, idx + 1).join("/");
              const isLast = idx === breadcrumbSegments.length - 1;
              return (
                <span key={target} className="resource-crumb-wrap">
                  <span className="resource-crumb-sep">/</span>
                  <button
                    type="button"
                    className={`resource-crumb ${isLast ? "current" : ""}`}
                    onClick={() => setMediaSubPath(target)}
                  >
                    {seg}
                  </button>
                </span>
              );
            })}
          </div>
          <button
            type="button"
            className={`resource-subdirs-btn ${includeSubdirs ? "active" : ""}`}
            data-testid="media-include-subdirs"
            title={
              includeSubdirs
                ? L("当前展开全部子目录（点击改回仅看本层）", "Showing all subfolders (click for current folder only)")
                : L("仅看当前文件夹（点击展开子目录全量素材）", "Current folder only (click to include subfolders)")
            }
            onClick={() => setIncludeSubdirs((v) => !v)}
          >
            {includeSubdirs ? (
              <>
                <UiIcon name="check-circle" size={10} /> {L("含子目录", "Include Subdirs")}
              </>
            ) : (
              <>
                <UiIcon name="circle" size={10} /> {L("仅本层", "Current Only")}
              </>
            )}
          </button>
        </div>
      </div>

      <div className="resource-media-grid" data-testid="media-grid">
        {mediaDirs.map((dir) => (
          <button
            key={entryKey(selectedAlias, dir.relativePath)}
            type="button"
            className="resource-media-card folder"
            data-testid={`media-folder-${selectedAlias}-${dir.relativePath.replace(/[\\/]/g, "-")}`}
            onClick={() => setMediaSubPath(dir.relativePath)}
            title={L(`进入文件夹：${dir.relativePath}`, `Open folder: ${dir.relativePath}`)}
          >
            <div className="resource-media-folder-icon">
              <FolderSvg size={28} />
            </div>
            <span className="resource-media-name">{dir.name}</span>
          </button>
        ))}
        {mediaFiles.map((entry) => {
          const src = rawUrl(selectedAlias, entry.relativePath);
          const subDir = includeSubdirs ? parentFolderOf(entry.relativePath) : "";
          const resolvedKind = resolveEntryMediaKind(entry);
          return (
            <button
              type="button"
              key={entryKey(selectedAlias, entry.relativePath)}
              className={`resource-media-card ${resolvedKind}`}
              data-testid={`media-card-${selectedAlias}-${entry.relativePath.replace(/[\\/]/g, "-")}`}
              draggable
              onDragStart={(event) => onDragStart(event as unknown as DragEvent<HTMLElement>, selectedAlias, entry)}
              onClick={() => void openEntry(entry, selectedAlias)}
              title={L(`${entry.uri} · 点击预览或拖入画布`, `${entry.uri} · Click to preview or drag to canvas`)}
            >
              {resolvedKind === "image" && src ? (
                <img src={src} alt={entry.name} loading="lazy" draggable={false} />
              ) : (
                <span className="resource-media-fallback">
                  <ElementIcon
                    name={resolvedKind === "video" ? "video" : resolvedKind === "audio" ? "audio" : "file"}
                    size={26}
                  />
                </span>
              )}
              {resolvedKind === "video" && <span className="resource-video-badge">VIDEO</span>}
              {subDir && (
                <span className="resource-subpath-badge" title={subDir}>
                  {subDir}
                </span>
              )}
              <span className="resource-media-name">{entry.name}</span>
            </button>
          );
        })}
        {mediaLoading && mediaDirs.length === 0 && mediaFiles.length === 0 && (
          <p className="resource-empty" style={{ gridColumn: "1 / -1" }}>
            {L("正在扫描当前目录素材…", "Scanning folder media…")}
          </p>
        )}
        {mediaDirs.length === 0 &&
          mediaFiles.length === 0 &&
          !loading &&
          !mediaLoading &&
          (hasActiveFilter ? (
            <div className="resource-empty" data-testid="resource-empty-filter" style={{ gridColumn: "1 / -1" }}>
              <p style={{ margin: "0 0 8px" }}>{L("没有匹配当前筛选条件的文件", "No files match the current filter")}</p>
              <button
                type="button"
                className="btn small"
                data-testid="resource-reset-filter-btn"
                onClick={resetFilters}
              >
                {L("一键重置筛选", "Reset Filters")}
              </button>
            </div>
          ) : (
            <p className="resource-empty" style={{ gridColumn: "1 / -1" }}>
              {L("当前目录暂无图片 / 视频 / 音频素材。", "No image, video, or audio assets in this folder.")}
            </p>
          ))}
      </div>
    </div>
  );
}

export interface ResourceLightboxState {
  alias: string;
  entry: MountTreeEntry;
  src?: string;
  text?: string;
}

export function ResourceLightbox({
  lightbox,
  onClose,
  L,
}: {
  lightbox: ResourceLightboxState;
  onClose: () => void;
  L: (zh: string, en: string) => string;
}) {
  return (
    <div
      className="resource-lightbox modal-backdrop"
      data-testid="resource-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={L(`预览 ${lightbox.entry.name}`, `Preview ${lightbox.entry.name}`)}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="resource-lightbox-panel">
        <header>
          <div>
            <span className="eyebrow">MOUNT PREVIEW · @{lightbox.alias}</span>
            <b>{lightbox.entry.name}</b>
          </div>
          <button type="button" className="icon-btn" aria-label={L("关闭预览", "Close preview")} onClick={onClose}>
            <UiIcon name="close" size={11} />
          </button>
        </header>
        <div className="resource-lightbox-body">
          {lightbox.entry.mediaKind === "image" &&
            (lightbox.src ? (
              <img src={lightbox.src} alt={lightbox.entry.name} />
            ) : (
              <p className="resource-empty">{L("当前模式无法加载原图预览。", "Image preview unavailable in current mode.")}</p>
            ))}
          {lightbox.entry.mediaKind === "video" &&
            (lightbox.src ? (
              <video src={lightbox.src} controls autoPlay playsInline />
            ) : (
              <p className="resource-empty">{L("当前模式无法播放视频预览。", "Video preview unavailable in current mode.")}</p>
            ))}
          {lightbox.text !== undefined && <pre className="resource-text-preview">{lightbox.text}</pre>}
          {lightbox.entry.mediaKind === "audio" &&
            (lightbox.src ? (
              <audio src={lightbox.src} controls autoPlay />
            ) : (
              <p className="resource-empty">{L("当前模式无法播放音频预览。", "Audio preview unavailable in current mode.")}</p>
            ))}
        </div>
        <footer className="mono">
          {lightbox.entry.uri}
          {lightbox.entry.sizeBytes !== undefined ? ` · ${formatBytes(lightbox.entry.sizeBytes)}` : ""}
        </footer>
      </div>
    </div>
  );
}
