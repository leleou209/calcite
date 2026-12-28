/**
 * U04 Layer 4 · Drag-and-drop MIME constants, URL extraction, and media payload helpers.
 */
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import type { MediaAttachmentKind } from "../../../types.ts";

const MOUNT_ITEM_MIME = "application/calcite-mount-item";
const PREFAB_MIME = "application/calcite-prefab";

/**
 * 从拖拽 DataTransfer 中提取合法的 http(s) 网页 URL：
 * - 优先解析 `text/uri-list`（按 RFC 2483 跳过 `#` 注释行与空行）；
 * - 其次解析 `text/plain`（仅匹配单行 `/^https?:\/\/\S+$/i`）；
 * - 严格拒绝 `javascript:`、`file:`、`data:`、方解石自身本地媒体资源接口 URL（`/mounts/raw`、`/api/mounts/`、`/api/assets/` 等）及非 URL 文本。
 */
export function extractDroppedWebUrl(
  dataTransferLike: { getData(type: string): string } | null | undefined,
): string | null {
  if (!dataTransferLike || typeof dataTransferLike.getData !== "function") return null;
  const candidates: string[] = [];
  const uriList = String(dataTransferLike.getData("text/uri-list") ?? "");
  if (uriList.trim()) {
    for (const rawLine of uriList.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      candidates.push(line);
    }
  }
  const plain = String(dataTransferLike.getData("text/plain") ?? "").trim();
  if (plain && !/[\r\n]/.test(plain)) {
    candidates.push(plain);
  }
  for (const candidate of candidates) {
    if (!/^https?:\/\/\S+$/i.test(candidate)) continue;
    try {
      const parsed = new URL(candidate);
      if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname) {
        const host = parsed.hostname.toLowerCase();
        const isLocalHost = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
        const isSameOrigin = typeof window !== "undefined" && parsed.origin === window.location.origin;
        const isInternalMediaPath = /^\/(?:api\/(?:mounts|assets)\/|mounts\/(?:raw|thumbnail)|assets\/)/i.test(
          parsed.pathname,
        );
        if ((isLocalHost || isSameOrigin) && isInternalMediaPath) {
          continue;
        }
        return candidate;
      }
    } catch (err) {
      console.debug("[canvas-dnd] ignore malformed dropped URL:", err);
    }
  }
  return null;
}

function hostnameLabelFromUrl(rawUrl: string, locale: LocaleId = "zh-CN"): string {
  const fallback = pickLocale(locale, "网页资源", "Web Source");
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname || fallback;
  } catch {
    return fallback;
  }
}

interface MountDropPayload {
  uri?: string;
  name?: string;
  kind?: MediaAttachmentKind;
  mimeType?: string;
  sizeBytes?: number;
  sha256?: string;
  text?: string;
  relativePath?: string;
  alias?: string;
}

function mediaKindFromName(name: string, mimeType?: string): MediaAttachmentKind {
  const mime = (mimeType ?? "").toLowerCase();
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("text/") || mime.includes("json") || mime.includes("markdown")) return "text";
  const ext = name.toLowerCase().split(".").pop() ?? "";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif"].includes(ext)) return "image";
  if (["mp4", "webm", "mov", "mkv", "avi"].includes(ext)) return "video";
  if (["mp3", "wav", "ogg", "m4a", "flac"].includes(ext)) return "audio";
  if (["txt", "md", "markdown", "json", "yaml", "yml", "csv", "ts", "tsx", "js", "py"].includes(ext)) return "text";
  return "file";
}

function mimeFromName(name: string): string {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  const map: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    svg: "image/svg+xml",
    avif: "image/avif",
    mp4: "video/mp4",
    webm: "video/webm",
    mov: "video/quicktime",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    ogg: "audio/ogg",
    txt: "text/plain",
    md: "text/markdown",
    json: "application/json",
    yaml: "text/yaml",
    yml: "text/yaml",
    csv: "text/csv",
  };
  return map[ext] ?? "application/octet-stream";
}


export { MOUNT_ITEM_MIME, PREFAB_MIME, hostnameLabelFromUrl, mediaKindFromName, mimeFromName, type MountDropPayload };
