/**
 * 内置浏览器状态与持久化中心（零第三方依赖，可被 Node 原生单测直接导入）：
 * - 搜索引擎预设目录与 Omnibox 智能输入解析（网址 vs 关键词检索）；
 * - 全局网页收藏夹（localStorage + Electron 桌面偏好双写，跨项目与重启共享）；
 * - 最近访问记录（去重、限容、时间倒序、单条/清空删除）；
 * - Omnibox 联想建议（收藏夹 + 最近访问 + 即时搜索/直达）；
 * - 多标签页状态纯函数（创建、关闭、上限裁剪、标题归一化）。
 */
import type { BrowserSearchEngineId } from "./builtin-components-prefs.ts";

export interface BrowserSearchEngineSpec {
  id: BrowserSearchEngineId;
  nameZh: string;
  nameEn: string;
  shortLabel: string;
  homeUrl: string;
  searchUrlTemplate: string;
}

export const BROWSER_SEARCH_ENGINES: ReadonlyArray<BrowserSearchEngineSpec> = [
  {
    id: "bing",
    nameZh: "必应 Bing",
    nameEn: "Bing",
    shortLabel: "Bing",
    homeUrl: "https://www.bing.com/",
    searchUrlTemplate: "https://www.bing.com/search?q=%s",
  },
  {
    id: "google",
    nameZh: "Google",
    nameEn: "Google",
    shortLabel: "Google",
    homeUrl: "https://www.google.com/",
    searchUrlTemplate: "https://www.google.com/search?q=%s",
  },
  {
    id: "baidu",
    nameZh: "百度",
    nameEn: "Baidu",
    shortLabel: "百度",
    homeUrl: "https://www.baidu.com/",
    searchUrlTemplate: "https://www.baidu.com/s?wd=%s",
  },
  {
    id: "duckduckgo",
    nameZh: "DuckDuckGo",
    nameEn: "DuckDuckGo",
    shortLabel: "DDG",
    homeUrl: "https://duckduckgo.com/",
    searchUrlTemplate: "https://duckduckgo.com/?q=%s",
  },
  {
    id: "custom",
    nameZh: "自定义引擎",
    nameEn: "Custom Engine",
    shortLabel: "自定义",
    homeUrl: "",
    searchUrlTemplate: "",
  },
];

export interface BrowserBookmark {
  id: string;
  title: string;
  url: string;
  folder: string;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface BrowserHistoryEntry {
  id: string;
  url: string;
  title: string;
  visitedAt: number;
  visitCount: number;
}

export interface BrowserTabState {
  id: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  webContentsId?: number;
  loadError: {
    errorCode?: number;
    errorDescription: string;
    url?: string;
  } | null;
}

export interface OmniboxResolution {
  kind: "blank" | "url" | "search";
  url: string;
  query?: string;
  engineId?: BrowserSearchEngineId;
}

export interface OmniboxSuggestion {
  id: string;
  kind: "bookmark" | "history" | "search" | "navigate";
  title: string;
  subtitle: string;
  url: string;
  query?: string;
}

export const BROWSER_BOOKMARKS_STORAGE_KEY = "calcite.browserBookmarks.v1";
export const BROWSER_HISTORY_STORAGE_KEY = "calcite.browserHistory.v1";
export const DESKTOP_PREF_BROWSER_BOOKMARKS = "browserBookmarks";
export const DESKTOP_PREF_BROWSER_HISTORY = "browserHistory";
export const MAX_BROWSER_BOOKMARKS = 200;
export const MAX_BROWSER_HISTORY = 120;
export const MAX_BROWSER_TABS = 10;
export const DEFAULT_BOOKMARK_FOLDER = "常用";

function makeRecordId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

export function isValidCustomSearchTemplate(template: string | undefined | null): boolean {
  const trimmed = String(template ?? "").trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return false;
  if (!trimmed.includes("%s")) return false;
  try {
    const probe = new URL(trimmed.replace(/%s/g, "calcite"));
    return probe.protocol === "http:" || probe.protocol === "https:";
  } catch {
    return false;
  }
}

export function resolveSearchEngine(opts?: {
  searchEngineId?: BrowserSearchEngineId;
  customSearchUrlTemplate?: string;
}): BrowserSearchEngineSpec {
  const id = opts?.searchEngineId ?? "bing";
  if (id === "custom" && isValidCustomSearchTemplate(opts?.customSearchUrlTemplate)) {
    const template = String(opts?.customSearchUrlTemplate).trim();
    let host = "Custom";
    try {
      host = new URL(template.replace(/%s/g, "q")).hostname.replace(/^www\./, "") || "Custom";
    } catch (err) {
      console.debug("[browser-state] parse custom search host failed:", err);
    }
    return {
      id: "custom",
      nameZh: `自定义 (${host})`,
      nameEn: `Custom (${host})`,
      shortLabel: host.slice(0, 10),
      homeUrl: "",
      searchUrlTemplate: template,
    };
  }
  const found = BROWSER_SEARCH_ENGINES.find((item) => item.id === id && item.id !== "custom");
  return found ?? BROWSER_SEARCH_ENGINES[0]!;
}

export function buildSearchUrl(
  query: string,
  opts?: { searchEngineId?: BrowserSearchEngineId; customSearchUrlTemplate?: string },
): string {
  const engine = resolveSearchEngine(opts);
  const encoded = encodeURIComponent(query.trim());
  return engine.searchUrlTemplate.replace(/%s/g, encoded);
}

/**
 * 判断地址栏输入是否更像网址（URL / localhost / IP / 合法域名），而非搜索词。
 */
export function isLikelyUrlInput(raw: string | undefined | null): boolean {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return false;
  if (/\s/.test(trimmed)) return false;
  if (/^(https?:\/\/|about:|file:\/\/)/i.test(trimmed)) return true;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(\/.*)?$/i.test(trimmed)) return true;
  if (/^(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?(\/.*)?$/.test(trimmed)) return true;
  // 形如 example.com / docs.github.com/zh / foo.co.uk:8080/path（排除纯数字如 3.14）
  const hostPart = trimmed.split(/[/?#]/)[0] ?? "";
  const hostWithoutPort = hostPart.replace(/:\d{1,5}$/, "");
  if (!hostWithoutPort.includes(".")) return false;
  if (/^\d+(?:\.\d+)+$/.test(hostWithoutPort)) return false;
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/i.test(hostWithoutPort);
}

/**
 * 解析地址栏 / 搜索框输入：
 * - 空串 / `about:blank` / `calcite://newtab` → 打开内置起始页（blank）；
 * - 合法网址 / localhost / 域名 → 归一化为 URL；
 * - 其他自然语言或关键词 → 走默认搜索引擎。
 */
export function resolveOmniboxInput(
  raw: string | undefined | null,
  engineOpts?: { searchEngineId?: BrowserSearchEngineId; customSearchUrlTemplate?: string },
): OmniboxResolution {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed || /^about:blank$/i.test(trimmed) || /^calcite:\/\/newtab$/i.test(trimmed)) {
    return { kind: "blank", url: "" };
  }
  if (isLikelyUrlInput(trimmed)) {
    if (/^(https?:\/\/|about:|file:\/\/)/i.test(trimmed)) {
      return { kind: "url", url: trimmed };
    }
    if (
      /^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(\/|$)/i.test(trimmed) ||
      /^(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?(\/|$)/.test(trimmed)
    ) {
      return { kind: "url", url: `http://${trimmed}` };
    }
    return { kind: "url", url: `https://${trimmed}` };
  }
  const engine = resolveSearchEngine(engineOpts);
  return {
    kind: "search",
    url: buildSearchUrl(trimmed, engineOpts),
    query: trimmed,
    engineId: engine.id,
  };
}

export function isBlankTabUrl(url: string | undefined | null): boolean {
  const trimmed = String(url ?? "").trim();
  return !trimmed || /^about:blank$/i.test(trimmed) || /^calcite:\/\/newtab$/i.test(trimmed);
}

export function isHttpUrl(url: string | undefined | null): boolean {
  return /^https?:\/\//i.test(String(url ?? "").trim());
}

export function canonicalizeBookmarkUrl(rawUrl: string): string {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return parsed.href;
  } catch {
    return "";
  }
}

export function extractDisplayHost(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.hostname.replace(/^www\./i, "") || parsed.host || url;
  } catch {
    return url;
  }
}

export function extractSiteBadgeLetter(title: string, url: string): string {
  const host = extractDisplayHost(url);
  const candidate = (host || title || "W").trim();
  const ch = candidate.charAt(0).toUpperCase();
  return ch || "W";
}

// ── 全局网页收藏夹纯函数 ──────────────────────────────────────────────

export function normalizeBookmarks(raw: unknown): BrowserBookmark[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: BrowserBookmark[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Partial<BrowserBookmark>;
    const url = canonicalizeBookmarkUrl(String(obj.url ?? ""));
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const now = Date.now();
    const createdAt = typeof obj.createdAt === "number" && Number.isFinite(obj.createdAt) ? obj.createdAt : now;
    const updatedAt = typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) ? obj.updatedAt : createdAt;
    const title = String(obj.title ?? "").trim() || extractDisplayHost(url);
    const folder = String(obj.folder ?? "").trim().slice(0, 32) || DEFAULT_BOOKMARK_FOLDER;
    out.push({
      id: typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : makeRecordId("bm"),
      title: title.slice(0, 120),
      url,
      folder,
      pinned: Boolean(obj.pinned),
      createdAt,
      updatedAt,
    });
    if (out.length >= MAX_BROWSER_BOOKMARKS) break;
  }
  return out;
}

export function findBookmarkByUrl(bookmarks: readonly BrowserBookmark[], url: string): BrowserBookmark | undefined {
  const canon = canonicalizeBookmarkUrl(url);
  if (!canon) return undefined;
  return bookmarks.find((item) => item.url === canon);
}

export function upsertBookmark(
  bookmarks: readonly BrowserBookmark[],
  input: { id?: string; url: string; title?: string; folder?: string; pinned?: boolean },
  now = Date.now(),
): BrowserBookmark[] {
  const canon = canonicalizeBookmarkUrl(input.url);
  if (!canon) return [...bookmarks];
  const title = (input.title ?? "").trim().slice(0, 120) || extractDisplayHost(canon);
  const folder = (input.folder ?? "").trim().slice(0, 32) || DEFAULT_BOOKMARK_FOLDER;
  const existingIdx = bookmarks.findIndex((item) => (input.id ? item.id === input.id : item.url === canon));
  if (existingIdx >= 0) {
    const prev = bookmarks[existingIdx]!;
    const next = [...bookmarks];
    next[existingIdx] = {
      ...prev,
      url: canon,
      title,
      folder,
      pinned: input.pinned ?? prev.pinned,
      updatedAt: now,
    };
    return next;
  }
  const created: BrowserBookmark = {
    id: input.id || makeRecordId("bm"),
    title,
    url: canon,
    folder,
    pinned: input.pinned ?? true,
    createdAt: now,
    updatedAt: now,
  };
  return [created, ...bookmarks].slice(0, MAX_BROWSER_BOOKMARKS);
}

export function removeBookmarkById(bookmarks: readonly BrowserBookmark[], id: string): BrowserBookmark[] {
  return bookmarks.filter((item) => item.id !== id);
}

export function toggleBookmarkPinned(bookmarks: readonly BrowserBookmark[], id: string, now = Date.now()): BrowserBookmark[] {
  return bookmarks.map((item) => (item.id === id ? { ...item, pinned: !item.pinned, updatedAt: now } : item));
}

// ── 最近访问历史纯函数 ───────────────────────────────────────────────

export function normalizeHistory(raw: unknown): BrowserHistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: BrowserHistoryEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Partial<BrowserHistoryEntry>;
    const url = canonicalizeBookmarkUrl(String(obj.url ?? ""));
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const visitedAt = typeof obj.visitedAt === "number" && Number.isFinite(obj.visitedAt) ? obj.visitedAt : Date.now();
    const visitCount = typeof obj.visitCount === "number" && Number.isFinite(obj.visitCount) && obj.visitCount > 0 ? Math.floor(obj.visitCount) : 1;
    out.push({
      id: typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : makeRecordId("hist"),
      url,
      title: (String(obj.title ?? "").trim() || extractDisplayHost(url)).slice(0, 140),
      visitedAt,
      visitCount,
    });
    if (out.length >= MAX_BROWSER_HISTORY) break;
  }
  return out.sort((a, b) => b.visitedAt - a.visitedAt);
}

export function recordHistoryVisit(
  history: readonly BrowserHistoryEntry[],
  input: { url: string; title?: string },
  now = Date.now(),
): BrowserHistoryEntry[] {
  const canon = canonicalizeBookmarkUrl(input.url);
  if (!canon) return [...history];
  const existing = history.find((item) => item.url === canon);
  const nextTitle = (input.title ?? "").trim() || existing?.title || extractDisplayHost(canon);
  const updated: BrowserHistoryEntry = {
    id: existing?.id ?? makeRecordId("hist"),
    url: canon,
    title: nextTitle.slice(0, 140),
    visitedAt: now,
    visitCount: (existing?.visitCount ?? 0) + 1,
  };
  const rest = history.filter((item) => item.url !== canon);
  return [updated, ...rest].slice(0, MAX_BROWSER_HISTORY);
}

export function removeHistoryEntryById(history: readonly BrowserHistoryEntry[], id: string): BrowserHistoryEntry[] {
  return history.filter((item) => item.id !== id);
}

export function formatRelativeVisitTime(visitedAt: number, locale: "zh-CN" | "en-US", now = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((now - visitedAt) / 1000));
  if (diffSec < 60) return locale === "en-US" ? "Just now" : "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return locale === "en-US" ? `${diffMin}m ago` : `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return locale === "en-US" ? `${diffHour}h ago` : `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return locale === "en-US" ? `${diffDay}d ago` : `${diffDay} 天前`;
  const d = new Date(visitedAt);
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${m}-${day}`;
}

// ── Omnibox 下拉联想建议 ─────────────────────────────────────────────

export function buildOmniboxSuggestions(
  rawQuery: string,
  bookmarks: readonly BrowserBookmark[],
  history: readonly BrowserHistoryEntry[],
  engineOpts: { searchEngineId?: BrowserSearchEngineId; customSearchUrlTemplate?: string },
  locale: "zh-CN" | "en-US",
  limit = 8,
): OmniboxSuggestion[] {
  const q = rawQuery.trim();
  const qLower = q.toLowerCase();
  const out: OmniboxSuggestion[] = [];
  const seenUrls = new Set<string>();

  if (q) {
    const resolved = resolveOmniboxInput(q, engineOpts);
    const engine = resolveSearchEngine(engineOpts);
    if (resolved.kind === "url") {
      out.push({
        id: "omni-direct-url",
        kind: "navigate",
        title: resolved.url,
        subtitle: locale === "en-US" ? "Open URL" : "访问网址",
        url: resolved.url,
      });
      seenUrls.add(resolved.url);
    } else if (resolved.kind === "search") {
      out.push({
        id: "omni-direct-search",
        kind: "search",
        title: q,
        subtitle: locale === "en-US" ? `Search with ${engine.nameEn}` : `使用 ${engine.nameZh} 搜索`,
        url: resolved.url,
        query: q,
      });
    }
  }

  for (const bm of bookmarks) {
    if (out.length >= limit) break;
    if (seenUrls.has(bm.url)) continue;
    if (qLower && !bm.title.toLowerCase().includes(qLower) && !bm.url.toLowerCase().includes(qLower) && !bm.folder.toLowerCase().includes(qLower)) {
      continue;
    }
    seenUrls.add(bm.url);
    out.push({
      id: `omni-bm-${bm.id}`,
      kind: "bookmark",
      title: bm.title,
      subtitle: `${bm.folder} · ${extractDisplayHost(bm.url)}`,
      url: bm.url,
    });
  }

  for (const h of history) {
    if (out.length >= limit) break;
    if (seenUrls.has(h.url)) continue;
    if (qLower && !h.title.toLowerCase().includes(qLower) && !h.url.toLowerCase().includes(qLower)) {
      continue;
    }
    seenUrls.add(h.url);
    out.push({
      id: `omni-hist-${h.id}`,
      kind: "history",
      title: h.title,
      subtitle: extractDisplayHost(h.url),
      url: h.url,
    });
  }

  return out;
}

// ── 多标签页纯函数 ───────────────────────────────────────────────────

export function createBrowserTab(initialUrl = "", title = ""): BrowserTabState {
  const cleanUrl = isBlankTabUrl(initialUrl) ? "" : initialUrl.trim();
  return {
    id: makeRecordId("tab"),
    url: cleanUrl,
    title: title.trim(),
    loading: false,
    canGoBack: false,
    canGoForward: false,
    loadError: null,
  };
}

export function closeBrowserTabInList(
  tabs: readonly BrowserTabState[],
  activeTabId: string,
  closingTabId: string,
): { tabs: BrowserTabState[]; activeTabId: string } {
  const idx = tabs.findIndex((item) => item.id === closingTabId);
  if (idx < 0) return { tabs: [...tabs], activeTabId };
  if (tabs.length <= 1) {
    const fresh = createBrowserTab("");
    return { tabs: [fresh], activeTabId: fresh.id };
  }
  const nextTabs = tabs.filter((item) => item.id !== closingTabId);
  if (activeTabId !== closingTabId) {
    return { tabs: nextTabs, activeTabId };
  }
  const fallbackIdx = Math.min(idx, nextTabs.length - 1);
  return { tabs: nextTabs, activeTabId: nextTabs[fallbackIdx]!.id };
}

// ── 本地与桌面偏好双写持久化订阅 ──────────────────────────────────────

const bookmarkListeners = new Set<() => void>();
const historyListeners = new Set<() => void>();

function mirrorToDesktopPref(key: string, value: unknown): void {
  if (typeof window === "undefined") return;
  const bridge = window.calciteDesktop;
  if (bridge?.writePref) {
    void bridge.writePref(key, value).catch(() => undefined);
  }
}

export function readBrowserBookmarks(): BrowserBookmark[] {
  if (typeof window === "undefined" || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(BROWSER_BOOKMARKS_STORAGE_KEY);
    if (!raw) return [];
    return normalizeBookmarks(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function writeBrowserBookmarks(next: readonly BrowserBookmark[], opts?: { skipDesktopMirror?: boolean }): BrowserBookmark[] {
  const normalized = normalizeBookmarks(next);
  if (typeof window !== "undefined" && window.localStorage) {
    try {
      window.localStorage.setItem(BROWSER_BOOKMARKS_STORAGE_KEY, JSON.stringify(normalized));
    } catch (err) {
      console.debug("[browser-state] persist bookmarks failed:", err);
    }
  }
  if (!opts?.skipDesktopMirror) {
    mirrorToDesktopPref(DESKTOP_PREF_BROWSER_BOOKMARKS, normalized);
  }
  for (const fn of bookmarkListeners) {
    try {
      fn();
    } catch (err) {
      console.debug("[browser-state] bookmark listener error:", err);
    }
  }
  return normalized;
}

export function subscribeBrowserBookmarks(cb: () => void): () => void {
  bookmarkListeners.add(cb);
  return () => {
    bookmarkListeners.delete(cb);
  };
}

export function readBrowserHistory(): BrowserHistoryEntry[] {
  if (typeof window === "undefined" || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(BROWSER_HISTORY_STORAGE_KEY);
    if (!raw) return [];
    return normalizeHistory(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function writeBrowserHistory(next: readonly BrowserHistoryEntry[], opts?: { skipDesktopMirror?: boolean }): BrowserHistoryEntry[] {
  const normalized = normalizeHistory(next);
  if (typeof window !== "undefined" && window.localStorage) {
    try {
      window.localStorage.setItem(BROWSER_HISTORY_STORAGE_KEY, JSON.stringify(normalized));
    } catch (err) {
      console.debug("[browser-state] persist history failed:", err);
    }
  }
  if (!opts?.skipDesktopMirror) {
    mirrorToDesktopPref(DESKTOP_PREF_BROWSER_HISTORY, normalized);
  }
  for (const fn of historyListeners) {
    try {
      fn();
    } catch (err) {
      console.debug("[browser-state] history listener error:", err);
    }
  }
  return normalized;
}

export function subscribeBrowserHistory(cb: () => void): () => void {
  historyListeners.add(cb);
  return () => {
    historyListeners.delete(cb);
  };
}
