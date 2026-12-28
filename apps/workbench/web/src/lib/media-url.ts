/**
 * Wave 22 · 统一本机与挂载媒体 URL 解析器（Desktop / Web / Excalidraw / Inspector / FlowCanvas 共用）。
 *
 * - 支持 `http(s)://`、`data:`、`blob:` 直出；
 * - 支持 `mount://<alias>/<relativePath>` 与工作区相对路径（如 `assets/...`、`boards/...`）；
 * - 支持 `ticket`（Web 端短期媒体票据）与 `cacheKey`（如 `${version}-${mediaRevision}`）防缓存僵死。
 */
import { buildMountRawUrl } from "../api/daemon-client.ts";

export interface ParsedMountUri {
  alias: string;
  relativePath: string;
}

/** 解析 `mount://alias/rel` 或工作区相对路径为 `{ alias, relativePath }`。 */
export function parseMountUri(rawUri: string | undefined | null): ParsedMountUri | null {
  const trimmed = String(rawUri ?? "").trim();
  if (!trimmed) return null;
  if (/^(https?:|data:|blob:)/i.test(trimmed)) return null;

  if (trimmed.startsWith("mount://")) {
    const body = trimmed.slice("mount://".length).replace(/^\/+/, "");
    const slash = body.indexOf("/");
    if (slash <= 0) return null;
    const alias = body.slice(0, slash).trim();
    const relativePath = body.slice(slash + 1).replace(/\\/g, "/").replace(/^\/+/, "");
    if (!alias || !relativePath) return null;
    return { alias, relativePath };
  }

  // 裸工作区相对路径（禁止盘符、根斜杠、协议头、路径穿越）
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("/") || trimmed.includes("://")) {
    return null;
  }
  const normalized = trimmed.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || normalized.split("/").some((seg) => seg === "..")) {
    return null;
  }
  return { alias: "workspace", relativePath: normalized };
}

/** 为 HTTP URL 追加/替换防缓存版本查询参数 `v`，不覆盖原有 `ticket` 等参数。 */
export function appendCacheBuster(url: string, cacheKey?: string | number | null): string {
  if (cacheKey === undefined || cacheKey === null || cacheKey === "") return url;
  if (/^(data:|blob:)/i.test(url)) return url;
  const key = String(cacheKey);
  const hashIdx = url.indexOf("#");
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : "";
  const baseAndQuery = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const qIdx = baseAndQuery.indexOf("?");
  const base = qIdx >= 0 ? baseAndQuery.slice(0, qIdx) : baseAndQuery;
  const params = new URLSearchParams(qIdx >= 0 ? baseAndQuery.slice(qIdx + 1) : "");
  params.set("v", key);
  return `${base}?${params.toString()}${hash}`;
}

export interface ResolveMediaUrlOptions {
  baseUrl?: string;
  /** W22-R4 P1-1：若提供当前图 ID，`assets/...` 图内留存资产走 `/api/assets/:graphId/assets/...`。 */
  graphId?: string;
  ticket?: string;
  cacheKey?: string | number;
}

/**
 * 将任意媒体引用（`http(s)://` / `data:` / `blob:` / `mount://` / 图内 `assets/...` / 工作区相对路径）
 * 解析为可直接喂给 `<img>`/`<video>`/`<audio>`/`fetch()` 的安全 URL。
 */
export function resolveMediaUrl(
  rawUri: string | undefined | null,
  opts: ResolveMediaUrlOptions = {},
): string | null {
  const trimmed = String(rawUri ?? "").trim();
  if (!trimmed) return null;
  if (/^(data:|blob:)/i.test(trimmed)) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;

  if (!opts.baseUrl) return null;

  // W22-R4 P1-1：由 assets.import_local（无 mountAlias）落盘的图内资产路径 `assets/<sha>-<name>`
  // 服务端只挂载在 GET /api/assets/:graphId/assets/...，必须优先路由到该端点。
  const normalizedAsset = trimmed.replace(/\\/g, "/").replace(/^\.\//, "");
  if (
    opts.graphId &&
    normalizedAsset.startsWith("assets/") &&
    !normalizedAsset.split("/").some((seg) => seg === "..")
  ) {
    const encoded = normalizedAsset
      .split("/")
      .filter((seg) => seg.length > 0)
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    const base = opts.baseUrl.replace(/\/+$/, "");
    let url = `${base}/api/assets/${encodeURIComponent(opts.graphId)}/${encoded}`;
    if (opts.ticket) {
      url = `${url}?ticket=${encodeURIComponent(opts.ticket)}`;
    }
    return appendCacheBuster(url, opts.cacheKey);
  }

  const parsed = parseMountUri(trimmed);
  if (!parsed) return null;
  try {
    const raw = buildMountRawUrl(opts.baseUrl, parsed.alias, parsed.relativePath, opts.ticket);
    return appendCacheBuster(raw, opts.cacheKey);
  } catch {
    return null;
  }
}
