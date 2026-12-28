/**
 * Lightweight shared contract & helpers for RunMediaGalleryPane and FlowCanvas pinning.
 * Kept separate from `RunMediaGalleryPane.tsx` so the gallery component stays 100% lazy-chunked.
 */
import type { MediaAttachment } from "../../types.ts";

export type MediaGalleryFilter = "all" | "video" | "image" | "audio" | "doc";

export interface RunMediaAssetItem {
  key: string;
  runId: string;
  graphId: string;
  nodeUid: string;
  nodeLabel: string;
  name: string;
  uri: string;
  kind: Exclude<MediaGalleryFilter, "all">;
  mimeType?: string;
  sizeBytes?: number;
  createdAt: number;
  resolvedUrl?: string;
}

export const PIN_MEDIA_REFERENCE_EVENT = "calcite:pin-media-reference";

const VIDEO_RE = /\.(mp4|webm|mov|mkv|m4v)$/i;
const IMAGE_RE = /\.(png|jpe?g|webp|gif|svg|bmp|avif)$/i;
const AUDIO_RE = /\.(mp3|wav|ogg|m4a|flac|aac)$/i;

export function inferGalleryAssetKind(
  uri: string,
  mimeType?: string,
  attachmentKind?: MediaAttachment["kind"],
): Exclude<MediaGalleryFilter, "all"> {
  if (attachmentKind === "video" || attachmentKind === "image" || attachmentKind === "audio") {
    return attachmentKind;
  }
  const m = (mimeType ?? "").toLowerCase();
  if (m.startsWith("video/") || VIDEO_RE.test(uri)) return "video";
  if (m.startsWith("image/") || IMAGE_RE.test(uri)) return "image";
  if (m.startsWith("audio/") || AUDIO_RE.test(uri)) return "audio";
  return "doc";
}

export function resolveReferencePrefabForAsset(kind: Exclude<MediaGalleryFilter, "all">): string {
  if (kind === "video") return "builtin:source-video";
  if (kind === "image") return "builtin:source-image";
  if (kind === "audio") return "builtin:source-audio";
  return "builtin:source-file";
}
