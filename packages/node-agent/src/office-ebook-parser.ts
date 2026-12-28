/**
 * Sprint v0.8.1 · 纯 Node 零外部依赖电子书家族（`.epub` / `.mobi` / `.azw3` / `.azw` / `.fb2`）解析引擎。
 */
import type { OfficeDocPage, ParsedOfficeDoc } from "./office-parser.ts";

export function safeFromCodePoint(cp: number): string {
  if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return "";
  try { return String.fromCodePoint(cp); } catch { return ""; }
}

export function decodeXmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&mdash;/gi, "—")
    .replace(/&ndash;/gi, "–")
    .replace(/&hellip;/gi, "…")
    .replace(/&ldquo;/gi, "“")
    .replace(/&rdquo;/gi, "”")
    .replace(/&lsquo;/gi, "‘")
    .replace(/&rsquo;/gi, "’")
    .replace(/&copy;/gi, "©")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => safeFromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeFromCodePoint(parseInt(dec, 10)));
}

export function countDocWords(text: string): number {
  const cleaned = text.trim();
  if (!cleaned) return 0;
  const cjk = (cleaned.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (cleaned.replace(/[\u4e00-\u9fff]/g, " ").match(/[A-Za-z0-9_]+/g) ?? []).length;
  return cjk + latin;
}

export function decodeBytesWithFallback(bytes: Uint8Array, encoding: string): string {
  try { return new TextDecoder(encoding, { fatal: false }).decode(bytes); } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

function resolvePosixPath(baseDir: string, href: string): string {
  const cleanHref = href.split("#")[0]?.split("?")[0] ?? "";
  let decoded = cleanHref;
  try { decoded = decodeURIComponent(cleanHref); } catch { /* keep raw */ }
  const joined = decoded.startsWith("/") ? decoded.slice(1) : `${baseDir ? `${baseDir}/` : ""}${decoded}`;
  const parts: string[] = [];
  for (const seg of joined.replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.join("/");
}

function stripTags(html: string): string {
  return decodeXmlEntities(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function formatInlineHtml(html: string): string {
  return decodeXmlEntities(
    html
      .replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, (_m, x) => `**${stripTags(x)}**`)
      .replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, (_m, x) => `*${stripTags(x)}*`)
      .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, x) => `\`${stripTags(x)}\``)
      .replace(/<[^>]+>/g, " "),
  ).replace(/\s+/g, " ").trim();
}

function htmlToMarkdown(html: string): string {
  let s = html
    .replace(/<head\b[\s\S]*?<\/head>/gi, "")
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[\s\S]*?<\/style>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl, inner) => `\n\n${"#".repeat(Number(lvl))} ${stripTags(inner)}\n\n`);
  s = s.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner) => {
    const body = stripTags(inner).split(/\r?\n/).map((l) => `> ${l.trim()}`).filter((l) => l !== ">").join("\n");
    return body ? `\n\n${body}\n\n` : "";
  });
  s = s.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner) => `\n\n\`\`\`\n${decodeXmlEntities(inner.replace(/<[^>]+>/g, "")).trim()}\n\`\`\`\n\n`);
  s = s.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner) => `\n- ${formatInlineHtml(inner)}`);
  s = s.replace(/<hr\b[^>]*\/?>/gi, "\n\n---\n\n");
  s = s.replace(/<br\b[^>]*\/?>/gi, "\n");
  s = s.replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, (_m, inner) => `**${stripTags(inner)}**`);
  s = s.replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, (_m, inner) => `*${stripTags(inner)}*`);
  s = s.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner) => `\`${stripTags(inner)}\``);
  s = s.replace(/<\/(?:p|div|section|article|tr|header|footer|ul|ol)>/gi, "\n\n");
  s = s.replace(/<[^>]+>/g, "");
  return decodeXmlEntities(s).replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

// ── 1. EPUB 2 & 3 Parser ────────────────────────────────────────────────────

export function parseEpubEntries(entries: Map<string, Buffer>, title: string, sizeBytes: number): ParsedOfficeDoc {
  const containerXml = entries.get("META-INF/container.xml")?.toString("utf8") ?? "";
  let opfPath = containerXml.match(/full-path="([^"]+)"/i)?.[1] ?? "";
  if (!opfPath) opfPath = [...entries.keys()].find((k) => k.toLowerCase().endsWith(".opf")) ?? "";
  const opfDir = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/")) : "";
  const opfXml = entries.get(opfPath)?.toString("utf8") ?? "";

  const metaTag = (name: string): string | undefined => {
    const m = opfXml.match(new RegExp(`<dc:${name}\\b[^>]*>([\\s\\S]*?)<\\/dc:${name}>`, "i"));
    const val = m?.[1] ? decodeXmlEntities(m[1]).trim() : "";
    return val || undefined;
  };
  const bookTitle = metaTag("title") ?? title.replace(/\.epub$/i, "");
  const author = metaTag("creator");
  const language = metaTag("language");
  const publisher = metaTag("publisher");

  const manifest = new Map<string, { href: string; mediaType: string; properties: string }>();
  for (const m of opfXml.matchAll(/<item\b([^>]+)\/?>/gi)) {
    const attrs = m[1]!;
    const id = attrs.match(/\bid="([^"]+)"/i)?.[1] ?? "";
    const href = attrs.match(/\bhref="([^"]+)"/i)?.[1] ?? "";
    const mediaType = attrs.match(/\bmedia-type="([^"]+)"/i)?.[1] ?? "";
    const properties = attrs.match(/\bproperties="([^"]+)"/i)?.[1] ?? "";
    if (id && href) manifest.set(id, { href: resolvePosixPath(opfDir, href), mediaType, properties });
  }

  const tocTitles = new Map<string, string>();
  for (const item of manifest.values()) {
    const isNcx = item.mediaType.includes("dtbncx") || item.href.toLowerCase().endsWith(".ncx");
    const isNav = item.properties.split(/\s+/).includes("nav");
    if (!isNcx && !isNav) continue;
    const tocXml = entries.get(item.href)?.toString("utf8") ?? "";
    const tocDir = item.href.includes("/") ? item.href.slice(0, item.href.lastIndexOf("/")) : "";
    if (isNcx) {
      for (const np of tocXml.matchAll(/<navPoint\b[\s\S]*?<text>([\s\S]*?)<\/text>[\s\S]*?<content\b[^>]*src="([^"]+)"/gi)) {
        const label = decodeXmlEntities(np[1]!).trim();
        const target = resolvePosixPath(tocDir, np[2]!);
        if (label && target && !tocTitles.has(target)) tocTitles.set(target, label);
      }
    } else {
      for (const a of tocXml.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
        const target = resolvePosixPath(tocDir, a[1]!);
        const label = stripTags(a[2]!);
        if (label && target && !tocTitles.has(target)) tocTitles.set(target, label);
      }
    }
  }

  const spineIds = [...opfXml.matchAll(/<itemref\b[^>]*idref="([^"]+)"/gi)].map((m) => m[1]!);
  const chapterPaths =
    spineIds.length > 0
      ? spineIds.map((id) => manifest.get(id)?.href).filter((h): h is string => Boolean(h))
      : [...entries.keys()].filter((k) => /\.(?:xhtml|html|htm)$/i.test(k)).sort();

  const pages: OfficeDocPage[] = [];
  for (const chPath of chapterPaths) {
    const rawBuf = entries.get(chPath);
    if (!rawBuf) continue;
    const html = rawBuf.toString("utf8");
    const md = htmlToMarkdown(html);
    if (!md) continue;
    const h1 = html.match(/<h[12]\b[^>]*>([\s\S]*?)<\/h[12]>/i)?.[1];
    const htmlTitle = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1];
    const idx = pages.length + 1;
    const chTitle = tocTitles.get(chPath) || (h1 ? stripTags(h1) : "") || (htmlTitle ? stripTags(htmlTitle) : "") || `第 ${idx} 章`;
    pages.push({ index: idx, displayIndex: idx, part: chPath, title: chTitle, text: md });
  }

  const markdown =
    pages.length > 0
      ? `# ${bookTitle}\n\n` + pages.map((p) => `## ${p.title}\n\n${p.text}`).join("\n\n---\n\n")
      : `# ${bookTitle}\n\n（未在该 EPUB 中提取到可读章节）`;
  return {
    kind: "epub",
    title: bookTitle,
    sourceExt: ".epub",
    bookMeta: { ...(author ? { author } : {}), ...(language ? { language } : {}), ...(publisher ? { publisher } : {}), drmProtected: false },
    markdown,
    pages,
    meta: { sizeBytes, pageCount: pages.length, wordCount: countDocWords(markdown) },
  };
}

// ── 2. Kindle (.mobi / .azw3 / .azw) Parser (PalmDB + PalmDOC LZ77) ─────────

export const MAX_PALMDOC_RECORD_BYTES = 16 * 1024 * 1024;
export const MAX_MOBI_TOTAL_BYTES = 48 * 1024 * 1024;

export function decompressPalmDocLz77(src: Buffer, maxOutputBytes = MAX_PALMDOC_RECORD_BYTES): Buffer {
  const out: number[] = [];
  let i = 0;
  while (i < src.length) {
    const b = src[i++]!;
    if (b === 0x00 || (b >= 0x09 && b <= 0x7f)) {
      if (out.length + 1 > maxOutputBytes) {
        throw new Error(`PalmDOC 解压字节超过安全上限（>${maxOutputBytes} 字节）`);
      }
      out.push(b);
    } else if (b >= 0x01 && b <= 0x08) {
      const literalLen = Math.min(b, src.length - i);
      if (out.length + literalLen > maxOutputBytes) {
        throw new Error(`PalmDOC 解压字节超过安全上限（>${maxOutputBytes} 字节）`);
      }
      for (let k = 0; k < literalLen; k += 1) out.push(src[i++]!);
    } else if (b >= 0xc0) {
      if (out.length + 2 > maxOutputBytes) {
        throw new Error(`PalmDOC 解压字节超过安全上限（>${maxOutputBytes} 字节）`);
      }
      out.push(0x20, b ^ 0x80);
    } else if (i < src.length) {
      const pair = (b << 8) | src[i++]!;
      const dist = (pair >> 3) & 0x07ff;
      const len = (pair & 0x07) + 3;
      if (dist > 0 && dist <= out.length) {
        if (out.length + len > maxOutputBytes) {
          throw new Error(`PalmDOC 解压字节超过安全上限（>${maxOutputBytes} 字节）`);
        }
        for (let k = 0; k < len; k += 1) out.push(out[out.length - dist]!);
      }
    }
  }
  return Buffer.from(out);
}

function splitHtmlIntoBookPages(html: string, fallbackTitle: string): OfficeDocPage[] {
  const rawChunks = html.split(/<mbp:pagebreak\b[^>]*\/?>|(?=<h1\b[^>]*>)/i).map((c) => c.trim()).filter(Boolean);
  const pages: OfficeDocPage[] = [];
  for (const chunk of rawChunks.length > 0 ? rawChunks : [html]) {
    const md = htmlToMarkdown(chunk);
    if (!md) continue;
    const hMatch = chunk.match(/<h[12]\b[^>]*>([\s\S]*?)<\/h[12]>/i)?.[1];
    const idx = pages.length + 1;
    pages.push({ index: idx, displayIndex: idx, title: hMatch ? stripTags(hMatch) : (idx === 1 ? fallbackTitle : `第 ${idx} 节`), text: md });
  }
  return pages;
}

export function parseMobiBuffer(buf: Buffer, title: string, ext: string): ParsedOfficeDoc {
  const normExt = ext.toLowerCase();
  const baseTitle = title.replace(/\.[^.]+$/, "");
  if (buf.length < 86) {
    return { kind: "ebook", title: baseTitle, sourceExt: normExt, markdown: `# ${baseTitle}\n\n（无效的 MOBI/AZW 文件头）`, pages: [], meta: { sizeBytes: buf.length, pageCount: 0, wordCount: 0 } };
  }

  const pdbName = buf.subarray(0, 32).toString("utf8").replace(/\0.*$/, "").trim();
  const numRecords = buf.readUInt16BE(76);
  const offsets: number[] = [];
  for (let i = 0; i < numRecords && 78 + i * 8 + 4 <= buf.length; i += 1) offsets.push(buf.readUInt32BE(78 + i * 8));
  const getRec = (idx: number): Buffer => {
    const start = offsets[idx];
    if (start === undefined || start >= buf.length) return Buffer.alloc(0);
    const end = idx + 1 < offsets.length ? Math.min(buf.length, offsets[idx + 1]!) : buf.length;
    return buf.subarray(start, Math.max(start, end));
  };

  const rec0 = getRec(0);
  if (rec0.length < 16) {
    return { kind: "ebook", title: pdbName || baseTitle, sourceExt: normExt, markdown: `# ${pdbName || baseTitle}\n\n（缺少 PalmDOC 记录头）`, pages: [], meta: { sizeBytes: buf.length, pageCount: 0, wordCount: 0 } };
  }

  const compression = rec0.readUInt16BE(0);
  const textRecordCount = rec0.readUInt16BE(8);
  const encryptionType = rec0.readUInt16BE(12);
  let bookTitle = pdbName || baseTitle;
  let encoding = "utf-8";
  let author: string | undefined;
  let publisher: string | undefined;

  if (rec0.length >= 92 && rec0.subarray(16, 20).toString("ascii") === "MOBI") {
    const headerLen = rec0.readUInt32BE(20);
    encoding = rec0.readUInt32BE(28) === 1252 ? "windows-1252" : "utf-8";
    const fullOff = rec0.readUInt32BE(84);
    const fullLen = rec0.readUInt32BE(88);
    if (fullLen > 0 && fullOff + fullLen <= rec0.length) {
      const parsed = decodeBytesWithFallback(rec0.subarray(fullOff, fullOff + fullLen), encoding).trim();
      if (parsed) bookTitle = parsed;
    }
    const exthOff = 16 + headerLen;
    if (rec0.length >= exthOff + 12 && rec0.subarray(exthOff, exthOff + 4).toString("ascii") === "EXTH") {
      const exthCount = rec0.readUInt32BE(exthOff + 8);
      let pos = exthOff + 12;
      for (let k = 0; k < exthCount && pos + 8 <= rec0.length; k += 1) {
        const recType = rec0.readUInt32BE(pos);
        const recLen = rec0.readUInt32BE(pos + 4);
        if (recLen < 8 || pos + recLen > rec0.length) break;
        const val = decodeBytesWithFallback(rec0.subarray(pos + 8, pos + recLen), encoding).trim();
        if (recType === 100 && val) author = val;
        if (recType === 101 && val) publisher = val;
        pos += recLen;
      }
    }
  }

  if (encryptionType !== 0) {
    const reason = "该 Kindle 电子书受 DRM 加密保护，为避免乱码已停止正文解码，请使用本机已授权阅读器打开。";
    return {
      kind: "ebook", title: bookTitle, sourceExt: normExt, readOnlyReason: reason,
      bookMeta: { ...(author ? { author } : {}), ...(publisher ? { publisher } : {}), drmProtected: true },
      markdown: `# ${bookTitle}\n\n> ${reason}`, pages: [],
      meta: { sizeBytes: buf.length, pageCount: 0, wordCount: countDocWords(bookTitle) },
    };
  }
  if (compression !== 1 && compression !== 2) {
    const reason = `暂不支持该压缩算法（compression=${compression}，如 HUFF/CDIC），请转为 EPUB 或使用本机软件打开。`;
    return {
      kind: "ebook", title: bookTitle, sourceExt: normExt, readOnlyReason: reason,
      bookMeta: { ...(author ? { author } : {}), ...(publisher ? { publisher } : {}), drmProtected: false },
      markdown: `# ${bookTitle}\n\n> ${reason}`, pages: [],
      meta: { sizeBytes: buf.length, pageCount: 0, wordCount: countDocWords(bookTitle) },
    };
  }

  const textParts: Buffer[] = [];
  let totalDecodedBytes = 0;
  const maxRec = Math.min(textRecordCount, Math.max(0, offsets.length - 1));
  for (let r = 1; r <= maxRec; r += 1) {
    const raw = getRec(r);
    if (raw.length === 0) continue;
    const remainingBudget = MAX_MOBI_TOTAL_BYTES - totalDecodedBytes;
    if (remainingBudget <= 0) {
      throw new Error(`MOBI 电子书累计解压字节超过安全上限（>${MAX_MOBI_TOTAL_BYTES} 字节）`);
    }
    const perRecordCap = Math.min(MAX_PALMDOC_RECORD_BYTES, remainingBudget);
    let decoded: Buffer;
    if (compression === 2) {
      decoded = decompressPalmDocLz77(raw, perRecordCap);
    } else {
      if (raw.length > perRecordCap) {
        throw new Error(`MOBI 电子书记录字节超过安全上限（>${perRecordCap} 字节）`);
      }
      decoded = raw;
    }
    totalDecodedBytes += decoded.length;
    if (totalDecodedBytes > MAX_MOBI_TOTAL_BYTES) {
      throw new Error(`MOBI 电子书累计解压字节超过安全上限（>${MAX_MOBI_TOTAL_BYTES} 字节）`);
    }
    textParts.push(decoded);
  }
  const pages = splitHtmlIntoBookPages(decodeBytesWithFallback(Buffer.concat(textParts), encoding), bookTitle);
  const markdown =
    pages.length > 0 ? `# ${bookTitle}\n\n` + pages.map((p) => `## ${p.title}\n\n${p.text}`).join("\n\n---\n\n") : `# ${bookTitle}\n\n（未提取到正文内容）`;
  return {
    kind: "ebook", title: bookTitle, sourceExt: normExt,
    bookMeta: { ...(author ? { author } : {}), ...(publisher ? { publisher } : {}), drmProtected: false },
    markdown, pages,
    meta: { sizeBytes: buf.length, pageCount: pages.length, wordCount: countDocWords(markdown) },
  };
}

// ── 3. FictionBook (.fb2) Parser ────────────────────────────────────────────

export function parseFb2Buffer(buf: Buffer, title: string): ParsedOfficeDoc {
  const encMatch = buf.subarray(0, 200).toString("latin1").match(/encoding=["']([^"']+)["']/i)?.[1] ?? "utf-8";
  const xml = decodeBytesWithFallback(buf, encMatch);
  const bookTitle = stripTags(xml.match(/<book-title\b[^>]*>([\s\S]*?)<\/book-title>/i)?.[1] ?? "") || title.replace(/\.fb2$/i, "");
  const authorBlock = xml.match(/<author\b[^>]*>([\s\S]*?)<\/author>/i)?.[1] ?? "";
  const author = [
    stripTags(authorBlock.match(/<first-name\b[^>]*>([\s\S]*?)<\/first-name>/i)?.[1] ?? ""),
    stripTags(authorBlock.match(/<last-name\b[^>]*>([\s\S]*?)<\/last-name>/i)?.[1] ?? ""),
  ].filter(Boolean).join(" ") || undefined;
  const language = stripTags(xml.match(/<lang\b[^>]*>([\s\S]*?)<\/lang>/i)?.[1] ?? "") || undefined;
  const publisher = stripTags(xml.match(/<publisher\b[^>]*>([\s\S]*?)<\/publisher>/i)?.[1] ?? "") || undefined;

  const bodyXml = xml.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1] ?? xml;
  const pages: OfficeDocPage[] = [];
  for (const sec of bodyXml.matchAll(/<section\b[^>]*>([\s\S]*?)<\/section>/gi)) {
    const inner = sec[1]!;
    const secTitle = stripTags(inner.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
    const bodyNoTitle = inner.replace(/<title\b[^>]*>[\s\S]*?<\/title>/i, "");
    const paras: string[] = [];
    for (const p of bodyNoTitle.matchAll(/<(p|subtitle|v)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
      const txt = formatInlineHtml(p[2]!);
      if (txt) paras.push(p[1]!.toLowerCase() === "subtitle" ? `### ${txt}` : txt);
    }
    const text = paras.join("\n\n").trim();
    if (!text && !secTitle) continue;
    const idx = pages.length + 1;
    pages.push({ index: idx, displayIndex: idx, title: secTitle || `第 ${idx} 章`, text: text || secTitle });
  }

  const markdown =
    pages.length > 0 ? `# ${bookTitle}\n\n` + pages.map((p) => `## ${p.title}\n\n${p.text}`).join("\n\n---\n\n") : `# ${bookTitle}\n\n（未在该 FB2 电子书中提取到章节）`;
  return {
    kind: "ebook", title: bookTitle, sourceExt: ".fb2",
    bookMeta: { ...(author ? { author } : {}), ...(language ? { language } : {}), ...(publisher ? { publisher } : {}), drmProtected: false },
    markdown, pages,
    meta: { sizeBytes: buf.length, pageCount: pages.length, wordCount: countDocWords(markdown) },
  };
}
