/**
 * U07 · 网络代理面板共享辅助函数与样式对象（零硬编码 hex，全部走 CSS 变量）。
 */
import type { ProxyGlobalMode } from "../../types.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";

export type NetworkProxySubpage = "builtin" | "models" | "builtins" | "custom";
export type TopProxyTier = "off" | "system" | "builtin";

export const SUBPAGE_STORAGE_KEY = "calcite.networkProxy.activeSubpage.v1";

export function formatProbeBadge(
  probe: { reachable: boolean; latencyMs?: number; error?: string } | undefined,
  locale?: LocaleId,
): string {
  if (!probe) return pickLocale(locale, "未测", "—");
  if (!probe.reachable) return pickLocale(locale, "不可达", "Unreachable");
  return `${probe.latencyMs ?? 0}ms`;
}

export function topTierOf(mode: ProxyGlobalMode): TopProxyTier {
  if (mode === "direct") return "off";
  if (mode === "builtin") return "builtin";
  return "system";
}

export function readInitialSubpage(): NetworkProxySubpage {
  try {
    const raw = typeof window !== "undefined" ? window.localStorage?.getItem(SUBPAGE_STORAGE_KEY) : null;
    if (raw === "builtin" || raw === "models" || raw === "builtins" || raw === "custom") {
      return raw;
    }
  } catch (err) {
    console.debug("[proxy-helpers] read subpage preference failed:", err);
  }
  return "builtin";
}

export function persistSubpage(next: NetworkProxySubpage): void {
  try {
    window.localStorage?.setItem(SUBPAGE_STORAGE_KEY, next);
  } catch (err) {
    console.debug("[proxy-helpers] persist subpage preference failed:", err);
  }
}

export const proxyCardStyle = {
  border: "1px solid var(--border)",
  background: "var(--surface-1)",
  color: "var(--text-1)",
  borderRadius: 10,
  padding: "12px 14px",
  display: "flex",
  flexDirection: "column" as const,
  gap: 10,
};

export const proxySubCardStyle = {
  border: "1px solid var(--border)",
  background: "var(--surface-2)",
  borderRadius: 8,
  padding: "9px 10px",
  display: "flex",
  flexDirection: "column" as const,
  gap: 7,
};
