/**
 * @calcite/node-agent —— Plugin Spec v1 注册表、权限信任门禁、`.vscode/mcp.json` 与 VS Code 主题导入器。
 *
 * 安全约束：
 * - 绝不读取宿主机 `~/.calcite/agent/*` 凭证目录；
 * - 声明 `exec` / `fs:write` 权限的工作区或用户目录第三方插件默认未信任，调用前强制 fail-loud（`PLUGIN_NOT_TRUSTED`）；
 * - `.vscode/mcp.json` 中的 `${input:...}` / `${env:...}` 占位符仅作结构化记录，永不读取宿主机明文环境变量。
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  BUILTIN_EXTERNAL_AGENT_PLUGIN_MANIFESTS,
  type CalcitePluginAgentRuntimeContribution,
  type CalcitePluginManifest,
  type CalcitePluginPermission,
  type CalcitePluginRecord,
  type ExternalAgentProbeResult,
  type VsCodeMcpImportResult,
  type VsCodeMcpServerDescriptor,
} from "@calcite/contract";

export const PLUGIN_NOT_TRUSTED_CODE = "PLUGIN_NOT_TRUSTED" as const;

const VALID_PERMISSIONS: ReadonlySet<string> = new Set<CalcitePluginPermission>([
  "fs:read",
  "fs:write",
  "exec",
  "network",
  "secret",
  "ui:surface",
]);

const VALID_APP_KINDS: ReadonlySet<string> = new Set(["builtin", "user", "workspace"]);
const VALID_APP_CATEGORIES: ReadonlySet<string> = new Set(["core", "editor", "manager", "agent", "tool", "theme"]);
const VALID_SURFACE_ROLES: ReadonlySet<string> = new Set(["canvas", "editor", "manager", "tool", "console", "assistant", "inspector"]);
const VALID_SURFACE_SLOTS: ReadonlySet<string> = new Set(["main", "left", "right", "bottom", "floating"]);

const HIGH_RISK_PERMISSIONS: ReadonlySet<CalcitePluginPermission> = new Set([
  "exec",
  "fs:write",
  "secret",
]);

export class PluginNotTrustedError extends Error {
  readonly code = PLUGIN_NOT_TRUSTED_CODE;
  readonly pluginId: string;
  readonly permissions: readonly CalcitePluginPermission[];

  constructor(pluginId: string, permissions: readonly CalcitePluginPermission[]) {
    super(
      `${PLUGIN_NOT_TRUSTED_CODE}: Plugin "${pluginId}" requests high-risk permissions (${permissions.join(", ")}) and has not been explicitly trusted in .calcite/plugins/trust.json`,
    );
    this.name = "PluginNotTrustedError";
    this.pluginId = pluginId;
    this.permissions = permissions;
  }
}

interface PluginTrustStoreFile {
  schemaVersion: 1;
  trusted: Record<string, boolean>;
  updatedAt: number;
}

interface CliOverridesStoreFile {
  schemaVersion: 1;
  overrides: Record<string, string>;
  updatedAt: number;
}

export interface CalcitePluginRegistryOptions {
  workspaceDir: string;
  /** 可选自定义用户级插件目录（默认仅在 `includeUserDir: true` 时读取 `~/.calcite/plugins`）。 */
  userPluginsDir?: string;
  /** 可选自定义用户级 App Spec v2 目录（默认仅在 `includeUserDir: true` 时读取 `~/.calcite/apps`）。 */
  userAppsDir?: string;
  /** 是否扫描 `~/.calcite/plugins` 与 `~/.calcite/apps`（默认 false，确保测试隔离；生产宿主可传 true）。 */
  includeUserDir?: boolean;
  /** 是否加载官方内置插件（如 `builtin:codex-agent`，默认 true）。 */
  includeBuiltins?: boolean;
  /** 可选额外内置插件清单（测试或扩展用）。 */
  extraBuiltins?: readonly CalcitePluginManifest[];
}

export interface PluginDiscoveryWarning {
  path: string;
  message: string;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function pluginRequiresTrust(permissions: readonly CalcitePluginPermission[]): boolean {
  return permissions.some((p) => HIGH_RISK_PERMISSIONS.has(p));
}

function validateManifest(
  raw: unknown,
  fallbackMeta?: { name?: string; version?: string; description?: string },
): { ok: true; manifest: CalcitePluginManifest } | { ok: false; reason: string } {
  if (!isPlainRecord(raw)) return { ok: false, reason: "manifest root must be an object" };
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const name =
    typeof raw.name === "string" && raw.name.trim()
      ? raw.name.trim()
      : (fallbackMeta?.name?.trim() ?? "");
  const version =
    typeof raw.version === "string" && raw.version.trim()
      ? raw.version.trim()
      : (fallbackMeta?.version?.trim() ?? "");
  const apiVersion = raw.apiVersion;

  if (!id) return { ok: false, reason: "missing non-empty manifest.id" };
  if (!name) return { ok: false, reason: `plugin "${id}" missing non-empty manifest.name` };
  if (!version) return { ok: false, reason: `plugin "${id}" missing non-empty manifest.version` };
  if (apiVersion !== "1" && apiVersion !== "2") {
    return {
      ok: false,
      reason: `plugin "${id}" unsupported apiVersion "${String(apiVersion)}" (expected "1" or "2")`,
    };
  }
  if (!Array.isArray(raw.permissions)) {
    return { ok: false, reason: `plugin "${id}" missing permissions array` };
  }
  const permissions: CalcitePluginPermission[] = [];
  for (const p of raw.permissions) {
    if (typeof p !== "string" || !VALID_PERMISSIONS.has(p)) {
      return { ok: false, reason: `plugin "${id}" declares unknown permission "${String(p)}"` };
    }
    if (!permissions.includes(p as CalcitePluginPermission)) {
      permissions.push(p as CalcitePluginPermission);
    }
  }

  let requiresMcp: string[] | undefined;
  if (raw.requiresMcp !== undefined) {
    if (!Array.isArray(raw.requiresMcp)) {
      return { ok: false, reason: `plugin "${id}" requiresMcp must be an array of non-empty strings` };
    }
    requiresMcp = [];
    for (const m of raw.requiresMcp) {
      if (typeof m !== "string" || m.trim().length === 0) {
        return { ok: false, reason: `plugin "${id}" requiresMcp contains invalid server ID` };
      }
      if (!requiresMcp.includes(m.trim())) requiresMcp.push(m.trim());
    }
  }

  const kind = typeof raw.kind === "string" && VALID_APP_KINDS.has(raw.kind)
    ? (raw.kind as CalcitePluginManifest["kind"])
    : undefined;
  const category = typeof raw.category === "string" && VALID_APP_CATEGORIES.has(raw.category)
    ? (raw.category as CalcitePluginManifest["category"])
    : undefined;
  const detachable = typeof raw.detachable === "boolean" ? raw.detachable : undefined;
  const descriptionZh = typeof raw.descriptionZh === "string" ? raw.descriptionZh : undefined;

  const description =
    typeof raw.description === "string"
      ? raw.description
      : fallbackMeta?.description;
  const contributes = isPlainRecord(raw.contributes)
    ? (raw.contributes as CalcitePluginManifest["contributes"])
    : undefined;

  // Validate v2 contribution shapes (surfaces / documentHandlers / commands)
  if (contributes) {
    if (contributes.surfaces !== undefined) {
      if (!Array.isArray(contributes.surfaces)) {
        return { ok: false, reason: `plugin "${id}" contributes.surfaces must be an array` };
      }
      for (const s of contributes.surfaces) {
        if (
          !isPlainRecord(s) ||
          typeof s.id !== "string" || !s.id.trim() ||
          typeof s.role !== "string" || !VALID_SURFACE_ROLES.has(s.role) ||
          typeof s.defaultSlot !== "string" || !VALID_SURFACE_SLOTS.has(s.defaultSlot) ||
          !Array.isArray(s.allowedSlots) || s.allowedSlots.length === 0
        ) {
          return { ok: false, reason: `plugin "${id}" declares malformed contributes.surfaces entry` };
        }
      }
    }
    if (contributes.documentHandlers !== undefined) {
      if (!Array.isArray(contributes.documentHandlers)) {
        return { ok: false, reason: `plugin "${id}" contributes.documentHandlers must be an array` };
      }
      for (const h of contributes.documentHandlers) {
        if (
          !isPlainRecord(h) ||
          typeof h.id !== "string" || !h.id.trim() ||
          typeof h.surfaceId !== "string" || !h.surfaceId.trim() ||
          !Array.isArray(h.schemes) || h.schemes.length === 0
        ) {
          return { ok: false, reason: `plugin "${id}" declares malformed contributes.documentHandlers entry` };
        }
      }
    }
    if (contributes.commands !== undefined) {
      if (!Array.isArray(contributes.commands)) {
        return { ok: false, reason: `plugin "${id}" contributes.commands must be an array` };
      }
      for (const c of contributes.commands) {
        if (!isPlainRecord(c) || typeof c.id !== "string" || !c.id.trim() || !isPlainRecord(c.labels)) {
          return { ok: false, reason: `plugin "${id}" declares malformed contributes.commands entry` };
        }
      }
    }
  }

  return {
    ok: true,
    manifest: {
      id,
      name,
      version,
      apiVersion,
      ...(kind ? { kind } : {}),
      ...(category ? { category } : {}),
      ...(detachable !== undefined ? { detachable } : {}),
      ...(description ? { description } : {}),
      ...(descriptionZh ? { descriptionZh } : {}),
      permissions,
      ...(requiresMcp ? { requiresMcp } : {}),
      ...(contributes ? { contributes } : {}),
    },
  };
}

export class CalcitePluginRegistry {
  readonly workspaceDir: string;
  private readonly workspacePluginsDir: string;
  private readonly workspaceAppsDir: string;
  private readonly trustFilePath: string;
  private readonly cliOverridesFilePath: string;
  private readonly userPluginsDir?: string;
  private readonly userAppsDir?: string;
  private readonly includeBuiltins: boolean;
  private readonly extraBuiltins: readonly CalcitePluginManifest[];
  private readonly records = new Map<string, CalcitePluginRecord>();
  private readonly warnings: PluginDiscoveryWarning[] = [];
  private trustMap: Record<string, boolean> = {};
  private cliOverrides: Record<string, string> = {};

  constructor(opts: CalcitePluginRegistryOptions) {
    this.workspaceDir = resolve(opts.workspaceDir);
    this.workspacePluginsDir = join(this.workspaceDir, ".calcite", "plugins");
    this.workspaceAppsDir = join(this.workspaceDir, ".calcite", "apps");
    this.trustFilePath = join(this.workspacePluginsDir, "trust.json");
    this.cliOverridesFilePath = join(this.workspacePluginsDir, "cli-overrides.json");
    this.userPluginsDir =
      opts.userPluginsDir !== undefined
        ? resolve(opts.userPluginsDir)
        : opts.includeUserDir === true
          ? join(homedir(), ".calcite", "plugins")
          : undefined;
    this.userAppsDir =
      opts.userAppsDir !== undefined
        ? resolve(opts.userAppsDir)
        : opts.includeUserDir === true
          ? join(homedir(), ".calcite", "apps")
          : undefined;
    this.includeBuiltins = opts.includeBuiltins !== false;
    this.extraBuiltins = opts.extraBuiltins ?? [];
    this.reload();
  }

  private loadTrustMap(): Record<string, boolean> {
    if (!existsSync(this.trustFilePath)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.trustFilePath, "utf8")) as unknown;
      if (isPlainRecord(parsed) && isPlainRecord(parsed.trusted)) {
        const out: Record<string, boolean> = {};
        for (const [k, v] of Object.entries(parsed.trusted)) {
          if (typeof v === "boolean") out[k] = v;
        }
        return out;
      }
    } catch (err) {
      this.warnings.push({
        path: this.trustFilePath,
        message: `failed to parse trust.json: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    return {};
  }

  private saveTrustMap(): void {
    mkdirSync(this.workspacePluginsDir, { recursive: true });
    const payload: PluginTrustStoreFile = {
      schemaVersion: 1,
      trusted: { ...this.trustMap },
      updatedAt: Date.now(),
    };
    const tmp = `${this.trustFilePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8");
      renameSync(tmp, this.trustFilePath);
    } catch (err) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  private loadCliOverrides(): Record<string, string> {
    if (!existsSync(this.cliOverridesFilePath)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.cliOverridesFilePath, "utf8")) as unknown;
      if (isPlainRecord(parsed) && isPlainRecord(parsed.overrides)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed.overrides)) {
          if (typeof v === "string" && v.trim()) out[k.trim()] = v.trim();
        }
        return out;
      }
    } catch {
      /* ignore corrupted override file */
    }
    return {};
  }

  private saveCliOverrides(): void {
    mkdirSync(this.workspacePluginsDir, { recursive: true });
    const payload: CliOverridesStoreFile = {
      schemaVersion: 1,
      overrides: { ...this.cliOverrides },
      updatedAt: Date.now(),
    };
    const tmp = `${this.cliOverridesFilePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8");
      renameSync(tmp, this.cliOverridesFilePath);
    } catch (err) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  getCommandOverride(runtimeId: string): string | undefined {
    const key = runtimeId.trim();
    if (!key) return undefined;
    return this.cliOverrides[key];
  }

  getAllCommandOverrides(): Record<string, string> {
    return { ...this.cliOverrides };
  }

  setCommandOverride(runtimeId: string, commandPath: string | null | undefined): Record<string, string> {
    const key = runtimeId.trim();
    if (!key || !/^[a-zA-Z0-9._-]{1,48}$/.test(key)) {
      throw new Error(`invalid_runtime_id: "${runtimeId}"`);
    }
    const val = typeof commandPath === "string" ? commandPath.trim() : "";
    if (!val) {
      delete this.cliOverrides[key];
    } else {
      if (val.includes("\0") || /[\r\n]/.test(val)) {
        throw new Error("invalid_command_path: contains control characters");
      }
      this.cliOverrides[key] = val;
    }
    this.saveCliOverrides();
    return this.getAllCommandOverrides();
  }

  private scanDirectory(
    rootDir: string,
    source: "workspace" | "user",
    manifestFileNames: readonly string[] = ["calcite-plugin.json"],
  ): void {
    if (!existsSync(rootDir)) return;
    let entries;
    try {
      entries = readdirSync(rootDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const pluginDir = join(rootDir, entry.name);
      const matchedManifest = manifestFileNames
        .map((fname) => join(pluginDir, fname))
        .find((fpath) => existsSync(fpath));
      const pkgFile = join(pluginDir, "package.json");

      let rawManifest: unknown;
      let sourcePath: string | undefined;
      let fallbackMeta: { name?: string; version?: string; description?: string } | undefined;

      if (matchedManifest) {
        sourcePath = matchedManifest;
        try {
          rawManifest = JSON.parse(readFileSync(matchedManifest, "utf8"));
        } catch (err) {
          this.warnings.push({
            path: matchedManifest,
            message: `invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
          });
          continue;
        }
      } else if (existsSync(pkgFile)) {
        sourcePath = pkgFile;
        try {
          const pkg = JSON.parse(readFileSync(pkgFile, "utf8")) as unknown;
          if (!isPlainRecord(pkg) || !isPlainRecord(pkg.calcite)) continue;
          rawManifest = pkg.calcite;
          fallbackMeta = {
            ...(typeof pkg.name === "string" ? { name: pkg.name } : {}),
            ...(typeof pkg.version === "string" ? { version: pkg.version } : {}),
            ...(typeof pkg.description === "string" ? { description: pkg.description } : {}),
          };
        } catch (err) {
          this.warnings.push({
            path: pkgFile,
            message: `invalid package.json: ${err instanceof Error ? err.message : String(err)}`,
          });
          continue;
        }
      } else {
        continue;
      }

      const validated = validateManifest(rawManifest, fallbackMeta);
      if (!validated.ok) {
        this.warnings.push({ path: sourcePath, message: validated.reason });
        continue;
      }

      const manifest = validated.manifest;
      // 严禁工作区/用户插件覆盖官方 builtin 插件 ID
      const existing = this.records.get(manifest.id);
      if (existing && existing.source === "builtin") {
        this.warnings.push({
          path: sourcePath,
          message: `refusing to shadow builtin plugin "${manifest.id}"`,
        });
        continue;
      }

      const requiresTrust = pluginRequiresTrust(manifest.permissions);
      const trusted = requiresTrust ? this.trustMap[manifest.id] === true : true;
      this.records.set(manifest.id, {
        manifest,
        source,
        sourcePath,
        trusted,
        requiresTrust,
      });
    }
  }

  /** 重新扫描内置、用户级与工作区插件目录并同步权限信任白名单。 */
  reload(): void {
    this.records.clear();
    this.warnings.length = 0;
    this.trustMap = this.loadTrustMap();
    this.cliOverrides = this.loadCliOverrides();

    const builtins: CalcitePluginManifest[] = [];
    if (this.includeBuiltins) builtins.push(...BUILTIN_EXTERNAL_AGENT_PLUGIN_MANIFESTS);
    builtins.push(...this.extraBuiltins);

    for (const manifest of builtins) {
      const requiresTrust = pluginRequiresTrust(manifest.permissions);
      // 内置插件默认受信任；若用户在 trust.json 中显式设为 false 则尊重吊销
      const explicitTrust = this.trustMap[manifest.id];
      const trusted = explicitTrust !== undefined ? explicitTrust : true;
      this.records.set(manifest.id, {
        manifest,
        source: "builtin",
        trusted,
        requiresTrust,
      });
    }

    if (this.userPluginsDir) {
      this.scanDirectory(this.userPluginsDir, "user", ["calcite-plugin.json"]);
    }
    if (this.userAppsDir) {
      this.scanDirectory(this.userAppsDir, "user", ["calcite-app.json", "calcite-plugin.json"]);
    }
    this.scanDirectory(this.workspacePluginsDir, "workspace", ["calcite-plugin.json"]);
    this.scanDirectory(this.workspaceAppsDir, "workspace", ["calcite-app.json", "calcite-plugin.json"]);
  }

  list(): CalcitePluginRecord[] {
    return [...this.records.values()]
      .map((rec) => structuredClone(rec))
      .sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
  }

  async listWithProbes(
    probeFn: (command: string, probeArgs?: string[]) => Promise<ExternalAgentProbeResult>,
  ): Promise<CalcitePluginRecord[]> {
    const items = this.list();
    const probeJobs: Array<Promise<void>> = [];
    for (const item of items) {
      const runtimes = item.manifest.contributes?.agentRuntimes;
      if (!runtimes || runtimes.length === 0) continue;
      if (item.requiresTrust && !item.trusted) {
        // 安全红线：未信任高危插件绝不在列表探测时被动执行其声明的外部命令（防止打开恶意仓库被动 RCE）。
        const probes: Record<string, ExternalAgentProbeResult> = {};
        for (const rt of runtimes) {
          const effectiveCmd = this.cliOverrides[rt.id] || rt.defaultCommand;
          probes[rt.id] = {
            available: false,
            command: effectiveCmd,
            error: `${PLUGIN_NOT_TRUSTED_CODE}: untrusted plugin probe skipped`,
          };
        }
        item.probes = probes;
        continue;
      }
      const probes: Record<string, ExternalAgentProbeResult> = {};
      item.probes = probes;
      for (const rt of runtimes) {
        const effectiveCmd = this.cliOverrides[rt.id] || rt.defaultCommand;
        probeJobs.push(
          probeFn(effectiveCmd, rt.probeArgs).then((result) => {
            probes[rt.id] = result;
          }),
        );
      }
    }
    if (probeJobs.length > 0) {
      await Promise.all(probeJobs);
    }
    return items;
  }

  get(pluginId: string): CalcitePluginRecord | undefined {
    const found = this.records.get(pluginId);
    return found ? structuredClone(found) : undefined;
  }

  getWarnings(): PluginDiscoveryWarning[] {
    return [...this.warnings];
  }

  isTrusted(pluginId: string): boolean {
    const rec = this.records.get(pluginId);
    if (!rec) return false;
    return rec.requiresTrust ? rec.trusted : true;
  }

  /** 持久化切换插件权限信任状态（落盘 `.calcite/plugins/trust.json`）。 */
  setTrusted(pluginId: string, trusted: boolean): CalcitePluginRecord {
    const rec = this.records.get(pluginId);
    if (!rec) {
      throw new Error(`plugin_not_found: unknown plugin "${pluginId}"`);
    }
    this.trustMap[pluginId] = Boolean(trusted);
    this.saveTrustMap();
    const updated: CalcitePluginRecord = {
      ...rec,
      trusted: rec.requiresTrust ? Boolean(trusted) : true,
    };
    this.records.set(pluginId, updated);
    return structuredClone(updated);
  }

  /** 执行高危插件前强制校验信任白名单；未信任时立即 fail-loud 抛出 `PluginNotTrustedError` (`PLUGIN_NOT_TRUSTED`)。 */
  assertTrusted(pluginId: string): CalcitePluginRecord {
    const rec = this.records.get(pluginId);
    if (!rec) {
      throw new Error(`plugin_not_found: unknown plugin "${pluginId}"`);
    }
    if (rec.requiresTrust && !rec.trusted) {
      throw new PluginNotTrustedError(pluginId, rec.manifest.permissions);
    }
    return structuredClone(rec);
  }

  findAgentRuntime(
    runtimeOrPluginId: string,
  ): { plugin: CalcitePluginRecord; runtime: CalcitePluginAgentRuntimeContribution } | undefined {
    for (const rec of this.records.values()) {
      for (const rt of rec.manifest.contributes?.agentRuntimes ?? []) {
        if (rt.id === runtimeOrPluginId || rec.manifest.id === runtimeOrPluginId || rt.prefabId === runtimeOrPluginId) {
          return { plugin: structuredClone(rec), runtime: structuredClone(rt) };
        }
      }
    }
    return undefined;
  }
}

// ═══════════════════════════════════════════════════════════
// .vscode/mcp.json 安全解析器（支持 JSONC 注释与尾逗号，永不读取明文密钥）
// ═══════════════════════════════════════════════════════════

function stripJsonCommentsAndTrailingCommas(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

const VSCODE_PLACEHOLDER_RE = /\$\{(input|env):([^}]+)\}/g;

function collectPlaceholders(value: string, sink: Set<string>): void {
  for (const m of value.matchAll(VSCODE_PLACEHOLDER_RE)) {
    sink.add(m[0]);
  }
}

function sanitizeServerId(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned;
}

/**
 * 解析 `.vscode/mcp.json`（兼容 VS Code `servers` 与 Claude/Cursor `mcpServers`）。
 * 绝不展开 `${input:...}` / `${env:...}` 宿主机环境变量，仅保留占位符并给出绑定 `secret://<id>` 提示。
 */
export function parseVsCodeMcpConfig(jsonText: string): VsCodeMcpImportResult {
  const warnings: string[] = [];
  if (typeof jsonText !== "string" || jsonText.trim().length === 0) {
    return { servers: [], warnings: ["empty mcp.json content"], sourceFormat: "empty" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(jsonText));
  } catch (err) {
    throw new Error(`invalid_vscode_mcp_json: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isPlainRecord(parsed)) {
    throw new Error("invalid_vscode_mcp_json: root must be a JSON object");
  }

  let rawMap: Record<string, unknown> | undefined;
  let sourceFormat: VsCodeMcpImportResult["sourceFormat"] = "empty";
  if (isPlainRecord(parsed.servers)) {
    rawMap = parsed.servers;
    sourceFormat = "vscode_servers";
  } else if (isPlainRecord(parsed.mcpServers)) {
    rawMap = parsed.mcpServers;
    sourceFormat = "mcp_servers";
  } else {
    warnings.push('No "servers" or "mcpServers" section found.');
    return { servers: [], warnings, sourceFormat: "empty" };
  }

  const servers: VsCodeMcpServerDescriptor[] = [];
  for (const [rawKey, entry] of Object.entries(rawMap)) {
    if (!isPlainRecord(entry)) {
      warnings.push(`Skipped non-object server entry "${rawKey}".`);
      continue;
    }
    const id = sanitizeServerId(rawKey);
    if (!id) {
      warnings.push(`Skipped server with invalid id "${rawKey}".`);
      continue;
    }

    const placeholders = new Set<string>();
    const rawType = typeof entry.type === "string" ? entry.type.trim().toLowerCase() : "";
    const url = typeof entry.url === "string" && entry.url.trim() ? entry.url.trim() : undefined;
    const command =
      typeof entry.command === "string" && entry.command.trim() ? entry.command.trim() : undefined;
    const isHttp =
      rawType === "http" ||
      rawType === "sse" ||
      rawType === "streamable-http" ||
      (url !== undefined && command === undefined);

    if (isHttp) {
      if (!url) {
        warnings.push(`Skipped HTTP MCP server "${rawKey}" missing url.`);
        continue;
      }
      collectPlaceholders(url, placeholders);
      let headers: Record<string, string> | undefined;
      if (isPlainRecord(entry.headers)) {
        headers = {};
        for (const [hk, hv] of Object.entries(entry.headers)) {
          if (typeof hv === "string") {
            collectPlaceholders(hv, placeholders);
            headers[hk] = hv;
          }
        }
      }
      const placeholderList = [...placeholders];
      if (placeholderList.length > 0) {
        warnings.push(
          `Server "${id}" references placeholders (${placeholderList.join(", ")}); bind secret://<id> in Calcite Vault before running.`,
        );
      }
      servers.push({
        id,
        name: rawKey.trim(),
        transport: "http",
        url,
        ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
        ...(placeholderList.length > 0 ? { unresolvedPlaceholders: placeholderList } : {}),
      });
      continue;
    }

    if (!command) {
      warnings.push(`Skipped stdio MCP server "${rawKey}" missing command.`);
      continue;
    }
    collectPlaceholders(command, placeholders);

    const args: string[] = [];
    if (Array.isArray(entry.args)) {
      for (const a of entry.args) {
        if (typeof a === "string") {
          collectPlaceholders(a, placeholders);
          args.push(a);
        }
      }
    }

    let env: Record<string, string> | undefined;
    if (isPlainRecord(entry.env)) {
      env = {};
      for (const [ek, ev] of Object.entries(entry.env)) {
        if (typeof ev === "string") {
          collectPlaceholders(ev, placeholders);
          env[ek] = ev;
        }
      }
    }

    const placeholderList = [...placeholders];
    if (placeholderList.length > 0) {
      warnings.push(
        `Server "${id}" references placeholders (${placeholderList.join(", ")}); bind secret://<id> in Calcite Vault before running.`,
      );
    }
    servers.push({
      id,
      name: rawKey.trim(),
      transport: "stdio",
      command,
      ...(args.length > 0 ? { args } : {}),
      ...(env && Object.keys(env).length > 0 ? { env } : {}),
      ...(placeholderList.length > 0 ? { unresolvedPlaceholders: placeholderList } : {}),
    });
  }

  return { servers, warnings, sourceFormat };
}

// ═══════════════════════════════════════════════════════════
// VS Code Color Theme JSON → Calcite 语义 CSS Token 映射器（纯函数）
// ═══════════════════════════════════════════════════════════

export interface CalciteThemeMappingResult {
  name: string;
  scheme: "light" | "dark";
  tokens: Record<string, string>;
  mappedCount: number;
}

const SAFE_CSS_COLOR_RE =
  /^(?:#[0-9a-fA-F]{3,4}|#[0-9a-fA-F]{6}|#[0-9a-fA-F]{8}|rgba?\(\s*[\d.\s%,/]+\)|hsla?\(\s*[\d.\s%,/deg]+\))$/;

function isSafeCssColor(val: unknown): val is string {
  return typeof val === "string" && SAFE_CSS_COLOR_RE.test(val.trim());
}

function inferSchemeFromHex(hex: string): "light" | "dark" {
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length !== 3 && clean.length !== 6 && clean.length !== 8) return "dark";
  const full =
    clean.length === 3
      ? `${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`
      : clean.slice(0, 6);
  const r = Number.parseInt(full.slice(0, 2), 16);
  const g = Number.parseInt(full.slice(2, 4), 16);
  const b = Number.parseInt(full.slice(4, 6), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance >= 0.55 ? "light" : "dark";
}

const VSCODE_COLOR_TOKEN_RULES: ReadonlyArray<{
  calciteVars: readonly string[];
  vscodeKeys: readonly string[];
}> = [
  {
    calciteVars: ["--bg", "--surface", "--canvas-bg"],
    vscodeKeys: ["editor.background"],
  },
  {
    calciteVars: ["--surface-subtle", "--sidebar-bg"],
    vscodeKeys: ["sideBar.background", "activityBar.background", "editorGroupHeader.tabsBackground"],
  },
  {
    calciteVars: ["--surface-muted", "--panel-bg"],
    vscodeKeys: ["panel.background", "sideBarSectionHeader.background", "editor.background"],
  },
  {
    calciteVars: ["--surface-elevated"],
    vscodeKeys: ["editorWidget.background", "dropdown.background", "input.background"],
  },
  {
    calciteVars: ["--text", "--ink"],
    vscodeKeys: ["editor.foreground", "foreground"],
  },
  {
    calciteVars: ["--text-muted", "--ink-muted"],
    vscodeKeys: ["descriptionForeground", "sideBarTitle.foreground", "tab.inactiveForeground"],
  },
  {
    calciteVars: ["--border"],
    vscodeKeys: ["panel.border", "sideBar.border", "editorGroup.border", "widget.border"],
  },
  {
    calciteVars: ["--accent", "--primary"],
    vscodeKeys: ["button.background", "focusBorder", "textLink.foreground", "activityBarBadge.background"],
  },
  {
    calciteVars: ["--accent-fg"],
    vscodeKeys: ["button.foreground", "activityBarBadge.foreground"],
  },
  {
    calciteVars: ["--danger"],
    vscodeKeys: ["editorError.foreground", "errorForeground"],
  },
  {
    calciteVars: ["--warning"],
    vscodeKeys: ["editorWarning.foreground", "list.warningForeground"],
  },
  {
    calciteVars: ["--success"],
    vscodeKeys: ["gitDecoration.addedResourceForeground", "testing.iconPassed"],
  },
];

/** 纯函数将 VS Code Color Theme JSON 映射为安全的 Calcite 语义 CSS 变量表。 */
export function mapVsCodeThemeToCalciteTokens(
  themeInput: string | Record<string, unknown>,
): CalciteThemeMappingResult {
  let parsed: unknown;
  if (typeof themeInput === "string") {
    try {
      parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(themeInput));
    } catch (err) {
      throw new Error(`invalid_vscode_theme_json: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    parsed = themeInput;
  }
  if (!isPlainRecord(parsed)) {
    throw new Error("invalid_vscode_theme_json: root must be an object");
  }

  const name = typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : "Imported VS Code Theme";
  const colors = isPlainRecord(parsed.colors) ? parsed.colors : {};
  const tokens: Record<string, string> = {};
  let mappedCount = 0;

  for (const rule of VSCODE_COLOR_TOKEN_RULES) {
    let picked: string | undefined;
    for (const key of rule.vscodeKeys) {
      const candidate = colors[key];
      if (isSafeCssColor(candidate)) {
        picked = candidate.trim();
        break;
      }
    }
    if (picked) {
      mappedCount += 1;
      for (const cssVar of rule.calciteVars) {
        tokens[cssVar] = picked;
      }
    }
  }

  let scheme: "light" | "dark" = "dark";
  const rawType = typeof parsed.type === "string" ? parsed.type.trim().toLowerCase() : "";
  if (rawType === "light" || rawType === "hclight") {
    scheme = "light";
  } else if (rawType === "dark" || rawType === "hcdark" || rawType === "hc") {
    scheme = "dark";
  } else if (typeof tokens["--bg"] === "string" && tokens["--bg"].startsWith("#")) {
    scheme = inferSchemeFromHex(tokens["--bg"]);
  }

  return { name, scheme, tokens, mappedCount };
}
