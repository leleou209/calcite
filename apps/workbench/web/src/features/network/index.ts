/**
 * U07 · features/network 域公开出口。
 */
export {
  SUBPAGE_STORAGE_KEY,
  formatProbeBadge,
  persistSubpage,
  proxyCardStyle,
  proxySubCardStyle,
  readInitialSubpage,
  topTierOf,
  type NetworkProxySubpage,
  type TopProxyTier,
} from "./proxy-helpers.ts";
export { buildProxyOverviewParts, type ProxyOverviewTabProps } from "./ProxyOverviewTab.tsx";
export {
  buildProxyBuiltinsParts,
  buildProxySubscriptionCard,
  type ProxyBuiltinsTabProps,
  type ProxySubscriptionPanelProps,
} from "./ProxyTunnelTab.tsx";
export { buildProxyDiagnosticParts, type ProxyDiagnosticTabProps } from "./ProxyDiagnosticTab.tsx";
export { buildProxyRulesParts, type ProxyRulesTabProps } from "./ProxyRulesTab.tsx";
