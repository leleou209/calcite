/**
 * @calcite/daemon/modules/assistant —— 工作区文件读取、检索与多模态资产安全检查端口。
 *
 * 从 assistant-ports.ts 拆分而来（U06 · AG-06）。
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import {
  assertSafeId,
  assertSafeRelativePath,
  resolveWithin,
  type MediaAttachmentKind,
} from "@calcite/contract";
import type { AssistantInspectPorts } from "@calcite/copilot";
import { MountError, mediaKindOf, mimeTypeOf, type MountRegistry } from "../../mount-registry.ts";
import { sliceTextLines } from "../../text-slice.ts";

/** inspect_media_asset base64 预览上限（256 KiB）。 */
export const MAX_MEDIA_PREVIEW_BYTES = 256 * 1024;

const SECRET_FILE_NAMES = new Set([
  "auth.json",
  "tools-mcp.json",
  "daemon-token",
  "id_rsa",
  "id_ed25519",
  "secrets.json",
  "credentials.json",
]);

export function assertSafeAssetRelativeSegments(relPath: string): void {
  const norm = relPath.replace(/\\/g, "/");
  const segments = norm.split("/").filter(Boolean);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const lower = seg.toLowerCase();
    if (lower === ".git") {
      throw new MountError("FORBIDDEN", "禁止访问 .git 目录");
    }
    if (lower === ".calcite" && segments[i + 1]?.toLowerCase() === "agent") {
      throw new MountError("FORBIDDEN", "禁止访问 .calcite/agent 凭据目录");
    }
    if (
      SECRET_FILE_NAMES.has(lower) ||
      lower === ".env" ||
      lower.startsWith(".env.") ||
      lower.endsWith(".pem") ||
      lower.endsWith(".key")
    ) {
      throw new MountError("FORBIDDEN", `禁止访问敏感凭据文件：${seg}`);
    }
  }
}

export function attachmentKindOfFile(fileName: string): MediaAttachmentKind {
  const kind = mediaKindOf(fileName);
  if (kind === "image" || kind === "video" || kind === "audio" || kind === "text") return kind;
  return "file";
}

/** 轻量读取常见图片二进制头的宽高（零外部依赖）。 */
export function readImageDimensions(buf: Buffer, mimeType: string): { width?: number; height?: number } {
  if (mimeType === "image/png" && buf.length >= 24) {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
  }
  if (mimeType === "image/gif" && buf.length >= 10) {
    const header = buf.subarray(0, 6).toString("ascii");
    if (header === "GIF87a" || header === "GIF89a") {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
  }
  if (mimeType === "image/jpeg" && buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 < buf.length) {
      if (buf[offset] !== 0xff) break;
      const marker = buf[offset + 1]!;
      if (marker === 0xd9 || marker === 0xda) break;
      const segLen = buf.readUInt16BE(offset + 2);
      if (segLen < 2) break;
      if (marker >= 0xc0 && marker <= 0xc3 && offset + 9 <= buf.length) {
        return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
      }
      offset += 2 + segLen;
    }
  }
  if (
    mimeType === "image/webp" &&
    buf.length >= 30 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    const chunk = buf.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X") {
      const w = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
      const h = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
      return { width: w, height: h };
    }
    if (chunk === "VP8 " && buf.length >= 30) {
      return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
  }
  return {};
}

export interface ResolvedSafeAsset {
  exists: boolean;
  normalizedUri: string;
  name: string;
  realPath?: string;
}

export function resolveSafeMediaAsset(
  workspaceDir: string,
  mounts: MountRegistry,
  graphId: string,
  rawUri: string,
): ResolvedSafeAsset {
  const trimmed = rawUri.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new MountError("INVALID_ARGUMENT", "uri 必须是非空合法路径");
  }
  if (trimmed.startsWith("mount://") || trimmed.startsWith("@")) {
    const body = trimmed.startsWith("mount://") ? trimmed.slice("mount://".length) : trimmed.slice(1);
    const slash = body.indexOf("/");
    if (slash < 0) throw new MountError("INVALID_ARGUMENT", `非法的挂载 URI：${rawUri}`);
    const alias = body.slice(0, slash);
    const rel = body.slice(slash + 1);
    assertSafeRelativePath(rel, "uri");
    assertSafeAssetRelativeSegments(rel);
    const resolved = mounts.resolveUri(`mount://${alias}/${rel}`, "read", { allowNonExistent: true });
    if (!existsSync(resolved.realPath)) {
      return { exists: false, normalizedUri: resolved.uri, name: basename(rel) };
    }
    const st = statSync(resolved.realPath);
    if (!st.isFile()) throw new MountError("UNPROCESSABLE_ENTITY", `目标不是文件：${resolved.uri}`);
    return { exists: true, normalizedUri: resolved.uri, name: basename(resolved.realPath), realPath: resolved.realPath };
  }

  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || trimmed.includes(":")) {
    throw new MountError("FORBIDDEN", `禁止使用绝对路径或驱动器路径：${rawUri}`);
  }
  const norm = trimmed.replace(/\\/g, "/").replace(/^\.\//, "");
  assertSafeRelativePath(norm, "uri");
  assertSafeAssetRelativeSegments(norm);

  if (norm.startsWith("assets/")) {
    const assetRel = norm.slice("assets/".length);
    assertSafeRelativePath(assetRel, "assetPath");
    assertSafeId(graphId, "graphId");
    const assetsRoot = join(workspaceDir, ".calcite", "graphs", graphId, "assets");
    const candidate = resolveWithin(assetsRoot, assetRel);
    if (!existsSync(candidate)) {
      return { exists: false, normalizedUri: norm, name: basename(assetRel) };
    }
    const rootReal = realpathSync(assetsRoot);
    const realPath = realpathSync(candidate);
    resolveWithin(rootReal, realPath);
    const st = statSync(realPath);
    if (!st.isFile()) throw new MountError("UNPROCESSABLE_ENTITY", `目标不是文件：${norm}`);
    return { exists: true, normalizedUri: norm, name: basename(realPath), realPath };
  }

  const resolved = mounts.resolveUri(`mount://workspace/${norm}`, "read", { allowNonExistent: true });
  if (!existsSync(resolved.realPath)) {
    return { exists: false, normalizedUri: norm, name: basename(norm) };
  }
  const st = statSync(resolved.realPath);
  if (!st.isFile()) throw new MountError("UNPROCESSABLE_ENTITY", `目标不是文件：${norm}`);
  return { exists: true, normalizedUri: norm, name: basename(resolved.realPath), realPath: resolved.realPath };
}

/** W20-3：行号可信读取上限。 */
const LINE_TRUST_READ_BYTES = 8 * 1024 * 1024;

function truncateUtf8(text: string, maxBytes: number): string {
  const cut = Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8");
  return cut.endsWith("\uFFFD") ? cut.slice(0, -1) : cut;
}

export interface WorkspaceFileReaderDeps {
  mounts: MountRegistry;
}

export interface WorkspaceFileReaders {
  readWorkspaceFile(input: {
    alias: string;
    relativePath: string;
    startLine?: number;
    endLine?: number;
    maxBytes?: number;
  }): unknown;
  searchWorkspaceFiles(input: {
    alias?: string;
    query: string;
    subPath?: string;
    maxMatches?: number;
  }): unknown;
}

/** 全工作区检索 / 单文件读取（只读，不写盘）。 */
export function createWorkspaceFileReaders(deps: WorkspaceFileReaderDeps): WorkspaceFileReaders {
  const { mounts } = deps;

  const normalizeAlias = (raw?: string): string => (raw ?? "").trim().replace(/^@+/, "") || "workspace";

  const searchWorkspaceFiles = (input: {
    alias?: string;
    query: string;
    subPath?: string;
    maxMatches?: number;
  }) => {
    const alias = normalizeAlias(input.alias);
    const needle = input.query.trim().toLowerCase();
    if (!needle) return { alias, query: input.query, matches: [] };
    const maxMatches = Math.max(1, Math.min(100, input.maxMatches ?? 40));
    const isWorkspace = alias === "workspace";
    const tree = mounts.tree({
      alias,
      ...(input.subPath ? { subPath: input.subPath } : {}),
      depth: isWorkspace ? 4 : 3,
      ...(isWorkspace ? { includeCalcite: true } : {}),
    });
    const matches: Array<{ relativePath: string; uri: string; line: number; text: string }> = [];
    for (const entry of tree.entries) {
      if (matches.length >= maxMatches) break;
      if (entry.kind !== "file") continue;
      if (entry.mediaKind !== "text" && !entry.name.endsWith(".excalidraw")) continue;
      if (typeof entry.sizeBytes === "number" && entry.sizeBytes > 512 * 1024) continue;
      try {
        const read = mounts.readText({ alias, relativePath: entry.relativePath, maxBytes: LINE_TRUST_READ_BYTES });
        const lines = read.content.split(/\r?\n/);
        for (let i = 0; i < lines.length && matches.length < maxMatches; i++) {
          const line = lines[i]!;
          if (line.toLowerCase().includes(needle)) {
            matches.push({
              relativePath: entry.relativePath,
              uri: entry.uri,
              line: i + 1,
              text: line.trim().slice(0, 200),
            });
          }
        }
      } catch {
        /* 二进制或不可读文件跳过 */
      }
    }
    return { alias, query: input.query, matchCount: matches.length, matches };
  };

  const readWorkspaceFile = (input: {
    alias: string;
    relativePath: string;
    startLine?: number;
    endLine?: number;
    maxBytes?: number;
  }) => {
    const fullRead = mounts.readText({
      alias: normalizeAlias(input.alias),
      relativePath: input.relativePath,
      maxBytes: LINE_TRUST_READ_BYTES,
    });
    let text = fullRead.content;
    if (input.relativePath.toLowerCase().endsWith(".excalidraw")) {
      try {
        const parsed = JSON.parse(text) as { elements?: Array<Record<string, unknown>> };
        if (Array.isArray(parsed.elements)) {
          const texts = parsed.elements
            .filter((el) => !el.isDeleted && el.type === "text" && typeof el.text === "string")
            .map((el) => String(el.text).trim())
            .filter(Boolean);
          const shapes = parsed.elements.filter((el) => !el.isDeleted && el.type !== "text").length;
          text = `[Excalidraw 白板摘要 · ${shapes} 个图形元素]\n文字内容：\n${texts.map((t) => `- ${t}`).join("\n") || "（无文字）"}`;
        }
      } catch {
        /* 保留原文 */
      }
    }
    const slice = sliceTextLines(text, input.startLine, input.endLine);
    const maxBytes = Math.max(1, Math.min(LINE_TRUST_READ_BYTES, input.maxBytes ?? 64 * 1024));
    let content = slice.content;
    const contentTruncated = Buffer.byteLength(content, "utf8") > maxBytes;
    if (contentTruncated) content = truncateUtf8(content, maxBytes);
    return {
      uri: fullRead.uri,
      totalLines: slice.totalLines,
      startLine: slice.startLine,
      endLine: slice.endLine,
      truncated: fullRead.truncated || contentTruncated,
      ...(fullRead.truncated ? { fileTruncated: true, fileSizeBytes: fullRead.sizeBytes } : {}),
      ...(contentTruncated ? { contentTruncated: true, contentBytes: maxBytes } : {}),
      ...(slice.outOfRange ? { outOfRange: true, hint: slice.hint } : {}),
      content,
    };
  };

  return { readWorkspaceFile, searchWorkspaceFiles };
}

export function createInspectMediaAssetPort(
  workspaceDir: string,
  mounts: MountRegistry,
): NonNullable<AssistantInspectPorts["inspectMediaAsset"]> {
  return (input) => {
    const resolved = resolveSafeMediaAsset(workspaceDir, mounts, input.graphId, input.uri);
    const mimeType = mimeTypeOf(resolved.name);
    const kind = attachmentKindOfFile(resolved.name);
    if (!resolved.exists || !resolved.realPath) {
      return {
        uri: resolved.normalizedUri,
        exists: false,
        kind,
        mimeType,
        sizeBytes: 0,
      };
    }
    const st = statSync(resolved.realPath);
    const sizeBytes = st.size;
    const shouldReadBuf = kind === "image" || input.includeBase64Preview === true;
    let width: number | undefined;
    let height: number | undefined;
    let previewBase64: string | undefined;
    let previewTruncated = false;

    if (shouldReadBuf && sizeBytes <= MAX_MEDIA_PREVIEW_BYTES) {
      const buf = readFileSync(resolved.realPath);
      const dims = readImageDimensions(buf, mimeType);
      width = dims.width;
      height = dims.height;
      if (input.includeBase64Preview === true) {
        previewBase64 = buf.toString("base64");
      }
    } else if (shouldReadBuf) {
      if (kind === "image") {
        const fdBuf = readFileSync(resolved.realPath).subarray(0, 64 * 1024);
        const dims = readImageDimensions(fdBuf, mimeType);
        width = dims.width;
        height = dims.height;
      }
      if (input.includeBase64Preview === true) {
        previewTruncated = true;
      }
    }

    return {
      uri: resolved.normalizedUri,
      exists: true,
      kind,
      mimeType,
      sizeBytes,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(previewBase64 !== undefined ? { previewBase64 } : {}),
      ...(previewTruncated ? { previewTruncated: true, previewLimitBytes: MAX_MEDIA_PREVIEW_BYTES } : {}),
    };
  };
}

/** 视觉模型直传单张图片体积上限（6 MiB）。 */
const MAX_VISION_ATTACHMENT_BYTES = 6 * 1024 * 1024;
const VISION_ALLOWED_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export function createLoadImageAttachmentPort(
  workspaceDir: string,
  mounts: MountRegistry,
): NonNullable<AssistantInspectPorts["loadImageAttachment"]> {
  return (input) => {
    try {
      const resolved = resolveSafeMediaAsset(workspaceDir, mounts, input.graphId, input.uri);
      if (!resolved.exists || !resolved.realPath) return null;
      const detected = mimeTypeOf(resolved.name);
      const mimeType = VISION_ALLOWED_MIMES.has(detected)
        ? detected
        : input.mimeType && VISION_ALLOWED_MIMES.has(input.mimeType)
          ? input.mimeType
          : null;
      if (!mimeType) return null;
      const st = statSync(resolved.realPath);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_VISION_ATTACHMENT_BYTES) return null;
      const buf = readFileSync(resolved.realPath);
      return { data: buf.toString("base64"), mimeType };
    } catch {
      return null;
    }
  };
}
