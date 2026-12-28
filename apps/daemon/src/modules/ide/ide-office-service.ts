/**
 * Sprint v0.8.0 · Authenticated Daemon Office & PDF Editor Routes (`/api/workspace/office/*`).
 *
 * Guarded by `checkOrigin` (403) + `checkBearer` (401) + POST (405) in `ide/index.ts`:
 * `/save-docx`, `/save-xlsx`, `/save-pptx`, `/pdf-info`, `/edit-pdf`, `/create-starter`.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { basename, extname } from "node:path";
import { PDFDocument, StandardFonts, degrees, rgb, type PDFFont } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import {
  buildDocxBuffer,
  buildOdtBuffer,
  buildPptxBuffer,
  buildRtfBuffer,
  buildXlsxBuffer,
  createStarterOfficeBuffer,
  parseOfficeBuffer,
  type PptxSlideWriteInput,
  type XlsxSheetWriteInput,
} from "@calcite/node-agent";
import { readIdeJsonBody, type IdeHttpDeps } from "./ide-workspace-service.ts";
import { resolveSafeFileOpPath, writeAtomicBuffer } from "./ide-file-ops-service.ts";

const MAX_OFFICE_BODY_BYTES = 16 * 1024 * 1024;
const MAX_PDF_FILE_BYTES = 48 * 1024 * 1024;
const NON_WINANSI_RE = /[^\x20-\x7E\xA0-\xFF\r\n\t]/;

const CJK_FONT_CANDIDATES = [
  "C:\\Windows\\Fonts\\simhei.ttf",
  "C:\\Windows\\Fonts\\simkai.ttf",
  "C:\\Windows\\Fonts\\simfang.ttf",
  "C:\\Windows\\Fonts\\STZHONGS.TTF",
  "C:\\Windows\\Fonts\\arialuni.ttf",
  "C:\\Windows\\Fonts\\msyh.ttf",
  "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
  "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttf",
  "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.otf",
  "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttf",
];

let cachedCjkFontBytes: Buffer | null | undefined;

function loadSystemCjkFontBytes(): Buffer | null {
  if (cachedCjkFontBytes !== undefined) return cachedCjkFontBytes;
  for (const candidate of CJK_FONT_CANDIDATES) {
    try {
      if (existsSync(candidate)) {
        cachedCjkFontBytes = readFileSync(candidate);
        return cachedCjkFontBytes;
      }
    } catch { /* ignore unreadable system font */ }
  }
  cachedCjkFontBytes = null;
  return null;
}

function getFontkitImpl(): Parameters<PDFDocument["registerFontkit"]>[0] {
  const fk = fontkit as unknown as { create?: unknown; default?: { create?: unknown } };
  return (typeof fk.create === "function" ? fk : fk.default ?? fk) as Parameters<PDFDocument["registerFontkit"]>[0];
}

async function resolvePdfFonts(pdfDoc: PDFDocument, needCjk: boolean): Promise<{ font: PDFFont; supportsUnicode: boolean }> {
  if (needCjk) {
    const fontBytes = loadSystemCjkFontBytes();
    if (fontBytes) {
      try {
        pdfDoc.registerFontkit(getFontkitImpl());
        return { font: await pdfDoc.embedFont(fontBytes, { subset: true }), supportsUnicode: true };
      } catch { /* fallback to Helvetica below */ }
    }
  }
  return { font: await pdfDoc.embedFont(StandardFonts.Helvetica), supportsUnicode: false };
}

function safePdfText(text: string, supportsUnicode: boolean): string {
  const clean = String(text ?? "").replace(/\r\n/g, "\n");
  return supportsUnicode ? clean : clean.replace(NON_WINANSI_RE, "?");
}

function parseHexRgb(hex?: string): { r: number; g: number; b: number } {
  const m = typeof hex === "string" ? hex.trim().match(/^#?([0-9a-fA-F]{6})$/) : null;
  if (!m) return { r: 0.12, g: 0.16, b: 0.24 };
  const n = parseInt(m[1]!, 16);
  return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
}

function extractPdfInfo(pdfDoc: PDFDocument, relPath: string, sizeBytes: number) {
  const pages = pdfDoc.getPages().map((page, index) => {
    const { width, height } = page.getSize();
    return {
      index,
      width: Math.round(width * 100) / 100,
      height: Math.round(height * 100) / 100,
      rotation: ((page.getRotation().angle % 360) + 360) % 360,
    };
  });
  return {
    ok: true as const,
    path: relPath,
    sizeBytes,
    pageCount: pages.length,
    metadata: {
      title: pdfDoc.getTitle() ?? "",
      author: pdfDoc.getAuthor() ?? "",
      subject: pdfDoc.getSubject() ?? "",
      keywords: pdfDoc.getKeywords() ?? "",
    },
    pages,
  };
}

/** Generates a clean 1-page valid starter PDF (supports CJK titles via embedded system TTF). */
export async function createStarterPdfBuffer(baseName: string): Promise<Buffer> {
  const title = baseName.replace(/\.pdf$/i, "").trim() || "Untitled";
  const pdfDoc = await PDFDocument.create();
  pdfDoc.setTitle(title);
  pdfDoc.setCreator("Calcite Office Studio");
  const page = pdfDoc.addPage([595.28, 841.89]);
  const { font, supportsUnicode } = await resolvePdfFonts(pdfDoc, NON_WINANSI_RE.test(title));
  page.drawText(safePdfText(title, supportsUnicode), { x: 56, y: 760, size: 20, font, color: rgb(0.11, 0.14, 0.2) });
  page.drawText(safePdfText("Created in Calcite Workbench", supportsUnicode), { x: 56, y: 726, size: 11, font, color: rgb(0.38, 0.43, 0.5) });
  return Buffer.from(await pdfDoc.save());
}

async function saveMarkdownOfficeDoc(
  req: IncomingMessage,
  deps: IdeHttpDeps,
  expectedExt: ".docx" | ".rtf" | ".odt",
  buildFn: (input: { title?: string; markdown: string }) => Buffer,
  errorCode: string,
): Promise<void> {
  const parsed = await readIdeJsonBody(req, MAX_OFFICE_BODY_BYTES);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  const checked = resolveSafeFileOpPath(deps.getWorkspaceDir(), typeof parsed.value.path === "string" ? parsed.value.path : "");
  if (!checked.ok) { deps.sendJson(checked.status, { error: checked.error, message: checked.message }); return; }
  if (extname(checked.relPath).toLowerCase() !== expectedExt) {
    deps.sendJson(400, { error: "invalid_extension", message: `Target path must end with ${expectedExt}` });
    return;
  }
  const markdown = typeof parsed.value.markdown === "string" ? parsed.value.markdown : "";
  const title = typeof parsed.value.title === "string" ? parsed.value.title : basename(checked.relPath, expectedExt);
  try {
    const buf = buildFn({ title, markdown });
    writeAtomicBuffer(checked.absPath, buf);
    deps.sendJson(200, { ok: true, path: checked.relPath, sizeBytes: buf.length, parsed: parseOfficeBuffer(buf, basename(checked.absPath)) });
  } catch (err) {
    deps.sendJson(500, { error: errorCode, message: err instanceof Error ? err.message : String(err) });
  }
}

/** `POST /api/workspace/office/save-docx`: `{ path, markdown, title? }` */
export async function handleIdeOfficeSaveDocx(req: IncomingMessage, deps: IdeHttpDeps): Promise<void> {
  await saveMarkdownOfficeDoc(req, deps, ".docx", buildDocxBuffer, "office_save_docx_failed");
}

/** `POST /api/workspace/office/save-rtf`: `{ path, markdown, title? }` */
export async function handleIdeOfficeSaveRtf(req: IncomingMessage, deps: IdeHttpDeps): Promise<void> {
  await saveMarkdownOfficeDoc(req, deps, ".rtf", buildRtfBuffer, "office_save_rtf_failed");
}

/** `POST /api/workspace/office/save-odt`: `{ path, markdown, title? }` */
export async function handleIdeOfficeSaveOdt(req: IncomingMessage, deps: IdeHttpDeps): Promise<void> {
  await saveMarkdownOfficeDoc(req, deps, ".odt", buildOdtBuffer, "office_save_odt_failed");
}

/** `POST /api/workspace/office/save-xlsx`: `{ path, sheets }` */
export async function handleIdeOfficeSaveXlsx(req: IncomingMessage, deps: IdeHttpDeps): Promise<void> {
  const parsed = await readIdeJsonBody(req, MAX_OFFICE_BODY_BYTES);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  const checked = resolveSafeFileOpPath(deps.getWorkspaceDir(), typeof parsed.value.path === "string" ? parsed.value.path : "");
  if (!checked.ok) { deps.sendJson(checked.status, { error: checked.error, message: checked.message }); return; }
  if (extname(checked.relPath).toLowerCase() !== ".xlsx") { deps.sendJson(400, { error: "invalid_extension", message: "Target path must end with .xlsx" }); return; }
  if (!Array.isArray(parsed.value.sheets)) { deps.sendJson(400, { error: "invalid_sheets", message: "Body must include a sheets array" }); return; }
  const sheets: XlsxSheetWriteInput[] = parsed.value.sheets.map((raw, idx) => {
    const obj = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
    return {
      name: typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : `Sheet${idx + 1}`,
      headers: Array.isArray(obj.headers) ? obj.headers.map((h) => String(h ?? "")) : [],
      rows: Array.isArray(obj.rows) ? obj.rows.map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? "")) : [])) : [],
    };
  });
  try {
    const buf = buildXlsxBuffer({ sheets });
    writeAtomicBuffer(checked.absPath, buf);
    deps.sendJson(200, { ok: true, path: checked.relPath, sizeBytes: buf.length, parsed: parseOfficeBuffer(buf, basename(checked.absPath)) });
  } catch (err) {
    deps.sendJson(500, { error: "office_save_xlsx_failed", message: err instanceof Error ? err.message : String(err) });
  }
}

/** `POST /api/workspace/office/save-pptx`: `{ path, title?, slides }` */
export async function handleIdeOfficeSavePptx(req: IncomingMessage, deps: IdeHttpDeps): Promise<void> {
  const parsed = await readIdeJsonBody(req, MAX_OFFICE_BODY_BYTES);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  const checked = resolveSafeFileOpPath(deps.getWorkspaceDir(), typeof parsed.value.path === "string" ? parsed.value.path : "");
  if (!checked.ok) { deps.sendJson(checked.status, { error: checked.error, message: checked.message }); return; }
  if (extname(checked.relPath).toLowerCase() !== ".pptx") { deps.sendJson(400, { error: "invalid_extension", message: "Target path must end with .pptx" }); return; }
  if (!Array.isArray(parsed.value.slides)) { deps.sendJson(400, { error: "invalid_slides", message: "Body must include a slides array" }); return; }
  const title = typeof parsed.value.title === "string" ? parsed.value.title : basename(checked.relPath, ".pptx");
  const slides: PptxSlideWriteInput[] = parsed.value.slides.map((raw, idx) => {
    const obj = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
    return {
      title: typeof obj.title === "string" ? obj.title : `Slide ${idx + 1}`,
      text: typeof obj.text === "string" ? obj.text : "",
      ...(typeof obj.notes === "string" && obj.notes.trim() ? { notes: obj.notes } : {}),
    };
  });
  try {
    const buf = buildPptxBuffer({ title, slides });
    writeAtomicBuffer(checked.absPath, buf);
    deps.sendJson(200, { ok: true, path: checked.relPath, sizeBytes: buf.length, parsed: parseOfficeBuffer(buf, basename(checked.absPath)) });
  } catch (err) {
    deps.sendJson(500, { error: "office_save_pptx_failed", message: err instanceof Error ? err.message : String(err) });
  }
}

/** `POST /api/workspace/office/pdf-info`: `{ path }` */
export async function handleIdeOfficePdfInfo(req: IncomingMessage, deps: IdeHttpDeps): Promise<void> {
  const parsed = await readIdeJsonBody(req, 64 * 1024);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  const checked = resolveSafeFileOpPath(deps.getWorkspaceDir(), typeof parsed.value.path === "string" ? parsed.value.path : "");
  if (!checked.ok) { deps.sendJson(checked.status, { error: checked.error, message: checked.message }); return; }
  if (!existsSync(checked.absPath)) { deps.sendJson(404, { error: "file_not_found", path: checked.relPath }); return; }
  try {
    const st = statSync(checked.absPath);
    if (!st.isFile()) { deps.sendJson(404, { error: "file_not_found", path: checked.relPath }); return; }
    if (st.size > MAX_PDF_FILE_BYTES) { deps.sendJson(413, { error: "file_too_large" }); return; }
    const buf = readFileSync(checked.absPath);
    deps.sendJson(200, extractPdfInfo(await PDFDocument.load(buf, { ignoreEncryption: true }), checked.relPath, buf.length));
  } catch (err) {
    deps.sendJson(400, { error: "invalid_pdf", message: err instanceof Error ? err.message : String(err) });
  }
}

/** `POST /api/workspace/office/edit-pdf`: `{ path, saveAsPath?, metadata?, pageOps?, annotations? }` */
export async function handleIdeOfficeEditPdf(req: IncomingMessage, deps: IdeHttpDeps): Promise<void> {
  const parsed = await readIdeJsonBody(req, MAX_OFFICE_BODY_BYTES);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  const workspaceDir = deps.getWorkspaceDir();
  const srcChecked = resolveSafeFileOpPath(workspaceDir, typeof parsed.value.path === "string" ? parsed.value.path : "");
  if (!srcChecked.ok) { deps.sendJson(srcChecked.status, { error: srcChecked.error, message: srcChecked.message }); return; }
  if (!existsSync(srcChecked.absPath)) { deps.sendJson(404, { error: "file_not_found", path: srcChecked.relPath }); return; }

  const saveAsRaw = typeof parsed.value.saveAsPath === "string" && parsed.value.saveAsPath.trim() ? parsed.value.saveAsPath : undefined;
  const dstChecked = saveAsRaw ? resolveSafeFileOpPath(workspaceDir, saveAsRaw) : srcChecked;
  if (!dstChecked.ok) { deps.sendJson(dstChecked.status, { error: dstChecked.error, message: dstChecked.message }); return; }
  if (extname(dstChecked.relPath).toLowerCase() !== ".pdf") { deps.sendJson(400, { error: "invalid_extension", message: "PDF output path must end with .pdf" }); return; }

  try {
    const st = statSync(srcChecked.absPath);
    if (!st.isFile()) { deps.sendJson(404, { error: "file_not_found", path: srcChecked.relPath }); return; }
    if (st.size > MAX_PDF_FILE_BYTES) { deps.sendJson(413, { error: "file_too_large" }); return; }
    const rawBuf = readFileSync(srcChecked.absPath);
    const pdfDoc = await PDFDocument.load(rawBuf, { ignoreEncryption: true });
    const pageOps = Array.isArray(parsed.value.pageOps) ? (parsed.value.pageOps as Array<Record<string, unknown>>) : [];
    const annotations = Array.isArray(parsed.value.annotations) ? (parsed.value.annotations as Array<Record<string, unknown>>) : [];

    const needCjk =
      pageOps.some((op) => op.op === "add_page" && (NON_WINANSI_RE.test(String(op.title ?? "")) || NON_WINANSI_RE.test(String(op.body ?? "")))) ||
      annotations.some((ann) => NON_WINANSI_RE.test(String(ann.text ?? "")));
    let fontCache: { font: PDFFont; supportsUnicode: boolean } | null = null;
    const ensureFont = async () => (fontCache ??= await resolvePdfFonts(pdfDoc, needCjk));

    if (typeof parsed.value.metadata === "object" && parsed.value.metadata !== null) {
      const m = parsed.value.metadata as Record<string, unknown>;
      if (typeof m.title === "string") pdfDoc.setTitle(m.title);
      if (typeof m.author === "string") pdfDoc.setAuthor(m.author);
      if (typeof m.subject === "string") pdfDoc.setSubject(m.subject);
      if (typeof m.keywords === "string") pdfDoc.setKeywords(m.keywords.split(/[,;，；\s]+/).map((k) => k.trim()).filter(Boolean));
    }

    for (const op of pageOps) {
      const kind = String(op.op ?? "");
      if (kind === "rotate") {
        const idx = Number(op.pageIndex);
        const delta = Number(op.deltaDegrees);
        if (Number.isInteger(idx) && idx >= 0 && idx < pdfDoc.getPageCount() && Number.isFinite(delta)) {
          const page = pdfDoc.getPage(idx);
          page.setRotation(degrees((((page.getRotation().angle + delta) % 360) + 360) % 360));
        }
      } else if (kind === "delete") {
        const idx = Number(op.pageIndex);
        if (pdfDoc.getPageCount() <= 1) { deps.sendJson(400, { error: "cannot_delete_last_page", message: "PDF must retain at least 1 page" }); return; }
        if (Number.isInteger(idx) && idx >= 0 && idx < pdfDoc.getPageCount()) pdfDoc.removePage(idx);
      } else if (kind === "move") {
        const fromIdx = Number(op.fromIndex);
        const toIdx = Number(op.toIndex);
        const count = pdfDoc.getPageCount();
        if (Number.isInteger(fromIdx) && Number.isInteger(toIdx) && fromIdx >= 0 && fromIdx < count && toIdx >= 0 && toIdx < count && fromIdx !== toIdx) {
          const page = pdfDoc.getPage(fromIdx);
          pdfDoc.removePage(fromIdx);
          pdfDoc.insertPage(toIdx, page);
        }
      } else if (kind === "add_page") {
        const count = pdfDoc.getPageCount();
        const afterIdx = typeof op.afterIndex === "number" && Number.isInteger(op.afterIndex) ? op.afterIndex : count - 1;
        const page = pdfDoc.insertPage(Math.max(0, Math.min(count, afterIdx + 1)), [595.28, 841.89]);
        const titleStr = typeof op.title === "string" ? op.title.trim() : "";
        const bodyStr = typeof op.body === "string" ? op.body : "";
        if (titleStr || bodyStr.trim()) {
          const { font, supportsUnicode } = await ensureFont();
          let cursorY = 772;
          if (titleStr) {
            page.drawText(safePdfText(titleStr, supportsUnicode), { x: 56, y: cursorY, size: 18, font, color: rgb(0.11, 0.14, 0.2) });
            cursorY -= 32;
          }
          for (const line of bodyStr.replace(/\r\n/g, "\n").split("\n")) {
            if (cursorY < 56) break;
            if (line.trim()) page.drawText(safePdfText(line, supportsUnicode), { x: 56, y: cursorY, size: 12, font, color: rgb(0.18, 0.22, 0.28) });
            cursorY -= 19;
          }
        }
      }
    }

    for (const ann of annotations) {
      const idx = Number(ann.pageIndex);
      const rawText = typeof ann.text === "string" ? ann.text.trim() : "";
      if (!rawText || !Number.isInteger(idx) || idx < 0 || idx >= pdfDoc.getPageCount()) continue;
      const { font, supportsUnicode } = await ensureFont();
      const text = safePdfText(rawText, supportsUnicode);
      const page = pdfDoc.getPage(idx);
      const { width, height } = page.getSize();
      const pos = typeof ann.position === "string" ? ann.position : "top-right";
      const fontSize = Math.max(8, Math.min(96, Number(ann.fontSize) || (pos === "center-watermark" ? 36 : 13)));
      const opacity = Math.max(0.05, Math.min(1, Number(ann.opacity) || (pos === "center-watermark" ? 0.26 : 0.92)));
      const col = parseHexRgb(typeof ann.colorHex === "string" ? ann.colorHex : undefined);
      const textWidth = font.widthOfTextAtSize(text, fontSize);
      const m = 32;

      let x = typeof ann.x === "number" && Number.isFinite(ann.x) ? ann.x : m;
      let y = typeof ann.y === "number" && Number.isFinite(ann.y) ? ann.y : height - m - fontSize;
      let rotate = degrees(0);
      if (typeof ann.x !== "number" || typeof ann.y !== "number") {
        if (pos === "top-left") { x = m; y = height - m - fontSize; }
        else if (pos === "top-center") { x = Math.max(m, (width - textWidth) / 2); y = height - m - fontSize; }
        else if (pos === "top-right") { x = Math.max(m, width - textWidth - m); y = height - m - fontSize; }
        else if (pos === "bottom-left") { x = m; y = m; }
        else if (pos === "bottom-right") { x = Math.max(m, width - textWidth - m); y = m; }
        else if (pos === "center-watermark") { x = Math.max(m, (width - textWidth * 0.7) / 2); y = height / 2 - fontSize / 2; rotate = degrees(35); }
      }
      page.drawText(text, { x, y, size: fontSize, font, color: rgb(col.r, col.g, col.b), opacity, rotate });
    }

    const outBytes = Buffer.from(await pdfDoc.save());
    writeAtomicBuffer(dstChecked.absPath, outBytes);
    deps.sendJson(200, extractPdfInfo(await PDFDocument.load(outBytes, { ignoreEncryption: true }), dstChecked.relPath, outBytes.length));
  } catch (err) {
    deps.sendJson(500, { error: "office_edit_pdf_failed", message: err instanceof Error ? err.message : String(err) });
  }
}

/** `POST /api/workspace/office/create-starter`: `{ path, kind?, title?, overwrite? }` */
export async function handleIdeOfficeCreateStarter(req: IncomingMessage, deps: IdeHttpDeps): Promise<void> {
  const parsed = await readIdeJsonBody(req, 64 * 1024);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  const checked = resolveSafeFileOpPath(deps.getWorkspaceDir(), typeof parsed.value.path === "string" ? parsed.value.path : "");
  if (!checked.ok) { deps.sendJson(checked.status, { error: checked.error, message: checked.message }); return; }
  if (existsSync(checked.absPath) && parsed.value.overwrite !== true) { deps.sendJson(409, { error: "file_already_exists", path: checked.relPath }); return; }
  const rawKind = (typeof parsed.value.kind === "string" ? parsed.value.kind : extname(checked.relPath).replace(/^\./, "")).toLowerCase();
  if (rawKind !== "docx" && rawKind !== "xlsx" && rawKind !== "pptx" && rawKind !== "pdf" && rawKind !== "odt" && rawKind !== "rtf") {
    deps.sendJson(400, { error: "unsupported_office_kind", message: "Supported kinds: docx, xlsx, pptx, pdf, odt, rtf" });
    return;
  }
  const title = typeof parsed.value.title === "string" && parsed.value.title.trim() ? parsed.value.title.trim() : basename(checked.relPath);
  try {
    const buf = rawKind === "pdf" ? await createStarterPdfBuffer(title) : createStarterOfficeBuffer(rawKind, title);
    writeAtomicBuffer(checked.absPath, buf);
    deps.sendJson(200, { ok: true, path: checked.relPath, kind: rawKind, sizeBytes: buf.length });
  } catch (err) {
    deps.sendJson(500, { error: "office_create_starter_failed", message: err instanceof Error ? err.message : String(err) });
  }
}
