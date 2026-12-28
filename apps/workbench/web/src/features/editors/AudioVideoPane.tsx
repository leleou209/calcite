/**
 * 音视频播放器面板（迁自 WorkbenchEditorModal.tsx，U10 内部拆分）。
 */
import { useEffect, useRef, useState } from "react";
import { CroppedVideoPlayer } from "../../components/CroppedVideoPlayer.tsx";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { formatEditorBytes, type EditorTab } from "./editor-modal-types.ts";

export function AudioVideoPane({ tab }: { tab: EditorTab }) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [rate, setRate] = useState(1);
  const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null);

  useEffect(() => {
    if (mediaRef.current) mediaRef.current.playbackRate = rate;
  }, [rate]);

  return (
    <div className="editor-media-pane" data-testid="editor-av-pane">
      <div className="editor-media-toolbar">
        <div className="editor-media-group">
          <span className="eyebrow" style={{ margin: 0 }}>{tab.kind === "video" ? "VIDEO PLAYER" : "AUDIO PLAYER"}</span>
        </div>
        <div className="editor-media-group">
          <span style={{ fontSize: 11, color: "var(--text-3)" }}>{L("倍速", "Speed")}</span>
          {[0.5, 1, 1.5, 2].map((r) => (
            <button key={r} type="button" className={`btn tiny ${rate === r ? "primary" : ""}`} onClick={() => setRate(r)}>
              {r}×
            </button>
          ))}
        </div>
      </div>
      <div className="editor-image-stage">
        {tab.kind === "video" && tab.mediaUrl ? (
          <CroppedVideoPlayer src={tab.mediaUrl} rate={rate} />
        ) : tab.kind === "audio" && tab.mediaUrl ? (
          <div style={{ width: "min(520px, 90%)", padding: 24, background: "var(--surface-1)", color: "var(--text-1)", borderRadius: 12, border: "1px solid var(--border)" }}>
            <p style={{ margin: "0 0 12px", fontWeight: 600, display: "flex", alignItems: "center", gap: 6 }}>
              <UiIcon name="headphones" size={14} /> {tab.title}
            </p>
            <audio ref={(el) => { mediaRef.current = el; }} src={tab.mediaUrl} controls style={{ width: "100%" }} />
          </div>
        ) : (
          <p className="resource-empty">{L("无法加载媒体流", "Unable to load media stream")}</p>
        )}
      </div>
      <div className="editor-media-meta mono">
        <span>{tab.uri ?? tab.title}</span>
        {tab.sizeBytes !== undefined && <span>{formatEditorBytes(tab.sizeBytes)}</span>}
      </div>
    </div>
  );
}
