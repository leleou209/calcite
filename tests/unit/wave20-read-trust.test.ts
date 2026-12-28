/**
 * W20-3：read_workspace_file 行号可信回归。
 *
 * 背景：助手读取端口曾在统计 totalLines 之前按 maxBytes 截断文本，
 * 导致同一文件的 totalLines 随 maxBytes 漂移，AI 给出的 文件:行号 无法复核。
 * 本测试锁死两条不变式：
 *   1) totalLines 与 maxBytes 无关，恒等于完整文件行数；
 *   2) 超出内容上限只截断 content，不改变 startLine/endLine 与行号定位。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createWorkspaceFileReaders } from "@calcite/daemon";

const TOTAL = 2000;
const fullText = Array.from({ length: TOTAL }, (_, i) => `line-${i + 1}-${"x".repeat(48)}`).join("\n");

/** 模拟 MountRegistry.readText：只返回 maxBytes 内的内容，但 sizeBytes 是真实大小。 */
const mounts = {
  readText: (input: { maxBytes?: number }) => {
    const maxBytes = input.maxBytes ?? 256 * 1024;
    const buf = Buffer.from(fullText, "utf8");
    return {
      uri: "mount://workspace/big.ts",
      content: buf.subarray(0, Math.min(buf.length, maxBytes)).toString("utf8"),
      truncated: buf.length > maxBytes,
      sizeBytes: buf.length,
    };
  },
  tree: () => ({ alias: "workspace", subPath: "", entries: [] }),
};

const readers = createWorkspaceFileReaders({ mounts: mounts as never });

test("W20-3：totalLines 与 maxBytes 无关，恒等于完整文件行数", () => {
  const tiny = readers.readWorkspaceFile({
    alias: "workspace",
    relativePath: "big.ts",
    maxBytes: 1024,
  }) as { totalLines: number; contentTruncated?: boolean };
  const normal = readers.readWorkspaceFile({
    alias: "workspace",
    relativePath: "big.ts",
  }) as { totalLines: number };
  const huge = readers.readWorkspaceFile({
    alias: "workspace",
    relativePath: "big.ts",
    maxBytes: 8 * 1024 * 1024,
  }) as { totalLines: number };

  assert.equal(tiny.totalLines, TOTAL);
  assert.equal(normal.totalLines, TOTAL);
  assert.equal(huge.totalLines, TOTAL);
  assert.equal(tiny.contentTruncated, true, "小 maxBytes 只截断返回内容");
});

test("W20-3：大文件尾部行号可定位，outOfRange 报真实总行数", () => {
  const tail = readers.readWorkspaceFile({
    alias: "workspace",
    relativePath: "big.ts",
    startLine: 1999,
    endLine: 2000,
  }) as { startLine: number; endLine: number; content: string };
  assert.equal(tail.startLine, 1999);
  assert.equal(tail.endLine, 2000);
  assert.match(tail.content, /line-1999-/);
  assert.match(tail.content, /line-2000-/);

  const beyond = readers.readWorkspaceFile({
    alias: "workspace",
    relativePath: "big.ts",
    startLine: 5000,
  }) as { outOfRange?: boolean; hint?: string; totalLines: number };
  assert.equal(beyond.outOfRange, true);
  assert.equal(beyond.totalLines, TOTAL);
  assert.match(beyond.hint ?? "", new RegExp(`文件共 ${TOTAL} 行`));
});
