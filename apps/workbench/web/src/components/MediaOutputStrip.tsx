/**
 * UX-P2-5 · Unified Inline Media / Video / Audio Preview Strip + 1-Click Replay.
 * Used in BottomConsole `vars` tab and Delivery node cards so generated images/videos
 * can be inspected and played directly inline without extra modal hops.
 */
import { UiIcon } from "./icons.tsx";
import { openMediaLightbox } from "../lib/media-preview.ts";
import { resolveMediaUrl } from "../lib/media-url.ts";
import { pickLocale, type LocaleId } from "../lib/i18n.ts";
import type { MediaAttachment } from "../types.ts";

export interface MediaOutputStripAttachment {
  id?: string;
  kind: string;
  uri: string;
  name?: string;
}

export interface MediaOutputStripProps {
  attachments: readonly MediaOutputStripAttachment[];
  baseUrl?: string;
  mediaTicket?: string;
  graphId?: string;
  nodeUid: string;
  nodeLabel?: string;
  locale: LocaleId;
  compact?: boolean;
  replaying?: boolean;
  onReplayFromHere?: () => void;
}

function resolveAttachmentSrc(
  att: MediaOutputStripAttachment,
  baseUrl?: string,
  mediaTicket?: string,
  graphId?: string,
): string | null {
  if (/^(https?:|data:|blob:)/i.test(att.uri)) return att.uri;
  return resolveMediaUrl(att.uri, {
    baseUrl: baseUrl || (typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:19420"),
    ...(mediaTicket ? { ticket: mediaTicket } : {}),
    ...(graphId ? { graphId } : {}),
  });
}

export function MediaOutputStrip({
  attachments,
  baseUrl,
  mediaTicket,
  graphId,
  nodeUid,
  nodeLabel,
  locale,
  compact = false,
  replaying = false,
  onReplayFromHere,
}: MediaOutputStripProps) {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const resolved = attachments
    .map((att) => ({ att, url: resolveAttachmentSrc(att, baseUrl, mediaTicket, graphId) }))
    .filter((item): item is { att: MediaOutputStripAttachment; url: string } => Boolean(item.url));

  const videos = resolved.filter((r) => r.att.kind === "video");
  const images = resolved.filter((r) => r.att.kind === "image");
  const audios = resolved.filter((r) => r.att.kind === "audio");

  if (videos.length === 0 && images.length === 0 && audios.length === 0 && !onReplayFromHere) {
    return null;
  }

  return (
    <div className="ux2-media-strip nodrag nopan" data-testid={`media-output-strip-${nodeUid}`}>
      {videos.map((item, idx) => (
        <div key={item.att.id || `${item.att.uri}-${idx}`} className="ux2-media-thumb-card">
          <video
            src={item.url}
            controls
            playsInline
            preload="metadata"
            data-testid={`media-strip-video-${nodeUid}-${idx}`}
            className="ux2-media-video-player"
            onMouseDown={(e) => e.stopPropagation()}
          />
          <span className="ux2-media-thumb-caption" title={item.att.uri}>
            <UiIcon name="film" size={10} /> {item.att.name ?? item.att.uri}
          </span>
        </div>
      ))}

      {audios.map((item, idx) => (
        <div key={item.att.id || `${item.att.uri}-${idx}`} className="ux2-media-thumb-card" style={{ padding: 6 }}>
          <audio
            src={item.url}
            controls
            preload="metadata"
            data-testid={`media-strip-audio-${nodeUid}-${idx}`}
            className="ux2-media-audio-player"
            onMouseDown={(e) => e.stopPropagation()}
          />
          <span className="ux2-media-thumb-caption" title={item.att.uri}>
            <UiIcon name="audio-wave" size={10} /> {item.att.name ?? item.att.uri}
          </span>
        </div>
      ))}

      {images.length > 0 && !compact && (
        <div className="ux2-media-strip-grid">
          {images.slice(0, 6).map((item, idx) => (
            <div key={item.att.id || `${item.att.uri}-${idx}`} className="ux2-media-thumb-card">
              <button
                type="button"
                className="ux2-media-thumb-btn"
                data-testid={`media-strip-img-${nodeUid}-${idx}`}
                onClick={(e) => {
                  e.stopPropagation();
                  openMediaLightbox({
                    src: item.url,
                    title: item.att.name ?? nodeLabel ?? nodeUid,
                    kind: "image",
                    nodeUid,
                  });
                }}
              >
                <img
                  src={item.url}
                  alt={item.att.name ?? nodeLabel ?? ""}
                  className="ux2-media-thumb-img"
                  loading="lazy"
                />
              </button>
              <span className="ux2-media-thumb-caption" title={item.att.uri}>
                {item.att.name ?? item.att.uri}
              </span>
            </div>
          ))}
        </div>
      )}

      {onReplayFromHere && (
        <div className="ux2-media-strip-actions">
          <button
            type="button"
            className="btn tiny"
            data-testid={`media-strip-replay-${nodeUid}`}
            disabled={replaying}
            onClick={onReplayFromHere}
          >
            <UiIcon name="play" size={10} />
            <span>{replaying ? L("重跑中…", "Replaying…") : L("从此步重跑下游", "Replay From Here")}</span>
          </button>
        </div>
      )}
    </div>
  );
}
