/**
 * 独立 Daemon 单文件打包（Web / 部署 / 诊断用）。
 *
 * 使用根仓 esbuild 把 apps/daemon/src/cli.ts 及全部内部 @calcite/* 包打成单文件
 * apps/daemon/dist/daemon.mjs（platform=node / format=esm / target=node20）。
 *
 * - 顶部注入 `PI_BUNDLE_BANNER`（require / __filename / __dirname），兼容 pi 的 CJS 模块；
 * - 原生 `*.node` 标记 external，不进包；
 * - Node 内置模块由 platform=node 自动 external；
 * - `@earendil-works/*` 内联进单文件，并把 photon/quickjs WASM 复制到同目录；
 * - Wave 17 起桌面已改为 Electron 主进程内托管，不再加载本文件。
 *
 * 用法：pnpm --filter @calcite/daemon build
 */
import { copyFileSync, mkdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { PI_BUNDLE_BANNER, node20GlobCompatPlugin } from "../../../scripts/esbuild-pi-compat.mjs";

const here = dirname(fileURLToPath(import.meta.url));
// here = <repo>/apps/daemon/scripts → 上溯三层到仓库根。
const root = resolve(here, "..", "..", "..");
const entry = resolve(root, "apps", "daemon", "src", "cli.ts");
const outdir = resolve(root, "apps", "daemon", "dist");
const outfile = resolve(outdir, "daemon.mjs");

mkdirSync(outdir, { recursive: true });

/** pi 的运行时 WASM 资产（photon / quickjs）不在 esbuild 内联范围内，必须与单文件同目录落盘。 */
function copyPiRuntimeAssets(outDir) {
  const piPkg = realpathSync(resolve(root, "packages", "node-agent", "node_modules", "@earendil-works", "pi-coding-agent", "package.json"));
  const req = createRequire(piPkg);
  const assets = ["@silvia-odwyer/photon-node/photon_rs_bg.wasm", "quickjs-wasi/quickjs.wasm"];
  for (const spec of assets) {
    try {
      const from = req.resolve(spec);
      copyFileSync(from, resolve(outDir, spec.split("/").pop()));
    } catch {
      /* 可选资产缺失不阻断单文件打包；启用到对应能力时再补齐。 */
    }
  }
}

await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  sourcemap: false,
  minify: false,
  legalComments: "none",
  logLevel: "info",
  plugins: [node20GlobCompatPlugin],
  banner: { js: PI_BUNDLE_BANNER },
  external: ["*.node"],
});

copyPiRuntimeAssets(outdir);

process.stdout.write(`[daemon-bundle] wrote ${outfile}\n`);
