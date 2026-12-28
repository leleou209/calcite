/**
 * 4-Layer Large-File & Long-Line OOM Protection Guard (`large-file-guard.ts`).
 *
 * Pure TypeScript (zero React / DOM dependencies) so both CodeMirror / rich document
 * surfaces and native `node --test` specs share identical O(N) thresholds without
 * ever allocating `text.split("\n")` arrays on multi-MB or minified single-line files.
 */

export const DEFAULT_TEXT_READ_BYTES = 512 * 1024;
export const EXPANDED_TEXT_READ_BYTES = 2 * 1024 * 1024;
export const LARGE_FILE_PERF_BYTES = 200 * 1024;
export const LONG_LINE_THRESHOLD_CHARS = 4_000;
export const RICH_PREVIEW_MAX_BYTES = 256 * 1024;
export const LSP_MAX_CONTENT_BYTES = 256 * 1024;

export type LargeFileTier = "normal" | "performance" | "truncated";

export interface TextMetrics {
  byteLength: number;
  lineCount: number;
  maxLineLength: number;
}

export interface LargeFileGuardState {
  tier: LargeFileTier;
  isLarge: boolean;
  isLongLine: boolean;
  isTruncated: boolean;
  disableSyntax: boolean;
  disableWordWrap: boolean;
  disableLsp: boolean;
  disableRichPreview: boolean;
  forceReadonly: boolean;
  sizeBytes: number;
  maxLineLength: number;
  lineCount: number;
}

/**
 * Computes UTF-8 byte length, line count, and max single-line char length in a single O(N) pass
 * without allocating intermediate split arrays or temporary Buffers.
 */
export function inspectTextMetrics(text: string): TextMetrics {
  const len = text.length;
  if (len === 0) return { byteLength: 0, lineCount: 0, maxLineLength: 0 };

  let byteLength = 0;
  let lineCount = 1;
  let curLineLen = 0;
  let maxLineLength = 0;

  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x0a) {
      byteLength += 1;
      if (curLineLen > maxLineLength) maxLineLength = curLineLen;
      curLineLen = 0;
      lineCount += 1;
      continue;
    }
    if (code === 0x0d) {
      byteLength += 1;
      continue;
    }
    curLineLen += 1;
    if (code < 0x80) {
      byteLength += 1;
    } else if (code < 0x800) {
      byteLength += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        byteLength += 4;
        curLineLen += 1;
        i += 1;
      } else {
        byteLength += 3;
      }
    } else {
      byteLength += 3;
    }
  }
  if (curLineLen > maxLineLength) maxLineLength = curLineLen;
  return { byteLength, lineCount, maxLineLength };
}

export function evaluateLargeFileGuard(input: {
  content: string;
  sizeBytes?: number;
  truncated?: boolean;
}): LargeFileGuardState {
  const metrics = inspectTextMetrics(input.content);
  const reportedBytes =
    typeof input.sizeBytes === "number" && Number.isFinite(input.sizeBytes) && input.sizeBytes > 0
      ? Math.floor(input.sizeBytes)
      : 0;
  const sizeBytes = Math.max(metrics.byteLength, reportedBytes);
  const isTruncated = Boolean(input.truncated);
  const isLarge = sizeBytes > LARGE_FILE_PERF_BYTES;
  const isLongLine = metrics.maxLineLength > LONG_LINE_THRESHOLD_CHARS;
  const tier: LargeFileTier = isTruncated ? "truncated" : isLarge || isLongLine ? "performance" : "normal";
  const degrade = tier !== "normal";

  return {
    tier,
    isLarge,
    isLongLine,
    isTruncated,
    disableSyntax: degrade,
    disableWordWrap: degrade,
    disableLsp: degrade || sizeBytes > LSP_MAX_CONTENT_BYTES,
    disableRichPreview: isTruncated || sizeBytes > RICH_PREVIEW_MAX_BYTES || isLongLine,
    forceReadonly: isTruncated,
    sizeBytes,
    maxLineLength: metrics.maxLineLength,
    lineCount: metrics.lineCount,
  };
}

export function formatGuardByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
