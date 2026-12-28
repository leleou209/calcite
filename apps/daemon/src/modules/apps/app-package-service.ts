/**
 * Stage K2 · Self-Authored Calcite App Package Lifecycle
 * (`/api/apps/{scaffold,pack,install-pkg,ui-ticket}`, `DELETE /api/apps/<id>` + `GET /api/apps/<id>/ui/<asset>`).
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import {
  assertSafeFileComponent,
  assertSafeRelativePath,
  resolveWithin,
  type CalciteAppManifest,
} from "@calcite/contract";
import { CalcitePluginRegistry } from "@calcite/node-agent";
import { isPlainRecord, readJsonBody } from "../http-body-utils.ts";
import { resolveSafeFileOpPath } from "../ide/ide-file-ops-service.ts";
import {
  MAX_ZIP_ENTRY_BYTES,
  buildZipBuffer,
  crc32,
  parseZipBuffer,
  type ZipArchiveEntry,
} from "./zip-codec.ts";

export { buildZipBuffer, crc32, parseZipBuffer, type ZipArchiveEntry };

const SAFE_APP_ID_RE = /^[a-z0-9][a-z0-9-]{1,48}$/;
const SAFE_INSTALL_APP_ID_RE = /^[a-z0-9][a-z0-9._:-]{1,63}$/i;
const VALID_MANIFEST_PERMISSIONS = new Set([
  "fs:read",
  "fs:write",
  "exec",
  "network",
  "secret",
  "ui:surface",
]);
const MAX_PKG_BASE64_BYTES = 12 * 1024 * 1024;
const MAX_PACK_INLINE_BASE64 = 2 * 1024 * 1024;
const UI_TICKET_TTL_MS = 5 * 60 * 1000;
const MAX_UI_TICKETS = 256;
const APP_UI_CSP = "sandbox allow-scripts; default-src 'self' 'unsafe-inline' data: blob:; frame-ancestors 'self'";

const UI_MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

export interface AppPackageHttpDeps {
  checkOrigin: () => boolean;
  checkBearer: () => boolean;
  sendJson: (status: number, body: unknown) => void;
  getWorkspaceDir: () => string;
  getUserAppsDir?: () => string;
}

const MAX_INSTALL_BODY_BYTES = MAX_PKG_BASE64_BYTES + 256 * 1024;
const uiTickets = new Map<string, { appId?: string; expiresAt: number }>();

function resolveUserAppsDir(deps: AppPackageHttpDeps): string {
  if (deps.getUserAppsDir) return resolve(deps.getUserAppsDir());
  const envDir = process.env.CALCITE_USER_APPS_DIR?.trim();
  return envDir ? resolve(envDir) : join(homedir(), ".calcite", "apps");
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function buildStarterHtml(appId: string, name: string, description: string, isViewer: boolean): string {
  const safeId = escapeHtml(appId);
  const safeName = escapeHtml(name);
  const safeDesc = escapeHtml(description);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${safeName}</title>
  <style>
    :root { --bg: #0f141c; --card: #161d28; --fg: #e8eef8; --muted: #8b9ab0; --border: #263244; --accent: #38bdf8; }
    [data-theme="light"] { --bg: #f8f6f2; --card: #ffffff; --fg: #1d2430; --muted: #5c687a; --border: #e2ddd4; --accent: #0284c7; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 16px; font: 13px/1.5 system-ui, sans-serif; background: var(--bg); color: var(--fg); }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 16px; }
    h1 { margin: 0 0 6px; font-size: 16px; } p { margin: 0 0 12px; color: var(--muted); }
    pre { margin: 8px 0 0; padding: 10px; border-radius: 8px; background: var(--bg); border: 1px solid var(--border); overflow: auto; font-size: 12px; }
    button { background: var(--accent); color: #fff; border: 0; border-radius: 6px; padding: 6px 12px; cursor: pointer; font-weight: 600; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${safeName}</h1>
    <p>${safeDesc}</p>
    <button id="pingBtn" type="button">${isViewer ? "Notify Host (Viewer Ready)" : "Notify Calcite Host"}</button>
    <pre id="ctx">Waiting for Calcite host context...</pre>
  </div>
  <script>
    const appId = ${JSON.stringify(appId)};
    window.addEventListener("message", (ev) => {
      const msg = ev.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "calcite:host:init") {
        if (msg.scheme === "light" || msg.scheme === "dark") {
          document.documentElement.dataset.theme = msg.scheme;
        }
        const initCtx = msg.activeContext ?? msg.context;
        if (initCtx !== undefined) {
          document.getElementById("ctx").textContent = JSON.stringify(initCtx, null, 2);
        }
        return;
      }
      if (msg.type === "calcite:host:theme") document.documentElement.dataset.theme = msg.scheme === "light" ? "light" : "dark";
      if (msg.type === "calcite:host:context") document.getElementById("ctx").textContent = JSON.stringify(msg.activeContext ?? msg.context ?? msg, null, 2);
    });
    document.getElementById("pingBtn").addEventListener("click", () => {
      window.parent.postMessage({ type: "calcite:app:notify", appId, message: "${safeId}: hello from custom Calcite App" }, "*");
    });
    window.parent.postMessage({ type: "calcite:app:ready", appId }, "*");
  </script>
</body>
</html>
`;
}

function locateInstalledAppDir(
  workspaceDir: string,
  userAppsDir: string,
  appId: string,
): { dir: string; manifestPath: string; source: "workspace" | "user" } | null {
  const registry = new CalcitePluginRegistry({ workspaceDir, userAppsDir, includeBuiltins: false });
  const rec = registry.get(appId);
  if (rec?.sourcePath && (rec.source === "workspace" || rec.source === "user")) {
    return { dir: dirname(rec.sourcePath), manifestPath: rec.sourcePath, source: rec.source };
  }
  const safeFolder = appId.replace(/:/g, "__");
  for (const [root, source] of [
    [join(workspaceDir, ".calcite", "apps"), "workspace"],
    [userAppsDir, "user"],
  ] as const) {
    try {
      assertSafeFileComponent(safeFolder, "appId");
      const candidateDir = resolveWithin(root, safeFolder);
      for (const mf of ["calcite-app.json", "calcite-plugin.json"]) {
        const mp = join(candidateDir, mf);
        if (existsSync(mp)) return { dir: candidateDir, manifestPath: mp, source };
      }
    } catch (err) {
      console.debug("[app-package-service] locateInstalledAppDir skipped candidate:", err);
    }
  }
  return null;
}

export async function handleScaffoldApp(req: IncomingMessage, deps: AppPackageHttpDeps): Promise<void> {
  const parsed = await readJsonBody(req, 256 * 1024);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  const b = parsed.value;
  const id = typeof b.id === "string" ? b.id.trim().toLowerCase() : "";
  const name = typeof b.name === "string" ? b.name.trim() : "";
  const description = typeof b.description === "string" && b.description.trim()
    ? b.description.trim()
    : `Self-authored Calcite App (${name || id})`;
  const scope = b.scope === "user" ? "user" : "workspace";
  const template = typeof b.template === "string" ? b.template.trim() : "";
  const overwrite = b.overwrite === true;

  if (!SAFE_APP_ID_RE.test(id) || id === "builtin" || id.startsWith("builtin-")) {
    deps.sendJson(400, { error: "invalid_app_id", message: "App id must match ^[a-z0-9][a-z0-9-]{1,48}$ and not start with builtin-" });
    return;
  }
  if (!name) { deps.sendJson(400, { error: "invalid_params", message: 'Required non-empty "name"' }); return; }
  if (!["surface-panel", "document-viewer", "theme-pack", "external-agent"].includes(template)) {
    deps.sendJson(400, { error: "invalid_template", message: 'Template must be "surface-panel" | "document-viewer" | "theme-pack" | "external-agent"' });
    return;
  }

  const requiresMcp = Array.isArray(b.requiresMcp)
    ? b.requiresMcp.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim())
    : [];
  const extensions = Array.isArray(b.extensions) && b.extensions.length > 0
    ? b.extensions.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => (x.trim().startsWith(".") ? x.trim().toLowerCase() : `.${x.trim().toLowerCase()}`))
    : [".txt", ".log"];

  const baseDir = scope === "user" ? resolveUserAppsDir(deps) : join(deps.getWorkspaceDir(), ".calcite", "apps");
  const appDir = resolveWithin(baseDir, id);
  if (existsSync(appDir) && !overwrite) {
    deps.sendJson(409, { error: "app_already_exists", appId: id, dir: appDir });
    return;
  }

  let manifest: CalciteAppManifest;
  let entryUiPath: string | undefined;
  const mcpField = requiresMcp.length > 0 ? { requiresMcp } : {};

  if (template === "surface-panel") {
    manifest = {
      id, name, version: "0.1.0", apiVersion: "2", kind: scope, category: "tool", detachable: true,
      description, descriptionZh: description, permissions: ["ui:surface"], ...mcpField,
      contributes: {
        surfaces: [{
          id: `surface:${id}`, appId: id, role: "tool", labels: { zh: name, en: name },
          allowedSlots: ["main", "right", "floating"], defaultSlot: "main",
          instanceMode: "singleton", keepAlive: "keep-alive-while-open", onWorkspaceSwitch: "reset",
          detachable: true, icon: "box", order: 500,
        }],
      },
    };
    entryUiPath = "index.html";
  } else if (template === "document-viewer") {
    manifest = {
      id, name, version: "0.1.0", apiVersion: "2", kind: scope, category: "editor", detachable: true,
      description, descriptionZh: description, permissions: ["ui:surface", "fs:read"], ...mcpField,
      contributes: {
        surfaces: [{
          id: `surface:${id}`, appId: id, role: "editor", labels: { zh: name, en: name },
          allowedSlots: ["main", "floating"], defaultSlot: "main",
          instanceMode: "per-resource", keepAlive: "unmount-on-blur", onWorkspaceSwitch: "close",
          detachable: true, icon: "file-text", order: 510,
        }],
        documentHandlers: [{
          id: `handler:${id}`, appId: id, surfaceId: `surface:${id}`, labels: { zh: name, en: name },
          schemes: ["workspace", "artifact"], extensions, priority: 85, capabilities: ["read", "preview"],
        }],
      },
    };
    entryUiPath = "index.html";
  } else if (template === "theme-pack") {
    manifest = {
      id, name, version: "0.1.0", apiVersion: "2", kind: scope, category: "theme", detachable: true,
      description, descriptionZh: description, permissions: ["ui:surface"], ...mcpField,
      contributes: {
        themes: [{
          id: `theme:${id}`, name, scheme: "dark",
          tokens: {
            "--bg": "#11161f",
            "--surface": "#171e2a",
            "--surface-2": "#1e2736",
            "--ink": "#e8edf5",
            "--ink-muted": "#94a3b8",
            "--accent": "#38bdf8",
            "--accent-soft": "#163047",
            "--border": "#2a3548",
            "--canvas-bg": "#0d121a",
          },
        }],
      },
    };
  } else {
    manifest = {
      id, name, version: "0.1.0", apiVersion: "2", kind: scope, category: "agent", detachable: true,
      description, descriptionZh: description, permissions: ["fs:read", "fs:write", "exec"], ...mcpField,
      contributes: {
        agentRuntimes: [{
          id, name, description, protocol: "generic-jsonl", defaultCommand: id,
          defaultArgsTemplate: ["--json", "{{prompt}}"], probeArgs: ["--version"],
        }],
      },
    };
  }

  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, "calcite-app.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  if (entryUiPath) {
    mkdirSync(join(appDir, "ui"), { recursive: true });
    writeFileSync(join(appDir, "ui", "index.html"), buildStarterHtml(id, name, description, template === "document-viewer"), "utf8");
  } else {
    writeFileSync(join(appDir, "README.md"), `# ${name}\n\n${description}\n`, "utf8");
  }

  deps.sendJson(200, { ok: true, appId: id, dir: appDir, manifest, ...(entryUiPath ? { entryUiPath } : {}) });
}

export async function handlePackApp(req: IncomingMessage, deps: AppPackageHttpDeps): Promise<void> {
  const parsed = await readJsonBody(req, 256 * 1024);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  const appId = typeof parsed.value.appId === "string" ? parsed.value.appId.trim() : "";
  if (!appId) { deps.sendJson(400, { error: "invalid_params", message: 'Required non-empty "appId"' }); return; }
  if (appId.startsWith("builtin:")) { deps.sendJson(400, { error: "cannot_pack_builtin", appId }); return; }

  const workspaceDir = deps.getWorkspaceDir();
  const located = locateInstalledAppDir(workspaceDir, resolveUserAppsDir(deps), appId);
  if (!located) { deps.sendJson(404, { error: "app_not_found", appId }); return; }

  let version = "0.1.0";
  try {
    const rawMf = JSON.parse(readFileSync(located.manifestPath, "utf8")) as { version?: unknown };
    if (typeof rawMf.version === "string" && rawMf.version.trim()) version = rawMf.version.trim().replace(/[^A-Za-z0-9._-]/g, "_");
  } catch (err) {
    console.debug("[app-package-service] failed to read manifest version, using fallback:", err);
  }

  const entries: ZipArchiveEntry[] = [];
  const realAppRoot = realpathSync(located.dir);
  const walk = (absDir: string, prefix: string): void => {
    for (const ent of readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (ent.name.startsWith(".") || ent.name === "node_modules" || ent.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      const abs = join(absDir, ent.name);
      if (ent.isDirectory()) { walk(abs, rel); continue; }
      if (!ent.isFile()) continue;
      resolveWithin(realAppRoot, realpathSync(abs));
      if (lstatSync(abs).size > MAX_ZIP_ENTRY_BYTES) throw new Error(`zip_entry_too_large: ${rel}`);
      entries.push({ name: rel, data: readFileSync(abs) });
    }
  };
  walk(located.dir, "");

  const zipBuf = buildZipBuffer(entries);
  const safeIdFile = appId.replace(/:/g, "__").replace(/[^A-Za-z0-9._-]/g, "_");
  let outAbs: string;
  if (typeof parsed.value.outPath === "string" && parsed.value.outPath.trim()) {
    const checkedOut = resolveSafeFileOpPath(workspaceDir, parsed.value.outPath);
    if (!checkedOut.ok) {
      deps.sendJson(checkedOut.status, { error: checkedOut.error, message: checkedOut.message });
      return;
    }
    outAbs = checkedOut.absPath;
  } else {
    outAbs = join(workspaceDir, ".calcite", "exports", `${safeIdFile}-${version}.calcite-pkg`);
  }

  mkdirSync(dirname(outAbs), { recursive: true });
  const tmpOut = `${outAbs}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
  writeFileSync(tmpOut, zipBuf);
  renameSync(tmpOut, outAbs);

  const includeBase64 = parsed.value.includeBase64 === true && zipBuf.length <= MAX_PACK_INLINE_BASE64;
  deps.sendJson(200, {
    ok: true, appId, pkgPath: outAbs, sizeBytes: zipBuf.length, entryCount: entries.length,
    ...(includeBase64 ? { base64: zipBuf.toString("base64") } : {}),
  });
}

export async function handleInstallAppPkg(req: IncomingMessage, deps: AppPackageHttpDeps): Promise<void> {
  const parsed = await readJsonBody(req, MAX_INSTALL_BODY_BYTES);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  const b = parsed.value;
  const workspaceDir = deps.getWorkspaceDir();
  const scope = b.scope === "user" ? "user" : "workspace";
  const overwrite = b.overwrite === true;

  let zipBuf: Buffer;
  if (typeof b.pkgBase64 === "string" && b.pkgBase64.trim()) {
    zipBuf = Buffer.from(b.pkgBase64.trim(), "base64");
  } else if (typeof b.pkgPath === "string" && b.pkgPath.trim()) {
    const normRel = b.pkgPath.trim().replace(/\\/g, "/");
    if (/(?:^|\/)(?:\.git|\.calcite\/agent|auth\.json)(?:\/|$)/i.test(normRel)) {
      deps.sendJson(403, { error: "forbidden_path" });
      return;
    }
    try {
      assertSafeRelativePath(normRel, "pkgPath");
      const absPkg = resolveWithin(workspaceDir, normRel);
      if (!existsSync(absPkg)) { deps.sendJson(404, { error: "pkg_not_found", pkgPath: normRel }); return; }
      resolveWithin(realpathSync(workspaceDir), realpathSync(absPkg));
      zipBuf = readFileSync(absPkg);
    } catch (err) {
      deps.sendJson(403, { error: "forbidden_path", message: err instanceof Error ? err.message : String(err) });
      return;
    }
  } else {
    deps.sendJson(400, { error: "invalid_params", message: 'Provide "pkgBase64" or workspace-relative "pkgPath"' });
    return;
  }

  let entries: ZipArchiveEntry[];
  try { entries = parseZipBuffer(zipBuf); } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    deps.sendJson(400, { error: msg.startsWith("unsafe_zip_entry") ? "zip_slip_rejected" : "invalid_pkg_zip", message: msg });
    return;
  }

  const manifestEntry = entries.find((e) => e.name === "calcite-app.json") ?? entries.find((e) => e.name === "calcite-plugin.json");
  if (!manifestEntry) { deps.sendJson(400, { error: "missing_manifest", message: "Package must contain root calcite-app.json or calcite-plugin.json" }); return; }
  let manifestRaw: unknown;
  try { manifestRaw = JSON.parse(manifestEntry.data.toString("utf8")); } catch { deps.sendJson(400, { error: "invalid_manifest_json" }); return; }
  if (!isPlainRecord(manifestRaw) || typeof manifestRaw.id !== "string" || !manifestRaw.id.trim()) {
    deps.sendJson(400, { error: "invalid_manifest", message: "Manifest missing non-empty id" });
    return;
  }
  const appId = manifestRaw.id.trim();
  const appIdLower = appId.toLowerCase();
  if (appIdLower === "builtin" || appIdLower.startsWith("builtin:") || appIdLower.startsWith("builtin-")) {
    deps.sendJson(403, { error: "cannot_shadow_builtin", appId });
    return;
  }
  if (!SAFE_INSTALL_APP_ID_RE.test(appId)) {
    deps.sendJson(400, { error: "invalid_manifest", message: `Invalid manifest id: "${appId}"` });
    return;
  }
  if (typeof manifestRaw.name !== "string" || manifestRaw.name.trim().length === 0) {
    deps.sendJson(400, { error: "invalid_manifest", message: "Manifest missing non-empty name" });
    return;
  }
  if (typeof manifestRaw.version !== "string" || manifestRaw.version.trim().length === 0) {
    deps.sendJson(400, { error: "invalid_manifest", message: "Manifest missing non-empty version" });
    return;
  }
  if (manifestRaw.apiVersion !== "1" && manifestRaw.apiVersion !== "2") {
    deps.sendJson(400, { error: "invalid_manifest", message: 'apiVersion must be "1" or "2"' });
    return;
  }
  if (!Array.isArray(manifestRaw.permissions)) {
    deps.sendJson(400, { error: "invalid_manifest", message: "Manifest missing permissions array" });
    return;
  }
  const perms: string[] = [];
  for (const p of manifestRaw.permissions) {
    if (typeof p !== "string" || !VALID_MANIFEST_PERMISSIONS.has(p)) {
      deps.sendJson(400, { error: "invalid_manifest", message: `Unknown manifest permission: "${String(p)}"` });
      return;
    }
    if (!perms.includes(p)) perms.push(p);
  }

  const baseDir = scope === "user" ? resolveUserAppsDir(deps) : join(workspaceDir, ".calcite", "apps");
  const folderName = appId.replace(/:/g, "__");
  try {
    assertSafeFileComponent(folderName, "appId");
  } catch (err) {
    deps.sendJson(400, { error: "invalid_manifest", message: err instanceof Error ? err.message : String(err) });
    return;
  }
  const targetDir = resolveWithin(baseDir, folderName);
  if (existsSync(targetDir) && !overwrite) { deps.sendJson(409, { error: "app_already_exists", appId, dir: targetDir }); return; }

  mkdirSync(baseDir, { recursive: true });
  const stageDir = join(baseDir, `.stage-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    mkdirSync(stageDir, { recursive: true });
    for (const entry of entries) {
      const dest = resolveWithin(stageDir, entry.name);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, entry.data);
    }
    if (existsSync(targetDir)) rmSync(targetDir, { recursive: true, force: true });
    renameSync(stageDir, targetDir);
  } catch (err) {
    try {
      rmSync(stageDir, { recursive: true, force: true });
    } catch (cleanupErr) {
      console.debug("[app-package-service] failed to remove staging dir:", cleanupErr);
    }
    deps.sendJson(500, { error: "install_failed", message: err instanceof Error ? err.message : String(err) });
    return;
  }

  const requiresTrust = perms.includes("exec") || perms.includes("fs:write") || perms.includes("secret");
  if (requiresTrust) {
    const reg = new CalcitePluginRegistry({ workspaceDir, userAppsDir: resolveUserAppsDir(deps) });
    if (reg.get(appId)) reg.setTrusted(appId, false);
  }

  deps.sendJson(200, {
    ok: true, appId, dir: targetDir, manifest: manifestRaw,
    trusted: !requiresTrust, requiresTrust, fileCount: entries.length,
  });
}

function pruneUiTickets(): void {
  const now = Date.now();
  for (const [tok, info] of uiTickets) if (info.expiresAt <= now) uiTickets.delete(tok);
}

export function verifyAppUiTicket(rawTicket: string | null, appId: string): boolean {
  if (!rawTicket) return false;
  pruneUiTickets();
  const candidate = Buffer.from(rawTicket, "utf8");
  for (const [stored, info] of uiTickets) {
    const storedBuf = Buffer.from(stored, "utf8");
    if (storedBuf.length === candidate.length && timingSafeEqual(storedBuf, candidate)) {
      return info.expiresAt > Date.now() && (!info.appId || info.appId === appId);
    }
  }
  return false;
}

export async function handleIssueAppUiTicket(req: IncomingMessage, deps: AppPackageHttpDeps): Promise<void> {
  const parsed = await readJsonBody(req, 16 * 1024);
  if (!parsed.ok) { deps.sendJson(parsed.status, { error: parsed.error }); return; }
  pruneUiTickets();
  if (uiTickets.size >= MAX_UI_TICKETS) {
    const oldest = uiTickets.keys().next().value;
    if (oldest) uiTickets.delete(oldest);
  }
  const appId = typeof parsed.value.appId === "string" && parsed.value.appId.trim() ? parsed.value.appId.trim() : undefined;
  const ticket = randomBytes(24).toString("hex");
  uiTickets.set(ticket, { ...(appId ? { appId } : {}), expiresAt: Date.now() + UI_TICKET_TTL_MS });
  deps.sendJson(200, { ok: true, ticket, expiresInMs: UI_TICKET_TTL_MS, ...(appId ? { appId } : {}) });
}

export function handleUninstallApp(rawAppId: string, deps: AppPackageHttpDeps): void {
  const appId = rawAppId.trim();
  if (!appId) {
    deps.sendJson(400, { error: "invalid_app_id", message: "App id is required" });
    return;
  }
  if (appId.includes("\0") || appId.includes("/") || appId.includes("\\") || appId.includes("..")) {
    deps.sendJson(403, { error: "forbidden_path", message: "Unsafe app id" });
    return;
  }
  const lower = appId.toLowerCase();
  if (lower === "builtin" || lower.startsWith("builtin:") || lower.startsWith("builtin-")) {
    deps.sendJson(403, { error: "cannot_uninstall_builtin", appId, message: "Built-in apps cannot be uninstalled" });
    return;
  }

  const workspaceDir = deps.getWorkspaceDir();
  const userAppsDir = resolveUserAppsDir(deps);
  const fullReg = new CalcitePluginRegistry({ workspaceDir, userAppsDir, includeBuiltins: true });
  if (fullReg.get(appId)?.source === "builtin") {
    deps.sendJson(403, { error: "cannot_uninstall_builtin", appId, message: "Built-in apps cannot be uninstalled" });
    return;
  }

  const located = locateInstalledAppDir(workspaceDir, userAppsDir, appId);
  if (!located) {
    deps.sendJson(404, { error: "app_not_found", appId });
    return;
  }

  const expectedRoot = located.source === "workspace" ? join(workspaceDir, ".calcite", "apps") : userAppsDir;
  try {
    const realRoot = realpathSync(expectedRoot);
    const realTarget = realpathSync(located.dir);
    if (realTarget === realRoot) {
      deps.sendJson(403, { error: "forbidden_path", message: "Refusing to remove apps root directory" });
      return;
    }
    resolveWithin(realRoot, realTarget);
  } catch (err) {
    deps.sendJson(403, { error: "forbidden_path", message: err instanceof Error ? err.message : String(err) });
    return;
  }

  try {
    rmSync(located.dir, { recursive: true, force: true });
  } catch (err) {
    deps.sendJson(500, { error: "uninstall_failed", message: err instanceof Error ? err.message : String(err) });
    return;
  }

  // Refresh registry view to ensure disk removal is reflected cleanly
  const refreshedReg = new CalcitePluginRegistry({ workspaceDir, userAppsDir, includeBuiltins: false });
  deps.sendJson(200, {
    ok: true,
    appId,
    deletedId: appId,
    source: located.source,
    removedDir: located.dir,
    remainingCustomCount: refreshedReg.list().length,
  });
}

export function handleServeAppUiAsset(
  res: ServerResponse,
  appId: string,
  rawAssetPath: string,
  ticketParam: string | null,
  deps: AppPackageHttpDeps,
): void {
  if (!deps.checkOrigin()) { deps.sendJson(403, { error: "forbidden_origin" }); return; }
  if (!deps.checkBearer() && !verifyAppUiTicket(ticketParam, appId)) {
    deps.sendJson(401, { error: "unauthorized" });
    return;
  }

  let decodedAsset: string;
  try { decodedAsset = decodeURIComponent(rawAssetPath); } catch { deps.sendJson(400, { error: "invalid_path" }); return; }
  const rawNorm = decodedAsset.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!rawNorm || rawNorm.includes("\0") || rawNorm.split("/").includes("..")) {
    deps.sendJson(403, { error: "forbidden_path" });
    return;
  }
  try { assertSafeRelativePath(rawNorm, "asset"); } catch { deps.sendJson(403, { error: "forbidden_path" }); return; }

  const normAsset = rawNorm.replace(/^ui\/+/i, "") || "index.html";
  if (normAsset.includes("\0") || normAsset.split("/").includes("..")) {
    deps.sendJson(403, { error: "forbidden_path" });
    return;
  }
  try { assertSafeRelativePath(normAsset, "asset"); } catch { deps.sendJson(403, { error: "forbidden_path" }); return; }

  const located = locateInstalledAppDir(deps.getWorkspaceDir(), resolveUserAppsDir(deps), appId);
  if (!located) { deps.sendJson(404, { error: "app_not_found", appId }); return; }

  const uiRoot = join(located.dir, "ui");
  if (!existsSync(uiRoot)) { deps.sendJson(404, { error: "ui_not_found", appId }); return; }

  let targetAbs: string;
  try {
    targetAbs = resolveWithin(uiRoot, normAsset);
    if (!existsSync(targetAbs)) { deps.sendJson(404, { error: "asset_not_found", asset: normAsset }); return; }
    resolveWithin(realpathSync(uiRoot), realpathSync(targetAbs));
    if (!statSync(targetAbs).isFile()) { deps.sendJson(404, { error: "asset_not_found" }); return; }
  } catch {
    deps.sendJson(403, { error: "forbidden_path" });
    return;
  }

  const content = readFileSync(targetAbs);
  res.writeHead(200, {
    "content-type": UI_MIME_TYPES[extname(targetAbs).toLowerCase()] ?? "application/octet-stream",
    "content-length": String(content.length),
    "content-security-policy": APP_UI_CSP,
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  });
  res.end(content);
}
