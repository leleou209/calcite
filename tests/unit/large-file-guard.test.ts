/**
 * Sprint v0.8.1 · Track L1 — Daemon Bounded `MountRegistry.readText` OOM Protection Tests.
 *
 * Verifies:
 * 1. Reading a real 10 MB file with `maxBytes = 512 KiB` uses bounded `readSync` (never loads full file),
 *    returns `truncated: true` and exact `sizeBytes`, and finishes quickly.
 * 2. Requesting `maxBytes > 4 MiB` is hard-clamped to `4 MiB` on the daemon side.
 * 3. Truncation landing mid-UTF-8 (3-byte CJK or 4-byte supplementary characters) trims the trailing
 *    incomplete sequence cleanly with ZERO `\uFFFD` replacement characters.
 * 4. Binary files containing NUL bytes are still rejected cleanly.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { MountRegistry } from "../../apps/daemon/src/mount-registry.ts";

describe("Track L1: MountRegistry.readText bounded readSync & UTF-8 boundary safety", () => {
  it("reads a real 10 MB file bounded to 512 KiB and hard-clamps > 4 MiB requests with exact sizeBytes", () => {
    const ws = mkdtempSync(join(tmpdir(), "calcite-l1-oom-"));
    try {
      const reg = new MountRegistry(ws);
      const tenMb = 10 * 1024 * 1024;
      const chunk = Buffer.from("export const row = 'calcite-oom-guard-0123456789abcdef';\n", "utf8");
      const full = Buffer.allocUnsafe(tenMb);
      for (let off = 0; off < tenMb; off += chunk.length) {
        chunk.copy(full, off, 0, Math.min(chunk.length, tenMb - off));
      }
      writeFileSync(join(ws, "huge-bundle.js"), full);

      const t0 = performance.now();
      const res512 = reg.readText({ alias: "workspace", relativePath: "huge-bundle.js", maxBytes: 512 * 1024 });
      const elapsedMs = performance.now() - t0;

      assert.equal(res512.truncated, true);
      assert.equal(res512.sizeBytes, tenMb);
      assert.ok(Buffer.byteLength(res512.content, "utf8") <= 512 * 1024);
      assert.ok(Buffer.byteLength(res512.content, "utf8") >= 512 * 1024 - 4);
      assert.ok(!res512.content.includes("\uFFFD"), "Truncated output must not contain replacement char");
      assert.ok(elapsedMs < 2_000, `Bounded 512 KiB read should be fast, got ${elapsedMs.toFixed(1)}ms`);

      // Hard 4 MiB daemon ceiling even if caller passes 99 MiB
      const resHuge = reg.readText({ alias: "workspace", relativePath: "huge-bundle.js", maxBytes: 99 * 1024 * 1024 });
      assert.equal(resHuge.truncated, true);
      assert.equal(resHuge.sizeBytes, tenMb);
      assert.ok(Buffer.byteLength(resHuge.content, "utf8") <= 4 * 1024 * 1024);
      assert.ok(Buffer.byteLength(resHuge.content, "utf8") >= 4 * 1024 * 1024 - 4);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("trims trailing incomplete 3-byte CJK and 4-byte UTF-8 sequences cleanly on truncation", () => {
    const ws = mkdtempSync(join(tmpdir(), "calcite-l1-utf8-"));
    try {
      const reg = new MountRegistry(ws);

      // 3-byte Chinese characters: each '方' is E6 96 B9 (3 bytes)
      const cjkText = "方解石架构".repeat(120); // 600 chars = 1,800 bytes
      writeFileSync(join(ws, "cjk.txt"), cjkText, "utf8");
      for (const limit of [100, 101, 102, 103]) {
        const res = reg.readText({ alias: "workspace", relativePath: "cjk.txt", maxBytes: limit });
        assert.equal(res.truncated, true);
        assert.equal(res.sizeBytes, Buffer.byteLength(cjkText, "utf8"));
        assert.ok(!res.content.includes("\uFFFD"), `limit=${limit} produced broken UTF-8 replacement char`);
        assert.equal(Buffer.byteLength(res.content, "utf8"), Math.floor(limit / 3) * 3);
      }

      // 4-byte supplementary CJK characters: each '𠀀' is F0 A0 80 80 (4 bytes)
      const extText = "𠀀".repeat(80); // 320 bytes
      writeFileSync(join(ws, "ext4.txt"), extText, "utf8");
      for (const limit of [41, 42, 43, 44]) {
        const res = reg.readText({ alias: "workspace", relativePath: "ext4.txt", maxBytes: limit });
        assert.equal(res.truncated, true);
        assert.ok(!res.content.includes("\uFFFD"), `4-byte limit=${limit} produced broken UTF-8 replacement char`);
        assert.equal(Buffer.byteLength(res.content, "utf8"), Math.floor(limit / 4) * 4);
      }

      // Binary NUL guard still rejects cleanly
      writeFileSync(join(ws, "bin.dat"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01, 0x02]));
      assert.throws(
        () => reg.readText({ alias: "workspace", relativePath: "bin.dat", maxBytes: 1024 }),
        /二进制文件拒绝作为文本读取/,
      );
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
