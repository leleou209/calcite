/**
 * @calcite/workbench —— 内置浏览器工作台共享类型、常量与错误格式化辅助函数。
 */
import type { WebSourceSnapshot } from "../../types.ts";
import { pickLocale } from "../../lib/i18n.ts";

export interface ElectronWebViewElement extends HTMLElement {
  src: string;
  partition?: string;
  getWebContentsId?: () => number;
  getURL?: () => string;
  getTitle?: () => string;
  canGoBack?: () => boolean;
  canGoForward?: () => boolean;
  goBack?: () => void;
  goForward?: () => void;
  reload?: () => void;
  stop?: () => void;
  loadURL?: (url: string) => Promise<void> | void;
}

export interface BrowserStatusPayload {
  attached: boolean;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

export interface AgentActivityState {
  busy: boolean;
  action: string;
  detail?: string;
  url?: string;
  webContentsId?: number;
}

export interface WebFetchPreviewResponse {
  snapshot?: WebSourceSnapshot;
  screenshotAttachment?: { uri?: string; dataUrl?: string };
}

export interface WebviewLoadError {
  errorCode?: number;
  errorDescription: string;
  url?: string;
}

export type ActivePopover = "none" | "engine" | "bookmarks" | "history" | "bookmark-edit";

export const DEFAULT_DOCK_WIDTH = 520;
export const MIN_DOCK_WIDTH = 380;
export const MAX_DOCK_WIDTH = 960;
export const DEFAULT_BLANK_URL = "about:blank";

export function clampBrowserDockWidth(next: number): number {
  return Math.max(MIN_DOCK_WIDTH, Math.min(MAX_DOCK_WIDTH, Math.round(next)));
}

export function formatLoadErrorSummary(
  err: WebviewLoadError,
  locale: "zh-CN" | "en-US",
  humanize: (raw: string, loc: "zh-CN" | "en-US") => string,
): string {
  const code = err.errorCode;
  if (code === -105) {
    return pickLocale(locale, "无法解析域名，请检查网址拼写或网络连接", "Could not resolve host — check the URL or network");
  }
  if (code === -102) {
    return pickLocale(locale, "目标服务器拒绝连接，请确认服务已启动", "Connection refused — verify the target server is running");
  }
  if (code === -106) {
    return pickLocale(locale, "当前网络已断开，无法加载页面", "No internet connection");
  }
  if (code === -118 || code === -7) {
    return pickLocale(locale, "页面加载超时，请稍后重试", "Page load timed out — please retry");
  }
  if (typeof code === "number" && code <= -200 && code >= -220) {
    return pickLocale(locale, "HTTPS 证书校验未通过，页面已被拦截", "HTTPS certificate validation failed");
  }
  if (err.errorDescription && /fetch failed|econnrefused|enotfound|err_connection_refused|err_name_not_resolved/i.test(err.errorDescription)) {
    return humanize(err.errorDescription, locale);
  }
  return pickLocale(
    locale,
    `页面加载失败${err.errorDescription ? `：${err.errorDescription}` : ""}`,
    `Failed to load page${err.errorDescription ? `: ${err.errorDescription}` : ""}`,
  );
}
