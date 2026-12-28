/**
 * AI 助手长文粘贴自动转文档纯逻辑（反重力式粘贴文档卡片）。
 *
 * 零 DOM / 零 React / 零硬编码色值，可直接用 node --test 单测：
 * - 长文本判定阈值（>= 600 字符 或 >= 12 行自动转为文档卡片）；
 * - 内容格式与标题推断（Markdown / JSON / 日志 / 代码 / 文本）；
 * - 光标处文本插入与选区替换；
 * - 安全的文档块序列化（动态反引号围栏 + 唯一 ID 配对边界）与历史消息反向解析。
 */
import type { LocaleId } from "../../lib/i18n.ts";

export type PastedDocumentKind = "markdown" | "json" | "log" | "code" | "text";

export interface PastedTextDocument {
  id: string;
  title: string;
  filename: string;
  kind: PastedDocumentKind;
  content: string;
  lineCount: number;
  charCount: number;
  byteSize: number;
  createdAt: number;
}

export interface ParsedPastedDocument {
  id: string;
  title: string;
  filename: string;
  kind: PastedDocumentKind;
  content: string;
  lineCount: number;
  charCount: number;
  byteSize: number;
}

export interface ParsedUserMessageWithPastedDocs {
  userText: string;
  docs: ParsedPastedDocument[];
}

export const PASTED_DOC_CHAR_THRESHOLD = 600;
export const PASTED_DOC_LINE_THRESHOLD = 12;
export const MAX_PASTED_DOCUMENTS = 8;
export const MAX_PASTED_DOC_CHARS = 200_000;

let pastedDocSeq = 0;

function normalizeLineEndings(raw: string): string {
  return raw.replace(/\r\n?/g, "\n");
}

export function countTextLines(text: string): number {
  if (!text) return 0;
  return normalizeLineEndings(text).split("\n").length;
}

export function computeUtf8Bytes(text: string): number {
  if (!text) return 0;
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).length;
  }
  return unescape(encodeURIComponent(text)).length;
}

export function formatPastedDocSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb >= 10 ? kb.toFixed(0) : kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(2)} MB`;
}

/**
 * 判定粘贴文本是否应自动折叠为文档卡片：
 * 满足「非纯空白」且「字符数 >= 600 或 行数 >= 12」即自动转为文档。
 */
export function shouldConvertPastedTextToDocument(raw: string): boolean {
  if (!raw || !raw.trim()) return false;
  const normalized = normalizeLineEndings(raw);
  if (normalized.length >= PASTED_DOC_CHAR_THRESHOLD) return true;
  if (countTextLines(normalized) >= PASTED_DOC_LINE_THRESHOLD) return true;
  return false;
}

function clampTitle(raw: string, maxLen = 28): string {
  const compact = raw.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 1)}…`;
}

function isLikelyJson(trimmed: string): boolean {
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    if (trimmed.length > 50_000) return true;
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === "object" && parsed !== null;
    } catch {
      return false;
    }
  }
  return false;
}

function isLikelyLog(normalized: string): boolean {
  const lines = normalized.split("\n").slice(0, 40);
  let score = 0;
  for (const line of lines) {
    if (/^\s*at\s+\S+\s+\(/.test(line)) score += 2;
    if (/\b(ERROR|WARN|FATAL|EXCEPTION|Traceback|TypeError|ReferenceError|SyntaxError|UnhandledPromiseRejection)\b/.test(line)) score += 2;
    if (/^\s*\[?\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}/.test(line)) score += 1;
  }
  return score >= 3;
}

function isLikelyCode(normalized: string): boolean {
  const sample = normalized.slice(0, 4000);
  const codeSignals = [
    /^\s*(import|export)\s+.+\s+from\s+["']/m,
    /^\s*(async\s+)?function\s+[a-zA-Z_$][\w$]*\s*\(/m,
    /^\s*(const|let|var)\s+[a-zA-Z_$][\w$]*\s*=/m,
    /^\s*(export\s+)?(interface|type|class)\s+[A-Z][\w]*/m,
    /^\s*def\s+[a-zA-Z_][\w]*\s*\(/m,
    /^\s*<!doctype\s+html/i,
    /^\s*<(html|head|body|div|script|template)\b/im,
    /^\s*(SELECT|INSERT|UPDATE|DELETE|CREATE\s+TABLE)\s+/im,
  ];
  let hits = 0;
  for (const re of codeSignals) {
    if (re.test(sample)) hits += 1;
  }
  return hits >= 2 || (hits === 1 && /[;{}]/.test(sample));
}

function isLikelyMarkdown(normalized: string): boolean {
  const sample = normalized.slice(0, 4000);
  let score = 0;
  if (/^\s{0,3}#{1,4}\s+\S+/m.test(sample)) score += 2;
  if (/^\s*```/m.test(sample)) score += 2;
  if (/^\s*[-*+]\s+\S+/m.test(sample) && /^\s*\d+\.\s+\S+/m.test(sample)) score += 1;
  if (/\|.+\|\n\|[\s:-]+\|/.test(sample)) score += 2;
  return score >= 2;
}

export function inferPastedDocumentMeta(
  rawText: string,
  ordinal: number,
  locale: LocaleId = "zh-CN",
): { title: string; filename: string; kind: PastedDocumentKind; ext: string } {
  const normalized = normalizeLineEndings(rawText);
  const trimmed = normalized.trim();
  const isEn = locale === "en-US";
  const seq = Math.max(1, Math.floor(ordinal));

  if (isLikelyJson(trimmed)) {
    return {
      title: isEn ? `Pasted JSON ${seq}` : `粘贴的 JSON ${seq}`,
      filename: `pasted-json-${seq}.json`,
      kind: "json",
      ext: "json",
    };
  }

  const mdHeading = trimmed.match(/^\s{0,3}#{1,4}\s+(.+)$/m);
  if (mdHeading?.[1]) {
    const cleanHeading = clampTitle(mdHeading[1].replace(/[*_`~]/g, ""), 28);
    return {
      title: cleanHeading || (isEn ? `Pasted Doc ${seq}` : `粘贴文档 ${seq}`),
      filename: `pasted-doc-${seq}.md`,
      kind: "markdown",
      ext: "md",
    };
  }

  if (isLikelyLog(normalized)) {
    return {
      title: isEn ? `Pasted Log ${seq}` : `粘贴日志 ${seq}`,
      filename: `pasted-log-${seq}.log`,
      kind: "log",
      ext: "log",
    };
  }

  if (isLikelyCode(normalized)) {
    const isHtml = /^\s*<!doctype\s+html/i.test(trimmed) || /^\s*<html\b/i.test(trimmed);
    const isPy = /^\s*def\s+[a-zA-Z_][\w]*\s*\(/m.test(trimmed);
    const ext = isHtml ? "html" : isPy ? "py" : "ts";
    return {
      title: isEn ? `Pasted Code ${seq}` : `粘贴代码 ${seq}`,
      filename: `pasted-code-${seq}.${ext}`,
      kind: "code",
      ext,
    };
  }

  const isMd = isLikelyMarkdown(normalized);
  const firstMeaningful = normalized
    .split("\n")
    .map((line) => line.replace(/^\s*[-*+>]+\s*/, "").trim())
    .find((line) => line.length >= 4);

  const inferredTitle = firstMeaningful ? clampTitle(firstMeaningful, 24) : "";
  return {
    title: inferredTitle || (isEn ? `Pasted Doc ${seq}` : `粘贴文档 ${seq}`),
    filename: isMd ? `pasted-doc-${seq}.md` : `pasted-text-${seq}.txt`,
    kind: isMd ? "markdown" : "text",
    ext: isMd ? "md" : "txt",
  };
}

export function createPastedTextDocument(
  rawText: string,
  existingCount: number,
  locale: LocaleId = "zh-CN",
): PastedTextDocument {
  const normalized = normalizeLineEndings(rawText);
  const clipped =
    normalized.length > MAX_PASTED_DOC_CHARS
      ? normalized.slice(0, MAX_PASTED_DOC_CHARS)
      : normalized;
  const ordinal = existingCount + 1;
  const meta = inferPastedDocumentMeta(clipped, ordinal, locale);
  pastedDocSeq += 1;
  const id = `pdoc-${Date.now().toString(36)}-${pastedDocSeq.toString(36)}`;
  return {
    id,
    title: meta.title,
    filename: meta.filename,
    kind: meta.kind,
    content: clipped,
    lineCount: countTextLines(clipped),
    charCount: clipped.length,
    byteSize: computeUtf8Bytes(clipped),
    createdAt: Date.now(),
  };
}

export function updatePastedDocumentContent(
  doc: PastedTextDocument,
  patch: { title?: string; content?: string },
): PastedTextDocument {
  const nextTitle = typeof patch.title === "string" && patch.title.trim() ? patch.title.trim() : doc.title;
  const nextContent =
    typeof patch.content === "string"
      ? normalizeLineEndings(patch.content).slice(0, MAX_PASTED_DOC_CHARS)
      : doc.content;
  return {
    ...doc,
    title: nextTitle,
    content: nextContent,
    lineCount: countTextLines(nextContent),
    charCount: nextContent.length,
    byteSize: computeUtf8Bytes(nextContent),
  };
}

export function insertTextAtSelection(
  current: string,
  insert: string,
  selectionStart: number,
  selectionEnd: number,
): { value: string; caret: number } {
  const len = current.length;
  const start = Math.max(0, Math.min(len, Number.isFinite(selectionStart) ? selectionStart : len));
  const end = Math.max(start, Math.min(len, Number.isFinite(selectionEnd) ? selectionEnd : start));
  const value = `${current.slice(0, start)}${insert}${current.slice(end)}`;
  return { value, caret: start + insert.length };
}

function computeSafeFence(content: string): string {
  const matches = content.match(/`{3,}/g);
  let maxLen = 2;
  if (matches) {
    for (const m of matches) {
      if (m.length > maxLen) maxLen = m.length;
    }
  }
  return "`".repeat(maxLen + 1);
}

function fenceLangForKind(kind: PastedDocumentKind, filename: string): string {
  if (kind === "json") return "json";
  if (kind === "markdown") return "markdown";
  if (kind === "log") return "log";
  if (kind === "code") {
    if (filename.endsWith(".html")) return "html";
    if (filename.endsWith(".py")) return "python";
    return "ts";
  }
  return "text";
}

function escapeHtmlCommentPayload(json: string): string {
  return json.replace(/-->/g, "--\\u003e");
}

/**
 * 将用户输入与粘贴文档列表序列化为结构化消息正文：
 * - LLM 可完整读取每个文档标题、文件名与逐字内容；
 * - 前端消息流可通过 `parsePastedDocumentsFromMessage` 还原为可折叠文档卡片。
 */
export function serializePastedDocuments(
  userText: string,
  docs: readonly PastedTextDocument[],
): string {
  const trimmedUser = userText.trim();
  if (docs.length === 0) return trimmedUser;

  const blocks = docs.map((doc) => {
    const headerMeta = escapeHtmlCommentPayload(
      JSON.stringify({
        id: doc.id,
        title: doc.title,
        filename: doc.filename,
        kind: doc.kind,
        lines: doc.lineCount,
        chars: doc.charCount,
        bytes: doc.byteSize,
      }),
    );
    const fence = computeSafeFence(doc.content);
    const lang = fenceLangForKind(doc.kind, doc.filename);
    const safeBody = doc.content.replace(
      new RegExp(`<!--\\s*/?calcite:pasted-doc:end\\s+id="${doc.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\s*-->`, "g"),
      "",
    );
    return [
      `<!-- calcite:pasted-doc:start ${headerMeta} -->`,
      `[附加文档: ${doc.title} (${doc.filename}, ${doc.lineCount} 行, ${formatPastedDocSize(doc.byteSize)})]`,
      `${fence}${lang}`,
      safeBody,
      fence,
      `<!-- calcite:pasted-doc:end id="${doc.id}" -->`,
    ].join("\n");
  });

  if (!trimmedUser) return blocks.join("\n\n");
  return `${trimmedUser}\n\n${blocks.join("\n\n")}`;
}

const START_MARKER_RE = /<!--\s*calcite:pasted-doc:start\s+(\{[\s\S]*?\})\s*-->/g;

function unwrapFencedDocumentBody(rawInner: string): string {
  const normalized = normalizeLineEndings(rawInner).trim();
  const lines = normalized.split("\n");
  let startIdx = 0;
  if (lines[0]?.startsWith("[附加文档:")) {
    startIdx = 1;
  }
  const fenceLine = lines[startIdx] ?? "";
  const fenceMatch = fenceLine.match(/^(`{3,})[a-zA-Z0-9_-]*\s*$/);
  if (fenceMatch && lines.length >= startIdx + 2) {
    const fence = fenceMatch[1]!;
    for (let i = lines.length - 1; i > startIdx; i -= 1) {
      if (lines[i]?.trim() === fence) {
        return lines.slice(startIdx + 1, i).join("\n");
      }
    }
  }
  return lines.slice(startIdx).join("\n");
}

/**
 * 从已发送/持久化用户消息正文中反向提取粘贴文档块。
 * 无文档块时返回原文本和空数组，零性能开销。
 */
export function parsePastedDocumentsFromMessage(content: string): ParsedUserMessageWithPastedDocs {
  if (!content || !content.includes("calcite:pasted-doc:start")) {
    return { userText: content, docs: [] };
  }

  const docs: ParsedPastedDocument[] = [];
  const textSegments: string[] = [];
  let cursor = 0;

  START_MARKER_RE.lastIndex = 0;
  while (cursor < content.length) {
    START_MARKER_RE.lastIndex = cursor;
    const match = START_MARKER_RE.exec(content);
    if (!match) {
      textSegments.push(content.slice(cursor));
      break;
    }

    const matchStart = match.index;
    const afterStart = START_MARKER_RE.lastIndex;
    let parsedMeta: Record<string, unknown> | null = null;
    try {
      parsedMeta = JSON.parse(match[1] ?? "") as Record<string, unknown>;
    } catch {
      parsedMeta = null;
    }
    const id = typeof parsedMeta?.id === "string" && parsedMeta.id ? parsedMeta.id : "";
    if (!id) {
      textSegments.push(content.slice(cursor, afterStart));
      cursor = afterStart;
      continue;
    }

    const endMarker = `<!-- calcite:pasted-doc:end id="${id}" -->`;
    const endIdx = content.indexOf(endMarker, afterStart);
    if (endIdx < 0) {
      textSegments.push(content.slice(cursor));
      break;
    }

    textSegments.push(content.slice(cursor, matchStart));
    const inner = content.slice(afterStart, endIdx);
    const body = unwrapFencedDocumentBody(inner);
    const kindRaw = typeof parsedMeta?.kind === "string" ? parsedMeta.kind : "text";
    const kind: PastedDocumentKind =
      kindRaw === "markdown" || kindRaw === "json" || kindRaw === "log" || kindRaw === "code"
        ? kindRaw
        : "text";
    docs.push({
      id,
      title: typeof parsedMeta?.title === "string" && parsedMeta.title.trim() ? parsedMeta.title.trim() : "粘贴文档",
      filename: typeof parsedMeta?.filename === "string" && parsedMeta.filename.trim() ? parsedMeta.filename.trim() : "pasted.txt",
      kind,
      content: body,
      lineCount: typeof parsedMeta?.lines === "number" && parsedMeta.lines > 0 ? parsedMeta.lines : countTextLines(body),
      charCount: typeof parsedMeta?.chars === "number" && parsedMeta.chars >= 0 ? parsedMeta.chars : body.length,
      byteSize: typeof parsedMeta?.bytes === "number" && parsedMeta.bytes >= 0 ? parsedMeta.bytes : computeUtf8Bytes(body),
    });
    cursor = endIdx + endMarker.length;
  }

  return {
    userText: textSegments.join("").replace(/\n{3,}/g, "\n\n").trim(),
    docs,
  };
}

// ── 剪贴板图片粘贴纯逻辑 ────────────────────────────────────────────

export const PASTED_IMAGE_ALLOWED_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export const MAX_PASTED_IMAGE_BYTES = 12 * 1024 * 1024;

export function normalizePastedImageMime(rawMime: string | undefined | null): string | null {
  const lower = String(rawMime ?? "").trim().toLowerCase();
  if (lower === "image/jpg") return "image/jpeg";
  if (PASTED_IMAGE_ALLOWED_MIMES.has(lower)) return lower;
  return null;
}

export function buildPastedImageFilename(mimeType: string, nowMs = Date.now(), originalName?: string): string {
  const normMime = normalizePastedImageMime(mimeType) ?? "image/png";
  const ext =
    normMime === "image/jpeg"
      ? "jpg"
      : normMime === "image/webp"
        ? "webp"
        : normMime === "image/gif"
          ? "gif"
          : "png";
  const trimmedOrig = (originalName ?? "").trim();
  if (trimmedOrig && !/^image\.(png|jpe?g|webp|gif)$/i.test(trimmedOrig)) {
    return trimmedOrig;
  }
  const d = new Date(nowMs);
  const pad = (n: number): string => String(n).padStart(2, "0");
  const stamp = `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `pasted-${stamp}.${ext}`;
}

export async function fileBlobToBase64(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
