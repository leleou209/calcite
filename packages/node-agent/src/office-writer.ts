/**
 * Sprint v0.8.0 · 零外部依赖纯 Node OOXML (`.docx` / `.xlsx` / `.pptx`) 写入与新建引擎。
 * 内置标准 PKZIP/DEFLATE 打包器（IEEE CRC32 + UTF-8 标志 `0x0800`），可与 `office-parser.ts` 完整往返。
 */
import { deflateRawSync } from "node:zlib";

export interface ZipWriteEntry { name: string; data: Buffer | string; store?: boolean; }
export interface DocxWriteInput { title?: string; markdown: string; }
export interface XlsxSheetWriteInput { name: string; headers: string[]; rows: string[][]; }
export interface XlsxWriteInput { sheets: XlsxSheetWriteInput[]; }
export interface PptxSlideWriteInput { title: string; text: string; notes?: string; }
export interface PptxWriteInput { title?: string; slides: PptxSlideWriteInput[]; }

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const NS_RELS = "http://schemas.openxmlformats.org/package/2006/relationships";
const NS_CT = "http://schemas.openxmlformats.org/package/2006/content-types";
const NS_OFF_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NS_W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const NS_X = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main";

// ── 1. Pure Node PKZIP/DEFLATE Builder (IEEE CRC32, UTF-8 0x0800) ───────────

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function buildZipEntries(entries: ZipWriteEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  const UTF8_FLAG = 0x0800;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, "/").replace(/^\/+/, ""), "utf8");
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const crc = crc32(rawBuf);
    const deflated = !entry.store && rawBuf.length > 0 ? deflateRawSync(rawBuf, { level: 6 }) : rawBuf;
    const useDeflate = !entry.store && rawBuf.length > 0 && deflated.length < rawBuf.length;
    const method = useDeflate ? 8 : 0;
    const compBuf = useDeflate ? deflated : rawBuf;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(UTF8_FLAG, 6);
    local.writeUInt16LE(method, 8); local.writeUInt16LE(0x5421, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compBuf.length, 18); local.writeUInt32LE(rawBuf.length, 22); local.writeUInt16LE(nameBuf.length, 26);
    localParts.push(local, nameBuf, compBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(UTF8_FLAG, 8); central.writeUInt16LE(method, 10); central.writeUInt16LE(0x5421, 14);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(compBuf.length, 20); central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function xmlEsc(text: string): string {
  return String(text ?? "").replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function relsXml(rels: Array<{ id: string; type: string; target: string }>): string {
  return `${XML_HEADER}<Relationships xmlns="${NS_RELS}">${rels.map((r) => `<Relationship Id="${r.id}" Type="${NS_OFF_REL}/${r.type}" Target="${r.target}"/>`).join("")}</Relationships>`;
}

function contentTypesXml(overrides: Array<[string, string]>): string {
  return `${XML_HEADER}<Types xmlns="${NS_CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.map(([p, ct]) => `<Override PartName="${p}" ContentType="${ct}"/>`).join("")}</Types>`;
}

// ── 2. Word (.docx) Writer ──────────────────────────────────────────────────

function renderDocxInlineRuns(text: string, forceBold = false): string {
  const tokens: Array<{ text: string; bold?: boolean; italic?: boolean; code?: boolean }> = [];
  const re = /(\*\*[^*]+\*\*|\*[^*\n]+\*|`[^`\n]+`)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) tokens.push({ text: text.slice(last, m.index) });
    const raw = m[1]!;
    if (raw.startsWith("**")) tokens.push({ text: raw.slice(2, -2), bold: true });
    else if (raw.startsWith("*")) tokens.push({ text: raw.slice(1, -1), italic: true });
    else tokens.push({ text: raw.slice(1, -1), code: true });
    last = re.lastIndex;
  }
  if (last < text.length) tokens.push({ text: text.slice(last) });
  if (tokens.length === 0) tokens.push({ text: "" });

  return tokens
    .map((tok) => {
      const rPr: string[] = [];
      if (forceBold || tok.bold) rPr.push("<w:b/>");
      if (tok.italic) rPr.push("<w:i/>");
      if (tok.code) rPr.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/>');
      const rPrXml = rPr.length > 0 ? `<w:rPr>${rPr.join("")}</w:rPr>` : "";
      return `<w:r>${rPrXml}<w:t xml:space="preserve">${xmlEsc(tok.text)}</w:t></w:r>`;
    })
    .join("");
}

function splitMdTableRow(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, "|").trim());
}

function isTableSep(line: string): boolean {
  const t = line.trim();
  return /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?$/.test(t) || /^\|?\s*:?-{2,}:?\s*\|$/.test(t);
}

function buildDocxTableXml(headers: string[], rows: string[][]): string {
  const cols = Math.max(headers.length, ...rows.map((r) => r.length), 1);
  const border = 'w:val="single" w:sz="4" w:color="CBD5E1"';
  const borders = `<w:tblBorders><w:top ${border}/><w:bottom ${border}/><w:left ${border}/><w:right ${border}/><w:insideH ${border}/><w:insideV ${border}/></w:tblBorders>`;
  const rowsXml = [headers, ...rows]
    .map((cells, rIdx) => {
      const hdr = rIdx === 0;
      const tcs = Array.from({ length: cols }, (_, cIdx) => {
        const shd = hdr ? '<w:shd w:val="clear" w:fill="F1F5F9"/>' : "";
        return `<w:tc><w:tcPr>${shd}</w:tcPr><w:p>${renderDocxInlineRuns(cells[cIdx] ?? "", hdr)}</w:p></w:tc>`;
      }).join("");
      return `<w:tr>${tcs}</w:tr>`;
    })
    .join("");
  return `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/>${borders}</w:tblPr>${rowsXml}</w:tbl>`;
}

export function buildDocxBuffer(input: DocxWriteInput): Buffer {
  const lines = String(input.markdown ?? "").replace(/\r\n/g, "\n").split("\n");
  const blocks: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) { i += 1; continue; }

    if (trimmed.startsWith("```")) {
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith("```")) {
        blocks.push(
          `<w:p><w:pPr><w:ind w:left="360"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/></w:rPr>` +
            `<w:t xml:space="preserve">${xmlEsc(lines[i]!)}</w:t></w:r></w:p>`,
        );
        i += 1;
      }
      if (i < lines.length) i += 1;
      continue;
    }
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]!)) {
      const headers = splitMdTableRow(lines[i]!);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim().includes("|")) { rows.push(splitMdTableRow(lines[i]!)); i += 1; }
      blocks.push(buildDocxTableXml(headers, rows));
      continue;
    }
    const hMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (hMatch) { blocks.push(`<w:p><w:pPr><w:pStyle w:val="Heading${hMatch[1]!.length}"/></w:pPr>${renderDocxInlineRuns(hMatch[2]!.trim())}</w:p>`); i += 1; continue; }
    const qMatch = trimmed.match(/^>\s?(.*)$/);
    if (qMatch) { blocks.push(`<w:p><w:pPr><w:pStyle w:val="Quote"/><w:ind w:left="720"/></w:pPr>${renderDocxInlineRuns(qMatch[1]!.trim())}</w:p>`); i += 1; continue; }
    const ulMatch = trimmed.match(/^[-*+]\s+(.+)$/);
    if (ulMatch) { blocks.push(`<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>${renderDocxInlineRuns(ulMatch[1]!)}</w:p>`); i += 1; continue; }
    const olMatch = trimmed.match(/^\d+[.)]\s+(.+)$/);
    if (olMatch) { blocks.push(`<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr>${renderDocxInlineRuns(olMatch[1]!)}</w:p>`); i += 1; continue; }
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) { blocks.push('<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="CBD5E1"/></w:pBdr></w:pPr></w:p>'); i += 1; continue; }
    const para: string[] = [trimmed];
    i += 1;
    while (
      i < lines.length && lines[i]!.trim() !== "" &&
      !/^(#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s?|```|---+$|\*\*\*+$)/.test(lines[i]!.trim()) &&
      !(lines[i]!.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]!))
    ) { para.push(lines[i]!.trim()); i += 1; }
    blocks.push(`<w:p>${renderDocxInlineRuns(para.join(" "))}</w:p>`);
  }

  if (blocks.length === 0) {
    blocks.push(`<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>${renderDocxInlineRuns(input.title?.trim() || "Document")}</w:p>`);
  }

  const headingStyles = [36, 30, 26, 24, 22, 20]
    .map((sz, idx) => `<w:style w:type="paragraph" w:styleId="Heading${idx + 1}"><w:name w:val="heading ${idx + 1}"/><w:rPr><w:b/><w:sz w:val="${sz}"/></w:rPr></w:style>`)
    .join("");
  const stylesXml =
    `${XML_HEADER}<w:styles xmlns:w="${NS_W}">` +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:sz w:val="22"/></w:rPr></w:style>' +
    `${headingStyles}<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:rPr><w:i/><w:color w:val="475569"/></w:rPr></w:style></w:styles>`;

  const numberingXml =
    `${XML_HEADER}<w:numbering xmlns:w="${NS_W}">` +
    '<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum>' +
    '<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum>' +
    '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>';

  const documentXml =
    `${XML_HEADER}<w:document xmlns:w="${NS_W}"><w:body>${blocks.join("")}` +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>';

  return buildZipEntries([
    {
      name: "[Content_Types].xml",
      data: contentTypesXml([
        ["/word/document.xml", "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"],
        ["/word/styles.xml", "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"],
        ["/word/numbering.xml", "application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"],
      ]),
    },
    { name: "_rels/.rels", data: relsXml([{ id: "rId1", type: "officeDocument", target: "word/document.xml" }]) },
    {
      name: "word/_rels/document.xml.rels",
      data: relsXml([
        { id: "rId1", type: "styles", target: "styles.xml" },
        { id: "rId2", type: "numbering", target: "numbering.xml" },
      ]),
    },
    { name: "word/styles.xml", data: stylesXml },
    { name: "word/numbering.xml", data: numberingXml },
    { name: "word/document.xml", data: documentXml },
  ]);
}

// ── 3. Excel (.xlsx) Writer ─────────────────────────────────────────────────

function colIndexToRef(idx: number): string {
  let n = idx + 1;
  let out = "";
  while (n > 0) {
    out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function sanitizeSheetNames(sheets: XlsxSheetWriteInput[]): string[] {
  const used = new Set<string>();
  return sheets.map((s, idx) => {
    const base = String(s.name ?? "").replace(/[\[\]:*?/\\]/g, "_").replace(/^'+|'+$/g, "").trim().slice(0, 31) || `Sheet${idx + 1}`;
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate.toLowerCase())) {
      const tag = ` (${suffix++})`;
      candidate = `${base.slice(0, Math.max(1, 31 - tag.length))}${tag}`;
    }
    used.add(candidate.toLowerCase());
    return candidate;
  });
}

const CANONICAL_NUM_RE = /^-?(?:0|[1-9]\d{0,14})(?:\.\d{1,12})?$/;

export function buildXlsxBuffer(input: XlsxWriteInput): Buffer {
  const rawSheets = input.sheets.length > 0 ? input.sheets : [{ name: "Sheet1", headers: ["列 1", "列 2"], rows: [["", ""]] }];
  const sheetNames = sanitizeSheetNames(rawSheets);
  const sharedStrings: string[] = [];
  const ssIndex = new Map<string, number>();
  let totalStrings = 0;

  const intern = (val: string): number => {
    totalStrings += 1;
    const hit = ssIndex.get(val);
    if (hit !== undefined) return hit;
    const next = sharedStrings.length;
    sharedStrings.push(val);
    ssIndex.set(val, next);
    return next;
  };

  const worksheetEntries: ZipWriteEntry[] = [];
  const wbSheets: string[] = [];
  const wbRels: Array<{ id: string; type: string; target: string }> = [];
  const overrides: Array<[string, string]> = [
    ["/xl/workbook.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"],
    ["/xl/styles.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"],
    ["/xl/sharedStrings.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"],
  ];

  for (let sIdx = 0; sIdx < rawSheets.length; sIdx += 1) {
    const sheet = rawSheets[sIdx]!;
    const num = sIdx + 1;
    const rowXmls: string[] = [];
    const allRows = [sheet.headers, ...sheet.rows];
    for (let rIdx = 0; rIdx < allRows.length; rIdx += 1) {
      const cells = allRows[rIdx] ?? [];
      const isHeader = rIdx === 0;
      const cellXmls: string[] = [];
      for (let cIdx = 0; cIdx < cells.length; cIdx += 1) {
        const val = String(cells[cIdx] ?? "");
        if (val === "" && !isHeader) continue;
        const ref = `${colIndexToRef(cIdx)}${rIdx + 1}`;
        if (!isHeader && CANONICAL_NUM_RE.test(val) && Number.isFinite(Number(val))) {
          cellXmls.push(`<c r="${ref}"><v>${val}</v></c>`);
        } else {
          cellXmls.push(`<c r="${ref}" t="s"${isHeader ? ' s="1"' : ""}><v>${intern(val)}</v></c>`);
        }
      }
      if (cellXmls.length > 0) rowXmls.push(`<row r="${rIdx + 1}">${cellXmls.join("")}</row>`);
    }
    worksheetEntries.push({
      name: `xl/worksheets/sheet${num}.xml`,
      data: `${XML_HEADER}<worksheet xmlns="${NS_X}"><sheetData>${rowXmls.join("")}</sheetData></worksheet>`,
    });
    wbSheets.push(`<sheet name="${xmlEsc(sheetNames[sIdx]!)}" sheetId="${num}" r:id="rId${num}"/>`);
    wbRels.push({ id: `rId${num}`, type: "worksheet", target: `worksheets/sheet${num}.xml` });
    overrides.push([`/xl/worksheets/sheet${num}.xml`, "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"]);
  }

  wbRels.push(
    { id: `rId${rawSheets.length + 1}`, type: "styles", target: "styles.xml" },
    { id: `rId${rawSheets.length + 2}`, type: "sharedStrings", target: "sharedStrings.xml" },
  );

  const stylesXml =
    `${XML_HEADER}<styleSheet xmlns="${NS_X}">` +
    '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
    '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs></styleSheet>';

  const ssXml =
    `${XML_HEADER}<sst xmlns="${NS_X}" count="${totalStrings}" uniqueCount="${sharedStrings.length}">` +
    sharedStrings.map((s) => `<si><t xml:space="preserve">${xmlEsc(s)}</t></si>`).join("") +
    "</sst>";

  return buildZipEntries([
    { name: "[Content_Types].xml", data: contentTypesXml(overrides) },
    { name: "_rels/.rels", data: relsXml([{ id: "rId1", type: "officeDocument", target: "xl/workbook.xml" }]) },
    { name: "xl/workbook.xml", data: `${XML_HEADER}<workbook xmlns="${NS_X}" xmlns:r="${NS_OFF_REL}"><sheets>${wbSheets.join("")}</sheets></workbook>` },
    { name: "xl/_rels/workbook.xml.rels", data: relsXml(wbRels) },
    { name: "xl/styles.xml", data: stylesXml },
    { name: "xl/sharedStrings.xml", data: ssXml },
    ...worksheetEntries,
  ]);
}

// ── 4. PowerPoint (.pptx) 16:9 Writer ───────────────────────────────────────

function drawingParas(text: string, pt: number, bold = false): string {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean);
  const sz = Math.round(pt * 100);
  const b = bold ? ' b="1"' : "";
  return (lines.length > 0 ? lines : [""])
    .map((line) => `<a:p><a:r><a:rPr lang="zh-CN" sz="${sz}"${b}/><a:t>${xmlEsc(line)}</a:t></a:r></a:p>`)
    .join("");
}

export function buildPptxBuffer(input: PptxWriteInput): Buffer {
  const slides = input.slides.length > 0 ? input.slides : [{ title: input.title?.trim() || "演示文稿", text: "在此编辑幻灯片正文要点" }];
  const nsPpt = `xmlns:a="${NS_A}" xmlns:r="${NS_OFF_REL}" xmlns:p="${NS_P}"`;
  const emptySpTree = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>';

  const slideEntries: ZipWriteEntry[] = [];
  const sldIds: string[] = [];
  const presRels: Array<{ id: string; type: string; target: string }> = [{ id: "rId1", type: "slideMaster", target: "slideMasters/slideMaster1.xml" }];
  const overrides: Array<[string, string]> = [
    ["/ppt/presentation.xml", "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"],
    ["/ppt/slideMasters/slideMaster1.xml", "application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"],
    ["/ppt/slideLayouts/slideLayout1.xml", "application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"],
    ["/ppt/theme/theme1.xml", "application/vnd.openxmlformats-officedocument.theme+xml"],
  ];

  for (let idx = 0; idx < slides.length; idx += 1) {
    const slide = slides[idx]!;
    const num = idx + 1;
    sldIds.push(`<p:sldId id="${256 + idx}" r:id="rId${num + 1}"/>`);
    presRels.push({ id: `rId${num + 1}`, type: "slide", target: `slides/slide${num}.xml` });
    overrides.push([`/ppt/slides/slide${num}.xml`, "application/vnd.openxmlformats-officedocument.presentationml.slide+xml"]);

    const slideXml =
      `${XML_HEADER}<p:sld ${nsPpt}><p:cSld><p:spTree>${emptySpTree}` +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>' +
      `<p:spPr><a:xfrm><a:off x="609600" y="457200"/><a:ext cx="10972800" cy="1143000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/>${drawingParas(slide.title, 32, true)}</p:txBody></p:sp>` +
      '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Content 2"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>' +
      `<p:spPr><a:xfrm><a:off x="609600" y="1828800"/><a:ext cx="10972800" cy="4343400"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/>${drawingParas(slide.text, 20)}</p:txBody></p:sp>` +
      "</p:spTree></p:cSld></p:sld>";

    const slideRels: Array<{ id: string; type: string; target: string }> = [{ id: "rId1", type: "slideLayout", target: "../slideLayouts/slideLayout1.xml" }];
    const cleanNotes = slide.notes?.trim() ?? "";
    if (cleanNotes) {
      slideRels.push({ id: "rId2", type: "notesSlide", target: `../notesSlides/notesSlide${num}.xml` });
      overrides.push([`/ppt/notesSlides/notesSlide${num}.xml`, "application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"]);
      const notesXml =
        `${XML_HEADER}<p:notes ${nsPpt}><p:cSld><p:spTree>${emptySpTree}` +
        `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${drawingParas(cleanNotes, 14)}</p:txBody></p:sp>` +
        "</p:spTree></p:cSld></p:notes>";
      slideEntries.push(
        { name: `ppt/notesSlides/notesSlide${num}.xml`, data: notesXml },
        { name: `ppt/notesSlides/_rels/notesSlide${num}.xml.rels`, data: relsXml([{ id: "rId1", type: "slide", target: `../slides/slide${num}.xml` }]) },
      );
    }
    slideEntries.push(
      { name: `ppt/slides/slide${num}.xml`, data: slideXml },
      { name: `ppt/slides/_rels/slide${num}.xml.rels`, data: relsXml(slideRels) },
    );
  }

  const themeXml =
    `${XML_HEADER}<a:theme xmlns:a="${NS_A}" name="Calcite"><a:themeElements><a:clrScheme name="Calcite">` +
    '<a:dk1><a:srgbClr val="111827"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="334155"/></a:dk2><a:lt2><a:srgbClr val="F8FAFC"/></a:lt2>' +
    '<a:accent1><a:srgbClr val="D97706"/></a:accent1><a:accent2><a:srgbClr val="2563EB"/></a:accent2><a:accent3><a:srgbClr val="059669"/></a:accent3><a:accent4><a:srgbClr val="7C3AED"/></a:accent4>' +
    '<a:accent5><a:srgbClr val="DB2777"/></a:accent5><a:accent6><a:srgbClr val="0891B2"/></a:accent6><a:hlink><a:srgbClr val="2563EB"/></a:hlink><a:folHlink><a:srgbClr val="7C3AED"/></a:folHlink>' +
    '</a:clrScheme><a:fontScheme name="Calcite"><a:majorFont><a:latin typeface="Segoe UI"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface="Segoe UI"/></a:majorFont>' +
    '<a:minorFont><a:latin typeface="Segoe UI"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface="Segoe UI"/></a:minorFont></a:fontScheme>' +
    '<a:fmtScheme name="Calcite"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>' +
    '<a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="28575"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>' +
    '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>' +
    '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>';

  const defaultTextStyleXml =
    '<p:defaultTextStyle><a:defPPr><a:defRPr lang="zh-CN"/></a:defPPr>' +
    '<a:lvl1pPr marL="0" algn="l"><a:defRPr lang="zh-CN" sz="1800" kern="1200"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr></a:lvl1pPr>' +
    '<a:lvl2pPr marL="457200" algn="l"><a:defRPr lang="zh-CN" sz="1600" kern="1200"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr></a:lvl2pPr>' +
    '<a:lvl3pPr marL="914400" algn="l"><a:defRPr lang="zh-CN" sz="1400" kern="1200"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr></a:lvl3pPr>' +
    "</p:defaultTextStyle>";

  const txStylesXml =
    "<p:txStyles>" +
    '<p:titleStyle><a:lvl1pPr algn="l"><a:defRPr lang="zh-CN" sz="3200" b="1"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mj-lt"/><a:ea typeface="+mj-ea"/><a:cs typeface="+mj-cs"/></a:defRPr></a:lvl1pPr></p:titleStyle>' +
    '<p:bodyStyle><a:lvl1pPr marL="0" algn="l"><a:defRPr lang="zh-CN" sz="2000"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr></a:lvl1pPr><a:lvl2pPr marL="457200" algn="l"><a:defRPr lang="zh-CN" sz="1800"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr></a:lvl2pPr></p:bodyStyle>' +
    '<p:otherStyle><a:defPPr><a:defRPr lang="zh-CN"/></a:defPPr><a:lvl1pPr marL="0" algn="l"><a:defRPr lang="zh-CN" sz="1800"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr></a:lvl1pPr></p:otherStyle>' +
    "</p:txStyles>";

  return buildZipEntries([
    { name: "[Content_Types].xml", data: contentTypesXml(overrides) },
    { name: "_rels/.rels", data: relsXml([{ id: "rId1", type: "officeDocument", target: "ppt/presentation.xml" }]) },
    {
      name: "ppt/presentation.xml",
      data: `${XML_HEADER}<p:presentation ${nsPpt}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${sldIds.join("")}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000" type="screen16x9"/><p:notesSz cx="6858000" cy="9144000"/>${defaultTextStyleXml}</p:presentation>`,
    },
    { name: "ppt/_rels/presentation.xml.rels", data: relsXml(presRels) },
    {
      name: "ppt/slideMasters/slideMaster1.xml",
      data: `${XML_HEADER}<p:sldMaster ${nsPpt}><p:cSld><p:spTree>${emptySpTree}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>${txStylesXml}</p:sldMaster>`,
    },
    {
      name: "ppt/slideMasters/_rels/slideMaster1.xml.rels",
      data: relsXml([
        { id: "rId1", type: "slideLayout", target: "../slideLayouts/slideLayout1.xml" },
        { id: "rId2", type: "theme", target: "../theme/theme1.xml" },
      ]),
    },
    { name: "ppt/slideLayouts/slideLayout1.xml", data: `${XML_HEADER}<p:sldLayout ${nsPpt} type="obj"><p:cSld name="Title and Content"><p:spTree>${emptySpTree}</p:spTree></p:cSld></p:sldLayout>` },
    { name: "ppt/slideLayouts/_rels/slideLayout1.xml.rels", data: relsXml([{ id: "rId1", type: "slideMaster", target: "../slideMasters/slideMaster1.xml" }]) },
    { name: "ppt/theme/theme1.xml", data: themeXml },
    ...slideEntries,
  ]);
}

// ── 5. RTF & OpenDocument (.odt) Writers ────────────────────────────────────

function rtfEsc(text: string): string {
  let out = "";
  for (const ch of String(text ?? "")) {
    const cp = ch.codePointAt(0)!;
    if (ch === "\\" || ch === "{" || ch === "}") out += `\\${ch}`;
    else if (cp < 0x80) out += ch;
    else if (cp <= 0xffff) out += `\\u${cp > 0x7fff ? cp - 0x10000 : cp}?`;
    else out += `\\u${Math.floor((cp - 0x10000) / 0x400) + 0xd800 - 0x10000}?\\u${((cp - 0x10000) % 0x400) + 0xdc00 - 0x10000}?`;
  }
  return out;
}

export function buildRtfBuffer(input: DocxWriteInput): Buffer {
  const body: string[] = [];
  for (const raw of String(input.markdown ?? "").replace(/\r\n/g, "\n").split("\n")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const h = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (h) body.push(`{\\b\\fs${h[1]!.length === 1 ? 36 : h[1]!.length === 2 ? 30 : 26} ${rtfEsc(h[2]!.trim())}}\\par`);
    else body.push(`{\\fs22 ${rtfEsc(trimmed)}}\\par`);
  }
  if (body.length === 0) body.push(`{\\b\\fs36 ${rtfEsc(input.title?.trim() || "Document")}}\\par`);
  return Buffer.from(`{\\rtf1\\ansi\\ansicpg936\\deff0{\\fonttbl{\\f0 Microsoft YaHei;}}\\uc1\n${body.join("\n")}\n}`, "ascii");
}

export function buildOdtBuffer(input: DocxWriteInput): Buffer {
  const lines = String(input.markdown ?? "").replace(/\r\n/g, "\n").split("\n");
  const bodyBlocks: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) { i += 1; continue; }
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]!)) {
      const headers = splitMdTableRow(lines[i]!);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim().includes("|")) { rows.push(splitMdTableRow(lines[i]!)); i += 1; }
      const cols = Math.max(headers.length, ...rows.map((r) => r.length), 1);
      const colDecls = `<table:table-column table:number-columns-repeated="${cols}"/>`;
      const rowXml = [headers, ...rows]
        .map((r) => `<table:table-row>${Array.from({ length: cols }, (_, c) => `<table:table-cell office:value-type="string"><text:p>${xmlEsc(r[c] ?? "")}</text:p></table:table-cell>`).join("")}</table:table-row>`)
        .join("");
      bodyBlocks.push(`<table:table table:name="Table${bodyBlocks.length + 1}">${colDecls}${rowXml}</table:table>`);
      continue;
    }
    const h = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (h) { bodyBlocks.push(`<text:h text:outline-level="${h[1]!.length}">${xmlEsc(h[2]!.trim())}</text:h>`); i += 1; continue; }
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i]!.trim())) {
        items.push(`<text:list-item><text:p>${xmlEsc(lines[i]!.trim().replace(/^[-*+]\s+/, ""))}</text:p></text:list-item>`);
        i += 1;
      }
      bodyBlocks.push(`<text:list>${items.join("")}</text:list>`);
      continue;
    }
    bodyBlocks.push(`<text:p>${xmlEsc(trimmed)}</text:p>`);
    i += 1;
  }
  if (bodyBlocks.length === 0) bodyBlocks.push(`<text:h text:outline-level="1">${xmlEsc(input.title?.trim() || "Document")}</text:h>`);

  const manifestXml =
    `${XML_HEADER}<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">` +
    '<manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/>' +
    '<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>' +
    '<manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>' +
    '<manifest:file-entry manifest:full-path="meta.xml" manifest:media-type="text/xml"/></manifest:manifest>';
  const metaXml =
    `${XML_HEADER}<office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/" office:version="1.2">` +
    `<office:meta><dc:title>${xmlEsc(input.title?.trim() || "Document")}</dc:title></office:meta></office:document-meta>`;
  const stylesXml =
    `${XML_HEADER}<office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" office:version="1.2"><office:styles/></office:document-styles>`;
  const contentXml =
    `${XML_HEADER}<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" office:version="1.2">` +
    `<office:body><office:text>${bodyBlocks.join("")}</office:text></office:body></office:document-content>`;

  return buildZipEntries([
    { name: "mimetype", data: "application/vnd.oasis.opendocument.text", store: true },
    { name: "META-INF/manifest.xml", data: manifestXml },
    { name: "meta.xml", data: metaXml },
    { name: "styles.xml", data: stylesXml },
    { name: "content.xml", data: contentXml },
  ]);
}

// ── 6. Starter Document Factory ─────────────────────────────────────────────

export function createStarterOfficeBuffer(kind: "docx" | "xlsx" | "pptx" | "odt" | "rtf", baseName: string): Buffer {
  const title = baseName.replace(/\.[^.]+$/, "").trim() || "Untitled";
  const starterMd = `# ${title}\n\n在此开始编写文档正文。\n\n## 要点\n\n- 要点一\n- 要点二\n`;
  if (kind === "docx") return buildDocxBuffer({ title, markdown: starterMd });
  if (kind === "odt") return buildOdtBuffer({ title, markdown: starterMd });
  if (kind === "rtf") return buildRtfBuffer({ title, markdown: starterMd });
  if (kind === "xlsx") return buildXlsxBuffer({ sheets: [{ name: "Sheet1", headers: ["项目", "数值", "备注"], rows: [["示例条目", "100", "可直接双击编辑"]] }] });
  return buildPptxBuffer({ title, slides: [{ title, text: "核心观点一\n核心观点二", notes: "演讲者备注" }] });
}
