/**
 * Pi 内核 esbuild 打包兼容层（Daemon 单文件与 Electron 进程内托管共用）。
 *
 * 两种宿主的产物都是 `format: "esm"`：
 * - Node ESM 没有 `__dirname` / `__filename`，而 pi 的 photon CJS 模块仍按 CJS 语义
 *   `join(__dirname, "photon_rs_bg.wasm")` 读取 WASM；banner 必须在模块作用域补齐这两个标识。
 * - `require` 由 `createRequire(import.meta.url)` 提供，兼容被 external 的 CJS 依赖。
 * - Node 20 兼容补丁：pi 的 package-manager.js 具名导入 `fs.globSync`（Node 22+），
 *   在较旧运行时回落到轻量递归目录匹配。
 */
import { readFileSync } from "node:fs";

/** ESM 产物顶部注入：require / __filename / __dirname（供 pi 的 CJS 模块读取同目录资产）。 */
export const PI_BUNDLE_BANNER = [
  'import { createRequire as __calciteCreateRequire } from "module";',
  'import { fileURLToPath as __calciteFileURLToPath } from "node:url";',
  'import { dirname as __calciteDirname } from "node:path";',
  "const require = __calciteCreateRequire(import.meta.url);",
  "const __filename = __calciteFileURLToPath(import.meta.url);",
  "const __dirname = __calciteDirname(__filename);",
].join("\n");

const GLOB_SHIM = `
import * as __calciteFsCompat from "node:fs";
import { join as __calciteJoinCompat } from "node:path";
function globSync(pattern, opts) {
  if (typeof __calciteFsCompat.globSync === "function") {
    return __calciteFsCompat.globSync(pattern, opts);
  }
  const cwd = (opts && opts.cwd) || process.cwd();
  const re = new RegExp("^" + String(pattern).replace(/[.+^$()|[\\]\\\\]/g, "\\\\$&").replace(/\\*\\*\\//g, "(?:.*/)?").replace(/\\*\\*/g, ".*").replace(/\\*/g, "[^/]*").replace(/\\?/g, "[^/]") + "$");
  const out = [];
  const walk = (dir, rel) => {
    let entries;
    try { entries = __calciteFsCompat.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of entries) {
      const nextRel = rel ? rel + "/" + d.name : d.name;
      if (re.test(nextRel)) out.push(nextRel);
      if (d.isDirectory()) walk(__calciteJoinCompat(dir, d.name), nextRel);
    }
  };
  walk(cwd, "");
  return out;
}
`;

/** Node 20 兼容：把 pi package-manager.js 的 `fs.globSync` 具名导入替换为运行时探测。 */
export const node20GlobCompatPlugin = {
  name: "calcite-pi-glob-compat",
  setup(build) {
    build.onLoad({ filter: /package-manager\.js$/ }, (args) => {
      const src = readFileSync(args.path, "utf8");
      if (!src.includes("globSync")) return null;
      const patched = src.replace(/\bglobSync\s*,?\s*/g, (match, offset, full) => {
        // 仅替换 import { ... } from "node:fs" 中的具名导入项
        const before = full.slice(Math.max(0, offset - 200), offset);
        const after = full.slice(offset, offset + 200);
        if (/import\s*\{[^}]*$/.test(before) && /from\s*["']node:fs["']/.test(after)) {
          return "";
        }
        return match;
      });
      return { contents: GLOB_SHIM + patched, loader: "js" };
    });
  },
};
