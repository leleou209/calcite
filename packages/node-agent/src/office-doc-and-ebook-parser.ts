/**
 * Sprint v0.8.1 · 纯 Node 零外部依赖扩展文档家族（`.doc`/`.wps`/`.odt`/`.rtf`）解析引擎，
 * 并统一再导出电子书家族（`.epub`/`.mobi`/`.azw3`/`.azw`/`.fb2`）解析器。
 */
import type { ParsedOfficeDoc } from "./office-parser.ts";
import {
  countDocWords,
  decodeBytesWithFallback,
  decodeXmlEntities,
  safeFromCodePoint,
} from "./office-ebook-parser.ts";

export { parseEpubEntries, parseFb2Buffer, parseMobiBuffer } from "./office-ebook-parser.ts";

// ── 1. Legacy Binary .doc / .wps (OLE2 CFBF + Word FIB + Piece Table) ───────

const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ENDOFCHAIN = -2;

function readOle2Streams(buf: Buffer): Map<string, Buffer> | null {
  if (buf.length < 512 || !buf.subarray(0, 8).equals(OLE2_MAGIC)) return null;
  const sectorShift = buf.readUInt16LE(30);
  const miniSectorShift = buf.readUInt16LE(32);
  if (sectorShift < 7 || sectorShift > 16 || miniSectorShift < 4 || miniSectorShift > sectorShift) return null;
  const sectorSize = 1 << sectorShift;
  const miniSectorSize = 1 << miniSectorShift;
  const firstDirSector = buf.readInt32LE(48);
  const miniStreamCutoff = buf.readUInt32LE(56) || 4096;
  const firstMiniFatSector = buf.readInt32LE(60);
  const firstDifatSector = buf.readInt32LE(68);
  const numDifatSectors = buf.readUInt32LE(72);

  const sectorSlice = (secId: number): Buffer | null => {
    const start = (secId + 1) * sectorSize;
    return secId < 0 || start < 0 || start >= buf.length ? null : buf.subarray(start, Math.min(buf.length, start + sectorSize));
  };

  const fatSectorIds: number[] = [];
  for (let i = 0; i < 109; i += 1) { const id = buf.readInt32LE(76 + i * 4); if (id >= 0) fatSectorIds.push(id); }
  let difatSec = firstDifatSector;
  const seenDifat = new Set<number>();
  for (let d = 0; d < numDifatSectors && difatSec >= 0 && !seenDifat.has(difatSec); d += 1) {
    seenDifat.add(difatSec);
    const sec = sectorSlice(difatSec);
    if (!sec || sec.length < 4) break;
    const slots = Math.floor(sec.length / 4) - 1;
    for (let j = 0; j < slots; j += 1) { const id = sec.readInt32LE(j * 4); if (id >= 0) fatSectorIds.push(id); }
    difatSec = sec.readInt32LE(slots * 4);
  }

  const fat: number[] = [];
  for (const fid of fatSectorIds) {
    const sec = sectorSlice(fid);
    if (!sec) continue;
    for (let j = 0; j < Math.floor(sec.length / 4); j += 1) fat.push(sec.readInt32LE(j * 4));
  }

  const readFatChain = (startSec: number, maxBytes?: number): Buffer => {
    const chunks: Buffer[] = [];
    let cur = startSec;
    let total = 0;
    const seen = new Set<number>();
    while (cur >= 0 && cur !== ENDOFCHAIN && !seen.has(cur) && seen.size < 200_000) {
      seen.add(cur);
      const sec = sectorSlice(cur);
      if (!sec) break;
      chunks.push(sec);
      total += sec.length;
      if (maxBytes !== undefined && total >= maxBytes) break;
      cur = cur < fat.length ? fat[cur]! : ENDOFCHAIN;
    }
    const merged = Buffer.concat(chunks);
    return maxBytes !== undefined && merged.length > maxBytes ? merged.subarray(0, maxBytes) : merged;
  };

  const dirBuf = readFatChain(firstDirSector);
  const entries: Array<{ name: string; type: number; startSec: number; size: number }> = [];
  for (let off = 0; off + 128 <= dirBuf.length; off += 128) {
    const nameLen = dirBuf.readUInt16LE(off + 64);
    const type = dirBuf[off + 66]!;
    if (type === 0 || nameLen < 2 || nameLen > 64) continue;
    entries.push({
      name: dirBuf.subarray(off, off + nameLen - 2).toString("utf16le"),
      type,
      startSec: dirBuf.readInt32LE(off + 116),
      size: dirBuf.readUInt32LE(off + 120),
    });
  }

  const root = entries.find((e) => e.type === 5);
  const miniStream = root && root.startSec >= 0 && root.size > 0 ? readFatChain(root.startSec, root.size) : null;
  const miniFatBuf = firstMiniFatSector >= 0 ? readFatChain(firstMiniFatSector) : null;
  const miniFat: number[] = [];
  if (miniFatBuf) { for (let i = 0; i + 4 <= miniFatBuf.length; i += 4) miniFat.push(miniFatBuf.readInt32LE(i)); }

  const readMiniChain = (startSec: number, size: number): Buffer => {
    if (!miniStream) return Buffer.alloc(0);
    const chunks: Buffer[] = [];
    let cur = startSec;
    let total = 0;
    const seen = new Set<number>();
    while (cur >= 0 && cur !== ENDOFCHAIN && !seen.has(cur) && total < size && seen.size < 200_000) {
      seen.add(cur);
      const sOff = cur * miniSectorSize;
      if (sOff >= miniStream.length) break;
      chunks.push(miniStream.subarray(sOff, Math.min(miniStream.length, sOff + miniSectorSize)));
      total += miniSectorSize;
      cur = cur < miniFat.length ? miniFat[cur]! : ENDOFCHAIN;
    }
    const merged = Buffer.concat(chunks);
    return merged.length > size ? merged.subarray(0, size) : merged;
  };

  const streams = new Map<string, Buffer>();
  for (const e of entries) {
    if (e.type !== 2 || e.size === 0) continue;
    const data = e.size < miniStreamCutoff && miniStream && miniFat.length > 0
      ? readMiniChain(e.startSec, e.size)
      : readFatChain(e.startSec, e.size);
    streams.set(e.name, data);
  }
  return streams;
}

function cleanWordControlChars(raw: string): string {
  let out = "";
  let inFieldCode = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x13) { inFieldCode += 1; continue; }
    if (code === 0x14) { if (inFieldCode > 0) inFieldCode -= 1; continue; }
    if (code === 0x15 || inFieldCode > 0) continue;
    if (code === 0x07) { out += out.endsWith(" | ") ? "\n" : " | "; continue; }
    if (code === 0x0d || code === 0x0b || code === 0x0c) { out += "\n"; continue; }
    if (code === 0x09) { out += "  "; continue; }
    if (code >= 0x20) out += raw[i]!;
  }
  return out.split("\n").map((l) => l.replace(/^\s*\|\s*|\s*\|\s*$/g, "").trim()).filter(Boolean).join("\n\n");
}

function extractWordPieceTableText(wordDoc: Buffer, tableStream: Buffer): string | null {
  if (wordDoc.length < 0x1aa) return null;
  const fcClx = wordDoc.readUInt32LE(0x01a2);
  const lcbClx = wordDoc.readUInt32LE(0x01a6);
  if (lcbClx === 0 || fcClx + lcbClx > tableStream.length) return null;
  const clx = tableStream.subarray(fcClx, fcClx + lcbClx);

  let off = 0;
  while (off < clx.length && clx[off] === 0x01) {
    if (off + 3 > clx.length) return null;
    off += 3 + clx.readUInt16LE(off + 1);
  }
  if (off + 5 > clx.length || clx[off] !== 0x02) return null;
  const lcbPcdt = clx.readUInt32LE(off + 1);
  if (off + 5 + lcbPcdt > clx.length || lcbPcdt < 16) return null;
  const plcPcd = clx.subarray(off + 5, off + 5 + lcbPcdt);
  const n = Math.floor((plcPcd.length - 4) / 12);
  if (n <= 0) return null;

  const pieces: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const charCount = plcPcd.readUInt32LE((i + 1) * 4) - plcPcd.readUInt32LE(i * 4);
    if (charCount <= 0 || charCount > 5_000_000) continue;
    const fcVal = plcPcd.readUInt32LE((n + 1) * 4 + i * 8 + 2);
    const isCompressed = (fcVal & 0x40000000) !== 0;
    const rawFc = fcVal & 0x3fffffff;
    if (isCompressed) {
      const byteOff = rawFc >>> 1;
      if (byteOff < wordDoc.length) pieces.push(decodeBytesWithFallback(wordDoc.subarray(byteOff, Math.min(wordDoc.length, byteOff + charCount)), "windows-1252"));
    } else if (rawFc < wordDoc.length) {
      pieces.push(wordDoc.subarray(rawFc, Math.min(wordDoc.length, rawFc + charCount * 2)).toString("utf16le"));
    }
  }
  const combined = pieces.join("");
  return combined.trim() ? cleanWordControlChars(combined) : null;
}

function extractFallbackReadableRuns(buf: Buffer): string {
  const utf16Runs: string[] = [];
  let cur = "";
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const code = buf.readUInt16LE(i);
    const ok = (code >= 0x20 && code <= 0x7e) || (code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3000 && code <= 0x303f) || (code >= 0xff00 && code <= 0xffef);
    if (ok) cur += String.fromCharCode(code);
    else { if (cur.trim().length >= 4 && /[\u4e00-\u9fffA-Za-z]{2,}/.test(cur)) utf16Runs.push(cur.trim()); cur = ""; }
  }
  if (cur.trim().length >= 4) utf16Runs.push(cur.trim());
  if (utf16Runs.length > 0) return utf16Runs.join("\n\n");
  return decodeBytesWithFallback(buf, "utf-8")
    .replace(/[^\t\n\r\x20-\x7e\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]+/g, "\n")
    .split("\n").map((l) => l.trim()).filter((l) => l.length >= 4 && /[\u4e00-\u9fffA-Za-z]{2,}/.test(l)).join("\n\n");
}

export function parseLegacyDocBuffer(buf: Buffer, title: string, ext: string): ParsedOfficeDoc {
  const normExt = ext.toLowerCase();
  const readOnlyReason =
    normExt === ".wps"
      ? "旧版 WPS 二进制文档为只读预览，点击「转为 .docx 并编辑」即可生成可编辑副本。"
      : "旧版 Word 97–2003 二进制 .doc 为只读预览（避免破坏旧版二进制排版），可一键转为 .docx 编辑。";

  let extracted: string | null = null;
  const streams = readOle2Streams(buf);
  if (streams) {
    const wordDoc = streams.get("WordDocument");
    if (wordDoc && wordDoc.length >= 12) {
      const tblName = (wordDoc.readUInt16LE(10) & 0x0200) !== 0 ? "1Table" : "0Table";
      const tbl = streams.get(tblName) ?? streams.get("1Table") ?? streams.get("0Table");
      if (tbl) extracted = extractWordPieceTableText(wordDoc, tbl);
    }
    if (!extracted) extracted = extractFallbackReadableRuns(Buffer.concat([...streams.values()])) || null;
  } else {
    extracted = extractFallbackReadableRuns(buf) || null;
  }

  const markdown = extracted ? `# ${title.replace(/\.[^.]+$/, "")}\n\n${extracted}` : `# ${title}\n\n（未在该二进制文档中提取到可读文本内容）`;
  return { kind: "doc", title, sourceExt: normExt, readOnlyReason, markdown, meta: { sizeBytes: buf.length, wordCount: countDocWords(markdown) } };
}

// ── 2. OpenDocument (.odt) Parser ───────────────────────────────────────────

function extractOdtText(xml: string): string {
  return decodeXmlEntities(
    xml
      .replace(/<text:s\b[^>]*text:c="(\d+)"[^>]*\/>/g, (_m, n) => " ".repeat(Math.min(16, Number(n) || 1)))
      .replace(/<text:s\b[^>]*\/>/g, " ")
      .replace(/<text:tab\b[^>]*\/>/g, "  ")
      .replace(/<text:line-break\b[^>]*\/>/g, "\n")
      .replace(/<[^>]+>/g, ""),
  ).trim();
}

export function parseOdtEntries(entries: Map<string, Buffer>, title: string, sizeBytes: number): ParsedOfficeDoc {
  const metaXml = entries.get("meta.xml")?.toString("utf8") ?? "";
  const dcTitle = metaXml.match(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i)?.[1];
  const dcCreator = metaXml.match(/<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/i)?.[1];
  const contentXml = entries.get("content.xml")?.toString("utf8") ?? "";
  const body = contentXml.match(/<office:text\b[^>]*>([\s\S]*?)<\/office:text>/i)?.[1] ?? contentXml;

  const blocks: string[] = [];
  const tokenRe = /<table:table\b[\s\S]*?<\/table:table>|<text:list\b[\s\S]*?<\/text:list>|<text:h\b[^>]*>[\s\S]*?<\/text:h>|<text:p\b[^>]*>[\s\S]*?<\/text:p>/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(body)) !== null) {
    const chunk = m[0];
    if (chunk.startsWith("<table:table")) {
      const rows: string[][] = [];
      for (const tr of chunk.matchAll(/<table:table-row\b[\s\S]*?<\/table:table-row>/g)) {
        const cells = [...tr[0].matchAll(/<table:table-cell\b[\s\S]*?<\/table:table-cell>/g)].map((tc) => extractOdtText(tc[0]).replace(/\|/g, "\\|").replace(/\n+/g, " "));
        if (cells.length > 0) rows.push(cells);
      }
      if (rows.length > 0) {
        const cols = Math.max(...rows.map((r) => r.length), 1);
        const hdr = Array.from({ length: cols }, (_, i) => rows[0]![i] ?? `列${i + 1}`);
        blocks.push([`| ${hdr.join(" | ")} |`, `| ${hdr.map(() => "---").join(" | ")} |`, ...rows.slice(1).map((r) => `| ${Array.from({ length: cols }, (_, i) => r[i] ?? "").join(" | ")} |`)].join("\n"));
      }
    } else if (chunk.startsWith("<text:list")) {
      const items = [...chunk.matchAll(/<text:list-item\b[\s\S]*?<\/text:list-item>/g)].map((li) => extractOdtText(li[0]).replace(/\n+/g, " ")).filter(Boolean).map((t) => `- ${t}`);
      if (items.length > 0) blocks.push(items.join("\n"));
    } else if (chunk.startsWith("<text:h")) {
      const lvl = Math.max(1, Math.min(6, Number(chunk.match(/text:outline-level="(\d+)"/)?.[1] ?? 1)));
      const txt = extractOdtText(chunk);
      if (txt) blocks.push(`${"#".repeat(lvl)} ${txt}`);
    } else {
      const txt = extractOdtText(chunk);
      if (txt) blocks.push(txt);
    }
  }

  const resolvedTitle = dcTitle ? decodeXmlEntities(dcTitle).trim() || title : title;
  const markdown = blocks.length > 0 ? blocks.join("\n\n") : `# ${resolvedTitle}\n\n（空 ODT 文档）`;
  return {
    kind: "odt", title: resolvedTitle, sourceExt: ".odt",
    ...(dcCreator ? { bookMeta: { author: decodeXmlEntities(dcCreator).trim() } } : {}),
    markdown, meta: { sizeBytes, wordCount: countDocWords(markdown) },
  };
}

// ── 3. Rich Text (.rtf) Parser (Unicode \uNNNN + Codepage \'xx) ─────────────

const RTF_SKIP_DESTS = new Set([
  "fonttbl", "colortbl", "stylesheet", "info", "pict", "header", "footer",
  "headerl", "headerr", "headerf", "footerl", "footerr", "footerf",
  "listtable", "listoverridetable", "object", "fldinst", "themedata", "colorschememapping",
]);

function codepageToEncoding(cpg: number): string {
  if (cpg === 936 || cpg === 54936) return "gb18030";
  if (cpg === 950) return "big5";
  if (cpg === 932) return "shift_jis";
  if (cpg === 949) return "euc-kr";
  return cpg === 65001 ? "utf-8" : "windows-1252";
}

export function parseRtfBuffer(buf: Buffer, title: string): ParsedOfficeDoc {
  const src = buf.toString("latin1");
  const cpgMatch = src.match(/\\ansicpg(\d+)/);
  const encoding = codepageToEncoding(cpgMatch ? Number(cpgMatch[1]) : 1252);
  const stack: Array<{ uc: number; skip: boolean; fs: number; bold: boolean }> = [{ uc: 1, skip: false, fs: 22, bold: false }];
  let lineFs = 22;
  let lineBold = false;
  let lineText = "";
  const lines: Array<{ text: string; fs: number; bold: boolean }> = [];
  let hexBytes: number[] = [];

  const flushHex = (): void => {
    if (hexBytes.length === 0) return;
    lineText += decodeBytesWithFallback(Uint8Array.from(hexBytes), encoding);
    hexBytes = [];
  };
  const flushLine = (): void => {
    flushHex();
    const trimmed = lineText.trim();
    if (trimmed) lines.push({ text: trimmed, fs: lineFs, bold: lineBold });
    lineText = "";
    const top = stack[stack.length - 1]!;
    lineFs = top.fs;
    lineBold = top.bold;
  };

  let i = 0;
  let skipChars = 0;
  while (i < src.length) {
    const ch = src[i]!;
    const top = stack[stack.length - 1]!;
    if (ch === "{") { flushHex(); stack.push({ ...top }); i += 1; continue; }
    if (ch === "}") { flushHex(); if (stack.length > 1) stack.pop(); i += 1; continue; }
    if (ch === "\r" || ch === "\n") { i += 1; continue; }
    if (ch === "\\") {
      i += 1;
      if (i >= src.length) break;
      const next = src[i]!;
      if (next === "'") {
        const hex = src.slice(i + 1, i + 3);
        i += 3;
        if (skipChars > 0) { skipChars -= 1; continue; }
        if (!top.skip && /^[0-9a-fA-F]{2}$/.test(hex)) hexBytes.push(parseInt(hex, 16));
        continue;
      }
      flushHex();
      if (next === "*") { top.skip = true; i += 1; continue; }
      if (next === "\\" || next === "{" || next === "}") {
        if (!top.skip && skipChars === 0) lineText += next;
        else if (skipChars > 0) skipChars -= 1;
        i += 1;
        continue;
      }
      if (next === "~") { if (!top.skip) lineText += " "; i += 1; continue; }
      if (next === "\r" || next === "\n") { if (!top.skip) flushLine(); i += 1; continue; }
      const wm = src.slice(i).match(/^([a-zA-Z]+)(-?\d+)? ?/);
      if (!wm) { i += 1; continue; }
      const word = wm[1]!;
      const param = wm[2] !== undefined ? Number(wm[2]) : undefined;
      i += wm[0].length;
      if (RTF_SKIP_DESTS.has(word)) { top.skip = true; continue; }
      if (word === "uc" && param !== undefined) { top.uc = Math.max(0, param); continue; }
      if (top.skip) continue;
      if (word === "u" && param !== undefined) { lineText += safeFromCodePoint(param < 0 ? param + 65536 : param); skipChars = top.uc; }
      else if (word === "par" || word === "line") flushLine();
      else if (word === "tab") lineText += "  ";
      else if (word === "fs" && param !== undefined) { top.fs = param; if (!lineText.trim()) lineFs = param; }
      else if (word === "b") { top.bold = param !== 0; if (!lineText.trim()) lineBold = top.bold; }
      continue;
    }
    if (skipChars > 0) { skipChars -= 1; i += 1; continue; }
    if (!top.skip) { flushHex(); lineText += ch; }
    i += 1;
  }
  flushLine();

  const out = lines
    .map((l) => (l.bold && l.fs >= 34 && !l.text.startsWith("#") ? `# ${l.text}` : l.bold && l.fs >= 28 && !l.text.startsWith("#") ? `## ${l.text}` : l.bold && l.fs >= 25 && !l.text.startsWith("#") ? `### ${l.text}` : l.text))
    .join("\n\n");
  const markdown = out.trim() || `# ${title}\n\n（空 RTF 文档）`;
  return { kind: "rtf", title, sourceExt: ".rtf", markdown, meta: { sizeBytes: buf.length, wordCount: countDocWords(markdown) } };
}
