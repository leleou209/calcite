/**
 * Wave 2B · HTTP 静态托管、Range 流式文件服务与挂载/图资产读写端点（拆自 `server.ts`）。
 */
import { randomBytes } from "node:crypto";
import { createReadStream, readFileSync, realpathSync, statSync } from "node:fs";
import { stat as statAsync } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, extname, isAbsolute, join, relative } from "node:path";
import { assertSafeId, assertSafeRelativePath, resolveWithin } from "@calcite/contract";
import { MountError, type MountRegistry, mimeTypeOf } from "./mount-registry.ts";

export const STATIC_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

export const MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MiB
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MiB（工作台编辑器保存图片/代码）

export type BodyResult = { ok: true; text: string } | { ok: false; reason: "too_large" | "error" };

export function readTextBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<BodyResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (r: BodyResult): void => {
      if (done) return;
      done = true;
      resolve(r);
    };
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) { finish({ ok: false, reason: "too_large" }); return; }
      chunks.push(chunk);
    });
    req.on("end", () => finish({ ok: true, text: Buffer.concat(chunks).toString("utf8") }));
    req.on("error", () => finish({ ok: false, reason: "error" }));
  });
}

export function isAllowedLocalOrigin(origin: string, allowFileOrigin: boolean): boolean {
  if (allowFileOrigin && (origin === "null" || origin.startsWith("file://"))) return true;
  return /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin);
}

export function resolveDaemonBuildStamp(explicit?: Record<string, unknown>): Record<string, unknown> {
  if (explicit !== undefined) return explicit;
  const raw = process.env.CALCITE_BUILD_STAMP;
  if (typeof raw === "string" && raw.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { return { mode: "raw", raw }; }
  }
  return { mode: "source" };
}

/** 逐段 decodeURIComponent；非法编码返回 undefined（由调用方回 400/404）。 */
export function decodePathSegments(pathname: string): string[] | undefined {
  try {
    return pathname.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
  } catch {
    return undefined;
  }
}

export function readRawBuffer(
  req: IncomingMessage,
  maxBytes = MAX_UPLOAD_BYTES,
): Promise<{ ok: true; data: Buffer } | { ok: false; reason: "too_large" | "error" }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (r: { ok: true; data: Buffer } | { ok: false; reason: "too_large" | "error" }): void => {
      if (done) return;
      done = true;
      resolve(r);
    };
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        finish({ ok: false, reason: "too_large" });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => finish({ ok: true, data: Buffer.concat(chunks) }));
    req.on("error", () => finish({ ok: false, reason: "error" }));
  });
}

export type JsonSender = (res: ServerResponse, status: number, body: unknown) => void;

export function pipeFileStreamSafe(
  stream: ReturnType<typeof createReadStream>,
  res: ServerResponse,
  sendJson: JsonSender,
): void {
  stream.on("error", () => {
    if (!res.headersSent) {
      sendJson(res, 500, { error: "read_failed" });
    } else if (!res.destroyed) {
      res.destroy();
    }
  });
  res.on("close", () => {
    if (!stream.destroyed) stream.destroy();
  });
  stream.pipe(res);
}

/** 文件流式输出：完整 200 或 `Range: bytes=start-end` → 206 Partial Content。 */
export function serveFileRange(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  sendJson: JsonSender,
  extraHeaders?: Record<string, string>,
): void {
  let st;
  try {
    st = statSync(filePath);
  } catch {
    sendJson(res, 404, { error: "not_found" });
    return;
  }
  if (!st.isFile()) {
    sendJson(res, 404, { error: "not_found" });
    return;
  }
  const size = st.size;
  const type = mimeTypeOf(filePath);
  const range = req.headers.range;
  if (typeof range === "string" && range.trim().length > 0) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m === null || (m[1] === "" && m[2] === "")) {
      res.writeHead(416, { "content-range": `bytes */${size}`, "accept-ranges": "bytes" });
      res.end();
      return;
    }
    let start: number;
    let end: number;
    if (m[1] === "") {
      const suffix = Number(m[2]);
      if (!Number.isFinite(suffix) || suffix <= 0) {
        res.writeHead(416, { "content-range": `bytes */${size}`, "accept-ranges": "bytes" });
        res.end();
        return;
      }
      start = Math.max(0, size - suffix);
      end = size - 1;
    } else {
      start = Number(m[1]);
      end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
    }
    if (start > end || start >= size) {
      res.writeHead(416, { "content-range": `bytes */${size}`, "accept-ranges": "bytes" });
      res.end();
      return;
    }
    res.writeHead(206, {
      "content-type": type,
      "content-length": end - start + 1,
      "content-range": `bytes ${start}-${end}/${size}`,
      "accept-ranges": "bytes",
      ...extraHeaders,
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    pipeFileStreamSafe(createReadStream(filePath, { start, end }), res, sendJson);
    return;
  }
  res.writeHead(200, {
    "content-type": type,
    "content-length": size,
    "accept-ranges": "bytes",
    ...extraHeaders,
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  pipeFileStreamSafe(createReadStream(filePath), res, sendJson);
}

/** 同源静态托管：严格逐段解码 + resolveWithin + realpathSync 防穿越/符号链接逃逸，异步流式发送 + immutable/ETag 缓存头，未知非 API GET 回退 index.html。 */
export async function serveStaticAsset(opts: {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  uiDistDir: string;
  buildSecurityHeaders: (ext: string) => Record<string, string>;
  sendJson: JsonSender;
}): Promise<void> {
  const { req, res, path, uiDistDir, buildSecurityHeaders, sendJson } = opts;
  let realRoot: string;
  try {
    realRoot = realpathSync(uiDistDir);
  } catch {
    sendJson(res, 404, { error: "not_found", path });
    return;
  }

  const hasForbiddenSeg = (segs: string[]): boolean =>
    segs.some((seg) => seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\") || seg.includes("\0") || seg.includes(":"));

  const rawPathname = (req.url ?? "/").split(/[?#]/, 1)[0] || "/";
  const rawDecodedSegs = decodePathSegments(rawPathname);
  if (rawDecodedSegs === undefined) { sendJson(res, 400, { error: "invalid_path", path }); return; }
  if (hasForbiddenSeg(rawDecodedSegs)) { sendJson(res, 403, { error: "forbidden", path }); return; }

  let rel: string;
  if (path === "/") {
    rel = "index.html";
  } else {
    const decodedSegs = decodePathSegments(path);
    if (decodedSegs === undefined) { sendJson(res, 400, { error: "invalid_path", path }); return; }
    if (hasForbiddenSeg(decodedSegs)) { sendJson(res, 403, { error: "forbidden", path }); return; }
    rel = decodedSegs.length === 0 ? "index.html" : decodedSegs.join("/");
  }

  let file: string;
  try {
    file = resolveWithin(realRoot, rel);
  } catch {
    sendJson(res, 403, { error: "forbidden", path });
    return;
  }

  const sendFile = async (
    targetPath: string,
    isImmutableAsset: boolean,
  ): Promise<"sent" | "not_found" | "forbidden"> => {
    let realTarget: string;
    try {
      realTarget = realpathSync(targetPath);
    } catch {
      return "not_found";
    }
    try {
      resolveWithin(realRoot, realTarget);
    } catch {
      return "forbidden";
    }
    try {
      const st = await statAsync(realTarget);
      if (!st.isFile()) return "not_found";
      const ext = realTarget.slice(realTarget.lastIndexOf(".")).toLowerCase();
      const type = STATIC_MIME[ext] ?? "application/octet-stream";
      const etag = `W/"${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}"`;
      const cacheControl = isImmutableAsset ? "public, max-age=31536000, immutable" : "no-cache";
      const securityHeaders = buildSecurityHeaders(ext);
      if (req.headers["if-none-match"] === etag) {
        res.writeHead(304, { etag, "cache-control": cacheControl, ...securityHeaders });
        res.end();
        return "sent";
      }
      res.writeHead(200, {
        "content-type": type,
        "content-length": st.size,
        etag,
        "cache-control": cacheControl,
        ...securityHeaders,
      });
      pipeFileStreamSafe(createReadStream(realTarget), res, sendJson);
      return "sent";
    } catch {
      return "not_found";
    }
  };

  const isImmutable = path.startsWith("/assets/");
  const outcome = await sendFile(file, isImmutable);
  if (outcome === "sent") return;
  if (outcome === "forbidden") {
    sendJson(res, 403, { error: "forbidden", path });
    return;
  }

  if (path !== "/" && !isImmutable) {
    try {
      const index = resolveWithin(realRoot, "index.html");
      if ((await sendFile(index, false)) === "sent") return;
    } catch {
      /* fallthrough */
    }
  }
  sendJson(res, 404, { error: "not_found", path });
}

export function sendMountError(res: ServerResponse, err: unknown, sendJson: JsonSender): void {
  if (err instanceof MountError) {
    sendJson(res, err.httpStatus, { error: err.code, message: err.message });
    return;
  }
  const e = err as { httpStatus?: number; code?: string; message?: string };
  const status = typeof e.httpStatus === "number" ? e.httpStatus : 500;
  sendJson(res, status, { error: e.code ?? "mount_error", message: e.message ?? String(err) });
}

export interface PreviewDraftEntry {
  alias: string;
  relPath: string;
  content: string;
  expiresAt: number;
}

export interface FileServingContext {
  checkOrigin: (req: IncomingMessage) => boolean;
  checkBearer: (req: IncomingMessage) => boolean;
  mediaTicketAuthed: (req: IncomingMessage, url: URL) => boolean;
  validateMediaTicket?: (ticket: string) => boolean;
  previewDrafts?: Map<string, PreviewDraftEntry>;
  getMountRegistry?: () => MountRegistry | undefined;
  getWorkspaceDir: () => string;
  sendJson: JsonSender;
}

const MAX_PREVIEW_DRAFT_BYTES = 1024 * 1024; // 1 MiB
const MAX_PREVIEW_DRAFTS = 16;
const PREVIEW_DRAFT_TTL_MS = 5 * 60_000;
const MAX_HTML_SHIM_BYTES = 4 * 1024 * 1024; // 4 MiB

const HTML_PREVIEW_CSP = "frame-ancestors 'self' http://127.0.0.1:* http://localhost:*";

/**
 * 注入到嵌入沙箱 iframe（`?shim=1`）中的极小运行时垫片：
 * 1. 当无 `allow-same-origin` 导致 `window.localStorage` / `sessionStorage` 抛 `SecurityError` 时，自动提供内存 Storage 兜底，防止 HTML5 游戏/应用启动崩溃；
 * 2. 捕获未处理运行时错误与 Promise 拒绝，通过 `postMessage` 通知宿主工具栏展示清晰错误提示（而非静默黑屏）。
 */
const HTML_PREVIEW_SHIM_SCRIPT = [
  "<script data-calcite-preview-shim=\"1\">(function(){",
  "function ms(){var m=Object.create(null);return{get length(){return Object.keys(m).length;},key:function(i){var k=Object.keys(m);return i>=0&&i<k.length?k[i]:null;},getItem:function(k){k=String(k);return Object.prototype.hasOwnProperty.call(m,k)?m[k]:null;},setItem:function(k,v){m[String(k)]=String(v);},removeItem:function(k){delete m[String(k)];},clear:function(){for(var k in m)delete m[k];}};}",
  "['localStorage','sessionStorage'].forEach(function(n){try{window[n].getItem('__calcite_probe__');}catch(_){try{Object.defineProperty(window,n,{configurable:true,enumerable:true,value:ms()});}catch(__){}}});",
  "function report(msg,src,line,col){try{if(window.parent&&window.parent!==window){window.parent.postMessage({type:'calcite:html-preview:error',message:String(msg||'Script error').slice(0,500),source:String(src||'').slice(0,240),line:Number(line)||0,col:Number(col)||0},'*');}}catch(_){}}",
  "window.addEventListener('error',function(e){report(e&&(e.message||(e.error&&e.error.message))||'Runtime error',e&&e.filename,e&&e.lineno,e&&e.colno);});",
  "window.addEventListener('unhandledrejection',function(e){var r=e&&e.reason;report(r&&r.message?r.message:String(r||'Unhandled promise rejection'),'',0,0);});",
  "})();</script>",
].join("");

export function injectHtmlPreviewShim(html: string): string {
  if (html.includes("data-calcite-preview-shim")) return html;
  const headMatch = /<head\b[^>]*>/i.exec(html);
  if (headMatch) {
    const idx = headMatch.index + headMatch[0].length;
    return `${html.slice(0, idx)}${HTML_PREVIEW_SHIM_SCRIPT}${html.slice(idx)}`;
  }
  const htmlMatch = /<html\b[^>]*>/i.exec(html);
  if (htmlMatch) {
    const idx = htmlMatch.index + htmlMatch[0].length;
    return `${html.slice(0, idx)}${HTML_PREVIEW_SHIM_SCRIPT}${html.slice(idx)}`;
  }
  const doctypeMatch = /<!doctype\b[^>]*>/i.exec(html);
  if (doctypeMatch) {
    const idx = doctypeMatch.index + doctypeMatch[0].length;
    return `${html.slice(0, idx)}${HTML_PREVIEW_SHIM_SCRIPT}${html.slice(idx)}`;
  }
  return `${HTML_PREVIEW_SHIM_SCRIPT}${html}`;
}

function hasForbiddenMountPreviewPath(relPath: string): boolean {
  const segs = relPath.split(/[\\/]+/).filter(Boolean);
  if (segs.length === 0) return false;
  const isAllowedCalciteAppPath =
    segs.length >= 3 &&
    segs[0] === ".calcite" &&
    segs[1] === "apps";
  for (let i = 0; i < segs.length; i += 1) {
    const lower = segs[i]!.replace(/[. ]+$/, "").toLowerCase();
    if (lower === ".calcite") {
      if (i === 0 && isAllowedCalciteAppPath) continue;
      return true;
    }
    if (FORBIDDEN_MOUNT_RAW_SEGMENTS.has(lower)) return true;
    if (lower === ".env" || lower.startsWith(".env.")) return true;
  }
  return false;
}

function normalizePreviewRelPath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\/+/, "");
}

function isAllowedPreviewOrigin(ctx: FileServingContext, req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (origin === undefined || origin === "null") return true;
  return ctx.checkOrigin(req);
}

function prunePreviewDrafts(drafts: Map<string, PreviewDraftEntry>): void {
  const now = Date.now();
  for (const [id, entry] of drafts) {
    if (entry.expiresAt <= now) drafts.delete(id);
  }
}

/**
 * POST /api/mounts/:alias/preview-draft：
 * Bearer 鉴权 + Origin 校验，缓存编辑器中未保存的 HTML 草稿供同目录相对路径实时预览（不写盘）。
 */
export async function handleMountPreviewDraftRequest(
  ctx: FileServingContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  if (!ctx.checkBearer(req)) return ctx.sendJson(res, 401, { error: "unauthorized" });
  if (!ctx.checkOrigin(req)) return ctx.sendJson(res, 403, { error: "forbidden_origin" });
  const segs = decodePathSegments(url.pathname);
  if (segs === undefined || segs.length !== 4 || segs[0] !== "api" || segs[1] !== "mounts" || segs[3] !== "preview-draft") {
    return ctx.sendJson(res, 404, { error: "not_found", path: url.pathname });
  }
  const alias = segs[2]!;
  const registry = ctx.getMountRegistry?.();
  if (registry === undefined) return ctx.sendJson(res, 404, { error: "mounts_not_configured" });
  const drafts = ctx.previewDrafts;
  if (!drafts) return ctx.sendJson(res, 503, { error: "preview_drafts_unavailable" });

  const body = await readTextBody(req, MAX_PREVIEW_DRAFT_BYTES + 8192);
  if (!body.ok) {
    return ctx.sendJson(res, body.reason === "too_large" ? 413 : 400, {
      error: body.reason === "too_large" ? "payload_too_large" : "body_error",
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.text);
  } catch {
    return ctx.sendJson(res, 400, { error: "bad_json" });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return ctx.sendJson(res, 400, { error: "bad_json" });
  }
  const rec = parsed as { path?: unknown; content?: unknown };
  if (typeof rec.path !== "string" || typeof rec.content !== "string") {
    return ctx.sendJson(res, 400, { error: "invalid_draft_payload" });
  }
  if (Buffer.byteLength(rec.content, "utf8") > MAX_PREVIEW_DRAFT_BYTES) {
    return ctx.sendJson(res, 413, { error: "payload_too_large" });
  }
  const relPath = normalizePreviewRelPath(rec.path);
  if (!relPath || hasForbiddenMountPreviewPath(relPath)) {
    return ctx.sendJson(res, 403, { error: "forbidden" });
  }
  try {
    registry.resolveUri(`mount://${alias}/${relPath}`, "read", { allowNonExistent: true });
  } catch (err) {
    return sendMountError(res, err, ctx.sendJson);
  }
  prunePreviewDrafts(drafts);
  if (drafts.size >= MAX_PREVIEW_DRAFTS) {
    const oldestKey = drafts.keys().next().value;
    if (oldestKey !== undefined) drafts.delete(oldestKey);
  }
  const draftId = randomBytes(16).toString("hex");
  const expiresAt = Date.now() + PREVIEW_DRAFT_TTL_MS;
  drafts.set(draftId, { alias, relPath, content: rec.content, expiresAt });
  return ctx.sendJson(res, 200, { ok: true, draftId, expiresAt });
}

/**
 * GET / HEAD /api/mounts/:alias/preview/:ticket/*：
 * 路径内联 256-bit 只读媒体票据，自动承接相对路径 `./game.js` / `./style.css` / ES Modules / `./assets/*` / `fetch()`；
 * 严格经过 MountResolver(read) 四层校验 + 禁止 `.calcite`/`.git`/`.env`/凭据文件，永不接受写操作。
 */
export async function handleMountPreviewRequest(
  ctx: FileServingContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  if (!isAllowedPreviewOrigin(ctx, req)) return ctx.sendJson(res, 403, { error: "forbidden_origin" });
  const rawPathname = (req.url ?? "/").split(/[?#]/, 1)[0] || "/";
  const rawSegs = decodePathSegments(rawPathname);
  if (rawSegs === undefined) return ctx.sendJson(res, 400, { error: "invalid_path", path: url.pathname });
  if (rawSegs.some((seg) => seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\") || seg.includes("\0") || seg.includes(":"))) {
    return ctx.sendJson(res, 403, { error: "forbidden", path: url.pathname });
  }
  const segs = decodePathSegments(url.pathname);
  if (segs === undefined || segs.length < 6 || segs[0] !== "api" || segs[1] !== "mounts" || segs[3] !== "preview") {
    return ctx.sendJson(res, 404, { error: "not_found", path: url.pathname });
  }
  const alias = segs[2]!;
  const ticket = segs[4]!;
  const rel = normalizePreviewRelPath(segs.slice(5).join("/"));
  if (!ticket || !ctx.validateMediaTicket?.(ticket)) {
    return ctx.sendJson(res, 401, { error: "unauthorized" });
  }
  if (rel.length === 0) return ctx.sendJson(res, 400, { error: "invalid_path" });
  if (hasForbiddenMountPreviewPath(rel)) {
    return ctx.sendJson(res, 403, { error: "forbidden", message: "禁止通过预览端点访问受保护路径" });
  }
  const registry = ctx.getMountRegistry?.();
  if (registry === undefined) return ctx.sendJson(res, 404, { error: "mounts_not_configured" });

  const previewHeaders: Record<string, string> = {
    "cache-control": "no-cache",
    "access-control-allow-origin": "*",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-security-policy": HTML_PREVIEW_CSP,
  };
  res.removeHeader("Access-Control-Allow-Origin");
  res.removeHeader("Vary");

  const wantShim = url.searchParams.get("shim") === "1";
  const ext = extname(rel).toLowerCase();
  const isHtmlFile = ext === ".html" || ext === ".htm";
  const draftId = url.searchParams.get("draft");

  if (draftId && ctx.previewDrafts) {
    prunePreviewDrafts(ctx.previewDrafts);
    const entry = ctx.previewDrafts.get(draftId);
    if (entry && entry.alias === alias && entry.relPath === rel && entry.expiresAt > Date.now()) {
      try {
        registry.resolveUri(`mount://${alias}/${rel}`, "read", { allowNonExistent: true });
      } catch (err) {
        return sendMountError(res, err, ctx.sendJson);
      }
      const htmlText = isHtmlFile && wantShim ? injectHtmlPreviewShim(entry.content) : entry.content;
      const buf = Buffer.from(htmlText, "utf8");
      res.writeHead(200, {
        "content-type": mimeTypeOf(rel),
        "content-length": buf.length,
        ...previewHeaders,
      });
      res.end(req.method === "HEAD" ? undefined : buf);
      return;
    }
  }

  let resolved;
  try {
    resolved = registry.resolveUri(`mount://${alias}/${rel}`, "read");
  } catch (err) {
    return sendMountError(res, err, ctx.sendJson);
  }
  try {
    const mountRootReal = realpathSync(resolved.mount.path);
    const relFromMount = relative(mountRootReal, resolved.realPath);
    if (hasForbiddenMountPreviewPath(relFromMount) || hasForbiddenMountPreviewPath(basename(resolved.realPath))) {
      return ctx.sendJson(res, 403, { error: "forbidden", message: "禁止通过预览端点访问受保护路径" });
    }
    const wsReal = realpathSync(ctx.getWorkspaceDir());
    const relFromWs = relative(wsReal, resolved.realPath);
    if (
      relFromWs !== "" &&
      relFromWs !== ".." &&
      !relFromWs.startsWith("..\\") &&
      !relFromWs.startsWith("../") &&
      !isAbsolute(relFromWs) &&
      hasForbiddenMountPreviewPath(relFromWs)
    ) {
      return ctx.sendJson(res, 403, { error: "forbidden", message: "禁止通过预览端点访问受保护路径" });
    }
  } catch {
    return ctx.sendJson(res, 403, { error: "forbidden" });
  }

  if (isHtmlFile && wantShim && !req.headers.range) {
    let st;
    try {
      st = statSync(resolved.realPath);
    } catch {
      return ctx.sendJson(res, 404, { error: "not_found" });
    }
    if (!st.isFile()) return ctx.sendJson(res, 404, { error: "not_found" });
    if (st.size <= MAX_HTML_SHIM_BYTES) {
      try {
        const htmlText = injectHtmlPreviewShim(readFileSync(resolved.realPath, "utf8"));
        const buf = Buffer.from(htmlText, "utf8");
        res.writeHead(200, {
          "content-type": mimeTypeOf(resolved.realPath),
          "content-length": buf.length,
          ...previewHeaders,
        });
        res.end(req.method === "HEAD" ? undefined : buf);
        return;
      } catch {
        return ctx.sendJson(res, 500, { error: "read_failed" });
      }
    }
  }

  serveFileRange(req, res, resolved.realPath, ctx.sendJson, previewHeaders);
}

const FORBIDDEN_MOUNT_RAW_SEGMENTS = new Set([
  ".calcite",
  ".git",
  "daemon.lock",
  "auth.json",
  "models-store.json",
  "daemon.token",
]);

function hasForbiddenMountRawPath(relPath: string): boolean {
  const segs = relPath.split(/[\\/]+/).filter(Boolean);
  return segs.some((seg) => FORBIDDEN_MOUNT_RAW_SEGMENTS.has(seg.replace(/[. ]+$/, "").toLowerCase()));
}

/** GET /api/mounts/:alias/raw/*：经 Origin 白名单 + MountResolver(read) 四层放行后流式返回，支持 Range。 */
export async function handleMountRawRequest(
  ctx: FileServingContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  if (!ctx.checkOrigin(req)) return ctx.sendJson(res, 403, { error: "forbidden_origin" });
  if (!ctx.mediaTicketAuthed(req, url)) return ctx.sendJson(res, 401, { error: "unauthorized" });
  const segs = decodePathSegments(url.pathname);
  if (segs === undefined || segs.length < 5 || segs[0] !== "api" || segs[1] !== "mounts" || segs[3] !== "raw") {
    return ctx.sendJson(res, 404, { error: "not_found", path: url.pathname });
  }
  const alias = segs[2]!;
  const rel = segs.slice(4).join("/");
  if (rel.length === 0) return ctx.sendJson(res, 400, { error: "invalid_path" });
  if (hasForbiddenMountRawPath(rel)) {
    return ctx.sendJson(res, 403, { error: "forbidden", message: "禁止通过原始媒体端点访问受保护路径" });
  }
  const registry = ctx.getMountRegistry?.();
  if (registry === undefined) return ctx.sendJson(res, 404, { error: "mounts_not_configured" });
  let resolved;
  try {
    resolved = registry.resolveUri(`mount://${alias}/${rel}`, "read");
  } catch (err) {
    return sendMountError(res, err, ctx.sendJson);
  }
  try {
    const mountRootReal = realpathSync(resolved.mount.path);
    const relFromMount = relative(mountRootReal, resolved.realPath);
    if (hasForbiddenMountRawPath(relFromMount) || hasForbiddenMountRawPath(basename(resolved.realPath))) {
      return ctx.sendJson(res, 403, { error: "forbidden", message: "禁止通过原始媒体端点访问受保护路径" });
    }
    const wsReal = realpathSync(ctx.getWorkspaceDir());
    const relFromWs = relative(wsReal, resolved.realPath);
    if (
      relFromWs !== "" &&
      relFromWs !== ".." &&
      !relFromWs.startsWith("..\\") &&
      !relFromWs.startsWith("../") &&
      !isAbsolute(relFromWs) &&
      hasForbiddenMountRawPath(relFromWs)
    ) {
      return ctx.sendJson(res, 403, { error: "forbidden", message: "禁止通过原始媒体端点访问受保护路径" });
    }
  } catch {
    return ctx.sendJson(res, 403, { error: "forbidden" });
  }
  serveFileRange(req, res, resolved.realPath, ctx.sendJson, { "cache-control": "no-cache" });
}

/** PUT /api/mounts/:alias/raw/*：Bearer 鉴权 + 4 层路径防线原子写入/新建文件（文本或二进制）。 */
export async function handleMountWriteRequest(
  ctx: FileServingContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  if (!ctx.checkBearer(req)) return ctx.sendJson(res, 401, { error: "unauthorized" });
  if (!ctx.checkOrigin(req)) return ctx.sendJson(res, 403, { error: "forbidden_origin" });
  const segs = decodePathSegments(url.pathname);
  if (segs === undefined || segs.length < 5 || segs[0] !== "api" || segs[1] !== "mounts" || segs[3] !== "raw") {
    return ctx.sendJson(res, 404, { error: "not_found", path: url.pathname });
  }
  const alias = segs[2]!;
  const rel = segs.slice(4).join("/");
  if (rel.length === 0) return ctx.sendJson(res, 400, { error: "invalid_path" });
  const registry = ctx.getMountRegistry?.();
  if (registry === undefined) return ctx.sendJson(res, 404, { error: "mounts_not_configured" });
  const raw = await readRawBuffer(req);
  if (!raw.ok) {
    return ctx.sendJson(res, raw.reason === "too_large" ? 413 : 400, { error: raw.reason });
  }
  try {
    const saved = registry.writeFile(alias, rel, raw.data);
    return ctx.sendJson(res, 200, { ok: true, ...saved });
  } catch (err) {
    return sendMountError(res, err, ctx.sendJson);
  }
}

/** GET /api/assets/:graphId/*：经 Origin 白名单读取 .calcite/graphs/<graphId>/*，严格根内 + realpath 防逃逸。 */
export async function handleAssetRawRequest(
  ctx: FileServingContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  if (!ctx.checkOrigin(req)) return ctx.sendJson(res, 403, { error: "forbidden_origin" });
  if (!ctx.mediaTicketAuthed(req, url)) return ctx.sendJson(res, 401, { error: "unauthorized" });
  const segs = decodePathSegments(url.pathname);
  if (segs === undefined || segs.length < 4 || segs[0] !== "api" || segs[1] !== "assets") {
    return ctx.sendJson(res, 404, { error: "not_found", path: url.pathname });
  }
  const graphId = segs[2]!;
  const rel = segs.slice(3).join("/");
  try {
    assertSafeId(graphId, "graphId");
  } catch (err) {
    return ctx.sendJson(res, 400, { error: "invalid_graph_id", message: (err as Error).message });
  }
  if (rel.length === 0) return ctx.sendJson(res, 404, { error: "not_found" });
  if (rel.includes(":")) return ctx.sendJson(res, 400, { error: "invalid_path" });
  if (rel.split(/[\\/]+/).some((seg) => seg === "." || seg === "..")) {
    return ctx.sendJson(res, 400, { error: "invalid_path", message: "路径不得包含 . 或 .. 段" });
  }
  try {
    assertSafeRelativePath(rel, "path");
  } catch (err) {
    return ctx.sendJson(res, 400, { error: "invalid_path", message: (err as Error).message });
  }
  const workspace = ctx.getWorkspaceDir();
  const root = join(workspace, ".calcite", "graphs", graphId);
  let target: string;
  try {
    target = resolveWithin(root, rel);
  } catch {
    return ctx.sendJson(res, 403, { error: "forbidden" });
  }
  let real: string | undefined;
  try {
    real = realpathSync(target);
    resolveWithin(realpathSync(root), real);
  } catch {
    real = undefined;
  }
  if (real === undefined && rel.startsWith("assets/")) {
    try {
      const workspaceAssetsDir = join(workspace, "assets");
      const workspaceAssetsReal = realpathSync(workspaceAssetsDir);
      const workspaceRealRoot = realpathSync(workspace);
      resolveWithin(workspaceRealRoot, workspaceAssetsReal);
      const expectedAssetsReal = join(workspaceRealRoot, "assets");
      const sameAssetsDir =
        process.platform === "win32"
          ? workspaceAssetsReal.toLowerCase() === expectedAssetsReal.toLowerCase()
          : workspaceAssetsReal === expectedAssetsReal;
      if (sameAssetsDir) {
        const workspaceAsset = resolveWithin(workspaceAssetsDir, rel.slice("assets/".length));
        const workspaceReal = realpathSync(workspaceAsset);
        resolveWithin(workspaceAssetsReal, workspaceReal);
        real = workspaceReal;
      }
    } catch {
      real = undefined;
    }
  }
  if (real === undefined) return ctx.sendJson(res, 404, { error: "not_found" });
  serveFileRange(req, res, real, ctx.sendJson);
}
