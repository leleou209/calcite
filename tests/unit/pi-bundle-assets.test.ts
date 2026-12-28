/**
 * Wave 17 去 daemon 化回归：pi 内核打进 ESM 单文件后，图片缩放链路必须仍然可用。
 *
 * 该测试运行 `scripts/verify-pi-bundle-assets.mjs`，用与 `apps/desktop/scripts/build.mjs`
 * 相同的 banner / glob 兼容插件 / WASM 同目录布局，实际调用 pi 的 `resizeImage`。
 * 若 banner 丢失 `__dirname` 或 WASM 未落盘，会直接返回 NULL 并使本测试失败。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("pi bundle：photon WASM + __dirname banner 保证图片缩放不静默丢图", () => {
  const script = fileURLToPath(new URL("../../scripts/verify-pi-bundle-assets.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 120_000 });
  assert.equal(
    result.status,
    0,
    `pi bundle 资产验证失败：\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  assert.match(result.stdout, /OK: bundled pi resizeImage/);
});
