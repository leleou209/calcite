/**
 * Always-visible external disk-conflict banner for all 4 rich document surfaces
 * (Markdown Rich/Preview, CSV Table, Structured JSON/YAML/TOML Tree, SVG/HTML Preview).
 * Mounted directly below `.doc-toolbar` whenever `diskConflict !== null` and the rich/preview pane is active.
 */
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import type { EditorDiskConflict } from "./editor-buffer-store.ts";

export interface RichDiskConflictBannerProps {
  conflict: EditorDiskConflict | null;
  visible: boolean;
  onReloadDisk: () => void;
  onKeepDraft: () => void;
  onSwitchToSource: () => void;
}

export function RichDiskConflictBanner(props: RichDiskConflictBannerProps) {
  const { conflict, visible, onReloadDisk, onKeepDraft, onSwitchToSource } = props;
  const [locale] = useLocale();
  if (!conflict || !visible) return null;
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  return (
    <div className="ide-large-file-banner" data-testid="rich-disk-conflict-banner" role="alert">
      <div className="ide-large-file-banner-main">
        <span className="ide-large-file-banner-icon">
          <UiIcon name="alert" size={13} />
        </span>
        <span>
          {L(
            "磁盘文件已被外部修改，已暂停保存以防覆盖。请选择处理方式：",
            "File changed externally on disk; save paused to prevent overwrite:",
          )}
        </span>
      </div>
      <div className="ide-editor-toolbar">
        <button
          type="button"
          className="ide-btn-chip solid"
          data-testid="rich-conflict-reload-btn"
          onClick={onReloadDisk}
        >
          <span>{L("加载磁盘最新版", "Reload Disk")}</span>
        </button>
        <button
          type="button"
          className="ide-btn-chip"
          data-testid="rich-conflict-keep-btn"
          onClick={onKeepDraft}
        >
          <span>{L("保留我的草稿", "Keep Draft")}</span>
        </button>
        <button
          type="button"
          className="ide-btn-chip"
          data-testid="rich-conflict-source-btn"
          onClick={onSwitchToSource}
        >
          <span>{L("切到源码对比", "Switch to Source")}</span>
        </button>
      </div>
    </div>
  );
}
