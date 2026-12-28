/**
 * Sprint v0.8.0 · Track O1 — Pure Node OOXML Writer (`.docx`/`.xlsx`/`.pptx`) + `pdf-lib` PDF Editor
 * + Authenticated `/api/workspace/office/*` Routes Unit & Round-Trip Tests.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildDocxBuffer,
  buildPptxBuffer,
  buildXlsxBuffer,
  createStarterOfficeBuffer,
  parseOfficeBuffer,
} from "@calcite/node-agent";
import { createRpcRouterV2 } from "@calcite/rpc";
import { CalciteDaemonServer } from "@calcite/daemon";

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
  const workspaceDir = mkdtempSync(join(tmpdir(), "calcite-office-o1-"));
  const router = createRpcRouterV2({ workspaceDir, version: "0.8.0-test" });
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
    if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
      bodyStr = JSON.stringify(opts.body);
    }
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(bodyStr !== undefined ? { body: bodyStr } : {}),
    });
    const json = (await res.json()) as Record<string, unknown>;
    return { status: res.status, json };
  };

  try {
    await fn({ workspaceDir, reqJson });
  } finally {
    await server.close("office_o1_done");
    rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

describe("Sprint v0.8.0 · Pure Node OOXML Writers (round-trip via parseOfficeBuffer)", () => {
  it("round-trips Word .docx headings, lists, inline styles, blockquotes, and GFM tables", () => {
    const md = [
      "# 方解石方案总览",
      "",
      "这是一段包含 **加粗**、*斜体* 与 `inlineCode` 的段落。",
      "",
      "## 核心指标",
      "",
      "| 指标 | 数值 | 备注 |",
      "| --- | --- | --- |",
      "| 吞吐 | 1200 | QPS & <stable> |",
      "| 延迟 | 18ms | P99 |",
      "",
      "### 待办清单",
      "",
      "- 完成 OOXML 写入器",
      "- 验证中文与符号转义",
      "",
      "> 备注：纯 Node 零依赖生成。",
    ].join("\n");

    const buf = buildDocxBuffer({ title: "方解石方案总览", markdown: md });
    assert.equal(buf.subarray(0, 2).toString("ascii"), "PK");
    const parsed = parseOfficeBuffer(buf, "plan.docx");
    assert.equal(parsed.kind, "docx");
    assert.match(parsed.markdown, /# 方解石方案总览/);
    assert.match(parsed.markdown, /## 核心指标/);
    assert.match(parsed.markdown, /### 待办清单/);
    assert.match(parsed.markdown, /\| 指标 \| 数值 \| 备注 \|/);
    assert.match(parsed.markdown, /QPS & <stable>/);
    assert.match(parsed.markdown, /- 完成 OOXML 写入器/);
  });

  it("round-trips multi-sheet Excel .xlsx with sanitized sheet names, numeric cells, and UTF-8 Chinese", () => {
    const buf = buildXlsxBuffer({
      sheets: [
        {
          name: "销售:汇总/2026*超长名称测试超长名称测试超长名称测试",
          headers: ["区域", "营收", "增长率"],
          rows: [
            ["华东", "128000.5", "0.18"],
            ["华南", "96500", "0.12"],
          ],
        },
        {
          name: "库存",
          headers: ["SKU", "库存量", "备注"],
          rows: [["A001", "42", "正常 & 充足"]],
        },
      ],
    });
    assert.equal(buf.subarray(0, 2).toString("ascii"), "PK");
    const parsed = parseOfficeBuffer(buf, "sales.xlsx");
    assert.equal(parsed.kind, "xlsx");
    assert.equal(parsed.sheets?.length, 2);
    assert.ok((parsed.sheets?.[0]?.name.length ?? 99) <= 31);
    assert.doesNotMatch(parsed.sheets?.[0]?.name ?? "", /[\[\]:*?/\\]/);
    assert.deepEqual(parsed.sheets?.[0]?.headers, ["区域", "营收", "增长率"]);
    assert.deepEqual(parsed.sheets?.[0]?.rows, [
      ["华东", "128000.5", "0.18"],
      ["华南", "96500", "0.12"],
    ]);
    assert.deepEqual(parsed.sheets?.[1]?.rows, [["A001", "42", "正常 & 充足"]]);
  });

  it("round-trips 16:9 PowerPoint .pptx slide ordering, titles, body lines, and speaker notes", () => {
    const buf = buildPptxBuffer({
      title: "季度评审",
      slides: [
        { title: "第一页：项目进展", text: "完成前端渲染\n完成后端接口", notes: "重点强调性能数据" },
        { title: "第二页：下阶段计划", text: "接入 PDF 批注\n打通全流程验收" },
      ],
    });
    assert.equal(buf.subarray(0, 2).toString("ascii"), "PK");
    const parsed = parseOfficeBuffer(buf, "review.pptx");
    assert.equal(parsed.kind, "pptx");
    assert.equal(parsed.pages?.length, 2);
    assert.equal(parsed.pages?.[0]?.title, "第一页：项目进展");
    assert.match(parsed.pages?.[0]?.text ?? "", /完成前端渲染/);
    assert.match(parsed.pages?.[0]?.text ?? "", /完成后端接口/);
    assert.equal(parsed.pages?.[0]?.notes, "重点强调性能数据");
    assert.equal(parsed.pages?.[1]?.title, "第二页：下阶段计划");
    assert.equal(parsed.pages?.[1]?.notes, undefined);
  });

  it("generates valid starter buffers for docx, xlsx, and pptx", () => {
    for (const kind of ["docx", "xlsx", "pptx"] as const) {
      const buf = createStarterOfficeBuffer(kind, `starter.${kind}`);
      const parsed = parseOfficeBuffer(buf, `starter.${kind}`);
      assert.equal(parsed.kind, kind);
      assert.ok(parsed.meta.wordCount > 0);
    }
  });
});

describe("Sprint v0.8.0 · Authenticated /api/workspace/office/* HTTP routes", () => {
  it("enforces Bearer (401), Origin (403), method (405), and path traversal (403) across all 6 routes", async () => {
    await withServer(async ({ reqJson }) => {
      const endpoints = [
        "/api/workspace/office/save-docx",
        "/api/workspace/office/save-xlsx",
        "/api/workspace/office/save-pptx",
        "/api/workspace/office/pdf-info",
        "/api/workspace/office/edit-pdf",
        "/api/workspace/office/create-starter",
      ];
      for (const ep of endpoints) {
        assert.equal((await reqJson("POST", ep, { token: null, body: {} })).status, 401, `${ep} requires Bearer`);
        assert.equal((await reqJson("POST", ep, { origin: "https://evil.example", body: {} })).status, 403, `${ep} blocks bad Origin`);
        assert.equal((await reqJson("GET", ep)).status, 405, `${ep} rejects GET`);
        assert.equal((await reqJson("POST", ep, { body: { path: "../escape.docx" } })).status, 403, `${ep} blocks traversal`);
      }
    });
  });

  it("supports save-docx, save-xlsx, save-pptx, create-starter, empty-file Office auto-starter, and full pdf-lib editing", async () => {
    await withServer(async ({ workspaceDir, reqJson }) => {
      // 1) /api/workspace/file/create with empty content auto-generates valid Office & PDF starters
      for (const name of ["auto.docx", "auto.xlsx", "auto.pptx", "auto.pdf"]) {
        const res = await reqJson("POST", "/api/workspace/file/create", { body: { path: `office/${name}`, content: "" } });
        assert.equal(res.status, 200, `auto starter create failed for ${name}`);
        assert.ok(Number(res.json.sizeBytes) > 100, `starter ${name} should be non-empty binary`);
        const disk = readFileSync(join(workspaceDir, "office", name));
        if (name.endsWith(".pdf")) {
          assert.equal(disk.subarray(0, 5).toString("ascii"), "%PDF-");
        } else {
          assert.equal(disk.subarray(0, 2).toString("ascii"), "PK");
        }
      }

      // 2) save-docx
      const docxRes = await reqJson("POST", "/api/workspace/office/save-docx", {
        body: { path: "office/report.docx", title: "周报", markdown: "# 第 1 周周报\n\n- 完成 **Word** 写回\n" },
      });
      assert.equal(docxRes.status, 200);
      assert.equal(docxRes.json.ok, true);
      assert.equal((docxRes.json.parsed as { kind: string }).kind, "docx");
      assert.match((docxRes.json.parsed as { markdown: string }).markdown, /第 1 周周报/);

      // 3) save-xlsx
      const xlsxRes = await reqJson("POST", "/api/workspace/office/save-xlsx", {
        body: {
          path: "office/budget.xlsx",
          sheets: [{ name: "Q1预算", headers: ["类别", "金额"], rows: [["算力", "50000"], ["存储", "12000"]] }],
        },
      });
      assert.equal(xlsxRes.status, 200);
      assert.equal((xlsxRes.json.parsed as { sheets: unknown[] }).sheets.length, 1);

      // 4) save-pptx
      const pptxRes = await reqJson("POST", "/api/workspace/office/save-pptx", {
        body: {
          path: "office/deck.pptx",
          title: "发布会",
          slides: [
            { title: "封面", text: "方解石 v0.8.0", notes: "开场 30 秒" },
            { title: "功能亮点", text: "原生办公套件编辑\nPDF 页面旋转与批注" },
          ],
        },
      });
      assert.equal(pptxRes.status, 200);
      assert.equal((pptxRes.json.parsed as { pages: unknown[] }).pages.length, 2);

      // 5) create-starter PDF + pdf-info + edit-pdf (add_page, rotate, move, delete, metadata, ASCII + CJK annotations, saveAsPath)
      const starterPdf = await reqJson("POST", "/api/workspace/office/create-starter", {
        body: { path: "office/contract.pdf", kind: "pdf", title: "项目合同" },
      });
      assert.equal(starterPdf.status, 200);
      assert.equal(starterPdf.json.kind, "pdf");

      // Conflict without overwrite -> 409
      assert.equal(
        (await reqJson("POST", "/api/workspace/office/create-starter", { body: { path: "office/contract.pdf" } })).status,
        409,
      );

      const info1 = await reqJson("POST", "/api/workspace/office/pdf-info", { body: { path: "office/contract.pdf" } });
      assert.equal(info1.status, 200);
      assert.equal(info1.json.pageCount, 1);
      assert.equal((info1.json.metadata as { title: string }).title, "项目合同");

      // Add 2 pages (total 3), rotate page 0 by 90°, move page 2 -> 0, delete page 1 (leaving 2 pages), update metadata + ASCII & Chinese annotations
      const edit1 = await reqJson("POST", "/api/workspace/office/edit-pdf", {
        body: {
          path: "office/contract.pdf",
          metadata: { title: "修订合同 v2", author: "Calcite QA", subject: "审批版", keywords: "合同,审批" },
          pageOps: [
            { op: "add_page", afterIndex: 0, title: "第二页：补充条款", body: "Line 1\n中文正文内容" },
            { op: "add_page", afterIndex: 1, title: "Appendix A", body: "English appendix body" },
            { op: "rotate", pageIndex: 0, deltaDegrees: 90 },
            { op: "move", fromIndex: 2, toIndex: 0 },
            { op: "delete", pageIndex: 2 },
          ],
          annotations: [
            { pageIndex: 0, text: "APPROVED 2026", position: "top-right", fontSize: 14, colorHex: "#D97706" },
            { pageIndex: 1, text: "机密审阅水印", position: "center-watermark", fontSize: 32, opacity: 0.25 },
          ],
        },
      });
      assert.equal(edit1.status, 200, JSON.stringify(edit1.json));
      assert.equal(edit1.json.pageCount, 2);
      const pagesAfter = edit1.json.pages as Array<{ index: number; rotation: number }>;
      // Page 0 was original page 2 (0°), Page 1 was original page 0 (rotated 90°)
      assert.equal(pagesAfter[0]?.rotation, 0);
      assert.equal(pagesAfter[1]?.rotation, 90);
      const metaAfter = edit1.json.metadata as { title: string; author: string; subject: string; keywords: string };
      assert.equal(metaAfter.title, "修订合同 v2");
      assert.equal(metaAfter.author, "Calcite QA");
      assert.equal(metaAfter.subject, "审批版");
      assert.match(metaAfter.keywords, /合同/);

      // Save-as copy preserves original & creates valid copy
      const editCopy = await reqJson("POST", "/api/workspace/office/edit-pdf", {
        body: {
          path: "office/contract.pdf",
          saveAsPath: "office/contract-copy.pdf",
          pageOps: [{ op: "rotate", pageIndex: 0, deltaDegrees: 180 }],
        },
      });
      assert.equal(editCopy.status, 200);
      assert.equal(editCopy.json.path, "office/contract-copy.pdf");
      assert.equal((editCopy.json.pages as Array<{ rotation: number }>)[0]?.rotation, 180);
      assert.equal(existsSync(join(workspaceDir, "office", "contract-copy.pdf")), true);

      // Cannot delete last remaining page -> 400
      const singlePdf = await reqJson("POST", "/api/workspace/office/create-starter", {
        body: { path: "office/single.pdf", title: "Single" },
      });
      assert.equal(singlePdf.status, 200);
      const delLast = await reqJson("POST", "/api/workspace/office/edit-pdf", {
        body: { path: "office/single.pdf", pageOps: [{ op: "delete", pageIndex: 0 }] },
      });
      assert.equal(delLast.status, 400);
      assert.equal(delLast.json.error, "cannot_delete_last_page");
    });
  });
});
