import { copyFileSync, createReadStream, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

/**
 * 自托管 `@excalidraw/excalidraw` 离线字体到 `/excalidraw-assets/fonts/...`，
 * 彻底消除外链 `https://esm.sh/...` 触发的 460+ CSP 拦截报错与离线字体回退。
 */
function resolveExcalidrawFontsDir(): string | null {
  const pkgRoot = import.meta.dirname ?? process.cwd();
  const candidates = [
    join(pkgRoot, "node_modules", "@excalidraw", "excalidraw", "dist", "prod", "fonts"),
    join(pkgRoot, "..", "..", "node_modules", "@excalidraw", "excalidraw", "dist", "prod", "fonts"),
  ];
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  try {
    const req = createRequire(import.meta.url);
    const entry = req.resolve("@excalidraw/excalidraw");
    const fontsDir = join(dirname(entry), "fonts");
    if (existsSync(fontsDir)) return fontsDir;
  } catch {
    /* ignore */
  }
  return null;
}

function copyDirIncremental(srcDir: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = join(srcDir, entry.name);
    const destPath = join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirIncremental(srcPath, destPath);
    } else if (entry.isFile()) {
      let needsCopy = true;
      if (existsSync(destPath)) {
        try {
          const s = statSync(srcPath);
          const d = statSync(destPath);
          if (s.size === d.size && Math.floor(s.mtimeMs) === Math.floor(d.mtimeMs)) {
            needsCopy = false;
          }
        } catch {
          needsCopy = true;
        }
      }
      if (needsCopy) copyFileSync(srcPath, destPath);
    }
  }
}

function excalidrawOfflineAssetsPlugin(): Plugin {
  const fontsDir = resolveExcalidrawFontsDir();
  let outDirAbs = resolve(import.meta.dirname ?? process.cwd(), "dist");
  return {
    name: "calcite-excalidraw-offline-assets",
    configResolved(cfg) {
      outDirAbs = resolve(cfg.root, cfg.build.outDir);
    },
    transform(code, id) {
      if (!id.includes("@excalidraw") || !code.includes("ASSETS_FALLBACK_URL")) return null;
      const patched = code.replace(
        /return\s+r\.push\(new URL\(n,(\w+)\.ASSETS_FALLBACK_URL\)\),r/g,
        "return r.length?r:(r.push(new URL(n,$1.ASSETS_FALLBACK_URL)),r)",
      );
      return patched !== code ? { code: patched, map: null } : null;
    },
    configureServer(server) {
      if (!fontsDir) return;
      server.middlewares.use("/excalidraw-assets/fonts", (req, res, next) => {
        const rawUrl = (req.url ?? "/").split("?")[0] ?? "/";
        const safeRel = normalize(decodeURIComponent(rawUrl)).replace(/^(\.\.[/\\])+/, "").replace(/^[/\\]+/, "");
        const target = resolve(fontsDir, safeRel);
        if (!target.startsWith(fontsDir) || !existsSync(target) || !statSync(target).isFile()) {
          next();
          return;
        }
        const ext = extname(target).toLowerCase();
        const mime = ext === ".woff2" ? "font/woff2" : ext === ".woff" ? "font/woff" : ext === ".css" ? "text/css; charset=utf-8" : "application/octet-stream";
        res.setHeader("Content-Type", mime);
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        createReadStream(target).pipe(res);
      });
    },
    closeBundle() {
      if (!fontsDir) return;
      copyDirIncremental(fontsDir, join(outDirAbs, "excalidraw-assets", "fonts"));
    },
  };
}

/**
 * 开发态把浏览器对 Daemon 的请求代理到 127.0.0.1:19420，绕开后端尚未补齐的
 * CORS 预检；生产构建若由 Daemon 同源托管则直接同源请求。
 */
const daemon = "http://127.0.0.1:19420";

export default defineConfig({
  root: "web",
  plugins: [react(), excalidrawOfflineAssetsPlugin()],
  server: {
    port: 5173,
    strictPort: false,
    proxy: {
      "/auth/bootstrap": { target: daemon, changeOrigin: false },
      "/rpc": { target: daemon, changeOrigin: false },
      "/api": { target: daemon, changeOrigin: false },
      "/sse-ticket": { target: daemon, changeOrigin: false },
      "/events/stream": { target: daemon, changeOrigin: false, ws: false },
      "/health": { target: daemon, changeOrigin: false },
    },
  },
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          if (/[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/.test(id)) {
            return "vendor-react";
          }
          if (id.includes("@xyflow")) {
            return "vendor-xyflow";
          }
          if (id.includes("@codemirror") || id.includes("@lezer")) {
            return "vendor-codemirror";
          }
          if (id.includes("dockview")) {
            return "vendor-dockview";
          }
          if (id.includes("@radix-ui")) {
            return "vendor-radix";
          }
          if (
            id.includes("react-markdown") ||
            id.includes("remark-") ||
            id.includes("rehype-") ||
            id.includes("mdast-") ||
            id.includes("micromark") ||
            id.includes("unist-") ||
            id.includes("hast-") ||
            id.includes("vfile")
          ) {
            return "vendor-markdown";
          }
          return undefined;
        },
      },
    },
  },
});
