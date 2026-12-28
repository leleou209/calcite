/**
 * Route B Stage 1 · Daemon Plugin Host HTTP Service (`/api/plugins*`).
 *
 * Exposes authenticated daemon HTTP endpoints without expanding `RPC_V2_METHODS` (stays 253)
 * and without touching `bootstrap.ts`:
 * - `GET  /api/plugins`                    → discover plugins + permissions + trust + CLI probes
 * - `POST /api/plugins/trust`              → persist workspace trust allowlist (`.calcite/plugins/trust.json`)
 * - `POST /api/plugins/import-vscode-mcp`  → parse `.vscode/mcp.json` safely (optional `apply: true` via `tools.upsert_mcp`)
 * - `POST /api/plugins/import-vscode-theme`→ map VS Code Color Theme JSON to Calcite CSS tokens
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename } from "node:path";
import {
  BUILTIN_CALCITE_APPS,
  assertSafeRelativePath,
  resolveWithin,
  type ExternalAgentProbeResult,
} from "@calcite/contract";
import {
  CalcitePluginRegistry,
  mapVsCodeThemeToCalciteTokens,
  parseVsCodeMcpConfig,
  probeExternalAgent,
} from "@calcite/node-agent";
import {
  handleInstallAppPkg,
  handleIssueAppUiTicket,
  handlePackApp,
  handleScaffoldApp,
  handleServeAppUiAsset,
  handleUninstallApp,
} from "../apps/app-package-service.ts";
import { isPlainRecord, readJsonBody } from "../http-body-utils.ts";

const MAX_PLUGIN_BODY_BYTES = 512 * 1024;
const PLUGIN_PROBE_TIMEOUT_MS = 2_000;
const PLUGIN_PROBE_CACHE_TTL_MS = 15_000;
const FORBIDDEN_IMPORT_RE = /(?:^|\/)(?:\.git|auth\.json|models-store\.json|daemon\.lock)(?:\/|$)/i;

const probeResultCache = new Map<string, { result: ExternalAgentProbeResult; expiresAt: number }>();
const probeInflight = new Map<string, Promise<ExternalAgentProbeResult>>();

function probeCacheKey(workspaceDir: string, command: string, probeArgs?: readonly string[]): string {
  const args = probeArgs && probeArgs.length > 0 ? probeArgs : ["--version"];
  return `${workspaceDir}\0${command.trim()}\0${args.join("\0")}`;
}

function invalidateProbeCacheForWorkspace(workspaceDir: string): void {
  const prefix = `${workspaceDir}\0`;
  for (const key of probeResultCache.keys()) {
    if (key.startsWith(prefix)) probeResultCache.delete(key);
  }
}

async function probeExternalAgentCached(
  workspaceDir: string,
  command: string,
  probeArgs?: readonly string[],
  opts: { timeoutMs?: number; bypassCache?: boolean } = {},
): Promise<ExternalAgentProbeResult> {
  const effectiveArgs = probeArgs && probeArgs.length > 0 ? probeArgs : ["--version"];
  const key = probeCacheKey(workspaceDir, command, effectiveArgs);
  const now = Date.now();
  if (!opts.bypassCache) {
    const cached = probeResultCache.get(key);
    if (cached && cached.expiresAt > now) {
      return { ...cached.result };
    }
    const inflight = probeInflight.get(key);
    if (inflight) {
      return { ...(await inflight) };
    }
  }
  const work = probeExternalAgent(command, effectiveArgs, {
    timeoutMs: opts.timeoutMs ?? PLUGIN_PROBE_TIMEOUT_MS,
  }).then((res) => {
    probeResultCache.set(key, { result: res, expiresAt: Date.now() + PLUGIN_PROBE_CACHE_TTL_MS });
    return res;
  });
  if (!opts.bypassCache) {
    probeInflight.set(key, work);
  }
  try {
    return { ...(await work) };
  } finally {
    if (probeInflight.get(key) === work) {
      probeInflight.delete(key);
    }
  }
}

function shouldSkipProbes(req: IncomingMessage): boolean {
  try {
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const raw = parsedUrl.searchParams.get("probe");
    return raw === "0" || raw === "false";
  } catch {
    return false;
  }
}
const SHELL_METACHAR_RE = /[;&|`$<>!%^"'(){}[\]*?~#\r\n\0]/;
const SAFE_BARE_CMD_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_PROBE_ARGS = new Set(["--version", "-v", "-V", "version", "--help", "-h", "help"]);
const FORBIDDEN_PROBE_BINARIES = new Set([
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "sh",
  "bash",
  "zsh",
  "fish",
  "wscript",
  "wscript.exe",
  "cscript",
  "cscript.exe",
  "mshta",
  "mshta.exe",
  "rundll32",
  "rundll32.exe",
  "regsvr32",
  "regsvr32.exe",
]);

function createPluginRegistry(workspaceDir: string): CalcitePluginRegistry {
  const userAppsDir = process.env.CALCITE_USER_APPS_DIR?.trim() || undefined;
  return new CalcitePluginRegistry({
    workspaceDir,
    ...(userAppsDir
      ? { userAppsDir }
      : { includeUserDir: !process.env.NODE_TEST_CONTEXT }),
  });
}

function validateSafeCliCommand(command: string): { ok: true } | { ok: false; message: string } {
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > 260) {
    return { ok: false, message: "command must be a non-empty string up to 260 chars" };
  }
  if (SHELL_METACHAR_RE.test(trimmed) || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, message: "command contains forbidden shell metacharacters or control characters" };
  }
  const hasSep = /[\\/]/.test(trimmed);
  if (!hasSep && !SAFE_BARE_CMD_RE.test(trimmed)) {
    return { ok: false, message: "bare command must be a single executable token without spaces or special characters" };
  }
  if (hasSep && !/^(?:[A-Za-z]:[\\/]|\/)/.test(trimmed)) {
    return { ok: false, message: "path-based command must be an absolute path" };
  }
  const baseName = basename(trimmed.replace(/\\/g, "/")).toLowerCase();
  if (!baseName || FORBIDDEN_PROBE_BINARIES.has(baseName)) {
    return { ok: false, message: `command "${baseName || trimmed}" is disallowed for CLI probing` };
  }
  return { ok: true };
}

function validateSafeProbeArgs(args: readonly string[]): { ok: true } | { ok: false; message: string } {
  if (args.length > 4) {
    return { ok: false, message: "probeArgs exceeds maximum length (4)" };
  }
  for (const arg of args) {
    if (SHELL_METACHAR_RE.test(arg) || !SAFE_PROBE_ARGS.has(arg)) {
      return { ok: false, message: `unsafe probe argument "${arg}" (only standard version/help flags allowed)` };
    }
  }
  return { ok: true };
}

export interface PluginHttpDeps {
  checkOrigin: () => boolean;
  checkBearer: () => boolean;
  sendJson: (status: number, body: unknown) => void;
  getWorkspaceDir: () => string;
  dispatchRpc?: (method: string, params: Record<string, unknown>) => Promise<unknown>;
}

async function handleListPlugins(req: IncomingMessage, deps: PluginHttpDeps): Promise<void> {
  const workspaceDir = deps.getWorkspaceDir();
  const registry = createPluginRegistry(workspaceDir);
  const plugins = shouldSkipProbes(req)
    ? registry.list()
    : await registry.listWithProbes((command, probeArgs) =>
        probeExternalAgentCached(workspaceDir, command, probeArgs, { timeoutMs: PLUGIN_PROBE_TIMEOUT_MS }),
      );
  deps.sendJson(200, {
    ok: true,
    workspaceDir,
    plugins,
    warnings: registry.getWarnings(),
  });
}

async function handleListApps(req: IncomingMessage, deps: PluginHttpDeps): Promise<void> {
  const workspaceDir = deps.getWorkspaceDir();
  const registry = createPluginRegistry(workspaceDir);
  const apps = shouldSkipProbes(req)
    ? registry.list()
    : await registry.listWithProbes((command, probeArgs) =>
        probeExternalAgentCached(workspaceDir, command, probeArgs, { timeoutMs: PLUGIN_PROBE_TIMEOUT_MS }),
      );
  deps.sendJson(200, {
    ok: true,
    workspaceDir,
    builtinApps: BUILTIN_CALCITE_APPS,
    apps,
    plugins: apps,
    cliOverrides: registry.getAllCommandOverrides(),
    warnings: registry.getWarnings(),
  });
}

async function handleCliProbe(req: IncomingMessage, deps: PluginHttpDeps): Promise<void> {
  const parsed = await readJsonBody(req, MAX_PLUGIN_BODY_BYTES);
  if (!parsed.ok) {
    deps.sendJson(parsed.status, { error: parsed.error });
    return;
  }
  const workspaceDir = deps.getWorkspaceDir();
  const runtimeId = typeof parsed.value.runtimeId === "string" ? parsed.value.runtimeId.trim() : "";
  const explicitCmd = typeof parsed.value.command === "string" ? parsed.value.command.trim() : "";
  const registry = createPluginRegistry(workspaceDir);
  if (runtimeId) {
    const matched = registry.findAgentRuntime(runtimeId);
    if (matched && matched.plugin.requiresTrust && !matched.plugin.trusted) {
      deps.sendJson(403, { error: "plugin_not_trusted", message: `Runtime "${runtimeId}" belongs to untrusted plugin "${matched.plugin.manifest.id}"` });
      return;
    }
  }
  const command = explicitCmd || (runtimeId ? registry.getCommandOverride(runtimeId) || runtimeId : "");
  if (!command) {
    deps.sendJson(400, { error: "invalid_params", message: "command or runtimeId is required" });
    return;
  }
  const cmdCheck = validateSafeCliCommand(command);
  if (!cmdCheck.ok) {
    deps.sendJson(400, { error: "invalid_command", message: cmdCheck.message });
    return;
  }
  const probeArgs = Array.isArray(parsed.value.probeArgs)
    ? parsed.value.probeArgs.filter((s): s is string => typeof s === "string" && s.length > 0)
    : ["--version"];
  const argsCheck = validateSafeProbeArgs(probeArgs);
  if (!argsCheck.ok) {
    deps.sendJson(400, { error: "invalid_probe_args", message: argsCheck.message });
    return;
  }
  const probe = await probeExternalAgentCached(workspaceDir, command, probeArgs, {
    timeoutMs: 4_000,
    bypassCache: true,
  });
  deps.sendJson(200, { ok: true, runtimeId: runtimeId || undefined, command, probe });
}

async function handleCliOverride(req: IncomingMessage, deps: PluginHttpDeps): Promise<void> {
  const parsed = await readJsonBody(req, MAX_PLUGIN_BODY_BYTES);
  if (!parsed.ok) {
    deps.sendJson(parsed.status, { error: parsed.error });
    return;
  }
  const runtimeId = typeof parsed.value.runtimeId === "string" ? parsed.value.runtimeId.trim() : "";
  const command = typeof parsed.value.command === "string" ? parsed.value.command.trim() : "";
  if (!runtimeId) {
    deps.sendJson(400, { error: "invalid_params", message: "runtimeId is required" });
    return;
  }
  if (command) {
    const cmdCheck = validateSafeCliCommand(command);
    if (!cmdCheck.ok) {
      deps.sendJson(400, { error: "invalid_override", message: cmdCheck.message });
      return;
    }
  }
  const workspaceDir = deps.getWorkspaceDir();
  const registry = createPluginRegistry(workspaceDir);
  try {
    const cliOverrides = registry.setCommandOverride(runtimeId, command || null);
    const effectiveCmd = cliOverrides[runtimeId] || runtimeId;
    invalidateProbeCacheForWorkspace(workspaceDir);
    const probe = await probeExternalAgentCached(workspaceDir, effectiveCmd, ["--version"], {
      timeoutMs: 4_000,
      bypassCache: true,
    });
    deps.sendJson(200, { ok: true, runtimeId, command: effectiveCmd, cliOverrides, probe });
  } catch (err) {
    deps.sendJson(400, { error: "invalid_override", message: err instanceof Error ? err.message : String(err) });
  }
}

async function handleSetTrust(req: IncomingMessage, deps: PluginHttpDeps): Promise<void> {
  const parsed = await readJsonBody(req, MAX_PLUGIN_BODY_BYTES);
  if (!parsed.ok) {
    deps.sendJson(parsed.status, { error: parsed.error });
    return;
  }
  const rawId =
    typeof parsed.value.appId === "string" && parsed.value.appId.trim()
      ? parsed.value.appId
      : parsed.value.pluginId;
  const pluginId = typeof rawId === "string" ? rawId.trim() : "";
  const trusted = parsed.value.trusted;
  if (!pluginId || typeof trusted !== "boolean") {
    deps.sendJson(400, {
      error: "invalid_params",
      message: 'Required fields: "appId" or "pluginId" (non-empty string) and "trusted" (boolean)',
    });
    return;
  }
  const workspaceDir = deps.getWorkspaceDir();
  const registry = createPluginRegistry(workspaceDir);
  try {
    const plugin = registry.setTrusted(pluginId, trusted);
    invalidateProbeCacheForWorkspace(workspaceDir);
    deps.sendJson(200, { ok: true, appId: pluginId, pluginId, trusted: plugin.trusted, app: plugin, plugin });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status = message.includes("plugin_not_found") ? 404 : 400;
    deps.sendJson(status, { error: status === 404 ? "plugin_not_found" : "trust_update_failed", message });
  }
}

async function handleImportVsCodeMcp(req: IncomingMessage, deps: PluginHttpDeps): Promise<void> {
  const parsed = await readJsonBody(req, MAX_PLUGIN_BODY_BYTES);
  if (!parsed.ok) {
    deps.sendJson(parsed.status, { error: parsed.error });
    return;
  }
  const body = parsed.value;
  const workspaceDir = deps.getWorkspaceDir();
  let rawText: string;
  let sourcePath: string | undefined;

  if (typeof body.content === "string") {
    rawText = body.content;
  } else {
    const relPath = typeof body.path === "string" && body.path.trim() ? body.path.trim() : ".vscode/mcp.json";
    const normRel = relPath.replace(/\\/g, "/");
    if (FORBIDDEN_IMPORT_RE.test(normRel) || normRel.includes(".calcite/agent")) {
      deps.sendJson(403, { error: "forbidden_path", message: `Refused to read protected path: ${relPath}` });
      return;
    }
    try {
      assertSafeRelativePath(normRel, "path");
    } catch (err) {
      deps.sendJson(400, { error: "invalid_path", message: err instanceof Error ? err.message : String(err) });
      return;
    }
    let absPath: string;
    try {
      absPath = resolveWithin(workspaceDir, normRel);
    } catch {
      deps.sendJson(403, { error: "forbidden_path", message: "Path escapes workspace root" });
      return;
    }
    if (!existsSync(absPath)) {
      deps.sendJson(404, { error: "file_not_found", path: normRel });
      return;
    }
    try {
      const realRoot = realpathSync(workspaceDir);
      const realTarget = realpathSync(absPath);
      resolveWithin(realRoot, realTarget);
      rawText = readFileSync(realTarget, "utf8");
      sourcePath = normRel;
    } catch (err) {
      deps.sendJson(403, { error: "forbidden_path", message: err instanceof Error ? err.message : String(err) });
      return;
    }
  }

  let importResult;
  try {
    importResult = parseVsCodeMcpConfig(rawText);
  } catch (err) {
    deps.sendJson(400, {
      error: "invalid_vscode_mcp_json",
      message: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  const apply = body.apply === true;
  const appliedIds: string[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];

  if (apply && deps.dispatchRpc) {
    for (const srv of importResult.servers) {
      const payload: Record<string, unknown> = {
        id: srv.id,
        name: srv.name,
        transport: srv.transport,
        enabled: true,
        description: `Imported from ${sourcePath ?? ".vscode/mcp.json"}`,
        ...(srv.command ? { command: srv.command } : {}),
        ...(srv.args ? { args: srv.args } : {}),
        ...(srv.url ? { url: srv.url } : {}),
        ...(srv.env ? { env: srv.env } : {}),
        ...(srv.headers ? { headers: srv.headers } : {}),
      };
      try {
        const rpcRes = (await deps.dispatchRpc("tools.upsert_mcp", payload)) as
          | { error?: { message?: string } }
          | undefined;
        if (rpcRes && typeof rpcRes === "object" && "error" in rpcRes && rpcRes.error) {
          skipped.push({ id: srv.id, reason: rpcRes.error.message ?? "upsert_failed" });
        } else {
          appliedIds.push(srv.id);
        }
      } catch (err) {
        skipped.push({ id: srv.id, reason: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  deps.sendJson(200, {
    ok: true,
    ...(sourcePath ? { path: sourcePath } : {}),
    ...importResult,
    applied: apply,
    appliedCount: appliedIds.length,
    appliedIds,
    skipped,
  });
}

async function handleImportVsCodeTheme(req: IncomingMessage, deps: PluginHttpDeps): Promise<void> {
  const parsed = await readJsonBody(req, MAX_PLUGIN_BODY_BYTES);
  if (!parsed.ok) {
    deps.sendJson(parsed.status, { error: parsed.error });
    return;
  }
  const rawContent = parsed.value.content;
  if (typeof rawContent !== "string" && !isPlainRecord(rawContent)) {
    deps.sendJson(400, {
      error: "invalid_params",
      message: 'Required field "content" must be a JSON string or VS Code theme object',
    });
    return;
  }
  try {
    const mapped = mapVsCodeThemeToCalciteTokens(rawContent);
    deps.sendJson(200, { ok: true, ...mapped });
  } catch (err) {
    deps.sendJson(400, {
      error: "invalid_vscode_theme_json",
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

const APP_UI_ROUTE_RE = /^\/api\/apps\/([^/]+)\/ui\/(.+)$/;
const APP_ID_ROUTE_RE = /^\/api\/apps\/([^/]+)$/;

/** Route dispatcher for authenticated `/api/apps*`, `/api/mcp/import-config`, and legacy `/api/plugins*` endpoints. */
export async function handlePluginHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  deps: PluginHttpDeps,
): Promise<void> {
  // Static sandboxed UI assets for self-authored apps allow Bearer OR short-lived `?ticket=` (for iframe src)
  const uiMatch = APP_UI_ROUTE_RE.exec(path);
  if (uiMatch) {
    if (req.method !== "GET") {
      deps.sendJson(405, { error: "method_not_allowed" });
      return;
    }
    let ticketParam: string | null = null;
    try {
      const parsedUrl = new URL(req.url ?? path, "http://127.0.0.1");
      ticketParam = parsedUrl.searchParams.get("ticket");
    } catch (err) {
      console.debug("[plugin-host-service] failed to parse UI ticket query:", err);
    }
    let appId: string;
    try {
      appId = decodeURIComponent(uiMatch[1]!);
    } catch {
      deps.sendJson(400, { error: "invalid_app_id" });
      return;
    }
    handleServeAppUiAsset(res, appId, uiMatch[2]!, ticketParam, deps);
    return;
  }

  if (!deps.checkOrigin()) {
    deps.sendJson(403, { error: "forbidden_origin" });
    return;
  }
  if (!deps.checkBearer()) {
    deps.sendJson(401, { error: "unauthorized" });
    return;
  }

  if (path === "/api/apps") {
    if (req.method !== "GET") {
      deps.sendJson(405, { error: "method_not_allowed" });
      return;
    }
    await handleListApps(req, deps);
    return;
  }
  if (path === "/api/apps/trust") {
    if (req.method !== "POST") {
      deps.sendJson(405, { error: "method_not_allowed" });
      return;
    }
    await handleSetTrust(req, deps);
    return;
  }
  if (path === "/api/apps/scaffold") {
    if (req.method !== "POST") {
      deps.sendJson(405, { error: "method_not_allowed" });
      return;
    }
    await handleScaffoldApp(req, deps);
    invalidateProbeCacheForWorkspace(deps.getWorkspaceDir());
    return;
  }
  if (path === "/api/apps/pack") {
    if (req.method !== "POST") {
      deps.sendJson(405, { error: "method_not_allowed" });
      return;
    }
    await handlePackApp(req, deps);
    return;
  }
  if (path === "/api/apps/install-pkg") {
    if (req.method !== "POST") {
      deps.sendJson(405, { error: "method_not_allowed" });
      return;
    }
    await handleInstallAppPkg(req, deps);
    invalidateProbeCacheForWorkspace(deps.getWorkspaceDir());
    return;
  }
  if (path === "/api/apps/ui-ticket") {
    if (req.method !== "POST") {
      deps.sendJson(405, { error: "method_not_allowed" });
      return;
    }
    await handleIssueAppUiTicket(req, deps);
    return;
  }
  if (path === "/api/apps/cli-probe") {
    if (req.method !== "POST") {
      deps.sendJson(405, { error: "method_not_allowed" });
      return;
    }
    await handleCliProbe(req, deps);
    return;
  }
  if (path === "/api/apps/cli-override") {
    if (req.method !== "POST") {
      deps.sendJson(405, { error: "method_not_allowed" });
      return;
    }
    await handleCliOverride(req, deps);
    return;
  }
  const appIdMatch = APP_ID_ROUTE_RE.exec(path);
  if (appIdMatch) {
    if (req.method !== "DELETE") {
      deps.sendJson(405, { error: "method_not_allowed" });
      return;
    }
    let appId: string;
    try {
      appId = decodeURIComponent(appIdMatch[1]!);
    } catch {
      deps.sendJson(400, { error: "invalid_app_id" });
      return;
    }
    handleUninstallApp(appId, deps);
    invalidateProbeCacheForWorkspace(deps.getWorkspaceDir());
    return;
  }
  if (path === "/api/mcp/import-config") {
    if (req.method !== "POST") {
      deps.sendJson(405, { error: "method_not_allowed" });
      return;
    }
    await handleImportVsCodeMcp(req, deps);
    return;
  }
  if (path === "/api/plugins") {
    if (req.method !== "GET") {
      deps.sendJson(405, { error: "method_not_allowed" });
      return;
    }
    await handleListPlugins(req, deps);
    return;
  }
  if (path === "/api/plugins/trust") {
    if (req.method !== "POST") {
      deps.sendJson(405, { error: "method_not_allowed" });
      return;
    }
    await handleSetTrust(req, deps);
    return;
  }
  if (path === "/api/plugins/import-vscode-mcp") {
    if (req.method !== "POST") {
      deps.sendJson(405, { error: "method_not_allowed" });
      return;
    }
    await handleImportVsCodeMcp(req, deps);
    return;
  }
  if (path === "/api/plugins/import-vscode-theme") {
    if (req.method !== "POST") {
      deps.sendJson(405, { error: "method_not_allowed" });
      return;
    }
    await handleImportVsCodeTheme(req, deps);
    return;
  }
  deps.sendJson(404, { error: "not_found", path });
}
