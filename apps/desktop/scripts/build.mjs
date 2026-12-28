/**
 * Wave 7 · W7-8 `apps/desktop` 毫秒级构建脚本（冷启动双包拆分 + PTY / 精简 TypeScript / ffmpeg 随包分发）。
 *
 * Wave 17（去 daemon 化）+ 冷启动优化：
 * - `src/main.ts` → `dist/main.mjs`（极薄 ESM 主进程壳，先亮闪屏窗口再惰性导入 Daemon）；
 * - `@calcite/daemon` → `dist/daemon-bundle.mjs`（惰性加载的进程内 Daemon + pi 内核生产包）；
 * - `src/preload.ts` → `dist/preload.cjs`（CJS，Electron sandbox preload 必需）；
 * - `dist/pty-runtime/@lydell/*`（`@lydell/node-pty` + 平台原生二进制，剔除 `*.pdb`，经 `extraResources` 落盘到 `resources/node_modules/@lydell/*`）；
 * - `dist/typescript-runtime/`（精简 `typescript`，仅保留 `package.json`、`lib/typescript.js` 与 `lib/lib*.d.ts`）；
 * - `dist/photon_rs_bg.wasm` / `dist/quickjs.wasm` / `dist/image-resize-worker.js` / `dist/ffmpeg(.exe)`。
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { PI_BUNDLE_BANNER, node20GlobCompatPlugin } from "../../../scripts/esbuild-pi-compat.mjs";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(appRoot, "..", "..");
const srcDir = resolve(appRoot, "src");
const distDir = resolve(appRoot, "dist");
const dev = process.argv.includes("--dev") || process.argv.includes("--watch");

const common = {
  bundle: true,
  platform: "node",
  target: "node20",
  external: ["electron", "*.node", "@lydell/node-pty", "@lydell/node-pty-*"],
  sourcemap: dev ? "inline" : false,
  minifyWhitespace: !dev,
  minifySyntax: !dev,
  minifyIdentifiers: false,
  logLevel: "info",
  legalComments: "none",
};

/** W23 Stage 4 (P1-10)：Electron asar 打包态将 pi image-resize-worker.js URL 重写到 app.asar.unpacked。 */
const asarWorkerUrlPlugin = {
  name: "calcite-asar-worker-url",
  setup(build) {
    build.onLoad({ filter: /[\\/]pi-coding-agent[\\/]dist[\\/]utils[\\/]image-resize\.js$/ }, (args) => {
      const src = readFileSync(args.path, "utf8");
      if (!src.includes("image-resize-worker")) return null;
      const patched = src.replace(
        /new URL\(([^,\n]*image-resize-worker[^,\n]*),\s*import\.meta\.url\)/g,
        (_match, spec) =>
          `new URL(new URL(${spec}, import.meta.url).href.replace(/app\\.asar([\\\\/])/i, "app.asar.unpacked$1"))`,
      );
      if (patched === src) return null;
      return { contents: patched, loader: "js" };
    });
  },
};

/** W20-9：编译期计算构建戳（git HEAD + dirty + builtAt + mode），git 不可用时优雅回退 unknown。 */
function computeBuildStamp() {
  let gitHead = "unknown";
  let dirty = false;
  try {
    const head = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (head) gitHead = head;
  } catch {
    /* git 不可用或非仓库目录时保持 unknown */
  }
  try {
    const status = execFileSync("git", ["status", "--porcelain"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    dirty = status.length > 0;
  } catch {
    /* git 不可用时保持 false */
  }
  return {
    gitHead,
    dirty,
    builtAt: new Date().toISOString(),
    mode: dev ? "dev" : "prod",
  };
}

/** 递归复制目录（支持文件名/路径过滤，用于随包复制 @lydell/node-pty 等原生资产）。 */
function copyDirFiltered(srcRoot, destRoot, shouldInclude) {
  mkdirSync(destRoot, { recursive: true });
  for (const entry of readdirSync(srcRoot, { withFileTypes: true })) {
    const srcPath = join(srcRoot, entry.name);
    const destPath = join(destRoot, entry.name);
    if (!shouldInclude(entry.name, entry.isDirectory(), srcPath)) continue;
    if (entry.isDirectory()) {
      copyDirFiltered(srcPath, destPath, shouldInclude);
    } else if (entry.isFile()) {
      copyFileSync(srcPath, destPath);
    } else if (entry.isSymbolicLink()) {
      const real = realpathSync(srcPath);
      const st = statSync(real);
      if (st.isDirectory()) copyDirFiltered(real, destPath, shouldInclude);
      else if (st.isFile()) copyFileSync(real, destPath);
    }
  }
}

/**
 * 复制 `@lydell/node-pty` 及当前平台二进制包（Windows x64 为 `@lydell/node-pty-win32-x64`）
 * 到 `apps/desktop/dist/pty-runtime/@lydell/...`，剔除 `*.pdb` 调试符号（节省 ~10MB）。
 * 源目录刻意避开 `node_modules` 命名以免被 electron-builder 默认 node_modules 规则过滤，
 * 由 `extraResources` 映射到 `resources/node_modules/@lydell` 解包直达磁盘。
 */
function copyNodePtyPackages(outDir) {
  const ptyCandidates = [
    resolve(repoRoot, "apps", "daemon", "node_modules", "@lydell", "node-pty"),
    resolve(repoRoot, "node_modules", "@lydell", "node-pty"),
  ];
  const ptyRaw = ptyCandidates.find((p) => existsSync(p));
  if (!ptyRaw) {
    throw new Error("[calcite-desktop] 未找到 @lydell/node-pty（请确认 apps/daemon 依赖已安装）");
  }
  const ptySrcDir = realpathSync(ptyRaw);

  const platformPkgName = `node-pty-${process.platform}-${process.arch}`;
  const platformCandidates = [
    resolve(ptySrcDir, "..", platformPkgName),
    resolve(repoRoot, "apps", "daemon", "node_modules", "@lydell", platformPkgName),
    resolve(repoRoot, "node_modules", "@lydell", platformPkgName),
  ];
  const platformRaw = platformCandidates.find((p) => existsSync(p));
  if (!platformRaw) {
    throw new Error(`[calcite-desktop] 未找到 @lydell/${platformPkgName}（打包态交互终端必需）`);
  }
  const platformSrcDir = realpathSync(platformRaw);

  // 清理旧版 dist/node_modules/@lydell 残留，统一落盘到 dist/pty-runtime/@lydell/
  rmSync(resolve(outDir, "node_modules", "@lydell"), { recursive: true, force: true });
  const ptyRuntimeRoot = resolve(outDir, "pty-runtime");
  rmSync(ptyRuntimeRoot, { recursive: true, force: true });
  const destScopeDir = join(ptyRuntimeRoot, "@lydell");

  const filterEntry = (name, isDir) => {
    if (isDir && name === "node_modules") return false;
    if (!isDir && /\.pdb$/i.test(name)) return false;
    return true;
  };

  copyDirFiltered(ptySrcDir, join(destScopeDir, "node-pty"), filterEntry);
  copyDirFiltered(platformSrcDir, join(destScopeDir, platformPkgName), filterEntry);
  return { destScopeDir, platformPkgName };
}

/**
 * 复制精简版 `typescript` 到 `apps/desktop/dist/typescript-runtime/`，
 * 供打包态 Open LSP 经 `resources/typescript/lib/typescript.js` 提供完整 TS 诊断与补全；
 * 仅保留 `package.json`、`lib/typescript.js` 与 `lib/lib*.d.ts`，剔除 `tsserver*`/`tsc`/`typingsInstaller`/多语言包。
 */
function copyMinimalTypeScriptRuntime(outDir) {
  const pkgCandidates = [
    resolve(repoRoot, "node_modules", "typescript", "package.json"),
    resolve(appRoot, "node_modules", "typescript", "package.json"),
  ];
  let tsPkgPath = pkgCandidates.find((p) => existsSync(p));
  if (!tsPkgPath) {
    try {
      tsPkgPath = createRequire(resolve(repoRoot, "package.json")).resolve("typescript/package.json");
    } catch {
      /* fallback error below */
    }
  }
  if (!tsPkgPath || !existsSync(tsPkgPath)) {
    throw new Error("[calcite-desktop] 未找到 typescript 包（打包态 Open LSP 必需）");
  }
  const tsRoot = dirname(realpathSync(tsPkgPath));
  const tsLibDir = join(tsRoot, "lib");
  const tsJs = join(tsLibDir, "typescript.js");
  if (!existsSync(tsJs)) {
    throw new Error(`[calcite-desktop] typescript 缺少 lib/typescript.js（检查 ${tsRoot}）`);
  }

  const destRoot = resolve(outDir, "typescript-runtime");
  const destLibDir = join(destRoot, "lib");
  rmSync(destRoot, { recursive: true, force: true });
  mkdirSync(destLibDir, { recursive: true });

  copyFileSync(join(tsRoot, "package.json"), join(destRoot, "package.json"));
  copyFileSync(tsJs, join(destLibDir, "typescript.js"));

  let dtsCount = 0;
  for (const entry of readdirSync(tsLibDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (/^lib(?:\..+)?\.d\.ts$/.test(entry.name)) {
      copyFileSync(join(tsLibDir, entry.name), join(destLibDir, entry.name));
      dtsCount += 1;
    }
  }
  if (dtsCount === 0) {
    throw new Error(`[calcite-desktop] 未在 ${tsLibDir} 找到任何 lib.*.d.ts 声明文件`);
  }
  return { destRoot, dtsCount };
}

/**
 * 与 daemon 单文件共用：把 pi 的 WASM 资产与 `image-resize-worker.js` 放到 dist 同目录。
 * 优先对 `dist/utils/image-resize-worker.js` 做自包含 ESM 打包（内联 photon-node，加载同目录 `photon_rs_bg.wasm`），
 * 使 Electron 打包态（无 node_modules、asarUnpack 解包执行 Worker）也能稳定跑在独立 Worker 线程而不阻塞主进程。
 */
async function copyPiRuntimeAssets(outDir) {
  const piPkg = realpathSync(
    resolve(repoRoot, "packages", "node-agent", "node_modules", "@earendil-works", "pi-coding-agent", "package.json"),
  );
  const piRoot = dirname(piPkg);
  const req = createRequire(piPkg);
  for (const spec of ["@silvia-odwyer/photon-node/photon_rs_bg.wasm", "quickjs-wasi/quickjs.wasm"]) {
    try {
      copyFileSync(req.resolve(spec), resolve(outDir, spec.split("/").pop()));
    } catch {
      /* 可选资产缺失不阻断构建；启用到对应能力时再补齐。 */
    }
  }

  const workerEntry = resolve(piRoot, "dist", "utils", "image-resize-worker.js");
  const bundledWorkerFallback = resolve(piRoot, "dist", "bundle", "chunks", "image-resize-worker.js");
  const workerOut = resolve(outDir, "image-resize-worker.js");
  if (existsSync(workerEntry)) {
    await build({
      ...common,
      entryPoints: [workerEntry],
      outfile: workerOut,
      format: "esm",
      plugins: [node20GlobCompatPlugin],
      banner: { js: PI_BUNDLE_BANNER },
    });
  } else if (existsSync(bundledWorkerFallback)) {
    copyFileSync(bundledWorkerFallback, workerOut);
  } else {
    throw new Error(`[calcite-desktop] 未找到 pi image-resize-worker.js（检查 ${piRoot}）`);
  }
}

/**
 * Wave A (AR-2)：把 @calcite/node-agent 依赖的 `ffmpeg-static` 二进制复制到 `apps/desktop/dist/`，
 * 配合 `electron-builder.yml` `asarUnpack` 与 `ffmpeg-helper.ts` 打包态路径探测，
 * 确保离线/无系统 PATH 的 Windows 安装包可直接运行视频解析与合成节点。
 */
function resolveFfmpegStaticBinary() {
  const candidateAnchors = [
    resolve(repoRoot, "packages", "node-agent", "package.json"),
    resolve(repoRoot, "package.json"),
  ];
  for (const anchor of candidateAnchors) {
    if (!existsSync(anchor)) continue;
    try {
      const req = createRequire(anchor);
      const bin = req("ffmpeg-static");
      if (typeof bin === "string" && bin.trim().length > 0 && existsSync(bin)) {
        return realpathSync(bin);
      }
    } catch {
      /* try next anchor */
    }
  }
  const envBin = process.env.FFMPEG_PATH?.trim();
  if (envBin && existsSync(envBin)) return realpathSync(envBin);
  throw new Error(
    "[calcite-desktop] 未找到 ffmpeg-static 二进制（请确认已安装 @calcite/node-agent 依赖或设置 FFMPEG_PATH）",
  );
}

function copyFfmpegBinary(outDir) {
  const srcPath = resolveFfmpegStaticBinary();
  const exeName = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  const destPath = resolve(outDir, exeName);
  let needsCopy = true;
  if (existsSync(destPath)) {
    try {
      const srcStat = statSync(srcPath);
      const destStat = statSync(destPath);
      if (srcStat.size === destStat.size && Math.floor(srcStat.mtimeMs) === Math.floor(destStat.mtimeMs)) {
        needsCopy = false;
      }
    } catch {
      needsCopy = true;
    }
  }
  if (needsCopy) {
    copyFileSync(srcPath, destPath);
  }
  if (process.platform !== "win32") {
    try {
      chmodSync(destPath, 0o755);
    } catch {
      /* ignore */
    }
  }
  return destPath;
}

async function main() {
  mkdirSync(distDir, { recursive: true });
  const buildStamp = computeBuildStamp();
  const buildStampJson = JSON.stringify(buildStamp);
  const daemonEntryPath = resolve(repoRoot, "apps", "daemon", "src", "index.ts");

  await Promise.all([
    build({
      ...common,
      entryPoints: [resolve(srcDir, "main.ts")],
      outfile: resolve(distDir, "main.mjs"),
      format: "esm",
      plugins: [node20GlobCompatPlugin],
      banner: { js: PI_BUNDLE_BANNER },
      define: {
        "process.env.CALCITE_DESKTOP_BUILD": JSON.stringify(dev ? "dev" : "prod"),
        "process.env.CALCITE_BUILD_STAMP": JSON.stringify(buildStampJson),
      },
    }),
    build({
      ...common,
      stdin: {
        contents: `export { createCalciteDaemon, loadOrCreatePersistentToken } from ${JSON.stringify(daemonEntryPath)};\n`,
        resolveDir: srcDir,
        loader: "ts",
      },
      outfile: resolve(distDir, "daemon-bundle.mjs"),
      format: "esm",
      plugins: [node20GlobCompatPlugin, asarWorkerUrlPlugin],
      banner: { js: PI_BUNDLE_BANNER },
    }),
    build({
      ...common,
      entryPoints: [resolve(srcDir, "preload.ts")],
      outfile: resolve(distDir, "preload.cjs"),
      format: "cjs",
      banner: {
        js: "// 方解石 preload · generated at build time (CJS required by sandbox)",
      },
    }),
    copyPiRuntimeAssets(distDir),
  ]);

  const ptyOut = copyNodePtyPackages(distDir);
  const tsOut = copyMinimalTypeScriptRuntime(distDir);
  const ffmpegOut = copyFfmpegBinary(distDir);
  writeFileSync(resolve(distDir, "build-stamp.json"), `${JSON.stringify(buildStamp, null, 2)}\n`, "utf8");
  console.log(
    `[calcite-desktop] build ok → ${distDir} (head=${buildStamp.gitHead}${buildStamp.dirty ? "-dirty" : ""}, mode=${buildStamp.mode}, pty=${ptyOut.platformPkgName}, tsLibDts=${tsOut.dtsCount}, ffmpeg=${ffmpegOut})`,
  );
}

main().catch((err) => {
  console.error("[calcite-desktop] build failed:", err);
  process.exitCode = 1;
});
