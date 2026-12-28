/**
 * W20-4 集成回归：真实 MountRegistry + 大文件行号可信。
 *
 * 单测 wave20-read-trust 模拟了 readText 的截断行为；本测试走真实挂载注册表，
 * 锁死「小 maxBytes 不改变 totalLines、尾部行仍可定位」。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MountRegistry, createWorkspaceFileReaders } from "@calcite/daemon";

const TOTAL = 2000;

test("W20-4：真实 MountRegistry 下 totalLines 与 maxBytes 解耦，尾部行可取", () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-read-mount-"));
  try {
    mkdirSync(join(ws, ".calcite"), { recursive: true });
    const text = Array.from({ length: TOTAL }, (_, i) => `line-${i + 1}-${"y".repeat(48)}`).join("\n");
    writeFileSync(join(ws, "big.ts"), text, "utf8");

    const mounts = new MountRegistry(ws);
    const readers = createWorkspaceFileReaders({ mounts });

    const tiny = readers.readWorkspaceFile({
      alias: "workspace",
      relativePath: "big.ts",
      maxBytes: 1024,
    }) as { totalLines: number; contentTruncated?: boolean };
    assert.equal(tiny.totalLines, TOTAL, "maxBytes 只截断内容，不得改变总行数");
    assert.equal(tiny.contentTruncated, true);

    const tail = readers.readWorkspaceFile({
      alias: "workspace",
      relativePath: "big.ts",
      startLine: TOTAL - 1,
      endLine: TOTAL,
    }) as { startLine: number; endLine: number; content: string };
    assert.equal(tail.startLine, TOTAL - 1);
    assert.equal(tail.endLine, TOTAL);
    assert.match(tail.content, new RegExp(`line-${TOTAL - 1}-`));
    assert.match(tail.content, new RegExp(`line-${TOTAL}-`));

    const beyond = readers.readWorkspaceFile({
      alias: "workspace",
      relativePath: "big.ts",
      startLine: TOTAL + 123,
    }) as { outOfRange?: boolean; totalLines: number; hint?: string };
    assert.equal(beyond.outOfRange, true);
    assert.equal(beyond.totalLines, TOTAL);
    assert.match(beyond.hint ?? "", new RegExp(`文件共 ${TOTAL} 行`));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
