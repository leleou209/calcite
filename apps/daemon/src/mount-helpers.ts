/**
 * Wave 2B · 多目录挂载路径安全、MIME/附件构造、原子写与 UTF-8 截断辅助函数（拆自 `mount-registry.ts`）。
 */
import { createHash } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { assertSafeFileComponent, assertSafeId, assertSafeRelativePath, type MountTreeEntry } from "@calcite/contract";
import type {
  MediaAttachment,
  MediaAttachmentKind,
  MountAccess,
  MountEntry,
  MountKind,
  MountVcsStrategy,
} from "@calcite/rpc";

// ── 领域错误（code 映射到 protocol-v2 的 httpStatus）──
export type MountDomainCode =
  | "INVALID_ARGUMENT"
  | "ALREADY_EXISTS"
  | "RESOURCE_NOT_FOUND"
  | "FORBIDDEN"
  | "UNPROCESSABLE_ENTITY";

export class MountError extends Error {
  readonly code: MountDomainCode;
  readonly httpStatus: number;
  constructor(code: MountDomainCode, message: string) {
    super(message);
    this.name = "MountError";
    this.code = code;
    this.httpStatus =
      code === "INVALID_ARGUMENT"
        ? 400
        : code === "ALREADY_EXISTS"
          ? 409
          : code === "RESOURCE_NOT_FOUND"
            ? 404
            : code === "FORBIDDEN"
              ? 403
              : 422;
  }
}

// ── 别名与保留名 ──
export const ALIAS_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RESERVED_ALIASES = new Set(["workspace", "artifacts"]);
const WINDOWS_RESERVED_DEVICE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

export function assertSafeMountAlias(alias: string): void {
  if (typeof alias !== "string" || !ALIAS_RE.test(alias)) {
    throw new MountError("INVALID_ARGUMENT", `非法挂载别名（需 /^[a-z0-9][a-z0-9_-]{0,31}$/）：${JSON.stringify(alias)}`);
  }
  if (RESERVED_ALIASES.has(alias) || WINDOWS_RESERVED_DEVICE.test(alias)) {
    throw new MountError("INVALID_ARGUMENT", `保留挂载别名：${alias}`);
  }
}

// ── 媒体类型与 MIME 映射 ──
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "avif", "ico", "heic", "heif", "tif", "tiff", "jfif"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "mkv", "avi", "m4v"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "m4a", "flac", "aac"]);
const TEXT_EXTS = new Set([
  "md", "txt", "json", "csv", "log", "yaml", "yml", "toml", "html", "htm", "css",
  "js", "mjs", "ts", "tsx", "jsx", "py", "rs", "go", "java", "c", "h", "cpp", "hpp",
  "sh", "bat", "ps1", "xml", "sql", "env",
]);

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".bmp": "image/bmp", ".svg": "image/svg+xml", ".avif": "image/avif",
  ".ico": "image/x-icon", ".heic": "image/heic", ".heif": "image/heif",
  ".tif": "image/tiff", ".tiff": "image/tiff", ".jfif": "image/jpeg",
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo", ".m4v": "video/x-m4v",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".m4a": "audio/mp4",
  ".flac": "audio/flac", ".aac": "audio/aac", ".opus": "audio/opus",
  ".md": "text/markdown; charset=utf-8", ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8", ".csv": "text/csv; charset=utf-8",
  ".log": "text/plain; charset=utf-8", ".yaml": "text/yaml; charset=utf-8",
  ".yml": "text/yaml; charset=utf-8", ".toml": "text/plain; charset=utf-8",
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".cjs": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm", ".woff": "font/woff", ".woff2": "font/woff2",
  ".ttf": "font/ttf", ".otf": "font/otf", ".glb": "model/gltf-binary", ".gltf": "model/gltf+json",
  ".ts": "text/plain; charset=utf-8",
  ".tsx": "text/plain; charset=utf-8", ".jsx": "text/plain; charset=utf-8",
  ".py": "text/x-python; charset=utf-8", ".rs": "text/plain; charset=utf-8",
  ".go": "text/plain; charset=utf-8", ".java": "text/plain; charset=utf-8",
  ".sh": "application/x-sh", ".bat": "application/bat", ".ps1": "application/powershell",
  ".xml": "application/xml", ".pdf": "application/pdf",
};

export function mediaKindOf(fileName: string): MountTreeEntry["mediaKind"] {
  const ext = extname(fileName).slice(1).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return "image";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  if (TEXT_EXTS.has(ext)) return "text";
  return "other";
}

export function mimeTypeOf(fileName: string): string {
  return MIME_BY_EXT[extname(fileName).toLowerCase()] ?? "application/octet-stream";
}

export function attachmentKindOf(fileName: string): MediaAttachmentKind {
  const kind = mediaKindOf(fileName);
  return kind === "image" || kind === "video" || kind === "audio" || kind === "text" ? kind : "file";
}

export function sanitizeFileName(name: string): string {
  const cleaned = name
    .replace(/[<>:"|?*\\/\u0000-\u001f]/g, "_")
    .replace(/[. ]+$/g, "")
    .slice(0, 80);
  const base = cleaned.split(".")[0] ?? "";
  const safe = WINDOWS_RESERVED_DEVICE.test(base) ? `_${cleaned}` : cleaned;
  return safe.length > 0 ? safe : "asset";
}

export function makeAttachment(input: {
  uri: string;
  name: string;
  mimeType: string;
  kind: MediaAttachmentKind;
  sha256: string;
  sizeBytes: number;
}): MediaAttachment {
  return {
    id: `att_${input.sha256.slice(0, 16)}`,
    kind: input.kind,
    uri: input.uri,
    mimeType: input.mimeType,
    name: input.name,
    sha256: input.sha256,
    sizeBytes: input.sizeBytes,
  };
}

export function detectPastedImageFormat(buf: Buffer): { mimeType: string; ext: string } | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mimeType: "image/png", ext: ".png" };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: "image/jpeg", ext: ".jpg" };
  }
  if (buf.length >= 6 && (buf.subarray(0, 6).toString("ascii") === "GIF87a" || buf.subarray(0, 6).toString("ascii") === "GIF89a")) {
    return { mimeType: "image/gif", ext: ".gif" };
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return { mimeType: "image/webp", ext: ".webp" };
  }
  return null;
}

// ── 权限与参数规范化 ──
const ACCESS_RANK: Record<MountAccess, number> = { readonly: 0, readwrite: 1 };

export function minAccess(a: MountAccess, b: MountAccess): MountAccess {
  return ACCESS_RANK[a] <= ACCESS_RANK[b] ? a : b;
}

export function normalizeAccess(value: unknown): MountAccess {
  if (value === undefined) return "readonly";
  if (value === "readonly" || value === "readwrite") return value;
  throw new MountError("INVALID_ARGUMENT", `非法 access（只接受 readonly / readwrite）：${JSON.stringify(value)}`);
}

export function normalizeKind(value: unknown): MountKind {
  if (value === undefined) return "folder";
  if (value === "repo" || value === "media" || value === "docs" || value === "folder") return value;
  throw new MountError("INVALID_ARGUMENT", `非法 kind（repo / media / docs / folder）：${JSON.stringify(value)}`);
}

export function normalizeVcsStrategy(value: unknown): MountVcsStrategy | undefined {
  if (value === undefined) return undefined;
  if (value === "worktree" || value === "copy-fallback" || value === "direct") return value;
  throw new MountError("INVALID_ARGUMENT", `非法 vcsStrategy：${JSON.stringify(value)}`);
}

export function normalizeStringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new MountError("INVALID_ARGUMENT", `${label} 必须是数组`);
  return value.map((v) => {
    if (typeof v !== "string") throw new MountError("INVALID_ARGUMENT", `${label} 元素必须是字符串`);
    return v;
  });
}

// ── 挂载相对路径（含 Windows ADS 拦截）与 URI 解析 ──
export function assertSafeMountRel(rel: string): void {
  if (typeof rel !== "string") throw new MountError("INVALID_ARGUMENT", "相对路径必须是字符串");
  if (rel.includes("\0")) throw new MountError("INVALID_ARGUMENT", "相对路径含空字符");
  if (rel.includes(":")) throw new MountError("INVALID_ARGUMENT", `相对路径含 Windows ADS 分隔符 ':'：${JSON.stringify(rel)}`);
  if (rel.length === 0) return;
  try {
    assertSafeRelativePath(rel, "relativePath");
  } catch (err) {
    throw new MountError("INVALID_ARGUMENT", (err as Error).message);
  }
}

export function parseMountUri(uri: string): { alias: string; rel: string } | undefined {
  if (typeof uri !== "string" || uri.length === 0) return undefined;
  let rest: string;
  if (uri.startsWith("@")) rest = uri.slice(1);
  else if (uri.startsWith("mount://")) rest = uri.slice("mount://".length);
  else return undefined;
  const slash = rest.indexOf("/");
  if (slash < 0) return undefined;
  const alias = rest.slice(0, slash);
  const rel = rest.slice(slash + 1);
  if (!ALIAS_RE.test(alias)) return undefined;
  return { alias, rel };
}

export function isMountEntryLike(value: unknown): value is MountEntry {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.alias === "string" && typeof v.path === "string" && typeof v.access === "string";
}

/** 裁掉截断边界上未闭合的 UTF-8 多字节序列尾部，防止中文被拦腰切出乱码替换符。 */
export function trimIncompleteUtf8Tail(slice: Buffer): Buffer {
  if (slice.length === 0) return slice;
  let leadIdx = slice.length - 1;
  let steps = 0;
  while (leadIdx > 0 && steps < 3 && (slice[leadIdx]! & 0xc0) === 0x80) {
    leadIdx -= 1;
    steps += 1;
  }
  const lead = slice[leadIdx]!;
  if ((lead & 0x80) !== 0) {
    const expectedLen =
      (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 0;
    if (expectedLen === 0 || slice.length - leadIdx < expectedLen) {
      return slice.subarray(0, leadIdx);
    }
  }
  return slice;
}

/** 原子写 0600：唯一临时名 + rename，Windows 句柄占用小步重试。 */
export function writeTextAtomic0600(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tmp, data, { mode: 0o600 });
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      renameSync(tmp, path);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES") {
        try { rmSync(tmp, { force: true }); } catch { /* 忽略 */ }
        throw err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
    }
  }
  try { rmSync(tmp, { force: true }); } catch { /* 忽略 */ }
  throw new Error(`原子写失败：${path}`);
}

/** 解码粘贴的 base64 图片并原子落盘到图谱 `assets/` 目录。 */
export function savePastedImageAsset(
  workspaceDir: string,
  graphId: string,
  rawBase64: string,
  rawNameInput: unknown,
): MediaAttachment {
  const cleaned = rawBase64.replace(/^data:[^;,]+;base64,/i, "").replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/=]+$/.test(cleaned)) {
    throw new MountError("INVALID_ARGUMENT", "dataBase64 包含非法字符");
  }
  const buf = Buffer.from(cleaned, "base64");
  if (buf.length === 0) throw new MountError("INVALID_ARGUMENT", "粘贴图片内容为空");
  if (buf.length > 12 * 1024 * 1024) throw new MountError("UNPROCESSABLE_ENTITY", "粘贴图片体积超过 12 MiB 上限");
  const detected = detectPastedImageFormat(buf);
  if (!detected) throw new MountError("UNPROCESSABLE_ENTITY", "仅支持 PNG / JPEG / WebP / GIF 格式的图片粘贴");
  const rawName = typeof rawNameInput === "string" && rawNameInput.trim() ? basename(rawNameInput.trim()) : `pasted-image${detected.ext}`;
  const sanitizedBase = sanitizeFileName(rawName).replace(/\.[a-z0-9]{1,6}$/i, "") || "pasted-image";
  const finalDisplayName = `${sanitizedBase}${detected.ext}`;
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const fileName = `${sha256.slice(0, 12)}-${finalDisplayName}`;
  const assetsDir = join(workspaceDir, ".calcite", "graphs", graphId, "assets");
  mkdirSync(assetsDir, { recursive: true });
  assertSafeFileComponent(fileName, "素材文件名");
  writeFileSync(join(assetsDir, fileName), buf);
  return makeAttachment({ uri: `assets/${fileName}`, name: finalDisplayName, mimeType: detected.mimeType, kind: "image", sha256, sizeBytes: buf.length });
}

/** 外部 readwrite 仓库的隔离 Worktree 根：`<workspaceDir>/.calcite/worktrees/mounts/<alias>/<runId>/<nodeUid>`。 */
export function resolveExternalWorktreeRoot(workspaceDir: string, alias: string, runId: string, nodeUid: string): string {
  assertSafeMountAlias(alias);
  assertSafeId(runId, "runId");
  assertSafeId(nodeUid, "nodeUid");
  return join(resolve(workspaceDir), ".calcite", "worktrees", "mounts", alias, runId, nodeUid);
}
