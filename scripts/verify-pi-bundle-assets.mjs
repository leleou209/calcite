/**
 * Pi 内核打包资产回归：证明 ESM 单文件 + banner + WASM 同目录后，
 * pi 的图片缩放链路在 bundle 中仍然可用（而不是退回 NULL / 静默丢图）。
 *
 * 背景：Wave 15/16 期间桌面加载预编译 daemon.mjs 时，photon 的 CJS 模块被内联后
 * 仍引用 `__dirname`，且 `photon_rs_bg.wasm` 未随包落盘，导致桌面版所有图片被
 * `processImage` 标记为 `[Image omitted...]`；网页源码模式却正常。
 *
 * 用法：node scripts/verify-pi-bundle-assets.mjs
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { build } from "esbuild";
import { PI_BUNDLE_BANNER, node20GlobCompatPlugin } from "./esbuild-pi-compat.mjs";

const root = resolve(import.meta.dirname, "..");
const piPkg = realpathSync(
  join(root, "packages", "node-agent", "node_modules", "@earendil-works", "pi-coding-agent", "package.json"),
);
const req = createRequire(piPkg);
// 暂存目录固定落在仓内已 gitignore 的 `.calcite-work/`，而不是系统 `%TEMP%`：
// esbuild 的常驻服务进程在部分 Windows / 受管宿主上被拒绝写系统临时目录
// （`Failed to write to output file ...: Access is denied`），会让本门禁假红；
// 仓内暂存既继承了测试进程自身的可写范围，也保证同一份代码在任何宿主上结论一致。
const scratchRoot = join(root, ".calcite-work");
mkdirSync(scratchRoot, { recursive: true });
const dir = mkdtempSync(join(scratchRoot, "pi-assets-"));

try {
  await build({
    entryPoints: [join(dirname(piPkg), "dist", "utils", "image-resize.js")],
    outfile: join(dir, "resize.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    plugins: [node20GlobCompatPlugin],
    banner: { js: PI_BUNDLE_BANNER },
    external: ["*.node"],
    logLevel: "silent",
  });
  const workerSrc = join(dirname(piPkg), "dist", "utils", "image-resize-worker.js");
  if (!existsSync(workerSrc)) {
    console.error(`FAIL: missing pi image-resize-worker.js at ${workerSrc}`);
    process.exit(1);
  }
  await build({
    entryPoints: [workerSrc],
    outfile: join(dir, "image-resize-worker.js"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    plugins: [node20GlobCompatPlugin],
    banner: { js: PI_BUNDLE_BANNER },
    external: ["*.node"],
    logLevel: "silent",
  });
  copyFileSync(req.resolve("@silvia-odwyer/photon-node/photon_rs_bg.wasm"), join(dir, "photon_rs_bg.wasm"));

  const mod = await import(pathToFileURL(join(dir, "resize.mjs")).href);
  // 1x1 透明 PNG
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const out = await mod.resizeImage(png, "image/png");
  if (!out) {
    console.error("FAIL: bundled pi resizeImage returned NULL (photon WASM / __dirname closure broken)");
    process.exit(1);
  }
  // 额外直接验证 image-resize-worker.js 独立 Worker 线程可用（非同步主线程降级）
  const workerOut = await new Promise((resolvePromise, rejectPromise) => {
    const w = new Worker(join(dir, "image-resize-worker.js"));
    w.once("message", (msg) => {
      void w.terminate().finally(() => resolvePromise(msg));
    });
    w.once("error", (err) => {
      void w.terminate().finally(() => rejectPromise(err));
    });
    w.postMessage({ inputBytes: new Uint8Array(png), mimeType: "image/png", options: {} });
  });
  if (!workerOut || typeof workerOut !== "object" || workerOut.error || !workerOut.result) {
    console.error("FAIL: bundled image-resize-worker.js returned invalid payload:", workerOut);
    process.exit(1);
  }
  console.log(`OK: bundled pi resizeImage + image-resize-worker.js -> ${out.mimeType} ${out.width}x${out.height}`);

  // Wave A (AR-2)：同步校验 apps/desktop/dist 随包分发的 ffmpeg 二进制存在且可正常执行
  const desktopFfmpeg = join(
    root,
    "apps",
    "desktop",
    "dist",
    process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg",
  );
  if (!existsSync(desktopFfmpeg)) {
    console.error(
      `FAIL: missing bundled desktop ffmpeg binary at ${desktopFfmpeg} (run: node apps/desktop/scripts/build.mjs)`,
    );
    process.exit(1);
  }
  const ffProbe = spawnSync(desktopFfmpeg, ["-version"], {
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
  if (ffProbe.error || ffProbe.status !== 0 || !/ffmpeg version/i.test(ffProbe.stdout ?? "")) {
    console.error(
      `FAIL: bundled desktop ffmpeg -version failed (status=${ffProbe.status}): ${ffProbe.error?.message ?? ffProbe.stderr ?? ffProbe.stdout}`,
    );
    process.exit(1);
  }
  const firstLine = (ffProbe.stdout ?? "").split(/\r?\n/)[0]?.trim() ?? "ffmpeg";
  console.log(`OK: bundled desktop ffmpeg (${desktopFfmpeg}) -> ${firstLine}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
