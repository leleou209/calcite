/**
 * Shared pure helpers for Office Studio editor panes (Word / Excel / PPT / PDF / E-Book).
 */
import type { PdfAnnotationOp, PdfPageOp } from "../../api/workspace-ide-client.ts";
import type { ParsedOfficeDocResult } from "../../types.ts";

export type PdfAnnotPos = NonNullable<PdfAnnotationOp["position"]>;

export const PDF_ANNOT_POSITIONS: ReadonlyArray<{ id: PdfAnnotPos; zh: string; en: string }> = [
  { id: "top-right", zh: "右上角", en: "Top-R" },
  { id: "top-left", zh: "左上角", en: "Top-L" },
  { id: "bottom-left", zh: "左下角", en: "Bot-L" },
  { id: "bottom-right", zh: "右下角", en: "Bot-R" },
  { id: "center-watermark", zh: "居中水印", en: "Watermark" },
];

export function deriveDocxSiblingPath(relativePath: string | undefined, fallbackTitle: string): string {
  const clean = (relativePath || fallbackTitle).replace(/\\/g, "/").replace(/^\/+/, "");
  const replaced = clean.replace(/\.[^/.]+$/, ".docx");
  return replaced.toLowerCase().endsWith(".docx") ? replaced : `${replaced}.docx`;
}

export function columnLetter(index: number): string {
  let n = index;
  let out = "";
  while (n >= 0) {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  }
  return out;
}

export function serializeCsv(headers: string[], rows: string[][]): string {
  const esc = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return [headers.map(esc).join(","), ...rows.map((r) => r.map(esc).join(","))].join("\n");
}

export function compareCells(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (a.trim() !== "" && b.trim() !== "" && Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

export function appendCacheRev(url: string | undefined, rev: number): string | undefined {
  if (!url || rev === 0) return url;
  return `${url}${url.includes("?") ? "&" : "?"}v=${rev}`;
}

export function buildPdfCopyPath(relPath: string): string {
  return /\.pdf$/i.test(relPath) ? relPath.replace(/\.pdf$/i, ".edited.pdf") : `${relPath}.edited.pdf`;
}

export function formatPdfPageOpChip(op: PdfPageOp, L: (zh: string, en: string) => string): string {
  if (op.op === "rotate") return L(`P${op.pageIndex + 1} 旋转 ${op.deltaDegrees}°`, `P${op.pageIndex + 1} rot ${op.deltaDegrees}°`);
  if (op.op === "delete") return L(`删除 P${op.pageIndex + 1}`, `Del P${op.pageIndex + 1}`);
  if (op.op === "move") return L(`移动 P${op.fromIndex + 1}→P${op.toIndex + 1}`, `Move P${op.fromIndex + 1}→P${op.toIndex + 1}`);
  const titlePreview = (op.title ?? "").trim().slice(0, 12);
  return titlePreview ? L(`+文字页「${titlePreview}」`, `+Page "${titlePreview}"`) : L("+文字页", "+Text Page");
}

export function formatPdfAnnotChip(annot: PdfAnnotationOp, L: (zh: string, en: string) => string): string {
  const textPreview = annot.text.trim().slice(0, 16);
  const suffix = annot.text.trim().length > 16 ? "…" : "";
  const isWm = annot.position === "center-watermark";
  return L(
    `P${annot.pageIndex + 1} ${isWm ? "水印" : "批注"}「${textPreview}${suffix}」`,
    `P${annot.pageIndex + 1} ${isWm ? "WM" : "Note"} "${textPreview}${suffix}"`,
  );
}

export function pptObjectKindLabel(kind: string, L: (zh: string, en: string) => string): string {
  if (kind === "title") return L("标题", "Title");
  if (kind === "text") return L("文本", "Text");
  if (kind === "picture") return L("图片", "Image");
  if (kind === "table") return L("表格", "Table");
  if (kind === "chart") return L("图表", "Chart");
  if (kind === "group") return L("组合", "Group");
  return L("形状", "Shape");
}

export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { tagName?: string; isContentEditable?: boolean };
  const tag = (el.tagName ?? "").toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(el.isContentEditable);
}

export function buildOfficeAiPrompt(args: {
  doc: ParsedOfficeDocResult;
  title: string;
  alias?: string;
  relativePath?: string;
  pdfExactPageCount?: number | null;
  isZh: boolean;
}): string {
  const { doc, title, alias, relativePath, pdfExactPageCount, isZh } = args;
  const cleanRel = relativePath?.replace(/\\/g, "/").replace(/^\/+/, "");
  const ref = alias && cleanRel ? `@${alias}/${cleanRel}` : cleanRel ? `@workspace/${cleanRel}` : title;
  const ext = (doc.sourceExt ? doc.sourceExt.replace(/^\./, "") : doc.kind).toUpperCase();
  const pages = doc.kind === "pdf" ? (pdfExactPageCount ?? doc.meta.pageCount) : doc.meta.pageCount;
  const details: string[] = [ext];
  if (pages) {
    const unit = doc.kind === "epub" || doc.kind === "ebook" ? (isZh ? "章" : "ch") : isZh ? "页" : "pg";
    details.push(`${pages} ${unit}`);
  }
  if (doc.meta.sheetCount) {
    details.push(isZh ? `${doc.meta.sheetCount} 表 · ${doc.meta.rowCount ?? 0} 行` : `${doc.meta.sheetCount} sheets · ${doc.meta.rowCount ?? 0} rows`);
  }
  details.push(isZh ? `${doc.meta.wordCount} 词` : `${doc.meta.wordCount} words`);
  return isZh
    ? `请结合文档 ${ref}（${details.join(" · ")}）分析核心内容，并给出清晰摘要与可执行建议。`
    : `Please analyze ${ref} (${details.join(" · ")}), summarize the key points, and suggest actionable improvements.`;
}
