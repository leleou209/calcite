/**
 * Stage K3 · Daemon Open-Standard LSP HTTP Service (`/api/lsp/*`).
 *
 * Exposes authenticated daemon HTTP endpoints without expanding `RPC_V2_METHODS` (stays 253):
 * - `GET  /api/lsp/status`       → built-in zero-install providers + probed external stdio LSP servers
 * - `POST /api/lsp/diagnostics`  → real syntax/semantic diagnostics (`typescript` / `json` / `markdown`)
 * - `POST /api/lsp/hover`        → real type signature & JSDoc hover
 * - `POST /api/lsp/definition`   → real workspace-relative Go-to-Definition locations
 * - `POST /api/lsp/completions`  → ranked semantic completion items
 */
import { existsSync, lstatSync, realpathSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { assertSafeRelativePath, resolveWithin } from "@calcite/contract";
import { WorkspaceLspManager } from "@calcite/node-agent";
import { readJsonBody } from "../http-body-utils.ts";

const MAX_LSP_BODY_BYTES = 2 * 1024 * 1024;
const MAX_CACHED_MANAGERS = 8;
const FORBIDDEN_LSP_SEGMENTS = new Set([
  ".git",
  "auth.json",
  "models-store.json",
  "daemon.lock",
  ".env",
  ".npmrc",
  ".netrc",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
]);
const FORBIDDEN_LSP_EXTS = new Set([".pem", ".key", ".p12", ".pfx", ".jks"]);
const ALLOWED_CALCITE_LSP_SUBDIRS = new Set(["tables", "apps"]);

function normalizeLspSegment(seg: string): string {
  return seg.replace(/[. ]+$/, "").toLowerCase();
}

export function isForbiddenLspPath(relPath: string): boolean {
  const segs = relPath
    .split(/[\\/]+/)
    .filter(Boolean)
    .map(normalizeLspSegment);
  if (segs.length === 0) return true;

  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i]!;
    if (FORBIDDEN_LSP_SEGMENTS.has(seg)) return true;
    if (seg.startsWith(".env.") && seg !== ".env.example") return true;
    const dotIdx = seg.lastIndexOf(".");
    if (dotIdx > 0 && FORBIDDEN_LSP_EXTS.has(seg.slice(dotIdx))) return true;
    if (seg === ".calcite") {
      // Allow ONLY non-secret workspace data paths `.calcite/tables/*` and `.calcite/apps/*`
      if (i !== 0 || segs.length < 3 || !ALLOWED_CALCITE_LSP_SUBDIRS.has(segs[1]!)) {
        return true;
      }
    }
  }
  return false;
}

export interface LspHttpDeps {
  checkOrigin: () => boolean;
  checkBearer: () => boolean;
  sendJson: (status: number, body: unknown) => void;
  getWorkspaceDir: () => string;
}

const managerCache = new Map<string, WorkspaceLspManager>();

function getManagerForWorkspace(workspaceDir: string): WorkspaceLspManager {
  const resolved = resolve(workspaceDir);
  const key = existsSync(resolved) ? realpathSync(resolved) : resolved;
  const cached = managerCache.get(key);
  if (cached) {
    // LRU touch
    managerCache.delete(key);
    managerCache.set(key, cached);
    return cached;
  }
  if (managerCache.size >= MAX_CACHED_MANAGERS) {
    const oldestKey = managerCache.keys().next().value;
    if (oldestKey !== undefined) {
      managerCache.get(oldestKey)?.dispose();
      managerCache.delete(oldestKey);
    }
  }
  const created = new WorkspaceLspManager(key);
  managerCache.set(key, created);
  return created;
}

/** 释放所有工作区 LSP 管理器与潜在外部子进程（供 Daemon 优雅关闭时调用）。 */
export function disposeAllLspManagers(): void {
  for (const mgr of managerCache.values()) {
    try {
      mgr.dispose();
    } catch (err) {
      console.debug("[lsp-http-service] manager dispose error:", err);
    }
  }
  managerCache.clear();
}

function resolveSafeLspPath(
  workspaceDir: string,
  rawPath: unknown,
): { ok: true; relPath: string } | { ok: false; status: number; error: string; message: string } {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    return { ok: false, status: 400, error: "invalid_path", message: 'Required field "path" must be a non-empty string' };
  }
  const normalized = rawPath.trim().replace(/\\/g, "/");
  if (normalized.includes("\0") || isAbsolute(normalized) || /^[a-zA-Z]:/.test(normalized)) {
    return { ok: false, status: 400, error: "invalid_path", message: "Path must be workspace-relative" };
  }
  try {
    assertSafeRelativePath(normalized, "lsp.path");
  } catch (err) {
    return {
      ok: false,
      status: 400,
      error: "invalid_path",
      message: err instanceof Error ? err.message : "Invalid relative path",
    };
  }
  if (isForbiddenLspPath(normalized)) {
    return { ok: false, status: 403, error: "forbidden_path", message: "Access to protected path is denied" };
  }

  const wsResolved = resolve(workspaceDir);
  const wsReal = existsSync(wsResolved) ? realpathSync(wsResolved) : wsResolved;
  const candidate = resolve(wsReal, normalized);
  try {
    resolveWithin(wsReal, candidate);
  } catch {
    return { ok: false, status: 403, error: "forbidden_path", message: "Path escapes workspace root" };
  }

  // Symlink containment check on target or nearest existing ancestor
  let probe = candidate;
  while (!existsSync(probe)) {
    try {
      if (lstatSync(probe).isSymbolicLink()) {
        return { ok: false, status: 403, error: "forbidden_path", message: "Dangling symlink denied" };
      }
    } catch {
      /* ENOENT */
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (existsSync(probe)) {
    const realProbe = realpathSync(probe);
    try {
      if (realProbe !== wsReal) resolveWithin(wsReal, realProbe);
    } catch {
      return { ok: false, status: 403, error: "forbidden_path", message: "Symlink target escapes workspace root" };
    }
    const tail = relative(probe, candidate);
    const effectiveTarget = tail ? resolve(realProbe, tail) : realProbe;
    try {
      resolveWithin(wsReal, effectiveTarget);
    } catch {
      return { ok: false, status: 403, error: "forbidden_path", message: "Symlink target escapes workspace root" };
    }
    const relFromWs = relative(wsReal, effectiveTarget).replace(/\\/g, "/");
    if (relFromWs && isForbiddenLspPath(relFromWs)) {
      return { ok: false, status: 403, error: "forbidden_path", message: "Access to protected path is denied" };
    }
  }
  return { ok: true, relPath: normalized };
}

function parsePosition(
  body: Record<string, unknown>,
): { ok: true; line: number; column: number } | { ok: false; message: string } {
  const line = body.line;
  const column = body.column;
  if (
    typeof line !== "number" ||
    !Number.isFinite(line) ||
    line < 1 ||
    typeof column !== "number" ||
    !Number.isFinite(column) ||
    column < 1
  ) {
    return { ok: false, message: 'Fields "line" and "column" must be positive numbers (1-based)' };
  }
  return { ok: true, line: Math.floor(line), column: Math.floor(column) };
}

/** Route dispatcher for authenticated `/api/lsp/*` daemon HTTP endpoints. */
export async function handleLspHttpRequest(
  req: IncomingMessage,
  _res: ServerResponse,
  path: string,
  deps: LspHttpDeps,
): Promise<void> {
  if (!deps.checkOrigin()) {
    deps.sendJson(403, { error: "forbidden_origin" });
    return;
  }
  if (!deps.checkBearer()) {
    deps.sendJson(401, { error: "unauthorized" });
    return;
  }

  const workspaceDir = deps.getWorkspaceDir();
  const manager = getManagerForWorkspace(workspaceDir);

  if (path === "/api/lsp/status") {
    if (req.method !== "GET") {
      deps.sendJson(405, { error: "method_not_allowed" });
      return;
    }
    const status = manager.getStatus();
    deps.sendJson(200, { ok: true, ...status });
    return;
  }

  if (
    path !== "/api/lsp/diagnostics" &&
    path !== "/api/lsp/hover" &&
    path !== "/api/lsp/definition" &&
    path !== "/api/lsp/completions" &&
    path !== "/api/lsp/symbols" &&
    path !== "/api/lsp/references" &&
    path !== "/api/lsp/rename"
  ) {
    deps.sendJson(404, { error: "not_found", path });
    return;
  }

  if (req.method !== "POST") {
    deps.sendJson(405, { error: "method_not_allowed" });
    return;
  }

  const parsed = await readJsonBody(req, MAX_LSP_BODY_BYTES);
  if (!parsed.ok) {
    deps.sendJson(parsed.status, { error: parsed.error });
    return;
  }
  const body = parsed.value;
  const pathCheck = resolveSafeLspPath(workspaceDir, body.path);
  if (!pathCheck.ok) {
    deps.sendJson(pathCheck.status, { error: pathCheck.error, message: pathCheck.message });
    return;
  }
  const content = typeof body.content === "string" ? body.content : undefined;

  if (path === "/api/lsp/diagnostics") {
    const res = await manager.getDiagnostics(pathCheck.relPath, content);
    deps.sendJson(200, { ok: true, path: pathCheck.relPath, provider: res.provider, diagnostics: res.diagnostics });
    return;
  }
  if (path === "/api/lsp/symbols") {
    const symbols = await manager.getDocumentSymbols(pathCheck.relPath, content);
    deps.sendJson(200, { ok: true, path: pathCheck.relPath, symbols });
    return;
  }

  const pos = parsePosition(body);
  if (!pos.ok) {
    deps.sendJson(400, { error: "invalid_position", message: pos.message });
    return;
  }

  if (path === "/api/lsp/hover") {
    const hover = await manager.getHover(pathCheck.relPath, pos.line, pos.column, content);
    deps.sendJson(200, { ok: true, path: pathCheck.relPath, hover });
    return;
  }
  if (path === "/api/lsp/definition") {
    const locations = await manager.getDefinition(pathCheck.relPath, pos.line, pos.column, content);
    deps.sendJson(200, { ok: true, path: pathCheck.relPath, locations });
    return;
  }
  if (path === "/api/lsp/references") {
    const references = await manager.getReferences(pathCheck.relPath, pos.line, pos.column, content);
    deps.sendJson(200, { ok: true, path: pathCheck.relPath, references });
    return;
  }
  if (path === "/api/lsp/rename") {
    const newName = typeof body.newName === "string" ? body.newName.trim() : "";
    if (!newName) {
      deps.sendJson(400, { error: "invalid_new_name", message: 'Required field "newName" must be a non-empty string' });
      return;
    }
    try {
      const result = await manager.renameSymbol(pathCheck.relPath, pos.line, pos.column, newName, content, body.apply === true);
      deps.sendJson(200, { ok: true, path: pathCheck.relPath, ...result });
    } catch (err) {
      deps.sendJson(400, { error: "rename_failed", message: err instanceof Error ? err.message : String(err) });
    }
    return;
  }
  const items = await manager.getCompletions(pathCheck.relPath, pos.line, pos.column, content);
  deps.sendJson(200, { ok: true, path: pathCheck.relPath, items });
}
