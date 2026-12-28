/**
 * U07 · NetworkProxyPanel 编排壳（已拆解至 features/network/）。
 *
 * 保留 100% 既有公开导出（NetworkProxyPanel / NetworkProxyPanelProps /
 * NetworkProxySubpage / formatProbeBadge），并继续通过 SettingsSubnavLayout
 * 呈现 4 个独立子栏。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { DaemonTransport } from "../api/transport.ts";
import { isMethodNotFoundError } from "../api/daemon-client.ts";
import type { InteractionStore } from "../store/interaction-store.ts";
import type {
  ChannelRouteMode,
  ChannelSpeedProbeResult,
  ModelCatalogItem,
  NetworkProxyRule,
  NetworkProxyState,
  ProxyScopeConfig,
} from "../types.ts";
import { getDesktopBridge } from "../lib/desktop-bridge.ts";
import { SettingsSubnavLayout, type SettingsSubnavItem } from "./SettingsSubnavLayout.tsx";
import { UiIcon } from "./icons.tsx";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import {
  buildProxyBuiltinsParts,
  buildProxyDiagnosticParts,
  buildProxyOverviewParts,
  buildProxyRulesParts,
  buildProxySubscriptionCard,
  formatProbeBadge,
  persistSubpage,
  readInitialSubpage,
  topTierOf,
  type NetworkProxySubpage,
} from "../features/network/index.ts";

export { formatProbeBadge, type NetworkProxySubpage };

export interface NetworkProxyPanelProps {
  transport: DaemonTransport;
  models: ModelCatalogItem[];
  interactionStore?: InteractionStore;
  /** 在三栏子页顶格展示时消除外边距。 */
  flushTop?: boolean;
}

export function NetworkProxyPanel(props: NetworkProxyPanelProps) {
  const { transport, models, interactionStore } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const [activeSubpage, setActiveSubpageState] = useState<NetworkProxySubpage>(readInitialSubpage);
  const [state, setState] = useState<NetworkProxyState | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [saving, setSaving] = useState(false);
  const [probingAll, setProbingAll] = useState(false);
  const [probingProviderId, setProbingProviderId] = useState<string | null>(null);
  const [customProxyDraft, setCustomProxyDraft] = useState("");
  const [bypassDraft, setBypassDraft] = useState("");
  const [newModelTarget, setNewModelTarget] = useState("");
  const [newModelRoute, setNewModelRoute] = useState<"direct" | "proxy">("proxy");
  const [newHostTarget, setNewHostTarget] = useState("");
  const [newHostRoute, setNewHostRoute] = useState<"direct" | "proxy">("proxy");
  const [installingCore, setInstallingCore] = useState(false);
  const [corePathInput, setCorePathInput] = useState("");
  const [subNameDraft, setSubNameDraft] = useState("");
  const [subUrlDraft, setSubUrlDraft] = useState("");
  const [probingNodes, setProbingNodes] = useState(false);

  const setActiveSubpage = (next: NetworkProxySubpage): void => {
    setActiveSubpageState(next);
    persistSubpage(next);
  };

  const notify = useCallback(
    (msg: string, tone: "info" | "warn" | "error" | "success" = "info"): void => {
      interactionStore?.notify(msg, tone);
    },
    [interactionStore],
  );

  const syncDrafts = (next: NetworkProxyState): void => {
    setState(next);
    setCustomProxyDraft(next.config.customProxyUrl ?? "");
    setBypassDraft(next.config.bypassHosts.join(", "));
  };

  const loadState = useCallback(async (refreshSystem = false): Promise<void> => {
    try {
      const next = await transport.rpc<NetworkProxyState>("model.network_get", { refreshSystem });
      syncDrafts(next);
      setUnsupported(false);
    } catch (err) {
      if (isMethodNotFoundError(err)) setUnsupported(true);
    }
  }, [transport]);

  useEffect(() => {
    void loadState(false);
  }, [loadState]);

  const selectableModelOptions = useMemo(() => {
    const channelIds = new Set((state?.channels ?? []).map((ch) => ch.providerId));
    const seen = new Set<string>();
    const loadedItems: Array<{ value: string; label: string }> = [];
    const channelItems: Array<{ value: string; label: string }> = [];
    for (const m of models) {
      const value = `${m.providerId}/${m.id}`;
      if (seen.has(value)) continue;
      if (m.configured && m.loaded !== false) {
        seen.add(value);
        loadedItems.push({ value, label: `[${L("已载入", "Loaded")}] ${m.providerId} / ${m.name} (${m.id})` });
      } else if (channelIds.has(m.providerId)) {
        seen.add(value);
        channelItems.push({ value, label: `${m.providerId} / ${m.name} (${m.id})` });
      }
    }
    const merged = [...loadedItems, ...channelItems.slice(0, 120)];
    return [
      { value: "", label: merged.length > 0 ? L("选择模型添加单独分流规则…", "Pick a model to add a routing rule…") : L("暂无可选模型", "No models available") },
      ...merged,
    ];
  }, [models, state?.channels, locale]);

  if (unsupported || !state) return null;

  const scopes: ProxyScopeConfig = {
    models: state.config.scopes?.models !== false,
    browser: state.config.scopes?.browser !== false,
    terminal: state.config.scopes?.terminal !== false,
    scripts: state.config.scopes?.scripts !== false,
  };
  const topTier = topTierOf(state.config.mode);

  const updateConfig = async (patch: Record<string, unknown>, toast?: string): Promise<void> => {
    setSaving(true);
    try {
      const next = await transport.rpc<NetworkProxyState>("model.network_set", patch);
      syncDrafts(next);
      if (toast) notify(toast, "success");
    } catch (err) {
      notify(L(`更新代理配置失败：${(err as Error).message}`, `Failed to update proxy config: ${(err as Error).message}`), "error");
    } finally {
      setSaving(false);
    }
  };

  const refreshSystemProxy = async (): Promise<void> => {
    setSaving(true);
    try {
      const next = await transport.rpc<NetworkProxyState>("model.network_refresh_system_proxy", {});
      syncDrafts(next);
      const tunHint = next.tun?.active
        ? L(`；检测到本机 TUN (${next.tun.interfaces.join(", ")})`, `; Host TUN detected (${next.tun.interfaces.join(", ")})`)
        : "";
      notify(
        next.systemProxy.enabled && next.systemProxy.proxyUrl
          ? L(`已检测到系统代理：${next.systemProxy.proxyUrl}${tunHint}`, `System proxy detected: ${next.systemProxy.proxyUrl}${tunHint}`)
          : L(`当前系统代理未开启${tunHint}`, `System proxy is off${tunHint}`),
        "info",
      );
    } catch (err) {
      notify(L(`刷新网络环境失败：${(err as Error).message}`, `Refresh failed: ${(err as Error).message}`), "error");
    } finally {
      setSaving(false);
    }
  };

  const runProbe = async (providerIds?: string[]): Promise<void> => {
    if (providerIds && providerIds.length === 1) setProbingProviderId(providerIds[0]!);
    else setProbingAll(true);
    try {
      const res = await transport.rpc<{ results: ChannelSpeedProbeResult[]; state: NetworkProxyState }>(
        "model.network_probe",
        providerIds ? { providerIds } : {},
      );
      if (res?.state) syncDrafts(res.state);
      notify(L(`双路测速完成（共 ${res?.results?.length ?? 0} 个渠道），智能分流已自动采用最优链路`, `Dual-path speed test finished (${res?.results?.length ?? 0} channels)`), "success");
    } catch (err) {
      notify(L(`网络测速失败：${(err as Error).message}`, `Speed probe failed: ${(err as Error).message}`), "error");
    } finally {
      setProbingAll(false);
      setProbingProviderId(null);
    }
  };

  const detectCore = async (): Promise<void> => {
    setSaving(true);
    try {
      const next = await transport.rpc<NetworkProxyState>("model.network_core_detect", {});
      syncDrafts(next);
      const cands = next.builtinTunnel?.core.detectedCandidates?.length ?? 0;
      notify(
        next.builtinTunnel?.core.installed
          ? L("外置代理核心（mihomo）已就绪", "Proxy core (mihomo) is ready")
          : cands > 0
            ? L(`扫描到 ${cands} 个本机候选核心，可直接一键借用导入`, `Found ${cands} local core candidate(s)`)
            : L("未在本机检测到 mihomo，可在线安装或手动选择本地文件", "No local mihomo found"),
        "info",
      );
    } catch (err) {
      notify(L(`检测核心失败：${(err as Error).message}`, `Core detection failed: ${(err as Error).message}`), "error");
    } finally {
      setSaving(false);
    }
  };

  const importCoreFromPath = async (sourcePath: string, copyToManaged = true): Promise<void> => {
    const trimmed = sourcePath.trim();
    if (!trimmed) return;
    setSaving(true);
    try {
      const next = await transport.rpc<NetworkProxyState>("model.network_core_import", { sourcePath: trimmed, copyToManaged });
      syncDrafts(next);
      setCorePathInput("");
      notify(L("外置代理核心导入成功（已隔离存放至方解石私有目录）", "Proxy core imported"), "success");
    } catch (err) {
      notify(L(`导入核心失败：${(err as Error).message}`, `Core import failed: ${(err as Error).message}`), "error");
    } finally {
      setSaving(false);
    }
  };

  const pickCoreFile = async (): Promise<void> => {
    const bridge = getDesktopBridge();
    if (!bridge) {
      notify(L("请在下方输入本机 mihomo 可执行文件完整路径后点击导入", "Enter local mihomo binary path below to import"), "info");
      return;
    }
    try {
      const picked = await bridge.pickFiles({
        title: L("选择本机代理核心（如 v2rayN bin/mihomo/mihomo.exe）", "Select local mihomo binary"),
        filters: [{ name: "Mihomo Core", extensions: ["exe", "*"] }],
      });
      if (Array.isArray(picked) && picked[0]) await importCoreFromPath(picked[0], true);
    } catch (err) {
      notify(L(`选择文件失败：${(err as Error).message}`, `File picker failed: ${(err as Error).message}`), "error");
    }
  };

  const installOfficialCore = async (): Promise<void> => {
    setInstallingCore(true);
    try {
      const next = await transport.rpc<NetworkProxyState>("model.network_core_install", {});
      syncDrafts(next);
      notify(L("已从官方 Release 安装 mihomo 核心", "Installed official mihomo core"), "success");
    } catch (err) {
      notify(L(`在线安装核心失败：${(err as Error).message}`, `Core installation failed: ${(err as Error).message}`), "error");
    } finally {
      setInstallingCore(false);
    }
  };

  const addSubscription = async (): Promise<void> => {
    const url = subUrlDraft.trim();
    if (!url) {
      notify(L("请输入订阅链接（支持 Clash YAML 或 Base64 节点订阅）", "Enter a subscription URL"), "warn");
      return;
    }
    setSaving(true);
    try {
      const next = await transport.rpc<NetworkProxyState>("model.network_sub_upsert", { name: subNameDraft.trim() || undefined, url, refresh: true });
      syncDrafts(next);
      setSubNameDraft("");
      setSubUrlDraft("");
      const sub = next.builtinTunnel?.subscriptions[next.builtinTunnel.subscriptions.length - 1];
      if (sub?.lastError) notify(L(`订阅已保存但拉取失败：${sub.lastError}`, `Subscription saved, fetch failed: ${sub.lastError}`), "warn");
      else notify(L(`订阅拉取成功，共解析 ${sub?.nodeCount ?? 0} 个节点`, `Subscription updated (${sub?.nodeCount ?? 0} nodes)`), "success");
    } catch (err) {
      notify(L(`添加订阅失败：${(err as Error).message}`, `Failed to add subscription: ${(err as Error).message}`), "error");
    } finally {
      setSaving(false);
    }
  };

  const refreshSubscription = async (id?: string): Promise<void> => {
    setSaving(true);
    try {
      const next = await transport.rpc<NetworkProxyState>("model.network_sub_refresh", id ? { id } : {});
      syncDrafts(next);
      notify(L("订阅节点已刷新", "Subscription refreshed"), "success");
    } catch (err) {
      notify(L(`刷新订阅失败：${(err as Error).message}`, `Refresh failed: ${(err as Error).message}`), "error");
    } finally {
      setSaving(false);
    }
  };

  const removeSubscription = async (id: string): Promise<void> => {
    setSaving(true);
    try {
      const next = await transport.rpc<NetworkProxyState>("model.network_sub_remove", { id });
      syncDrafts(next);
      notify(L("已移除订阅", "Subscription removed"), "info");
    } catch (err) {
      notify(L(`移除订阅失败：${(err as Error).message}`, `Remove failed: ${(err as Error).message}`), "error");
    } finally {
      setSaving(false);
    }
  };

  const selectTunnelNode = async (input: { nodeName?: string; selectionMode?: "manual" | "auto_fastest" }): Promise<void> => {
    setSaving(true);
    try {
      const next = await transport.rpc<NetworkProxyState>("model.network_node_select", input);
      syncDrafts(next);
      if (input.nodeName) notify(L(`已切换内置节点：${input.nodeName}`, `Switched built-in node: ${input.nodeName}`), "success");
    } catch (err) {
      notify(L(`切换节点失败：${(err as Error).message}`, `Node switch failed: ${(err as Error).message}`), "error");
    } finally {
      setSaving(false);
    }
  };

  const probeTunnelNodes = async (): Promise<void> => {
    setProbingNodes(true);
    try {
      const next = await transport.rpc<NetworkProxyState>("model.network_node_probe", {});
      syncDrafts(next);
      notify(L("内置订阅节点测速完成", "Subscription node latency test finished"), "success");
    } catch (err) {
      notify(L(`节点测速失败：${(err as Error).message}`, `Node probe failed: ${(err as Error).message}`), "error");
    } finally {
      setProbingNodes(false);
    }
  };

  const setScopeFlag = (key: keyof ProxyScopeConfig, checked: boolean): void => {
    void updateConfig({ scopes: { ...scopes, [key]: checked } }, L("代理作用域已更新", "Proxy scope updated"));
  };

  const setProviderRule = (providerId: string, route: ChannelRouteMode): void => {
    const others = state.config.rules.filter((r) => !(r.scope === "provider" && r.target.toLowerCase() === providerId.toLowerCase()));
    const nextRules: NetworkProxyRule[] = route === "auto" ? others : [...others, { scope: "provider", target: providerId, route, updatedAt: Date.now() }];
    void updateConfig({ rules: nextRules }, route === "auto" ? L(`渠道 ${providerId} 已恢复自动分流`, `Channel ${providerId} reset to auto routing`) : L(`渠道 ${providerId} 已设为${route === "proxy" ? "强制走代理" : "强制直连"}`, `Channel ${providerId} set to ${route}`));
  };

  const addScopedRule = (scope: "model" | "host", targetRaw: string, route: "direct" | "proxy"): void => {
    const target = targetRaw.trim();
    if (!target) {
      notify(scope === "model" ? L("请先选择或输入模型（providerId/modelId）", "Select or enter a model") : L("请输入域名规则（如 *.googleapis.com）", "Enter a host pattern"), "warn");
      return;
    }
    const others = state.config.rules.filter((r) => !(r.scope === scope && r.target.toLowerCase() === target.toLowerCase()));
    void updateConfig({ rules: [...others, { scope, target, route, updatedAt: Date.now() }] }, L(`已添加规则：${target}`, `Rule added: ${target}`));
    if (scope === "model") setNewModelTarget("");
    else setNewHostTarget("");
  };

  const removeRule = (rule: NetworkProxyRule): void => {
    const nextRules = state.config.rules.filter((r) => !(r.scope === rule.scope && r.target.toLowerCase() === rule.target.toLowerCase()));
    void updateConfig({ rules: nextRules }, L(`已移除规则：${rule.target}`, `Rule removed: ${rule.target}`));
  };

  const modelRules = state.config.rules.filter((r) => r.scope === "model");
  const hostRules = state.config.rules.filter((r) => r.scope === "host");
  const directCount = state.channels.filter((c) => c.effectiveRoute === "direct").length;
  const proxyCount = state.channels.filter((c) => c.effectiveRoute === "proxy").length;
  const enabledBuiltinCount = [scopes.models, scopes.browser, scopes.terminal].filter(Boolean).length;

  const overviewParts = buildProxyOverviewParts({
    state, topTier, saving, installingCore, corePathInput,
    onCorePathInputChange: setCorePathInput, customProxyDraft, onCustomProxyDraftChange: setCustomProxyDraft,
    onUpdateConfig: updateConfig, onRefreshSystemProxy: refreshSystemProxy,
    onInstallOfficialCore: installOfficialCore, onPickCoreFile: pickCoreFile,
    onDetectCore: detectCore, onImportCoreFromPath: importCoreFromPath, locale,
  });
  const builtinSubBottom = buildProxySubscriptionCard({
    state, saving, subNameDraft, onSubNameDraftChange: setSubNameDraft,
    subUrlDraft, onSubUrlDraftChange: setSubUrlDraft, probingNodes,
    onAddSubscription: addSubscription, onRefreshSubscription: refreshSubscription,
    onRemoveSubscription: removeSubscription, onSelectTunnelNode: selectTunnelNode,
    onProbeTunnelNodes: probeTunnelNodes, locale,
  });
  const diagnosticParts = buildProxyDiagnosticParts({
    state, scopes, topTier, directCount, proxyCount, saving, probingAll, probingProviderId,
    selectableModelOptions, newModelTarget, onNewModelTargetChange: setNewModelTarget,
    newModelRoute, onNewModelRouteChange: setNewModelRoute, modelRules,
    onRunProbe: runProbe, onSetProviderRule: setProviderRule,
    onAddModelRule: () => addScopedRule("model", newModelTarget, newModelRoute),
    onRemoveRule: removeRule, onSetScopeFlag: setScopeFlag, locale,
  });
  const builtinsParts = buildProxyBuiltinsParts({
    state, scopes, topTier, enabledBuiltinCount, saving,
    onSetScopeFlag: setScopeFlag, onUpdateConfig: updateConfig, locale,
  });
  const rulesParts = buildProxyRulesParts({
    state, scopes, topTier, saving, hostRules, newHostTarget,
    onNewHostTargetChange: setNewHostTarget, newHostRoute, onNewHostRouteChange: setNewHostRoute,
    bypassDraft, onBypassDraftChange: setBypassDraft,
    onAddHostRule: () => addScopedRule("host", newHostTarget, newHostRoute),
    onRemoveRule: removeRule, onSetScopeFlag: setScopeFlag,
    onSaveBypassHosts: (list) => updateConfig({ bypassHosts: list }, L("直连绕过列表已保存", "Bypass list saved")),
    locale,
  });

  const navItems: SettingsSubnavItem<NetworkProxySubpage>[] = [
    { id: "builtin", label: L("内置代理配置", "Built-in Proxy"), description: L("三档总模式、系统代理、mihomo 核心与订阅节点", "Modes, OS proxy, mihomo core & subscriptions"), icon: "shield", badge: topTier === "off" ? L("关", "Off") : topTier === "builtin" ? L("内置", "Core") : L("系统", "OS") },
    { id: "models", label: L("模型代理配置", "Model Proxy"), description: L("厂商渠道双路测速、智能分流与单模型覆写规则", "Channel speed probe & per-model rules"), icon: "sliders", badge: `${directCount}/${proxyCount}` },
    { id: "builtins", label: L("内置功能件配置", "Built-in Modules"), description: L("内置浏览器、内置终端、回环网关与 TUN 退让", "Browser, terminal, loopback gateway & TUN guard"), icon: "layers", badge: `${enabledBuiltinCount}/3` },
    { id: "custom", label: L("自定义组件配置", "Custom Components"), description: L("自定义域名规则、脚本/MCP 子进程与绕过白名单", "Host rules, scripts/MCP & bypass list"), icon: "plug", badge: hostRules.length > 0 ? hostRules.length : undefined },
  ];

  const activeParts = activeSubpage === "models"
    ? diagnosticParts
    : activeSubpage === "builtins"
      ? builtinsParts
      : activeSubpage === "custom"
        ? rulesParts
        : { main: overviewParts.main, subTop: overviewParts.subTop, subBottom: builtinSubBottom };

  const sidebarFooter = (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {state.gateway?.url && (
        <span className="tag mono" style={{ fontSize: 8.5, overflow: "hidden", textOverflow: "ellipsis" }}>
          GW: {state.gateway.url.replace(/^http:\/\//, "")}
        </span>
      )}
      <span className="mono subtle" style={{ fontSize: 8.5, overflow: "hidden", textOverflow: "ellipsis" }}>
        {L("上游：", "Up: ")}{state.activeProxyUrl?.replace(/^https?:\/\//, "") ?? L("直连", "Direct")}
      </span>
      <button type="button" className="btn tiny" disabled={saving} onClick={() => void refreshSystemProxy()}>
        <UiIcon name="refresh" size={10} /> {L("刷新网络状态", "Refresh Status")}
      </button>
    </div>
  );

  return (
    <div data-testid="network-proxy-panel" style={{ marginTop: props.flushTop ? 0 : 12 }}>
      <SettingsSubnavLayout<NetworkProxySubpage>
        testId="network-subnav-workspace"
        navTitle={L("网络代理菜单", "Network Proxy")}
        navAriaLabel={L("网络代理子栏目导航", "Network proxy sections")}
        items={navItems}
        activeId={activeSubpage}
        onSelect={setActiveSubpage}
        main={activeParts.main}
        subTop={activeParts.subTop}
        subBottom={activeParts.subBottom}
        sidebarFooter={sidebarFooter}
      />
    </div>
  );
}
