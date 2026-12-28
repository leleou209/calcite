/**
 * Sprint v0.8.1 · Track L1 — Frontend 4-Layer Large-File & Long-Line OOM Protection Tests.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import type { DaemonTransport } from "../api/transport.ts";
import { WorkspaceIdeClient, type WorkspaceFetchLike } from "../api/workspace-ide-client.ts";
import {
  DEFAULT_TEXT_READ_BYTES,
  EXPANDED_TEXT_READ_BYTES,
  LARGE_FILE_PERF_BYTES,
  LONG_LINE_THRESHOLD_CHARS,
  LSP_MAX_CONTENT_BYTES,
  RICH_PREVIEW_MAX_BYTES,
  evaluateLargeFileGuard,
  formatGuardByteSize,
  inspectTextMetrics,
} from "../lib/large-file-guard.ts";
import { WORKBENCH_SRC_DIR } from "./support/read-sources.ts";

describe("Track L1: inspectTextMetrics & evaluateLargeFileGuard", () => {
  it("computes O(N) UTF-8 byte length, line count, and max line length accurately without splitting", () => {
    assert.deepEqual(inspectTextMetrics(""), { byteLength: 0, lineCount: 0, maxLineLength: 0 });
    assert.deepEqual(inspectTextMetrics("abc\r\ndefgh\nxy"), { byteLength: 13, lineCount: 3, maxLineLength: 5 });
    // '方解石' = 3 chars, 9 UTF-8 bytes; '𠀀' = 2 UTF-16 code units, 4 UTF-8 bytes
    const mixed = "方解石\n𠀀a";
    const m = inspectTextMetrics(mixed);
    assert.equal(m.byteLength, Buffer.byteLength(mixed, "utf8"));
    assert.equal(m.lineCount, 2);
    assert.equal(m.maxLineLength, 3);
  });

  it("classifies normal, large (>200 KiB), minified long-line (>4,000 chars), and truncated tiers accurately", () => {
    assert.equal(DEFAULT_TEXT_READ_BYTES, 512 * 1024);
    assert.equal(EXPANDED_TEXT_READ_BYTES, 2 * 1024 * 1024);
    assert.equal(LARGE_FILE_PERF_BYTES, 200 * 1024);
    assert.equal(LONG_LINE_THRESHOLD_CHARS, 4_000);
    assert.equal(RICH_PREVIEW_MAX_BYTES, 256 * 1024);
    assert.equal(LSP_MAX_CONTENT_BYTES, 256 * 1024);

    // 1. Normal small file
    const normal = evaluateLargeFileGuard({ content: "const x = 1;\nconst y = 2;\n" });
    assert.equal(normal.tier, "normal");
    assert.equal(normal.isLarge, false);
    assert.equal(normal.isLongLine, false);
    assert.equal(normal.isTruncated, false);
    assert.equal(normal.disableSyntax, false);
    assert.equal(normal.disableWordWrap, false);
    assert.equal(normal.disableLsp, false);
    assert.equal(normal.disableRichPreview, false);
    assert.equal(normal.forceReadonly, false);

    // 2. Large file (>200 KiB, short lines) -> performance tier, writable, syntax/wrap/LSP disabled
    const largeLines = `${"const line = 'calcite-perf';\n".repeat(8_000)}`; // ~232 KiB
    const large = evaluateLargeFileGuard({ content: largeLines });
    assert.equal(large.tier, "performance");
    assert.equal(large.isLarge, true);
    assert.equal(large.isLongLine, false);
    assert.equal(large.disableSyntax, true);
    assert.equal(large.disableWordWrap, true);
    assert.equal(large.disableLsp, true);
    assert.equal(large.forceReadonly, false);

    // 3. Minified single-line bundle (< 200 KiB, single line > 4,000 chars) -> performance tier
    const minified = `var a=${"1+".repeat(3_000)}0;`; // ~6 KB, 1 line > 6,000 chars
    const longLine = evaluateLargeFileGuard({ content: minified });
    assert.equal(longLine.tier, "performance");
    assert.equal(longLine.isLarge, false);
    assert.equal(longLine.isLongLine, true);
    assert.equal(longLine.disableSyntax, true);
    assert.equal(longLine.disableWordWrap, true);
    assert.equal(longLine.disableLsp, true);
    assert.equal(longLine.disableRichPreview, true);
    assert.equal(longLine.forceReadonly, false);

    // 4. Truncated huge file (> 512 KiB) -> truncated tier, forceReadonly = true!
    const trunc = evaluateLargeFileGuard({
      content: "a".repeat(1_024),
      sizeBytes: 3 * 1024 * 1024,
      truncated: true,
    });
    assert.equal(trunc.tier, "truncated");
    assert.equal(trunc.isTruncated, true);
    assert.equal(trunc.forceReadonly, true);
    assert.equal(trunc.disableSyntax, true);
    assert.equal(trunc.disableWordWrap, true);
    assert.equal(trunc.disableLsp, true);
    assert.equal(trunc.disableRichPreview, true);
    assert.equal(trunc.sizeBytes, 3 * 1024 * 1024);

    assert.equal(formatGuardByteSize(512), "512 B");
    assert.equal(formatGuardByteSize(256 * 1024), "256.0 KB");
    assert.equal(formatGuardByteSize(3 * 1024 * 1024), "3.0 MB");
  });
});

describe("Track L1: Static Hygiene, Line Caps & Rich Surface Guard Wiring", () => {
  it("keeps all Track L1 files within strict caps with zero bare hex, zero native select, zero as any", () => {
    const caps: Array<[string, number]> = [
      ["lib/large-file-guard.ts", 140],
      ["features/workbench-dock/CodeDocumentSurface.tsx", 520],
      ["features/workbench-dock/MarkdownDocumentSurface.tsx", 340],
      ["features/workbench-dock/StructuredDataSurface.tsx", 390],
      ["features/workbench-dock/CsvTableDocumentSurface.tsx", 360],
      ["features/workbench-dock/VisualMarkupAndBinarySurfaces.tsx", 420],
      ["styles/05-features/document-surfaces.css", 420],
    ];
    const selectTagRe = new RegExp("<" + "select\\b", "i");
    for (const [rel, cap] of caps) {
      const src = readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8");
      const lines = src.split(/\r?\n/).length;
      assert.ok(lines <= cap, `${rel} is ${lines}L (cap ${cap}L)`);
      assert.doesNotMatch(src, /#[0-9a-fA-F]{3,8}(?![0-9a-fA-F])/, `${rel} must have zero bare hex`);
      assert.doesNotMatch(src, selectTagRe, `${rel} must not contain native select tags`);
      assert.doesNotMatch(src, /\bas\s+any\b/, `${rel} must not use as any`);
    }

    const codeSrc = readFileSync(path.join(WORKBENCH_SRC_DIR, "features", "workbench-dock", "CodeDocumentSurface.tsx"), "utf8");
    assert.match(codeSrc, /maxBytes:\s*readLimitBytes/);
    assert.match(codeSrc, /data-testid="ide-large-file-banner"/);
    assert.match(codeSrc, /data-testid="ide-large-file-expand-btn"/);
    assert.doesNotMatch(codeSrc, /content\.split\(/);

    for (const surface of [
      "MarkdownDocumentSurface.tsx",
      "StructuredDataSurface.tsx",
      "CsvTableDocumentSurface.tsx",
      "VisualMarkupAndBinarySurfaces.tsx",
    ]) {
      const s = readFileSync(path.join(WORKBENCH_SRC_DIR, "features", "workbench-dock", surface), "utf8");
      assert.match(s, /RICH_PREVIEW_MAX_BYTES/, `${surface} must guard rich preview against >256 KB files`);
      assert.match(s, /data-testid="doc-large-preview-guard"/, `${surface} must expose doc-large-preview-guard`);
    }
  });
});

describe("Track L2: WorkspaceIdeClient.readWorkspaceTextFile Range cap & binary rejection guard", () => {
  it("sends bounded Range header on raw HTTP fallback, parses 206 Content-Range, slices oversized 200 responses, and never falls back on binary rejection", async () => {
    const fetchCalls: Array<{ url: string; range?: string }> = [];
    let mode: "206" | "200-oversize" | "416-empty" = "206";
    const fetchImpl: WorkspaceFetchLike = async (url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      fetchCalls.push({ url, range: headers.Range });
      if (mode === "206") {
        return {
          ok: true,
          status: 206,
          headers: { get: (name) => (name.toLowerCase() === "content-range" ? "bytes 0-1023/3250000" : null) },
          json: async () => ({}),
          text: async () => `${"x".repeat(1023)}\uFFFD`,
        };
      }
      if (mode === "416-empty") {
        return {
          ok: false,
          status: 416,
          headers: { get: (name) => (name.toLowerCase() === "content-range" ? "bytes */0" : null) },
          json: async () => ({}),
          text: async () => "",
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () => "z".repeat(4096),
      };
    };

    const client = new WorkspaceIdeClient({ baseUrl: "http://127.0.0.1:19420", token: "tok-l2", fetchImpl });

    // 1. 206 Partial Content: sends Range bytes=0-1023, recovers total size 3,250,000, trims trailing U+FFFD
    const res206 = await client.readWorkspaceTextFile("huge.js", { maxBytes: 1024 });
    assert.equal(fetchCalls[0]?.range, "bytes=0-1023");
    assert.equal(res206.truncated, true);
    assert.equal(res206.sizeBytes, 3_250_000);
    assert.equal(res206.content.length, 1023);
    assert.ok(!res206.content.includes("\uFFFD"));

    // 2. 200 response exceeding maxBytes -> slices safely & marks truncated
    mode = "200-oversize";
    const res200 = await client.readWorkspaceTextFile("bundle.js", { maxBytes: 1024 });
    assert.equal(res200.truncated, true);
    assert.equal(res200.sizeBytes, 4096);
    assert.equal(res200.content.length, 1024);

    // 3. 416 with bytes */0 -> empty file returns cleanly
    mode = "416-empty";
    const resEmpty = await client.readWorkspaceTextFile("empty.txt", { maxBytes: 1024 });
    assert.deepEqual(resEmpty, { content: "", sizeBytes: 0, truncated: false });

    // 4. RPC binary rejection must rethrow immediately WITHOUT calling raw HTTP fallback!
    const callsBeforeBinary = fetchCalls.length;
    const binaryTransport = {
      rpc: async () => {
        const err = new Error("二进制文件拒绝作为文本读取：mount://workspace/app.wasm") as Error & { code?: string };
        err.code = "UNPROCESSABLE_ENTITY";
        throw err;
      },
    } as unknown as DaemonTransport;
    await assert.rejects(
      () => client.readWorkspaceTextFile("app.wasm", { transport: binaryTransport }),
      /二进制文件/,
    );
    assert.equal(fetchCalls.length, callsBeforeBinary, "Binary rejection must NOT trigger raw HTTP fallback");
  });
});
