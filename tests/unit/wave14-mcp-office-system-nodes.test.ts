/** Wave 14 · 后端单测：MCP 工具仓库、零依赖 Office/PDF 解析、6 个系统功能格、脚本沙箱试跑、mkdir 与项目清理。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { dryRunScript, parseOfficeBuffer } from "@calcite/node-agent";
import { BUILTIN_PREFABS } from "@calcite/prefab";
import { ToolsMcpRegistry } from "../../apps/daemon/src/tools-mcp-registry.ts";
import { ProjectRegistry } from "../../apps/daemon/src/project-registry.ts";
import { MountRegistry } from "../../apps/daemon/src/mount-registry.ts";

/** 构造最小合法 ZIP 归档（测试 .docx / .pptx / .xlsx 真解析，零外部依赖）。 */
function buildZip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8");
    const rawBuf = Buffer.from(content, "utf8");
    const compBuf = deflateRawSync(rawBuf);

    const local = Buffer.alloc(30 + nameBuf.length + compBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    compBuf.copy(local, 30 + nameBuf.length);
    locals.push(local);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);

    offset += local.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

test("W14-1 ToolsMcpRegistry：增删启停持久化 + 一键导入 mcp.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-w14-mcp-"));
  try {
    const reg = new ToolsMcpRegistry(dir);
    assert.ok(reg.list().builtinTools.length >= 10);
    assert.ok(reg.list().presets.length >= 8);

    const added = reg.upsertMcp({
      id: "my-fs",
      name: "本地文件 MCP",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
    });
    assert.equal(added.enabled, true);

    const imported = reg.importMcpJson(
      JSON.stringify({
        mcpServers: {
          fetch: { command: "uvx", args: ["mcp-server-fetch"] },
          remote: { url: "http://127.0.0.1:8787/mcp" },
        },
      }),
    );
    assert.equal(imported.imported.length, 2);

    reg.toggleMcp("fetch", false);
    const reloaded = new ToolsMcpRegistry(dir);
    assert.equal(reloaded.list().mcpServers.length, 3);
    assert.equal(reloaded.list().mcpServers.find((s) => s.id === "fetch")?.enabled, false);

    reloaded.removeMcp("remote");
    assert.equal(reloaded.list().mcpServers.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W14-2 办公文档与 PDF 零依赖结构化解析：CSV / DOCX / PPTX / XLSX / PDF", () => {
  const csv = parseOfficeBuffer(Buffer.from("姓名,部门,分数\n张三,研发,95\n李四,设计,88\n", "utf8"), "team.csv");
  assert.equal(csv.kind, "csv");
  assert.equal(csv.sheets?.[0]?.rows.length, 2);
  assert.match(csv.markdown, /\| 姓名 \| 部门 \| 分数 \|/);

  const docxZip = buildZip({
    "word/document.xml": `<w:document><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>项目方案</w:t></w:r></w:p><w:p><w:r><w:t>这是正文段落</w:t></w:r></w:p></w:body></w:document>`,
  });
  const docx = parseOfficeBuffer(docxZip, "plan.docx");
  assert.equal(docx.kind, "docx");
  assert.match(docx.markdown, /# 项目方案/);
  assert.match(docx.markdown, /这是正文段落/);

  const pptxZip = buildZip({
    "ppt/slides/slide1.xml": `<p:sld><a:p><a:r><a:t>季度汇报</a:t></a:r></a:p><a:p><a:r><a:t>完成 3 项核心目标</a:t></a:r></a:p></p:sld>`,
    "ppt/notesSlides/notesSlide1.xml": `<p:notes><a:p><a:r><a:t>重点强调性能数据</a:t></a:r></a:p></p:notes>`,
  });
  const pptx = parseOfficeBuffer(pptxZip, "deck.pptx");
  assert.equal(pptx.kind, "pptx");
  assert.equal(pptx.pages?.length, 1);
  assert.equal(pptx.pages?.[0]?.title, "季度汇报");
  assert.match(pptx.markdown, /重点强调性能数据/);

  const xlsxZip = buildZip({
    "xl/workbook.xml": `<workbook><sheets><sheet name="销售" sheetId="1"/></sheets></workbook>`,
    "xl/sharedStrings.xml": `<sst><si><t>产品</t></si><si><t>方解石</t></si></sst>`,
    "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>数量</t></is></c></row><row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>42</v></c></row></sheetData></worksheet>`,
  });
  const xlsx = parseOfficeBuffer(xlsxZip, "sales.xlsx");
  assert.equal(xlsx.kind, "xlsx");
  assert.equal(xlsx.sheets?.[0]?.name, "销售");
  assert.deepEqual(xlsx.sheets?.[0]?.rows[0], ["方解石", "42"]);

  const pdfBuf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Length 36 >>\nstream\nBT (Hello Calcite PDF) Tj ET\nendstream\nendobj\n", "latin1");
  const pdf = parseOfficeBuffer(pdfBuf, "sample.pdf");
  assert.equal(pdf.kind, "pdf");
  assert.match(pdf.markdown, /Hello Calcite PDF/);
});

test("W14-3 6 个内化系统功能格 + Script Contract v1 沙箱试跑 + mkdir/prune", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-w14-ws-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-w14-agent-"));
  try {
    // 73 个内置预制件（含 W14 / W23 / W28 / W29 / W30 / Phase 2 / Route B Stage 1 agent-codex & mcp-tool-node）
    assert.equal(BUILTIN_PREFABS.length, 75);
    assert.ok(BUILTIN_PREFABS.some((p) => p.id === "builtin:agent-codex"));
    assert.ok(BUILTIN_PREFABS.some((p) => p.id === "builtin:mcp-tool-node"));
    assert.ok(BUILTIN_PREFABS.some((p) => p.id === "builtin:script-py"));
    assert.ok(BUILTIN_PREFABS.some((p) => p.id === "builtin:sys-doc-parse"));
    assert.ok(BUILTIN_PREFABS.some((p) => p.id === "builtin:sys-table-ops"));
    assert.ok(BUILTIN_PREFABS.some((p) => p.id === "builtin:sys-template-merge"));
    assert.ok(BUILTIN_PREFABS.some((p) => p.id === "builtin:sys-rule-router"));
    assert.ok(BUILTIN_PREFABS.some((p) => p.id === "builtin:sys-http-request"));
    assert.ok(BUILTIN_PREFABS.some((p) => p.id === "builtin:sys-file-export"));

    // 1. 模板聚合格
    const merged = await dryRunScript({
      runtime: "system",
      systemOp: "template_merge",
      systemParams: { template: "[{{in_1}}] + [{{in_2}}]" },
      samplePorts: { in_1: "Alpha", in_2: "Beta" },
      cwd: ws,
    });
    assert.equal(merged.ok, true);
    assert.equal(merged.content, "[Alpha] + [Beta]");

    // 2. 表格处理格（过滤 + 选列）
    const table = await dryRunScript({
      runtime: "system",
      systemOp: "table_ops",
      systemParams: { filterColumn: "状态", filterContains: "完成", pickColumns: "任务,状态" },
      sampleInputText: "任务,负责人,状态\n画布,小P,已完成\n文档,小C,进行中\n",
      cwd: ws,
    });
    assert.equal(table.ok, true);
    assert.match(table.content, /画布/);
    assert.doesNotMatch(table.content, /进行中/);

    // 3. 规则路由格
    const routed = await dryRunScript({
      runtime: "system",
      systemOp: "rule_router",
      systemParams: { mode: "contains", pattern: "PASS" },
      sampleInputText: "All checks PASS",
      cwd: ws,
    });
    assert.equal(routed.verdict, "PASS");
    assert.equal(routed.route, "pass");

    // 4. 文件导出格
    const exported = await dryRunScript({
      runtime: "system",
      systemOp: "file_export",
      systemParams: { relativePath: "out/report.md" },
      sampleInputText: "# Final Report",
      cwd: ws,
    });
    assert.equal(exported.ok, true);
    assert.equal(readFileSync(join(ws, "out/report.md"), "utf8"), "# Final Report");

    // 5. JS Script Contract v1：inputs.<portId> 直达 + ctx.writeFile + outputs 多端口
    const jsRun = await dryRunScript({
      runtime: "js",
      code: `ctx.writeFile("note.txt", inputs.topic); return { outputs: { upper: String(inputs.topic).toUpperCase() } };`,
      samplePorts: { topic: "calcite" },
      cwd: ws,
    });
    assert.equal(jsRun.ok, true);
    assert.equal(jsRun.portOutputs?.upper?.content, "CALCITE");
    assert.equal(readFileSync(join(ws, "note.txt"), "utf8"), "calcite");

    // 6. MountRegistry.mkdir + parseOffice
    const mounts = new MountRegistry(ws);
    const mk = mounts.mkdir({ alias: "workspace", relativePath: "docs/sub" });
    assert.equal(mk.created, true);
    writeFileSync(join(ws, "docs/sub/data.csv"), "a,b\n1,2\n", "utf8");
    const parsedOffice = mounts.parseOffice({ alias: "workspace", relativePath: "docs/sub/data.csv" });
    assert.equal(parsedOffice.kind, "csv");
    assert.equal(parsedOffice.sheets?.[0]?.rows.length, 1);

    // 7. ProjectRegistry.pruneMissing 保留活跃项，清理不存在/Temp 项
    const projReg = new ProjectRegistry({ agentDir });
    const active = projReg.registerOrTouch(ws, "ActiveWS");
    const missingDir = join(ws, "non-existent-sub-dir");
    mkdirSync(missingDir);
    projReg.registerOrTouch(missingDir, "Ghost");
    rmSync(missingDir, { recursive: true, force: true });
    const pruned = projReg.pruneMissing(active.id);
    assert.equal(pruned.removed, 1);
    assert.equal(pruned.remaining, 1);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});
