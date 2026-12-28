/**
 * Sprint v0.8.1 · Track D1 — Doc Family (`.doc`/`.docm`/`.dotx`/`.odt`/`.rtf`/`.wps`)
 * & E-Book Family (`.epub`/`.mobi`/`.azw3`/`.fb2`) Parsers, Writers & HTTP Route Tests.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildDocxBuffer,
  buildOdtBuffer,
  buildRtfBuffer,
  buildZipEntries,
  parseOfficeBuffer,
} from "@calcite/node-agent";
import { createRpcRouterV2 } from "@calcite/rpc";
import { CalciteDaemonServer } from "@calcite/daemon";

/** Build a real, spec-valid OLE2 CFBF `.doc` binary containing a Word 97–2003 FIB + Piece Table (UTF-16LE + CP1252). */
function buildSyntheticOle2Doc(unicodeText: string, asciiText: string): Buffer {
  const sectorSize = 512;
  // Stream 1: WordDocument (starts with 0x200 FIB header, then UTF-16LE piece, then CP1252 piece)
  const textStartOffset = 0x200;
  const unicodeBuf = Buffer.from(unicodeText, "utf16le");
  // CP1252 piece offset must be even so (byteOff << 1) | 0x40000000 round-trips cleanly
  const asciiStartOffset = textStartOffset + unicodeBuf.length + (unicodeBuf.length % 2);
  const asciiBuf = Buffer.from(asciiText, "latin1");
  const wordDoc = Buffer.alloc(Math.max(4096, asciiStartOffset + asciiBuf.length + 16));
  wordDoc.writeUInt16LE(0xa5ec, 0); // wIdent Word 97-2003
  wordDoc.writeUInt16LE(0x0200, 10); // fWhichTblStm = 1 -> 1Table
  unicodeBuf.copy(wordDoc, textStartOffset);
  asciiBuf.copy(wordDoc, asciiStartOffset);

  // Stream 2: 1Table containing Clx -> Pcdt (0x02) -> PlcPcd (2 pieces)
  const nPieces = 2;
  const plcPcdLen = (nPieces + 1) * 4 + nPieces * 8;
  const clx = Buffer.alloc(1 + 4 + plcPcdLen);
  clx[0] = 0x02; // Pcdt
  clx.writeUInt32LE(plcPcdLen, 1);
  // CPs: [0, unicodeText.length, unicodeText.length + asciiText.length]
  clx.writeUInt32LE(0, 5);
  clx.writeUInt32LE(unicodeText.length, 9);
  clx.writeUInt32LE(unicodeText.length + asciiText.length, 13);
  // Pcd 0: UTF-16LE Unicode piece (bit 30 = 0)
  clx.writeUInt32LE(textStartOffset, 5 + 12 + 2);
  // Pcd 1: CP1252 compressed piece (bit 30 = 1, fc = byteOffset * 2)
  clx.writeUInt32LE(((asciiStartOffset << 1) | 0x40000000) >>> 0, 5 + 12 + 8 + 2);

  const tableStream = Buffer.alloc(4096);
  clx.copy(tableStream, 0);
  wordDoc.writeUInt32LE(0, 0x01a2); // fcClx
  wordDoc.writeUInt32LE(clx.length, 0x01a6); // lcbClx

  // Lay out OLE2 sectors:
  // Sector 0: FAT
  // Sector 1: Directory
  // Sectors 2..9: WordDocument (8 sectors = 4096 bytes)
  // Sectors 10..17: 1Table (8 sectors = 4096 bytes)
  const wordSectors = Math.ceil(wordDoc.length / sectorSize);
  const tblSectors = Math.ceil(tableStream.length / sectorSize);
  const wordStartSec = 2;
  const tblStartSec = wordStartSec + wordSectors;
  const totalSectors = tblStartSec + tblSectors;

  const header = Buffer.alloc(sectorSize, 0xff);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(header, 0);
  header.writeUInt16LE(0x003e, 24);
  header.writeUInt16LE(0x0003, 26);
  header.writeUInt16LE(0xfffe, 28);
  header.writeUInt16LE(9, 30); // sectorSize = 512
  header.writeUInt16LE(6, 32); // miniSectorSize = 64
  header.writeUInt32LE(0, 40);
  header.writeUInt32LE(1, 44); // 1 FAT sector
  header.writeInt32LE(1, 48); // firstDirSector = 1
  header.writeUInt32LE(0, 52);
  header.writeUInt32LE(4096, 56); // miniStreamCutoff
  header.writeInt32LE(-2, 60); // no MiniFAT
  header.writeUInt32LE(0, 64);
  header.writeInt32LE(-2, 68); // no DIFAT chain
  header.writeUInt32LE(0, 72);
  header.writeInt32LE(0, 76); // DIFAT[0] = FAT sector 0

  const fatSec = Buffer.alloc(sectorSize, 0xff);
  fatSec.writeInt32LE(-3, 0); // FATSECT
  fatSec.writeInt32LE(-2, 4); // Directory ENDOFCHAIN
  for (let i = 0; i < wordSectors; i += 1) {
    fatSec.writeInt32LE(i + 1 < wordSectors ? wordStartSec + i + 1 : -2, (wordStartSec + i) * 4);
  }
  for (let i = 0; i < tblSectors; i += 1) {
    fatSec.writeInt32LE(i + 1 < tblSectors ? tblStartSec + i + 1 : -2, (tblStartSec + i) * 4);
  }

  const writeDirEntry = (buf: Buffer, slot: number, name: string, type: number, startSec: number, size: number) => {
    const off = slot * 128;
    const nameBuf = Buffer.from(`${name}\0`, "utf16le");
    nameBuf.copy(buf, off);
    buf.writeUInt16LE(nameBuf.length, off + 64);
    buf[off + 66] = type;
    buf[off + 67] = 1;
    buf.writeInt32LE(-1, off + 68);
    buf.writeInt32LE(-1, off + 72);
    buf.writeInt32LE(slot === 0 ? 1 : -1, off + 76);
    buf.writeInt32LE(startSec, off + 116);
    buf.writeUInt32LE(size, off + 120);
  };

  const dirSec = Buffer.alloc(sectorSize, 0);
  writeDirEntry(dirSec, 0, "Root Entry", 5, -2, 0);
  writeDirEntry(dirSec, 1, "WordDocument", 2, wordStartSec, wordDoc.length);
  writeDirEntry(dirSec, 2, "1Table", 2, tblStartSec, tableStream.length);

  const out = Buffer.alloc((1 + totalSectors) * sectorSize);
  header.copy(out, 0);
  fatSec.copy(out, sectorSize);
  dirSec.copy(out, 2 * sectorSize);
  wordDoc.copy(out, (1 + wordStartSec) * sectorSize);
  tableStream.copy(out, (1 + tblStartSec) * sectorSize);
  return out;
}

/** Build a real PalmDB + PalmDOC (LZ77 or uncompressed) + MOBI binary for testing. */
function buildSyntheticMobi(opts: { title: string; author: string; html: string; compression?: 1 | 2; encryptionType?: number }): Buffer {
  const compression = opts.compression ?? 2;
  const encryptionType = opts.encryptionType ?? 0;
  const rawHtml = Buffer.from(opts.html, "utf8");
  let payload: Buffer;
  if (compression === 2) {
    // Valid PalmDOC LZ77 stream: literal length prefixes (1..8) for UTF-8 bytes
    const enc: number[] = [];
    let i = 0;
    while (i < rawHtml.length) {
      const b = rawHtml[i]!;
      if (b >= 0x09 && b <= 0x7f) { enc.push(b); i += 1; }
      else {
        const chunk: number[] = [];
        while (i < rawHtml.length && chunk.length < 8 && (rawHtml[i]! < 0x09 || rawHtml[i]! > 0x7f)) {
          chunk.push(rawHtml[i++]!);
        }
        enc.push(chunk.length, ...chunk);
      }
    }
    payload = Buffer.from(enc);
  } else {
    payload = rawHtml;
  }

  const titleBuf = Buffer.from(opts.title, "utf8");
  const authorBuf = Buffer.from(opts.author, "utf8");
  const exthRecLen = 8 + authorBuf.length;
  const exth = Buffer.alloc(12 + exthRecLen);
  exth.write("EXTH", 0, "ascii");
  exth.writeUInt32BE(exth.length, 4);
  exth.writeUInt32BE(1, 8);
  exth.writeUInt32BE(100, 12); // Author
  exth.writeUInt32BE(exthRecLen, 16);
  authorBuf.copy(exth, 20);

  const mobiHeaderLen = 232;
  const fullNameOff = 16 + mobiHeaderLen + exth.length;
  const rec0 = Buffer.alloc(fullNameOff + titleBuf.length + 4);
  rec0.writeUInt16BE(compression, 0);
  rec0.writeUInt32BE(rawHtml.length, 4);
  rec0.writeUInt16BE(1, 8); // 1 text record
  rec0.writeUInt16BE(4096, 10);
  rec0.writeUInt16BE(encryptionType, 12);
  rec0.write("MOBI", 16, "ascii");
  rec0.writeUInt32BE(mobiHeaderLen, 20);
  rec0.writeUInt32BE(2, 24);
  rec0.writeUInt32BE(65001, 28); // UTF-8
  rec0.writeUInt32BE(fullNameOff, 84);
  rec0.writeUInt32BE(titleBuf.length, 88);
  exth.copy(rec0, 16 + mobiHeaderLen);
  titleBuf.copy(rec0, fullNameOff);

  const numRecords = 2;
  const headerLen = 78 + numRecords * 8 + 2;
  const rec0Off = headerLen;
  const rec1Off = rec0Off + rec0.length;
  const out = Buffer.alloc(rec1Off + payload.length);
  Buffer.from("CalciteBook", "ascii").copy(out, 0);
  out.writeUInt16BE(numRecords, 76);
  out.writeUInt32BE(rec0Off, 78);
  out.writeUInt32BE(rec1Off, 86);
  rec0.copy(out, rec0Off);
  payload.copy(out, rec1Off);
  return out;
}

async function withServer(
  fn: (ctx: {
    workspaceDir: string;
    reqJson: (
      method: string,
      path: string,
      opts?: { body?: unknown; token?: string | null; origin?: string },
    ) => Promise<{ status: number; json: Record<string, unknown> }>;
  }) => Promise<void>,
): Promise<void> {
  const workspaceDir = mkdtempSync(join(tmpdir(), "calcite-doc-ebook-d1-"));
  const router = createRpcRouterV2({ workspaceDir, version: "0.8.1-test" });
  const server = new CalciteDaemonServer({ workspace: workspaceDir, router, port: 0 });
  const addr = await server.start();
  const baseUrl = `http://${addr.host}:${addr.port}`;
  const reqJson = async (
    method: string,
    path: string,
    opts: { body?: unknown; token?: string | null; origin?: string } = {},
  ): Promise<{ status: number; json: Record<string, unknown> }> => {
    const headers: Record<string, string> = {};
    const tok = opts.token === undefined ? addr.token : opts.token;
    if (tok !== null) headers.authorization = `Bearer ${tok}`;
    if (opts.origin !== undefined) headers.origin = opts.origin;
    let bodyStr: string | undefined;
    if (opts.body !== undefined) { headers["content-type"] = "application/json"; bodyStr = JSON.stringify(opts.body); }
    const res = await fetch(`${baseUrl}${path}`, { method, headers, ...(bodyStr !== undefined ? { body: bodyStr } : {}) });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  try { await fn({ workspaceDir, reqJson }); } finally {
    await server.close("doc_ebook_d1_done");
    rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

describe("Sprint v0.8.1 · Doc Family & E-Book Family Parsers & Writers", () => {
  it("parses real OLE2 CFBF binary .doc (Word FIB + Piece Table UTF-16LE Chinese + CP1252) & .wps fallback", () => {
    const docBuf = buildSyntheticOle2Doc("第一段：方解石旧版文档解析测试。\r第二段：完整保留中文段落。\r", "ASCII Appendix OK\r");
    const parsed = parseOfficeBuffer(docBuf, "legacy-spec.doc");
    assert.equal(parsed.kind, "doc");
    assert.equal(parsed.sourceExt, ".doc");
    assert.ok(parsed.readOnlyReason);
    assert.match(parsed.markdown, /第一段：方解石旧版文档解析测试。/);
    assert.match(parsed.markdown, /第二段：完整保留中文段落。/);
    assert.match(parsed.markdown, /ASCII Appendix OK/);

    const wpsBuf = Buffer.from("WPS文档内容预览测试\n", "utf16le");
    const wpsParsed = parseOfficeBuffer(wpsBuf, "draft.wps");
    assert.equal(wpsParsed.kind, "doc");
    assert.equal(wpsParsed.sourceExt, ".wps");
    assert.match(wpsParsed.markdown, /WPS文档内容预览测试/);
  });

  it("parses .docm and .dotx as docx with sourceExt and macro protection notice on .docm", () => {
    const raw = buildDocxBuffer({ title: "宏模板", markdown: "# 宏文档标题\n\n正文内容。" });
    const docm = parseOfficeBuffer(raw, "macro.docm");
    assert.equal(docm.kind, "docx");
    assert.equal(docm.sourceExt, ".docm");
    assert.ok(docm.readOnlyReason && /宏/.test(docm.readOnlyReason));
    assert.match(docm.markdown, /宏文档标题/);

    const dotx = parseOfficeBuffer(raw, "template.dotx");
    assert.equal(dotx.kind, "docx");
    assert.equal(dotx.sourceExt, ".dotx");
    assert.equal(dotx.readOnlyReason, undefined);
  });

  it("round-trips OpenDocument .odt (headings, list, table, Chinese) and stores mimetype uncompressed first", () => {
    const md = "# ODT 方案书\n\n核心说明段落。\n\n- 第一条要点\n- 第二条要点\n\n| 列A | 列B |\n| --- | --- |\n| 数据1 | 数据2 |";
    const buf = buildOdtBuffer({ title: "ODT 方案书", markdown: md });
    assert.equal(buf.subarray(30, 38).toString("ascii"), "mimetype");
    assert.equal(buf.readUInt16LE(8), 0, "ODT mimetype entry must be STORE (uncompressed)");
    const parsed = parseOfficeBuffer(buf, "plan.odt");
    assert.equal(parsed.kind, "odt");
    assert.equal(parsed.sourceExt, ".odt");
    assert.match(parsed.markdown, /# ODT 方案书/);
    assert.match(parsed.markdown, /- 第一条要点/);
    assert.match(parsed.markdown, /\| 列A \| 列B \|/);
    assert.match(parsed.markdown, /\| 数据1 \| 数据2 \|/);
  });

  it("round-trips .rtf with Unicode \\u Chinese escapes AND decodes legacy GBK \\'xx hex bytes cleanly", () => {
    const rtfBuf = buildRtfBuffer({ title: "RTF 文档", markdown: "# 季度总结\n\n支持中文与 **Markdown** 写回。" });
    const parsed = parseOfficeBuffer(rtfBuf, "summary.rtf");
    assert.equal(parsed.kind, "rtf");
    assert.equal(parsed.sourceExt, ".rtf");
    assert.match(parsed.markdown, /# 季度总结/);
    assert.match(parsed.markdown, /支持中文与/);

    // Explicit GB18030 / CP936 hex-encoded Chinese: \'d6\'d0\'ce\'c4 = "中文"
    const gbkRtf = Buffer.from("{\\rtf1\\ansi\\ansicpg936{\\fonttbl{\\f0 SimSun;}}Hello \\'d6\\'d0\\'ce\\'c4 World\\par}", "ascii");
    const parsedGbk = parseOfficeBuffer(gbkRtf, "gbk.rtf");
    assert.match(parsedGbk.markdown, /Hello 中文 World/);
  });

  it("parses real EPUB ZIP (container.xml + content.opf + toc.ncx + 2 Chinese XHTML chapters + metadata)", () => {
    const epubBuf = buildZipEntries([
      { name: "mimetype", data: "application/epub+zip", store: true },
      {
        name: "META-INF/container.xml",
        data: '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
      },
      {
        name: "OEBPS/content.opf",
        data:
          '<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0">' +
          '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>方解石电子书</dc:title><dc:creator>林深</dc:creator><dc:language>zh-CN</dc:language><dc:publisher>Calcite Press</dc:publisher></metadata>' +
          '<manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/></manifest>' +
          '<spine toc="ncx"><itemref idref="c1"/><itemref idref="c2"/></spine></package>',
      },
      {
        name: "OEBPS/toc.ncx",
        data:
          '<?xml version="1.0" encoding="utf-8"?><ncx><navMap>' +
          '<navPoint id="n1"><navLabel><text>第一章：起航</text></navLabel><content src="ch1.xhtml"/></navPoint>' +
          '<navPoint id="n2"><navLabel><text>第二章：深潜</text></navLabel><content src="ch2.xhtml"/></navPoint>' +
          "</navMap></ncx>",
      },
      { name: "OEBPS/ch1.xhtml", data: "<html><body><h1>第一章：起航</h1><p>晨光洒在<strong>海面</strong>上。</p></body></html>" },
      { name: "OEBPS/ch2.xhtml", data: "<html><body><h1>第二章：深潜</h1><p>一切数据井然有序。</p></body></html>" },
    ]);

    const parsed = parseOfficeBuffer(epubBuf, "voyage.epub");
    assert.equal(parsed.kind, "epub");
    assert.equal(parsed.sourceExt, ".epub");
    assert.equal(parsed.title, "方解石电子书");
    assert.equal(parsed.bookMeta?.author, "林深");
    assert.equal(parsed.bookMeta?.language, "zh-CN");
    assert.equal(parsed.bookMeta?.publisher, "Calcite Press");
    assert.equal(parsed.pages?.length, 2);
    assert.equal(parsed.pages?.[0]?.title, "第一章：起航");
    assert.match(parsed.pages?.[0]?.text ?? "", /晨光洒在\*\*海面\*\*上/);
    assert.equal(parsed.pages?.[1]?.title, "第二章：深潜");
  });

  it("parses DRM-free .mobi (PalmDOC LZ77), detects DRM-protected .mobi without garbled output, and parses .fb2", () => {
    const mobiOk = buildSyntheticMobi({
      title: "星际漫游指南",
      author: "亚当斯",
      html: "<h1>序章</h1><p>不要恐慌，中文解压完全正常。</p><mbp:pagebreak/><h1>第一章</h1><p>第二章节内容。</p>",
      compression: 2,
      encryptionType: 0,
    });
    const parsedMobi = parseOfficeBuffer(mobiOk, "guide.mobi");
    assert.equal(parsedMobi.kind, "ebook");
    assert.equal(parsedMobi.sourceExt, ".mobi");
    assert.equal(parsedMobi.title, "星际漫游指南");
    assert.equal(parsedMobi.bookMeta?.author, "亚当斯");
    assert.equal(parsedMobi.bookMeta?.drmProtected, false);
    assert.equal(parsedMobi.pages?.length, 2);
    assert.match(parsedMobi.pages?.[0]?.text ?? "", /不要恐慌，中文解压完全正常/);

    const mobiDrm = buildSyntheticMobi({
      title: "加密电子书",
      author: "出版社",
      html: "<p>SECRET_ENCRYPTED_BYTES</p>",
      compression: 2,
      encryptionType: 2,
    });
    const parsedDrm = parseOfficeBuffer(mobiDrm, "locked.azw3");
    assert.equal(parsedDrm.kind, "ebook");
    assert.equal(parsedDrm.sourceExt, ".azw3");
    assert.equal(parsedDrm.bookMeta?.drmProtected, true);
    assert.ok(parsedDrm.readOnlyReason && /DRM/.test(parsedDrm.readOnlyReason));
    assert.doesNotMatch(parsedDrm.markdown, /SECRET_ENCRYPTED_BYTES/);

    const fb2Xml =
      '<?xml version="1.0" encoding="utf-8"?><FictionBook><description><title-info>' +
      "<author><first-name>Leo</first-name><last-name>Tolstoy</last-name></author>" +
      "<book-title>战争与和平节选</book-title><lang>zh</lang></title-info></description>" +
      "<body><section><title><p>卷一</p></title><p>彼得堡的晚会开始了。</p></section>" +
      "<section><title><p>卷二</p></title><p>月光下的草原。</p></section></body></FictionBook>";
    const parsedFb2 = parseOfficeBuffer(Buffer.from(fb2Xml, "utf8"), "novel.fb2");
    assert.equal(parsedFb2.kind, "ebook");
    assert.equal(parsedFb2.sourceExt, ".fb2");
    assert.equal(parsedFb2.title, "战争与和平节选");
    assert.equal(parsedFb2.bookMeta?.author, "Leo Tolstoy");
    assert.equal(parsedFb2.pages?.length, 2);
    assert.match(parsedFb2.pages?.[0]?.text ?? "", /彼得堡的晚会开始了/);
  });

  it("serves authenticated /api/workspace/office/save-rtf, save-odt, and auto-starters for .odt/.rtf", async () => {
    await withServer(async ({ workspaceDir, reqJson }) => {
      for (const ep of ["/api/workspace/office/save-rtf", "/api/workspace/office/save-odt"]) {
        assert.equal((await reqJson("POST", ep, { token: null, body: {} })).status, 401);
        assert.equal((await reqJson("POST", ep, { origin: "https://evil.example", body: {} })).status, 403);
        assert.equal((await reqJson("GET", ep)).status, 405);
        assert.equal((await reqJson("POST", ep, { body: { path: "../escape.rtf" } })).status, 403);
      }

      const rtfRes = await reqJson("POST", "/api/workspace/office/save-rtf", {
        body: { path: "docs/memo.rtf", title: "备忘", markdown: "# 会议纪要\n\n讨论 RTF 实时写回。" },
      });
      assert.equal(rtfRes.status, 200);
      assert.equal((rtfRes.json.parsed as { kind: string }).kind, "rtf");
      assert.match((rtfRes.json.parsed as { markdown: string }).markdown, /讨论 RTF 实时写回/);

      const odtRes = await reqJson("POST", "/api/workspace/office/save-odt", {
        body: { path: "docs/spec.odt", title: "规格书", markdown: "# 规格书\n\n- 项目 A\n- 项目 B" },
      });
      assert.equal(odtRes.status, 200);
      assert.equal((odtRes.json.parsed as { kind: string }).kind, "odt");
      assert.match((odtRes.json.parsed as { markdown: string }).markdown, /- 项目 A/);

      // Auto-starters via /api/workspace/file/create
      for (const name of ["auto.odt", "auto.rtf"]) {
        const res = await reqJson("POST", "/api/workspace/file/create", { body: { path: `docs/${name}`, content: "" } });
        assert.equal(res.status, 200);
        assert.ok(readFileSync(join(workspaceDir, "docs", name)).length > 40);
      }
    });
  });
});
