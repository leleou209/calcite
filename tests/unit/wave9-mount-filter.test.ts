/** Wave 9 · 后端挂载过滤测试：隐藏 desktop.ini/Thumbs.db/.DS_Store、允许 @workspace 浏览、mediaOnly 深度分层。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MountRegistry } from "../../apps/daemon/src/mount-registry.ts";

test("W9-3 MountRegistry.tree：默认跳过 desktop.ini/Thumbs.db/.DS_Store，允许 @workspace 浏览，mediaOnly 跨层不混目录", () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-w9-ws-"));
  const ext = mkdtempSync(join(tmpdir(), "calcite-w9-ext-"));
  try {
    mkdirSync(join(ws, "docs"), { recursive: true });
    writeFileSync(join(ws, "docs", "note.md"), "# hi");
    mkdirSync(join(ext, "sub"), { recursive: true });
    writeFileSync(join(ext, "desktop.ini"), "[.ShellClassInfo]");
    writeFileSync(join(ext, "Thumbs.db"), "junk");
    writeFileSync(join(ext, ".DS_Store"), "junk");
    writeFileSync(join(ext, "~$temp.docx"), "junk");
    writeFileSync(join(ext, "hero.png"), Buffer.from([1, 2, 3]));
    writeFileSync(join(ext, "sub", "clip.mp4"), Buffer.from([4, 5, 6]));

    const reg = new MountRegistry(ws);
    reg.add({ alias: "shots", path: ext, kind: "media" });

    // 1. OS 垃圾文件默认被隐藏
    const t1 = reg.tree({ alias: "shots", depth: 1 });
    const names1 = t1.entries.map((e) => e.name);
    assert.ok(names1.includes("sub"));
    assert.ok(names1.includes("hero.png"));
    for (const junk of ["desktop.ini", "Thumbs.db", ".DS_Store", "~$temp.docx"]) {
      assert.ok(!names1.includes(junk), `应默认隐藏系统垃圾文件：${junk}`);
    }

    // 2. mediaOnly depth=1 保留子目录卡片供 ComfyUI 网格下钻；depth=3 不混入目录项
    const m1 = reg.tree({ alias: "shots", depth: 1, mediaOnly: true });
    assert.ok(m1.entries.some((e) => e.kind === "dir" && e.name === "sub"));
    assert.ok(m1.entries.some((e) => e.kind === "file" && e.name === "hero.png"));

    const m3 = reg.tree({ alias: "shots", depth: 3, mediaOnly: true });
    assert.equal(m3.entries.some((e) => e.kind === "dir"), false, "跨层递归 mediaOnly 不得混入目录条目");
    assert.ok(m3.entries.some((e) => e.name === "hero.png"));
    assert.ok(m3.entries.some((e) => e.name === "clip.mp4"));

    // 3. @workspace 允许只读浏览
    const wsTree = reg.tree({ alias: "workspace", depth: 1 });
    assert.ok(wsTree.entries.some((e) => e.kind === "dir" && e.name === "docs"));
    const wsDoc = reg.readText({ alias: "workspace", relativePath: "docs/note.md" });
    assert.equal(wsDoc.content, "# hi");
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(ext, { recursive: true, force: true });
  }
});
