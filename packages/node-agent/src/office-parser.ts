/**
 * Wave 14 · 零外部依赖纯 Node 24 办公文档与 PDF 结构化提取引擎。
 *
 * 支持：
 * - `.docx`（Word）：提取标题层级、段落与表格 → 干净 Markdown + 轻量预览 HTML；
 * - `.pptx`（PowerPoint）：按页码顺序提取每张幻灯片标题、正文要点与演讲者备注；
 * - `.xlsx`（Excel）：解析 workbook / sharedStrings / worksheets → 多 Sheet 行列数组 + Markdown 表；
 * - `.csv` / `.tsv`：RFC-4180 引号兼容解析 → Sheet 行列数组 + Markdown 表；
 * - `.pdf`：解析明文与 FlateDecode 压缩流中的文本对象（BT..ET / Tj / TJ）并按页汇总。
 */
import { readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import { inflateRawSync, inflateSync } from "node:zlib";
import {
  parseEpubEntries,
  parseFb2Buffer,
  parseLegacyDocBuffer,
  parseMobiBuffer,
  parseOdtEntries,
  parseRtfBuffer,
} from "./office-doc-and-ebook-parser.ts";
import { countDocWords, decodeXmlEntities } from "./office-ebook-parser.ts";
import { extractXmlTextRuns, parsePptxEntries, parseXmlStrict, type XmlNode } from "./office-pptx-parser.ts";

export { parsePptxEntries, parseXmlStrict, type XmlNode };

export type OfficeDocKind = "pdf" | "docx" | "doc" | "odt" | "rtf" | "pptx" | "xlsx" | "csv" | "epub" | "ebook";

export type SlideObjectKind =
  | "title"
  | "text"
  | "picture"
  | "shape"
  | "table"
  | "chart"
  | "group"
  | "other";

export interface SlideObject {
  shapePath: string[];
  kind: SlideObjectKind;
  name: string;
  text?: string;
  bounds?: readonly [number, number, number, number];
  previewKey?: string;
  order: number;
}

export interface SlideTextBlock {
  id: string;
  kind: "title" | "body" | "notes";
  text: string;
  shapePath?: string[];
}

export interface OfficeDocPage {
  index: number;
  title?: string;
  text: string;
  notes?: string;
  /** OOXML 幻灯片部件路径，如 ppt/slides/slide3.xml（§6.1）。 */
  part?: string;
  /** 按 presentation.xml sldIdLst 恢复的真实展示页号（从 1 开始）。 */
  displayIndex?: number;
  /** 稳定文本块列表（正文与备注分离，供 slideText 精准引用）。 */
  blocks?: SlideTextBlock[];
  /** 解析出的真实形状对象列表（按 cNvPr id 构成 shapePath，§6.2）。 */
  objects?: SlideObject[];
  /** 结构解析告警（如缺少页序、ID 冲突、无法解析变换等）。 */
  warnings?: string[];
}

export interface OfficeDocSheet {
  name: string;
  headers: string[];
  rows: string[][];
}

export interface OfficeBookMeta {
  author?: string;
  language?: string;
  publisher?: string;
  drmProtected?: boolean;
}

export interface ParsedOfficeDoc {
  kind: OfficeDocKind;
  title: string;
  sourceExt?: string;
  readOnlyReason?: string;
  bookMeta?: OfficeBookMeta;
  markdown: string;
  pages?: OfficeDocPage[];
  sheets?: OfficeDocSheet[];
  meta: {
    sizeBytes: number;
    pageCount?: number;
    sheetCount?: number;
    rowCount?: number;
    wordCount: number;
  };
}

export function detectOfficeKind(fileName: string): OfficeDocKind | null {
  const ext = extname(fileName).toLowerCase();
  if (ext === ".pdf") return "pdf";
  if (ext === ".docx" || ext === ".docm" || ext === ".dotx" || ext === ".dotm") return "docx";
  if (ext === ".doc" || ext === ".wps") return "doc";
  if (ext === ".odt") return "odt";
  if (ext === ".rtf") return "rtf";
  if (ext === ".pptx") return "pptx";
  if (ext === ".xlsx") return "xlsx";
  if (ext === ".csv" || ext === ".tsv") return "csv";
  if (ext === ".epub") return "epub";
  if (ext === ".mobi" || ext === ".azw3" || ext === ".azw" || ext === ".fb2") return "ebook";
  return null;
}

export interface ZipExtractLimits {
  maxEntries?: number;
  maxEntryBytes?: number;
  maxTotalBytes?: number;
}

const DEFAULT_ZIP_LIMITS: Required<ZipExtractLimits> = {
  maxEntries: 1000,
  maxEntryBytes: 16 * 1024 * 1024, // 16 MiB
  maxTotalBytes: 48 * 1024 * 1024, // 48 MiB
};

function isSafeZipEntryName(name: string): boolean {
  if (!name || name.includes("\0") || name.includes("\\") || name.startsWith("/")) return false;
  const segments = name.split("/");
  return segments.every((s) => s !== "..");
}

/** 轻量纯 Node ZIP 解析器（仅依赖内建 node:zlib，带条目数/单条/总解压字节/路径穿越护栏，§6.2.1）。 */
export function extractZipEntries(buf: Buffer, limits: ZipExtractLimits = {}): Map<string, Buffer> {
  const maxEntries = limits.maxEntries ?? DEFAULT_ZIP_LIMITS.maxEntries;
  const maxEntryBytes = limits.maxEntryBytes ?? DEFAULT_ZIP_LIMITS.maxEntryBytes;
  const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_ZIP_LIMITS.maxTotalBytes;
  const entries = new Map<string, Buffer>();
  // 查找 End of Central Directory (0x06054b50)
  const minEocd = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minEocd; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return entries;
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let pos = cdOffset;
  const cdEnd = Math.min(buf.length, cdOffset + cdSize);
  let entryCount = 0;
  let totalDecompressed = 0;

  while (pos + 46 <= cdEnd) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    entryCount += 1;
    if (entryCount > maxEntries) {
      throw new Error(`压缩包条目数超过安全上限（>${maxEntries}）`);
    }
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/") || localOffset + 30 > buf.length) continue;
    if (!isSafeZipEntryName(name)) {
      throw new Error(`压缩包包含非法越界路径条目：${name}`);
    }
    if (uncompSize > maxEntryBytes) {
      throw new Error(`压缩包单条解压字节超限：${name}（${uncompSize} > ${maxEntryBytes}）`);
    }
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) continue;
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = Math.min(buf.length, dataStart + compSize);
    const slice = buf.subarray(dataStart, dataEnd);
    try {
      let content: Buffer | undefined;
      if (method === 0) {
        if (slice.length > maxEntryBytes) {
          throw new Error(`压缩包单条字节超限：${name}`);
        }
        content = slice;
      } else if (method === 8) {
        content = inflateRawSync(slice, { maxOutputLength: maxEntryBytes });
      }
      if (content) {
        totalDecompressed += content.length;
        if (totalDecompressed > maxTotalBytes) {
          throw new Error(`压缩包累计解压字节超过安全上限（>${maxTotalBytes}）`);
        }
        entries.set(name, content);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/超过安全上限|超限|越界|ERR_BUFFER_TOO_LARGE|maxOutputLength/i.test(msg)) {
        throw new Error(`压缩包安全校验失败（${name}）：${msg}`);
      }
      /* 跳过损坏单项，不影响整份文档 */
    }
  }
  return entries;
}

function sheetToMarkdown(sheet: OfficeDocSheet, maxRows = 60): string {
  const cols = Math.max(sheet.headers.length, ...sheet.rows.slice(0, maxRows).map((r) => r.length), 1);
  const esc = (s: string) => String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
  const headerCells = Array.from({ length: cols }, (_, i) => esc(sheet.headers[i] ?? `列${i + 1}`));
  const lines: string[] = [
    `| ${headerCells.join(" | ")} |`,
    `| ${headerCells.map(() => "---").join(" | ")} |`,
  ];
  for (const row of sheet.rows.slice(0, maxRows)) {
    const cells = Array.from({ length: cols }, (_, i) => esc(row[i] ?? ""));
    lines.push(`| ${cells.join(" | ")} |`);
  }
  if (sheet.rows.length > maxRows) {
    lines.push(`\n*（共 ${sheet.rows.length} 行，预览前 ${maxRows} 行）*`);
  }
  return lines.join("\n");
}

/** 1. Word (.docx) 解析 */
function parseDocx(buf: Buffer, title: string): ParsedOfficeDoc {
  const zip = extractZipEntries(buf);
  const docXml = zip.get("word/document.xml")?.toString("utf8") ?? "";
  if (!docXml) {
    return {
      kind: "docx",
      title,
      markdown: `# ${title}\n\n（未在 .docx 包内找到 word/document.xml 正文）`,
      meta: { sizeBytes: buf.length, wordCount: 0 },
    };
  }
  const blocks: string[] = [];
  // 先替换表格为占位标记，按文档顺序输出段落与表格
  const tables: string[] = [];
  const withTableTokens = docXml.replace(/<w:tbl\b[\s\S]*?<\/w:tbl>/g, (tblXml) => {
    const rows: string[][] = [];
    const trRegex = /<w:tr\b[\s\S]*?<\/w:tr>/g;
    let tr: RegExpExecArray | null;
    while ((tr = trRegex.exec(tblXml)) !== null) {
      const cells: string[] = [];
      const tcRegex = /<w:tc\b[\s\S]*?<\/w:tc>/g;
      let tc: RegExpExecArray | null;
      while ((tc = tcRegex.exec(tr[0])) !== null) {
        const cellText = extractXmlTextRuns(tc[0], /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g).trim();
        cells.push(cellText);
      }
      if (cells.length > 0) rows.push(cells);
    }
    if (rows.length === 0) return "";
    const md = sheetToMarkdown({ name: "table", headers: rows[0]!, rows: rows.slice(1) }, 100);
    const idx = tables.push(md) - 1;
    return `<w:p><w:r><w:t>__CALCITE_TBL_${idx}__</w:t></w:r></w:p>`;
  });

  const pRegex = /<w:p\b[\s\S]*?<\/w:p>/g;
  let pm: RegExpExecArray | null;
  while ((pm = pRegex.exec(withTableTokens)) !== null) {
    const pXml = pm[0];
    const text = extractXmlTextRuns(pXml, /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g).trim();
    if (!text) continue;
    const tblMatch = text.match(/^__CALCITE_TBL_(\d+)__$/);
    if (tblMatch) {
      blocks.push(tables[Number(tblMatch[1])] ?? "");
      continue;
    }
    const styleMatch = pXml.match(/<w:pStyle\b[^>]*w:val="([^"]+)"/);
    const style = (styleMatch?.[1] ?? "").toLowerCase();
    if (/heading1|title|标题\s*1/.test(style)) blocks.push(`# ${text}`);
    else if (/heading2|subtitle|标题\s*2/.test(style)) blocks.push(`## ${text}`);
    else if (/heading3|标题\s*3/.test(style)) blocks.push(`### ${text}`);
    else if (/<w:numPr\b/.test(pXml)) blocks.push(`- ${text}`);
    else blocks.push(text);
  }
  const markdown = blocks.length > 0 ? blocks.join("\n\n") : `# ${title}\n\n（空文档）`;
  return {
    kind: "docx",
    title,
    markdown,
    meta: { sizeBytes: buf.length, wordCount: countDocWords(markdown) },
  };
}

/** 2. PowerPoint (.pptx) 解析：委托 `office-pptx-parser.ts` 按 sldIdLst 恢复真实页序并提取形状身份（§6.1 / §6.2）。 */
export function parsePptx(buf: Buffer, title: string): ParsedOfficeDoc {
  return parsePptxEntries(extractZipEntries(buf), buf.length, title);
}

function colRefToIndex(ref: string): number {
  const letters = ref.replace(/[^A-Za-z]/g, "").toUpperCase();
  let n = 0;
  for (let i = 0; i < letters.length; i += 1) {
    n = n * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, n - 1);
}

/** 3. Excel (.xlsx) 解析 */
function parseXlsx(buf: Buffer, title: string): ParsedOfficeDoc {
  const zip = extractZipEntries(buf);
  const sharedStrings: string[] = [];
  const ssXml = zip.get("xl/sharedStrings.xml")?.toString("utf8") ?? "";
  if (ssXml) {
    const siRegex = /<si\b[\s\S]*?<\/si>/g;
    let si: RegExpExecArray | null;
    while ((si = siRegex.exec(ssXml)) !== null) {
      sharedStrings.push(extractXmlTextRuns(si[0], /<t\b[^>]*>([\s\S]*?)<\/t>/g));
    }
  }
  const sheetNames: string[] = [];
  const wbXml = zip.get("xl/workbook.xml")?.toString("utf8") ?? "";
  if (wbXml) {
    const shRegex = /<sheet\b[^>]*name="([^"]+)"/g;
    let sh: RegExpExecArray | null;
    while ((sh = shRegex.exec(wbXml)) !== null) {
      sheetNames.push(decodeXmlEntities(sh[1] ?? ""));
    }
  }
  const sheetFiles = [...zip.keys()]
    .map((k) => {
      const m = k.match(/^xl\/worksheets\/sheet(\d+)\.xml$/);
      return m ? { key: k, num: Number(m[1]) } : null;
    })
    .filter((item): item is { key: string; num: number } => item !== null)
    .sort((a, b) => a.num - b.num);

  const sheets: OfficeDocSheet[] = [];
  let totalRows = 0;
  for (let idx = 0; idx < sheetFiles.length; idx += 1) {
    const file = sheetFiles[idx]!;
    const xml = zip.get(file.key)?.toString("utf8") ?? "";
    const rawRows: string[][] = [];
    const rowRegex = /<row\b[\s\S]*?<\/row>/g;
    let rm: RegExpExecArray | null;
    while ((rm = rowRegex.exec(xml)) !== null) {
      const rowCells: string[] = [];
      const cRegex = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
      let cm: RegExpExecArray | null;
      while ((cm = cRegex.exec(rm[0])) !== null) {
        const attrs = cm[1] ?? "";
        const body = cm[2] ?? "";
        const rMatch = attrs.match(/\br="([A-Z]+\d+)"/i);
        const tMatch = attrs.match(/\bt="([^"]+)"/);
        const colIdx = rMatch ? colRefToIndex(rMatch[1]!) : rowCells.length;
        const type = tMatch?.[1] ?? "";
        let value = "";
        if (type === "s") {
          const vMatch = body.match(/<v>([\s\S]*?)<\/v>/);
          value = sharedStrings[Number(vMatch?.[1] ?? -1)] ?? "";
        } else if (type === "inlineStr") {
          value = extractXmlTextRuns(body, /<t\b[^>]*>([\s\S]*?)<\/t>/g);
        } else {
          const vMatch = body.match(/<v>([\s\S]*?)<\/v>/);
          value = decodeXmlEntities(vMatch?.[1] ?? "");
        }
        while (rowCells.length <= colIdx) rowCells.push("");
        rowCells[colIdx] = value;
      }
      if (rowCells.some((cell) => cell.trim() !== "")) rawRows.push(rowCells);
    }
    const name = sheetNames[idx] ?? `Sheet${file.num}`;
    const headers = rawRows[0] ?? [];
    const rows = rawRows.slice(1);
    totalRows += rows.length;
    sheets.push({ name, headers, rows });
  }
  const mdParts = sheets.map((s) => `## 工作表：${s.name}（${s.rows.length} 行）\n\n${sheetToMarkdown(s)}`);
  const markdown = mdParts.length > 0 ? `# ${title}\n\n${mdParts.join("\n\n")}` : `# ${title}\n\n（空表格）`;
  return {
    kind: "xlsx",
    title,
    markdown,
    sheets,
    meta: { sizeBytes: buf.length, sheetCount: sheets.length, rowCount: totalRows, wordCount: countDocWords(markdown) },
  };
}

/** 4. CSV / TSV RFC-4180 解析 */
export function parseCsvText(raw: string, delimiter?: string): string[][] {
  const text = raw.replace(/^\uFEFF/, "");
  const sep = delimiter ?? (text.split(/\r?\n/)[0]?.includes("\t") && !text.split(/\r?\n/)[0]?.includes(",") ? "\t" : ",");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === "\"") {
        if (text[i + 1] === "\"") {
          field += "\"";
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === "\"") {
      inQuotes = true;
    } else if (ch === sep) {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field);
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((c) => c.trim() !== "")) rows.push(row);
  return rows;
}

function parseCsv(buf: Buffer, title: string): ParsedOfficeDoc {
  const delimiter = title.toLowerCase().endsWith(".tsv") ? "\t" : undefined;
  const allRows = parseCsvText(buf.toString("utf8"), delimiter);
  const sheet: OfficeDocSheet = {
    name: title,
    headers: allRows[0] ?? [],
    rows: allRows.slice(1),
  };
  const markdown = `# ${title}（${sheet.rows.length} 行）\n\n${sheetToMarkdown(sheet)}`;
  return {
    kind: "csv",
    title,
    markdown,
    sheets: [sheet],
    meta: { sizeBytes: buf.length, sheetCount: 1, rowCount: sheet.rows.length, wordCount: countDocWords(markdown) },
  };
}

function decodePdfLiteral(str: string): string {
  return str
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\([()\\])/g, "$1")
    .replace(/\\([0-7]{1,3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
}

function decodePdfHex(hex: string): string {
  const clean = hex.replace(/\s+/g, "");
  if (clean.length >= 4 && clean.toUpperCase().startsWith("FEFF")) {
    let out = "";
    for (let i = 4; i + 3 < clean.length; i += 4) {
      out += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16));
    }
    return out;
  }
  const bytes: number[] = [];
  for (let i = 0; i + 1 < clean.length; i += 2) {
    bytes.push(parseInt(clean.slice(i, i + 2), 16));
  }
  return Buffer.from(bytes).toString("utf8");
}

function extractTextFromPdfStream(streamText: string): string {
  const lines: string[] = [];
  const btRegex = /BT([\s\S]*?)ET/g;
  let bm: RegExpExecArray | null;
  while ((bm = btRegex.exec(streamText)) !== null) {
    const block = bm[1] ?? "";
    const parts: string[] = [];
    const opRegex = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj|<([0-9A-Fa-f\s]+)>\s*Tj|\[([\s\S]*?)\]\s*TJ/g;
    let om: RegExpExecArray | null;
    while ((om = opRegex.exec(block)) !== null) {
      if (om[1] !== undefined) parts.push(decodePdfLiteral(om[1]));
      else if (om[2] !== undefined) parts.push(decodePdfHex(om[2]));
      else if (om[3] !== undefined) {
        const inner = om[3];
        const subRegex = /\(([^()\\]*(?:\\.[^()\\]*)*)\)|<([0-9A-Fa-f\s]+)>/g;
        let sm: RegExpExecArray | null;
        while ((sm = subRegex.exec(inner)) !== null) {
          if (sm[1] !== undefined) parts.push(decodePdfLiteral(sm[1]));
          else if (sm[2] !== undefined) parts.push(decodePdfHex(sm[2]));
        }
      }
    }
    const joined = parts.join("").trim();
    if (joined) lines.push(joined);
  }
  return lines.join("\n");
}

export const MAX_OFFICE_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_PDF_STREAM_BYTES = 16 * 1024 * 1024;
export const MAX_PDF_TOTAL_INFLATED_BYTES = 48 * 1024 * 1024;

/** 5. PDF 轻量结构化文本提取（解析未压缩与 FlateDecode 内容流） */
function parsePdf(buf: Buffer, title: string): ParsedOfficeDoc {
  const raw = buf.toString("latin1");
  const pages: OfficeDocPage[] = [];
  const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let sm: RegExpExecArray | null;
  let pageIdx = 0;
  let totalInflatedBytes = 0;
  while ((sm = streamRegex.exec(raw)) !== null) {
    const sliceStart = sm.index + sm[0].indexOf("\n") + 1;
    const contentLen = sm[1]?.length ?? 0;
    const rawSlice = buf.subarray(sliceStart, sliceStart + contentLen);
    let decodedText = "";
    try {
      const inflated = inflateSync(rawSlice, { maxOutputLength: MAX_PDF_STREAM_BYTES });
      totalInflatedBytes += inflated.length;
      if (totalInflatedBytes > MAX_PDF_TOTAL_INFLATED_BYTES) {
        throw new Error(`PDF 累计解压流字节超过安全上限（>${MAX_PDF_TOTAL_INFLATED_BYTES}）`);
      }
      decodedText = inflated.toString("latin1");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (
        code === "ERR_BUFFER_TOO_LARGE" ||
        /超过安全上限|ERR_BUFFER_TOO_LARGE|maxOutputLength|Cannot create a Buffer larger/i.test(msg)
      ) {
        throw new Error(`PDF 压缩流安全校验失败：${msg}`);
      }
      decodedText = rawSlice.toString("latin1");
    }
    if (!decodedText.includes("BT")) continue;
    const text = extractTextFromPdfStream(decodedText).trim();
    if (text) {
      pageIdx += 1;
      pages.push({ index: pageIdx, title: `第 ${pageIdx} 页`, text });
    }
  }
  const markdown =
    pages.length > 0
      ? `# ${title}\n\n` + pages.map((p) => `## 第 ${p.index} 页\n\n${p.text}`).join("\n\n---\n\n")
      : `# ${title}\n\n（该 PDF 为扫描图片型或采用特殊字体编码，暂未提取到可复制文本；可直接在工作台 PDF 预览器查看或接入视觉模型阅读）`;
  return {
    kind: "pdf",
    title,
    markdown,
    pages,
    meta: { sizeBytes: buf.length, pageCount: pages.length, wordCount: countDocWords(markdown) },
  };
}

export function parseOfficeBuffer(buf: Buffer, fileName: string): ParsedOfficeDoc {
  const kind = detectOfficeKind(fileName);
  const title = basename(fileName);
  const ext = extname(fileName).toLowerCase();
  switch (kind) {
    case "docx": {
      const doc = parseDocx(buf, title);
      doc.sourceExt = ext;
      if (ext === ".docm" || ext === ".dotm") {
        doc.readOnlyReason = "含宏 Word 文档（.docm/.dotm）保存时将另存为 .docx，确保原文件 VBA 宏不被破坏。";
      }
      return doc;
    }
    case "doc":
      return parseLegacyDocBuffer(buf, title, ext);
    case "odt":
      return parseOdtEntries(extractZipEntries(buf), title, buf.length);
    case "rtf":
      return parseRtfBuffer(buf, title);
    case "pptx":
      return { ...parsePptx(buf, title), sourceExt: ext };
    case "xlsx":
      return { ...parseXlsx(buf, title), sourceExt: ext };
    case "csv":
      return { ...parseCsv(buf, title), sourceExt: ext };
    case "pdf":
      return { ...parsePdf(buf, title), sourceExt: ext };
    case "epub":
      return parseEpubEntries(extractZipEntries(buf), title, buf.length);
    case "ebook":
      return ext === ".fb2" ? parseFb2Buffer(buf, title) : parseMobiBuffer(buf, title, ext);
    default:
      throw new Error(`不支持的办公文档格式：${fileName}`);
  }
}

export function parseOfficeFile(absPath: string): ParsedOfficeDoc {
  const st = statSync(absPath);
  if (st.size > MAX_OFFICE_FILE_BYTES) {
    throw new Error(`办公文档体积超过安全上限（${st.size} > ${MAX_OFFICE_FILE_BYTES} 字节）：${basename(absPath)}`);
  }
  const buf = readFileSync(absPath);
  return parseOfficeBuffer(buf, absPath);
}
