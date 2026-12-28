/**
 * Shared helpers & types for Calcite App Studio (`PluginManagerPanel` + `AppScaffoldModal`):
 * - Base URL & UI entry path normalization (prevents `/ui/ui/index.html` double-prefixing)
 * - Clean bilingual error localization for `/api/apps/*` error codes
 * - Workspace source file path resolution for "Edit Source" (`编辑源码`)
 * - `/api/apps` response normalization & binary/byte formatting helpers
 */
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import type { CalciteAppCategory, CalciteAppKind } from "../../shell/workbench-kernel.ts";

export interface PluginCliProbeView {
  available: boolean;
  command?: string;
  version?: string;
  error?: string;
}

export interface PluginListEntryView {
  id: string;
  name: string;
  version: string;
  apiVersion: "1" | "2";
  kind: CalciteAppKind;
  category?: CalciteAppCategory;
  description?: string;
  descriptionZh?: string;
  builtin?: boolean;
  permissions: readonly string[];
  requiresMcp: readonly string[];
  trusted: boolean;
  requiresTrust?: boolean;
  hasSurfaceUi?: boolean;
  hasThemes?: boolean;
  entryUiPath?: string;
  probe?: PluginCliProbeView | null;
  agentRuntimes?: ReadonlyArray<{ id?: string; command?: string; protocol?: string }>;
}

export interface LspExternalServerView {
  id: string;
  languages: readonly string[];
  command: string;
  available: boolean;
  running: boolean;
}

export interface LspStatusView {
  builtinProviders: readonly string[];
  externalServers: readonly LspExternalServerView[];
}

export function authHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const clean = (token ?? "").trim();
  if (clean) headers.Authorization = `Bearer ${clean}`;
  return headers;
}

export { formatBytes } from "../../api/transport.ts";

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

export function normalizeAppKind(rawKind: unknown, rawSource: unknown, id: string): CalciteAppKind {
  if (rawKind === "builtin" || rawKind === "user" || rawKind === "workspace") return rawKind;
  if (rawSource === "builtin" || id.startsWith("builtin:")) return "builtin";
  return rawSource === "workspace" ? "workspace" : "user";
}

export function normalizePluginRecord(raw: unknown): PluginListEntryView | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const manifest = (rec.manifest && typeof rec.manifest === "object" ? rec.manifest : rec) as Record<string, unknown>;
  const id = String(manifest.id ?? rec.id ?? "").trim();
  if (!id) return null;
  const permissions = (Array.isArray(manifest.permissions) ? manifest.permissions : Array.isArray(rec.permissions) ? rec.permissions : [])
    .filter((p): p is string => typeof p === "string");
  const requiresMcp = (Array.isArray(manifest.requiresMcp) ? manifest.requiresMcp : Array.isArray(rec.requiresMcp) ? rec.requiresMcp : [])
    .filter((m): m is string => typeof m === "string" && m.trim().length > 0);
  const probesMap = rec.probes && typeof rec.probes === "object" ? (rec.probes as Record<string, PluginCliProbeView>) : null;
  const rawProbe = (rec.probe ?? rec.cliProbe ?? (probesMap ? Object.values(probesMap)[0] : undefined)) as PluginCliProbeView | undefined;
  const contributes = manifest.contributes as Record<string, unknown> | undefined;
  const agentRuntimes = Array.isArray(contributes?.agentRuntimes)
    ? (contributes.agentRuntimes as Array<{ id?: string; command?: string; protocol?: string }>)
    : undefined;
  const hasContributedSurfaces = Array.isArray(contributes?.surfaces) && contributes.surfaces.length > 0;
  const hasThemes = Array.isArray(contributes?.themes) && contributes.themes.length > 0;
  const rawCategory = manifest.category ?? rec.category;
  const category =
    rawCategory === "core" || rawCategory === "editor" || rawCategory === "manager" ||
    rawCategory === "agent" || rawCategory === "tool" || rawCategory === "theme"
      ? (rawCategory as CalciteAppCategory)
      : undefined;
  const rawEntryUi = typeof rec.entryUiPath === "string"
    ? rec.entryUiPath
    : typeof manifest.entryUiPath === "string"
      ? manifest.entryUiPath
      : typeof manifest.uiEntry === "string"
        ? manifest.uiEntry
        : undefined;
  const entryUiPath = rawEntryUi ? normalizeAppUiEntry(rawEntryUi) : undefined;
  const apiVersion: "1" | "2" = String(manifest.apiVersion ?? rec.apiVersion ?? "1") === "2" ? "2" : "1";
  const kind = normalizeAppKind(manifest.kind ?? rec.kind, rec.source, id);
  const hasSurfaceUi = Boolean(
    kind !== "builtin" &&
      category !== "theme" &&
      (hasContributedSurfaces || entryUiPath || rec.hasUi === true || (permissions.includes("ui:surface") && !hasThemes)),
  );
  return {
    id, name: String(manifest.name ?? rec.name ?? id), version: String(manifest.version ?? rec.version ?? "1.0.0"),
    apiVersion, kind, category,
    description: typeof manifest.description === "string" ? manifest.description : undefined,
    descriptionZh: typeof manifest.descriptionZh === "string" ? manifest.descriptionZh : undefined,
    builtin: Boolean(rec.builtin ?? kind === "builtin"),
    permissions, requiresMcp, trusted: Boolean(rec.trusted),
    requiresTrust: permissions.some((p) => p === "exec" || p === "fs:write"),
    hasSurfaceUi, hasThemes, entryUiPath, probe: rawProbe ?? null, agentRuntimes,
  };
}

export function normalizeBaseUrl(raw: string): string {
  const trimmed = (raw || "").trim().replace(/\/+$/, "");
  if (trimmed) return trimmed;
  return typeof window !== "undefined" && window.location?.origin
    ? window.location.origin
    : "http://127.0.0.1:19420";
}

/**
 * Normalizes a custom app UI asset entry path relative to `<appDir>/ui`,
 * stripping leading slashes and accidental leading `ui/` segments.
 */
export function normalizeAppUiEntry(uiEntry?: string): string {
  const cleaned = (uiEntry ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/^ui\/+/i, "");
  return cleaned || "index.html";
}

const APP_API_ERROR_COPY: Readonly<Record<string, { zh: string; en: string }>> = {
  app_already_exists: {
    zh: "同名应用已存在，请更换应用 ID 或勾选「允许覆盖同名已安装应用」",
    en: "An app with this ID already exists. Choose another ID or enable overwrite.",
  },
  invalid_app_id: {
    zh: "应用 ID 格式不合法（须为 2–49 位小写字母、数字或连字符，且不能以 builtin- 开头）",
    en: "Invalid app ID (use 2–49 lowercase letters, digits, or hyphens; cannot start with builtin-).",
  },
  invalid_template: {
    zh: "不支持的应用模板类型",
    en: "Unsupported app template type.",
  },
  invalid_package: {
    zh: "应用包格式无效或已损坏，请确认它是有效的 .calcite-pkg 文件",
    en: "Invalid or corrupted .calcite-pkg archive.",
  },
  invalid_pkg_zip: {
    zh: "应用包压缩格式无效，请确认它是标准 .calcite-pkg ZIP 文件",
    en: "Invalid .calcite-pkg ZIP archive.",
  },
  zip_slip_rejected: {
    zh: "安全拦截：应用包包含非法路径穿越条目，已拒绝安装",
    en: "Blocked for security: archive contains unsafe path traversal entries.",
  },
  missing_manifest: {
    zh: "应用包缺少根目录清单文件 calcite-app.json",
    en: "Package is missing root calcite-app.json manifest.",
  },
  invalid_manifest_json: {
    zh: "应用清单 calcite-app.json 不是有效的 JSON",
    en: "calcite-app.json is not valid JSON.",
  },
  invalid_manifest: {
    zh: "应用清单 calcite-app.json 缺少必填字段或声明不合法",
    en: "Invalid calcite-app.json manifest fields or permissions.",
  },
  cannot_shadow_builtin: {
    zh: "不能覆盖官方内置应用 ID",
    en: "Cannot shadow a built-in Calcite app ID.",
  },
  cannot_uninstall_builtin: {
    zh: "官方内置应用不可卸载",
    en: "Built-in apps cannot be uninstalled.",
  },
  cannot_pack_builtin: {
    zh: "官方内置应用不支持打包导出",
    en: "Built-in apps cannot be exported as .calcite-pkg.",
  },
  app_not_found: {
    zh: "未找到目标应用，可能已被移除",
    en: "Target app not found; it may have already been removed.",
  },
  pkg_not_found: {
    zh: "未找到指定的应用包文件，请检查工作区路径",
    en: "Package file not found at the specified workspace path.",
  },
  file_not_found: {
    zh: "未找到指定文件，请检查路径是否正确",
    en: "File not found at the specified path.",
  },
  forbidden: {
    zh: "操作被安全策略拒绝",
    en: "Operation denied by security policy.",
  },
  forbidden_path: {
    zh: "目标路径受安全策略保护或超出工作区范围",
    en: "Target path is protected or outside the workspace boundary.",
  },
  forbidden_origin: {
    zh: "请求来源不受信任，已被本地服务拒绝",
    en: "Request origin rejected by local daemon.",
  },
  unauthorized: {
    zh: "本地服务鉴权失败，请检查连接密钥",
    en: "Authentication failed; check your daemon token.",
  },
  payload_too_large: {
    zh: "应用包体积超出允许上限",
    en: "Package payload exceeds the maximum size limit.",
  },
  install_failed: {
    zh: "安装应用包写入文件时失败",
    en: "Failed to write installed app files.",
  },
  uninstall_failed: {
    zh: "卸载应用移除目录时失败",
    en: "Failed to remove uninstalled app directory.",
  },
  bad_json: {
    zh: "请求数据格式无效",
    en: "Malformed JSON request payload.",
  },
  invalid_params: {
    zh: "请求参数不完整或格式不正确",
    en: "Missing or invalid request parameters.",
  },
};

export function localizeAppApiError(rawError: string, locale: LocaleId): string {
  const key = rawError.trim();
  const normalizedKey = key.toLowerCase();
  const mapped = APP_API_ERROR_COPY[normalizedKey];
  if (mapped) return pickLocale(locale, mapped.zh, mapped.en);
  return key || pickLocale(locale, "未知错误", "Unknown error");
}

export interface EditableWorkspaceAppLike {
  id: string;
  kind: CalciteAppKind;
  category?: CalciteAppCategory;
  hasSurfaceUi?: boolean;
  hasThemes?: boolean;
  entryUiPath?: string;
}

/**
 * Resolves the workspace-relative source entry file to open in `[编辑器]` for custom workspace apps:
 * - UI surface/viewer apps → `.calcite/apps/<folder>/ui/<entry>` (default `index.html`)
 * - Theme packs & headless/agent apps → `.calcite/apps/<folder>/calcite-app.json`
 */
export function resolveWorkspaceAppSourcePath(app: EditableWorkspaceAppLike): string | null {
  if (app.kind !== "workspace") return null;
  const folder = app.id.trim().replace(/:/g, "__");
  if (!folder || folder.includes("..") || folder.includes("/") || folder.includes("\\")) return null;
  if (app.category === "theme" || app.hasThemes || !app.hasSurfaceUi) {
    return `.calcite/apps/${folder}/calcite-app.json`;
  }
  return `.calcite/apps/${folder}/ui/${normalizeAppUiEntry(app.entryUiPath)}`;
}
