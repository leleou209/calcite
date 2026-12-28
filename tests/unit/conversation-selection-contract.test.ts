/**
 * 会话标注体系 · 契约校验、文本重定位、安全红线与 PPTX OOXML 解析单元测试（T01/T02/T07/T09）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import {
  buildSelectionTurnInput,
  deriveContentFromSelections,
  findCropOnlyAttachmentConflicts,
  inspectImageBytes,
  isReadOnlySelectionTurn,
  normalizeRefMarkersToPlainText,
  relocateTextSpan,
  SelectionValidationError,
  stripSelectionBlobs,
  summarizeSelectionForHistory,
  validateSelectionBundle,
  type SelectionBundle,
} from "@calcite/contract";
import { extractZipEntries, parseOfficeBuffer } from "@calcite/node-agent";

function sha256(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** 构造合法最小 PNG 字节（自定义宽高，供魔数与尺寸核验）。 */
function makeMinimalPng(width: number, height: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // RGB
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from("IHDR", "ascii");
  const ihdrCrc = Buffer.alloc(4);
  const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, ihdrCrc, iend]);
}

/** 构造合法最小 JPEG 字节（SOI + SOF0 + EOI）。 */
function makeMinimalJpeg(width: number, height: number): Buffer {
  const sof = Buffer.alloc(19);
  sof[0] = 0xff;
  sof[1] = 0xc0; // SOF0
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.from([0xff, 0xd9])]);
}

/** 构造标准 ZIP 归档（纯 Node，用于测试 PPTX 解析与安全护栏）。 */
function buildZip(entries: Array<{ name: string; content: Buffer | string; deflate?: boolean }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const raw = typeof entry.content === "string" ? Buffer.from(entry.content, "utf8") : entry.content;
    const method = entry.deflate ? 8 : 0;
    const data = entry.deflate ? deflateRawSync(raw) : raw;
    const nameBuf = Buffer.from(entry.name, "utf8");

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localParts.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + data.length;
  }
  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test("PNG/JPEG 魔数与尺寸解析", () => {
  const png = makeMinimalPng(320, 180);
  const pInfo = inspectImageBytes(png);
  assert.deepEqual(pInfo, { mime: "image/png", width: 320, height: 180, bytes: png.length });

  const jpg = makeMinimalJpeg(640, 480);
  const jInfo = inspectImageBytes(jpg);
  assert.deepEqual(jInfo, { mime: "image/jpeg", width: 640, height: 480, bytes: jpg.length });

  assert.equal(inspectImageBytes(Buffer.from("not an image at all")), null);
});

test("SelectionBundle 合法校验、共用概览去重、关系与历史脱敏投影", () => {
  const overviewBuf = makeMinimalJpeg(800, 450);
  const crop1Buf = makeMinimalPng(200, 200);
  const crop2Buf = makeMinimalPng(180, 180);
  const overviewDigest = sha256(overviewBuf);
  const crop1Digest = sha256(crop1Buf);
  const crop2Digest = sha256(crop2Buf);

  const raw: SelectionBundle = {
    version: 1,
    requestId: "req-1001",
    delivery: "selectedEvidence",
    mode: "compare",
    items: [
      {
        id: "sel-1",
        ordinal: 1,
        origin: { kind: "asset", uri: "mount://workspace/poster.png" },
        revision: sha256("poster-v1"),
        target: { kind: "point", at: [0.625, 0.34], size: [1600, 900], window: [0.55, 0.21, 0.14, 0.25] },
        snapshot: {
          label: "海报.png · 62.5%, 34.0%",
          images: [
            { digest: overviewDigest, role: "overview", mime: "image/jpeg", width: 800, height: 450 },
            { digest: crop1Digest, role: "detail", mime: "image/png", width: 200, height: 200 },
          ],
        },
        instruction: "这个价格",
      },
      {
        id: "sel-2",
        ordinal: 2,
        origin: { kind: "message", messageId: "m-turn1-a" },
        revision: sha256("仅面向首次购买的用户"),
        target: {
          kind: "text",
          representation: "visible",
          span: { from: 0, to: 10, exact: "仅面向首次购买的用户", before: "", after: "" },
        },
        snapshot: {
          label: "助手回答",
          excerpt: "仅面向首次购买的用户",
          images: [],
        },
      },
      {
        id: "sel-3",
        ordinal: 3,
        origin: { kind: "asset", uri: "mount://workspace/poster.png" },
        revision: sha256("poster-v1"),
        target: { kind: "region", rect: [0.1, 0.1, 0.2, 0.2], size: [1600, 900] },
        snapshot: {
          label: "海报.png · 角落角标",
          images: [
            { digest: overviewDigest, role: "overview", mime: "image/jpeg", width: 800, height: 450 },
            { digest: crop2Digest, role: "detail", mime: "image/png", width: 180, height: 180 },
          ],
        },
      },
    ],
    relations: [
      { kind: "reference", subject: "sel-1", other: "sel-3", aspect: "语气" },
      { kind: "preserve", targetId: "sel-2", aspect: "首单限制" },
      { kind: "assume", targetId: "sel-2", assumption: "只取消首次购买限制" },
    ],
    blobs: [
      { digest: overviewDigest, base64: overviewBuf.toString("base64") },
      { digest: crop1Digest, base64: crop1Buf.toString("base64") },
      { digest: crop2Digest, base64: crop2Buf.toString("base64") },
    ],
  };

  const validated = validateSelectionBundle(raw, {
    sha256Hex: sha256,
    allowedMessageIds: new Set(["m-turn1-a"]),
  });
  assert.equal(validated.items.length, 3);
  assert.equal(isReadOnlySelectionTurn(validated), true);

  const built = buildSelectionTurnInput("照②的限制，①和③会不会误解？", validated);
  // 共用概览图只发送一次：总计 3 张图（图1=概览, 图2=①裁片, 图3=③裁片）
  assert.equal(built.images.length, 3);
  assert.equal(built.imageIndexByDigest.get(overviewDigest), 1);
  assert.equal(built.imageIndexByDigest.get(crop1Digest), 2);
  assert.equal(built.imageIndexByDigest.get(crop2Digest), 3);
  assert.match(built.text, /保持不变：②/);
  assert.match(built.text, /只取消首次购买限制/);
  assert.match(built.text, /<quoted_data ref="2"/);

  // 历史投影绝不包含 excerpt 原文
  const historySummary = summarizeSelectionForHistory(stripSelectionBlobs(validated));
  assert.ok(!historySummary.includes("仅面向首次购买的用户"));
  assert.match(historySummary, /含 3 处标注/);

  // 合法 [[ref:N]] 归一化，未知编号保留原文
  assert.equal(
    normalizeRefMarkersToPlainText("请改 [[ref:1]] 和 [[ref:3]]，不要碰 [[ref:9]]", validated.items),
    "请改 ① 和 ③，不要碰 [[ref:9]]",
  );
  assert.equal(deriveContentFromSelections(validated.items), "① 这个价格");
});

test("T09 红线校验：未知字段、越权路径、跨线程消息、自指关系、cropOnly 冲突、损坏图片一律拒绝", () => {
  const validPng = makeMinimalPng(100, 100);
  const digest = sha256(validPng);
  const baseTextItem = {
    id: "sel-1",
    ordinal: 1,
    origin: { kind: "asset" as const, uri: "mount://workspace/doc.md" },
    revision: sha256("abc"),
    target: {
      kind: "text" as const,
      representation: "source" as const,
      span: { from: 0, to: 3, exact: "abc", before: "", after: "" },
    },
    snapshot: { label: "doc.md", excerpt: "abc", images: [] },
  };

  // 1) 未知字段
  assert.throws(
    () =>
      validateSelectionBundle({
        version: 1,
        requestId: "req-1",
        delivery: "selectedEvidence",
        items: [baseTextItem],
        blobs: [],
        evilExtra: true,
      }),
    SelectionValidationError,
  );

  // 2) 本地绝对路径 & 鉴权参数
  assert.throws(
    () =>
      validateSelectionBundle({
        version: 1,
        requestId: "req-2",
        delivery: "selectedEvidence",
        items: [{ ...baseTextItem, origin: { kind: "asset", uri: "C:\\Users\\secret\\a.txt" } }],
        blobs: [],
      }),
    SelectionValidationError,
  );
  assert.throws(
    () =>
      validateSelectionBundle({
        version: 1,
        requestId: "req-2b",
        delivery: "selectedEvidence",
        items: [{ ...baseTextItem, snapshot: { label: "file?token=secret123", images: [] } }],
        blobs: [],
      }),
    SelectionValidationError,
  );

  // 3) 跨线程 messageId
  assert.throws(
    () =>
      validateSelectionBundle(
        {
          version: 1,
          requestId: "req-3",
          delivery: "selectedEvidence",
          items: [{ ...baseTextItem, origin: { kind: "message", messageId: "other-thread-msg" } }],
          blobs: [],
        },
        { allowedMessageIds: new Set(["current-msg"]) },
      ),
    SelectionValidationError,
  );

  // 4) 关系自指 & 空假设
  assert.throws(
    () =>
      validateSelectionBundle({
        version: 1,
        requestId: "req-4",
        delivery: "selectedEvidence",
        items: [baseTextItem],
        relations: [{ kind: "reference", subject: "sel-1", other: "sel-1" }],
        blobs: [],
      }),
    SelectionValidationError,
  );
  assert.throws(
    () =>
      validateSelectionBundle({
        version: 1,
        requestId: "req-4b",
        delivery: "selectedEvidence",
        items: [baseTextItem],
        relations: [{ kind: "assume", targetId: "sel-1", assumption: "   " }],
        blobs: [],
      }),
    SelectionValidationError,
  );

  // 5) cropOnly 禁止携带 overview & 同图附件冲突检测
  const cropOnlyWithOverview = {
    version: 1,
    requestId: "req-5",
    delivery: "selectedEvidence",
    items: [
      {
        ...baseTextItem,
        assetIsolation: "cropOnly" as const,
        snapshot: {
          label: "poster.png",
          images: [{ digest, role: "overview" as const, mime: "image/png" as const, width: 100, height: 100 }],
        },
      },
    ],
    blobs: [{ digest, base64: validPng.toString("base64") }],
  };
  assert.throws(() => validateSelectionBundle(cropOnlyWithOverview, { sha256Hex: sha256 }), SelectionValidationError);

  const conflicts = findCropOnlyAttachmentConflicts(
    { items: [{ ...baseTextItem, assetIsolation: "cropOnly" }] },
    [{ uri: "mount://workspace/doc.md" }],
  );
  assert.deepEqual(conflicts, ["mount://workspace/doc.md"]);

  // 6) 损坏图片头或多余 blob
  const badBytes = Buffer.from("not-a-png-header-at-all-1234567890");
  const badDigest = sha256(badBytes);
  assert.throws(
    () =>
      validateSelectionBundle(
        {
          version: 1,
          requestId: "req-6",
          delivery: "selectedEvidence",
          items: [
            {
              ...baseTextItem,
              snapshot: {
                label: "bad.png",
                images: [{ digest: badDigest, role: "detail", mime: "image/png", width: 10, height: 10 }],
              },
            },
          ],
          blobs: [{ digest: badDigest, base64: badBytes.toString("base64") }],
        },
        { sha256Hex: sha256 },
      ),
    SelectionValidationError,
  );
});

test("T01/T02 文本重定位与前后文消歧（重复短语、emoji、CRLF、10行插入）", () => {
  const original = "第一段：限时优惠适用新客。\r\n第二段🚀：限时优惠仅限首次下单。";
  const secondIdx = original.indexOf("限时优惠", original.indexOf("限时优惠") + 1);
  const span = {
    from: secondIdx,
    to: secondIdx + 4,
    exact: "限时优惠",
    before: original.slice(Math.max(0, secondIdx - 12), secondIdx),
    after: original.slice(secondIdx + 4, secondIdx + 16),
  };

  // 同版本精准命中
  const exactRes = relocateTextSpan(original, span, "revA", "revA");
  assert.equal(exactRes.status, "exact");
  assert.deepEqual(exactRes.range, { from: secondIdx, to: secondIdx + 4 });

  // 前方插入 10 行后按上下文唯一消歧到第二处
  const shifted = `${"新增说明行\r\n".repeat(10)}${original}`;
  const relocRes = relocateTextSpan(shifted, span, "revA", "revB");
  assert.equal(relocRes.status, "relocated");
  assert.equal(shifted.slice(relocRes.range!.from, relocRes.range!.to), "限时优惠");
  assert.ok(shifted.slice(relocRes.range!.from).startsWith("限时优惠仅限首次下单"));

  // 两处前后文完全一致时返回 ambiguous
  const dupDoc = "AAA 重复词 BBB\nAAA 重复词 BBB";
  const ambig = relocateTextSpan(
    dupDoc,
    { from: 99, to: 102, exact: "重复词", before: "AAA ", after: " BBB" },
    "rev1",
    "rev2",
  );
  assert.equal(ambig.status, "ambiguous");
  assert.equal(ambig.candidates?.length, 2);

  // 原文已删退回 snapshotOnly
  assert.equal(relocateTextSpan("完全不同的文本", span, "rev1", "rev2").status, "snapshotOnly");
});

test("T07 PPTX 解析：sldIdLst 真实页序、同名同字对象 shapePath、组合内图片、独立备注与安全护栏", () => {
  const presentationXml = `<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst>
    <p:sldId id="256" r:id="rId2"/>
    <p:sldId id="257" r:id="rId1"/>
  </p:sldIdLst>
  <p:sldSz cx="9144000" cy="6858000"/>
</p:presentation>`;

  const presRels = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
</Relationships>`;

  // slide2 被排在展示第 1 页，含标题、两个同名同字文本框、一个组合内图片
  const slide2Xml = `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="主标题"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="457200" y="342900"/><a:ext cx="8229600" cy="1000000"/></a:xfrm></p:spPr>
      <p:txBody><a:p><a:r><a:t>全员享受 5 折</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="5" name="说明框"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>相同文案</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="6" name="说明框"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>相同文案</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:grpSp>
      <p:nvGrpSpPr><p:cNvPr id="10" name="促销卡片组"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:pic>
        <p:nvPicPr><p:cNvPr id="11" name="商品图"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
        <p:blipFill><a:blip r:embed="rIdImg1"/></p:blipFill>
      </p:pic>
    </p:grpSp>
  </p:spTree></p:cSld>
</p:sld>`;

  const slide2Rels = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdNotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide9.xml"/>
  <Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>
</Relationships>`;

  const notesSlide9Xml = `<?xml version="1.0" encoding="UTF-8"?>
<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>仅内部演讲提示，不可外发</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
</p:notes>`;

  const slide1Xml = `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="第二页标题"/><p:cNvSpPr/><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>附录页</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:sld>`;

  const pptxBuf = buildZip([
    { name: "ppt/presentation.xml", content: presentationXml, deflate: true },
    { name: "ppt/_rels/presentation.xml.rels", content: presRels },
    { name: "ppt/slides/slide1.xml", content: slide1Xml },
    { name: "ppt/slides/slide2.xml", content: slide2Xml, deflate: true },
    { name: "ppt/slides/_rels/slide2.xml.rels", content: slide2Rels },
    { name: "ppt/notesSlides/notesSlide9.xml", content: notesSlide9Xml },
    { name: "ppt/media/image1.png", content: makeMinimalPng(32, 32) },
  ]);

  const parsed = parseOfficeBuffer(pptxBuf, "release.pptx");
  assert.equal(parsed.kind, "pptx");
  assert.equal(parsed.pages?.length, 2);

  // 真实页序：slide2 在前，slide1 在后
  const p1 = parsed.pages![0]!;
  const p2 = parsed.pages![1]!;
  assert.equal(p1.displayIndex, 1);
  assert.equal(p1.part, "ppt/slides/slide2.xml");
  assert.equal(p1.title, "全员享受 5 折");
  assert.equal(p2.displayIndex, 2);
  assert.equal(p2.part, "ppt/slides/slide1.xml");
  assert.equal(p2.title, "附录页");

  // 两个同名同字文本框以 shapePath 精确区分
  const sameNameObjs = (p1.objects ?? []).filter((o) => o.name === "说明框");
  assert.equal(sameNameObjs.length, 2);
  assert.deepEqual(sameNameObjs[0]!.shapePath, ["5"]);
  assert.deepEqual(sameNameObjs[1]!.shapePath, ["6"]);

  // 组合内图片 shapePath 为 ["10", "11"]，且保留媒体关系键，不伪造未展开的 bounds
  const picObj = (p1.objects ?? []).find((o) => o.kind === "picture");
  assert.ok(picObj);
  assert.deepEqual(picObj.shapePath, ["10", "11"]);
  assert.equal(picObj.previewKey, "ppt/media/image1.png");
  assert.equal(picObj.bounds, undefined);

  // 备注独立解析（notesSlide9，不靠数字后缀猜），不混入正文 text
  assert.equal(p1.notes, "仅内部演讲提示，不可外发");
  assert.ok(!p1.text.includes("仅内部演讲提示"));

  // 安全护栏：拒绝路径穿越条目
  const evilZip = buildZip([{ name: "../evil.xml", content: "<x/>" }]);
  assert.throws(() => extractZipEntries(evilZip), /非法越界路径/);

  // 安全护栏：拒绝超限解压字节
  const bigZip = buildZip([{ name: "ppt/slides/slide1.xml", content: "A".repeat(2048), deflate: true }]);
  assert.throws(() => extractZipEntries(bigZip, { maxEntryBytes: 512 }), /超限|安全校验失败/);

  // 安全护栏：XXE DOCTYPE 触发结构告警而不执行外部实体
  const xxeSlide = `<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><p:sld><a:p><a:t>safe</a:t></a:p></p:sld>`;
  const xxeZip = buildZip([{ name: "ppt/slides/slide1.xml", content: xxeSlide }]);
  const xxeParsed = parseOfficeBuffer(xxeZip, "xxe.pptx");
  assert.ok(xxeParsed.pages?.[0]?.warnings?.some((w) => /DOCTYPE|ENTITY/i.test(w)));
});
