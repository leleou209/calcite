/** Wave 10 · 后端文件写入安全测试：@workspace 可写新建、RW 挂载可写、RO 挂载 403、禁止写 .calcite/.git 与路径穿越。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MountRegistry } from "../../apps/daemon/src/mount-registry.ts";

test("W10-2 MountRegistry.writeFile：支持 @workspace 新建/覆盖文本与 PNG、RO 挂载 403、拦截 .calcite/.git/穿越", () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-w10-ws-"));
  const roDir = mkdtempSync(join(tmpdir(), "calcite-w10-ro-"));
  const rwDir = mkdtempSync(join(tmpdir(), "calcite-w10-rw-"));
  try {
    const reg = new MountRegistry(ws);
    reg.add({ alias: "ro-media", path: roDir, kind: "media", access: "readonly" });
    reg.add({ alias: "rw-docs", path: rwDir, kind: "docs", access: "readwrite" });

    // 1. @workspace 自动建子目录并写入文本
    const savedMd = reg.writeFile("workspace", "docs/notes.md", Buffer.from("# Hello Wave 10\n", "utf8"));
    assert.equal(savedMd.uri, "mount://workspace/docs/notes.md");
    assert.equal(readFileSync(join(ws, "docs", "notes.md"), "utf8"), "# Hello Wave 10\n");

    // 2. @workspace 写入二进制 PNG
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const savedPng = reg.writeFile("workspace", "edited/crop.png", pngBytes);
    assert.equal(savedPng.mimeType, "image/png");
    assert.deepEqual(readFileSync(join(ws, "edited", "crop.png")), pngBytes);

    // 3. RW 外部挂载允许写入
    const savedRw = reg.writeFile("rw-docs", "readme.txt", Buffer.from("ok", "utf8"));
    assert.equal(savedRw.uri, "mount://rw-docs/readme.txt");
    assert.equal(readFileSync(join(rwDir, "readme.txt"), "utf8"), "ok");

    // 4. RO 外部挂载严格拒绝（403 FORBIDDEN）
    assert.throws(
      () => reg.writeFile("ro-media", "hack.txt", Buffer.from("nope")),
      (err: unknown) => (err as { httpStatus?: number; code?: string }).httpStatus === 403 && (err as { code?: string }).code === "FORBIDDEN",
    );

    // 5. 严格禁止写入 .calcite / .git 内部状态目录及路径穿越
    assert.throws(() => reg.writeFile("workspace", ".calcite/daemon.lock", Buffer.from("x")), /系统保留目录/);
    assert.throws(() => reg.writeFile("workspace", ".git/HEAD", Buffer.from("x")), /系统保留目录/);
    assert.throws(() => reg.writeFile("workspace", "../escape.txt", Buffer.from("x")));
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(roDir, { recursive: true, force: true });
    rmSync(rwDir, { recursive: true, force: true });
  }
});
