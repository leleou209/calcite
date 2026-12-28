/**
 * DemoDaemon 扩展模块：账号订阅渠道（ChatGPT / Gemini / Claude）与网络代理智能分流模拟。
 * 独立拆文件避免 demo-daemon.ts 膨胀。
 */
import type {
  AccountChannelInfo,
  BuiltinTunnelState,
  ChannelSpeedProbeResult,
  EffectiveChannelRoute,
  NetworkProxyConfig,
  NetworkProxyRule,
  NetworkProxyState,
  OAuthLoginSessionSnapshot,
  ProviderSummary,
  ProxyGlobalMode,
  ProxyScopeConfig,
  SystemProxySnapshot,
} from "../types.ts";

const DOMESTIC_IDS = new Set(["deepseek", "siliconflow", "ollama-local"]);

export class DemoNetworkAccountsState {
  private readonly oauthSessions = new Map<string, OAuthLoginSessionSnapshot>();
  private readonly connectedAccounts = new Map<string, string>();
  private systemProxy: SystemProxySnapshot = {
    enabled: true,
    proxyUrl: "http://127.0.0.1:7890",
    httpProxy: "http://127.0.0.1:7890",
    httpsProxy: "http://127.0.0.1:7890",
    bypassList: ["localhost", "127.0.0.1", "*.local"],
    source: "windows_registry",
    detectedAt: Date.now(),
  };
  private config: NetworkProxyConfig = {
    schemaVersion: 1,
    followSystemProxy: true,
    mode: "smart",
    bypassHosts: ["localhost", "127.0.0.1", "::1", "*.local"],
    rules: [],
    smartLatencyDeltaMs: 120,
    probeCache: {},
    scopes: { models: true, browser: true, terminal: true, scripts: true },
    autoYieldOnTun: true,
    builtinSmartRouting: true,
  };
  private builtinTunnel: BuiltinTunnelState = {
    core: {
      installed: false,
      running: false,
      yieldedByTun: false,
    },
    subscriptions: [],
    nodes: [],
    selectionMode: "manual",
  };

  handleRpc(
    method: string,
    params: Record<string, unknown>,
    providers: readonly ProviderSummary[],
  ): { handled: true; result: unknown } | { handled: false } {
    switch (method) {
      case "model.list_account_channels":
        return { handled: true, result: this.listAccountChannels(providers) };
      case "model.oauth_start": {
        const providerId = String(params.providerId ?? "");
        const sessionId = `demo_oauth_${Math.random().toString(36).slice(2, 10)}`;
        const now = Date.now();
        const snap: OAuthLoginSessionSnapshot = {
          sessionId,
          providerId,
          status: "waiting_auth",
          authUrl: `https://auth.example.com/oauth/authorize?provider=${encodeURIComponent(providerId)}`,
          instructions: "Demo mode: submit any code to complete authorization.",
          pendingPrompt: {
            type: "manual_code",
            message: "Paste callback URL or code (demo):",
            placeholder: "code#state",
          },
          startedAt: now,
          updatedAt: now,
        };
        this.oauthSessions.set(sessionId, snap);
        return { handled: true, result: structuredClone(snap) };
      }
      case "model.oauth_status": {
        const sessionId = String(params.sessionId ?? "");
        const snap = this.oauthSessions.get(sessionId);
        if (!snap) throw new Error(`OAuth session not found: ${sessionId}`);
        return { handled: true, result: structuredClone(snap) };
      }
      case "model.oauth_submit": {
        const sessionId = String(params.sessionId ?? "");
        const snap = this.oauthSessions.get(sessionId);
        if (!snap) throw new Error(`OAuth session not found: ${sessionId}`);
        snap.status = "succeeded";
        snap.pendingPrompt = undefined;
        snap.accountHint = "demo***user";
        snap.updatedAt = Date.now();
        this.connectedAccounts.set(snap.providerId, snap.accountHint);
        return { handled: true, result: structuredClone(snap) };
      }
      case "model.oauth_cancel": {
        const sessionId = String(params.sessionId ?? "");
        const snap = this.oauthSessions.get(sessionId);
        if (!snap) throw new Error(`OAuth session not found: ${sessionId}`);
        snap.status = "cancelled";
        snap.pendingPrompt = undefined;
        snap.updatedAt = Date.now();
        return { handled: true, result: structuredClone(snap) };
      }
      case "model.oauth_logout": {
        const providerId = String(params.providerId ?? "");
        this.connectedAccounts.delete(providerId);
        return { handled: true, result: { ok: true, providerId, configured: false } };
      }
      case "model.import_cli_auth": {
        const providerId = String(params.providerId ?? "");
        this.connectedAccounts.set(providerId, "cli***demo");
        return { handled: true, result: { ok: true, providerId, configured: true, accountHint: "cli***demo" } };
      }
      case "model.network_get":
        return { handled: true, result: this.buildNetworkState(providers) };
      case "model.network_refresh_system_proxy":
        this.systemProxy = { ...this.systemProxy, detectedAt: Date.now() };
        return { handled: true, result: this.buildNetworkState(providers) };
      case "model.network_set": {
        if (typeof params.followSystemProxy === "boolean") this.config.followSystemProxy = params.followSystemProxy;
        if (typeof params.mode === "string" && ["smart", "system", "custom", "builtin", "direct"].includes(params.mode)) {
          this.config.mode = params.mode as ProxyGlobalMode;
        }
        if (params.customProxyUrl === null || params.customProxyUrl === "") {
          delete this.config.customProxyUrl;
        } else if (typeof params.customProxyUrl === "string") {
          this.config.customProxyUrl = params.customProxyUrl.trim();
        }
        if (Array.isArray(params.bypassHosts)) {
          this.config.bypassHosts = params.bypassHosts.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
        }
        if (Array.isArray(params.rules)) {
          this.config.rules = params.rules as NetworkProxyRule[];
        }
        if (params.scopes && typeof params.scopes === "object") {
          const cur = this.config.scopes ?? { models: true, browser: true, terminal: true, scripts: true };
          const patch = params.scopes as Partial<ProxyScopeConfig>;
          this.config.scopes = {
            models: patch.models ?? cur.models,
            browser: patch.browser ?? cur.browser,
            terminal: patch.terminal ?? cur.terminal,
            scripts: patch.scripts ?? cur.scripts,
          };
        }
        if (typeof params.autoYieldOnTun === "boolean") this.config.autoYieldOnTun = params.autoYieldOnTun;
        if (typeof params.builtinSmartRouting === "boolean") this.config.builtinSmartRouting = params.builtinSmartRouting;
        this.builtinTunnel.core.running = this.config.mode === "builtin" && this.builtinTunnel.core.installed && this.builtinTunnel.nodes.length > 0;
        if (this.builtinTunnel.core.running) this.builtinTunnel.core.proxyUrl = "http://127.0.0.1:49152";
        else delete this.builtinTunnel.core.proxyUrl;
        return { handled: true, result: this.buildNetworkState(providers) };
      }
      case "model.network_core_detect":
        return { handled: true, result: this.buildNetworkState(providers) };
      case "model.network_core_import":
      case "model.network_core_install": {
        this.builtinTunnel.core = {
          installed: true,
          binaryPath: typeof params.sourcePath === "string" ? params.sourcePath : "~/.calcite/agent/bin/mihomo",
          source: method === "model.network_core_install" ? "managed" : "custom",
          version: "Mihomo Meta v1.19 (demo)",
          running: this.config.mode === "builtin" && this.builtinTunnel.nodes.length > 0,
          yieldedByTun: false,
        };
        return { handled: true, result: this.buildNetworkState(providers) };
      }
      case "model.network_sub_upsert": {
        const id = typeof params.id === "string" ? params.id : `demo_sub_${Date.now().toString(36)}`;
        const name = typeof params.name === "string" && params.name.trim() ? params.name.trim() : "Demo Subscription";
        this.builtinTunnel.subscriptions = [
          ...this.builtinTunnel.subscriptions.filter((s) => s.id !== id),
          { id, name, urlMasked: "https://sub.example.com/link?***", nodeCount: 2, updatedAt: Date.now(), format: "clash_yaml" },
        ];
        this.builtinTunnel.activeSubscriptionId = id;
        this.builtinTunnel.nodes = [
          { name: "HK 01 · Demo", type: "vless", server: "hk.example.com", port: 443, subscriptionId: id, latencyMs: 42, reachable: true },
          { name: "JP 02 · Demo", type: "hysteria2", server: "jp.example.com", port: 443, subscriptionId: id, latencyMs: 68, reachable: true },
        ];
        this.builtinTunnel.activeNodeName = this.builtinTunnel.nodes[0]!.name;
        return { handled: true, result: this.buildNetworkState(providers) };
      }
      case "model.network_sub_refresh":
        return { handled: true, result: this.buildNetworkState(providers) };
      case "model.network_sub_remove": {
        const id = String(params.id ?? "");
        this.builtinTunnel.subscriptions = this.builtinTunnel.subscriptions.filter((s) => s.id !== id);
        this.builtinTunnel.nodes = this.builtinTunnel.nodes.filter((n) => n.subscriptionId !== id);
        return { handled: true, result: this.buildNetworkState(providers) };
      }
      case "model.network_node_select": {
        if (params.selectionMode === "manual" || params.selectionMode === "auto_fastest") {
          this.builtinTunnel.selectionMode = params.selectionMode;
        }
        if (typeof params.nodeName === "string" && params.nodeName.trim()) {
          this.builtinTunnel.activeNodeName = params.nodeName.trim();
        }
        return { handled: true, result: this.buildNetworkState(providers) };
      }
      case "model.network_node_probe": {
        this.builtinTunnel.nodes = this.builtinTunnel.nodes.map((n, idx) => ({
          ...n,
          reachable: true,
          latencyMs: 38 + idx * 24,
          testedAt: Date.now(),
        }));
        return { handled: true, result: this.buildNetworkState(providers) };
      }
      case "model.network_probe": {
        const reqIds = Array.isArray(params.providerIds) ? params.providerIds.map(String) : providers.map((p) => p.id);
        const results: ChannelSpeedProbeResult[] = reqIds.map((pid) => {
          const domestic = DOMESTIC_IDS.has(pid);
          const probe: ChannelSpeedProbeResult = {
            providerId: pid,
            endpointUrl: providers.find((p) => p.id === pid)?.baseUrl ?? `https://api.${pid}.example.com`,
            host: `${pid}.example.com`,
            probedAt: Date.now(),
            direct: domestic ? { reachable: true, latencyMs: 38, statusCode: 200 } : { reachable: false, latencyMs: 5000, error: "连接超时" },
            proxy: { reachable: true, latencyMs: domestic ? 192 : 145, statusCode: 200 },
            recommendedRoute: domestic ? "direct" : "proxy",
            reason: domestic ? "直连 38ms 优于代理 192ms" : "直连不可达，代理 145ms 可达",
          };
          this.config.probeCache[pid] = probe;
          return probe;
        });
        return { handled: true, result: { results, state: this.buildNetworkState(providers) } };
      }
      default:
        return { handled: false };
    }
  }

  private buildNetworkState(providers: readonly ProviderSummary[]): NetworkProxyState {
    const activeProxy = this.config.mode === "custom"
      ? this.config.customProxyUrl
      : this.config.followSystemProxy && this.systemProxy.enabled
        ? this.systemProxy.proxyUrl
        : this.config.customProxyUrl;

    const channels: EffectiveChannelRoute[] = providers.map((p) => {
      const manual = this.config.rules.find((r) => r.scope === "provider" && r.target === p.id);
      const probe = this.config.probeCache[p.id];
      const domestic = DOMESTIC_IDS.has(p.id);
      let effectiveRoute: "direct" | "proxy" = "direct";
      let decisionSource: EffectiveChannelRoute["decisionSource"] = "smart_domestic_direct";
      let reason = "智能分流：国内渠道默认直连";

      if (manual && manual.route !== "auto") {
        effectiveRoute = manual.route === "proxy" && activeProxy ? "proxy" : "direct";
        decisionSource = manual.route === "proxy" && !activeProxy ? "no_active_proxy" : "manual_provider_rule";
        reason = manual.route === "proxy" ? `手动渠道规则（${p.id} -> 代理）` : `手动渠道规则（${p.id} -> 直连）`;
      } else if (this.config.mode === "direct") {
        effectiveRoute = "direct";
        decisionSource = "global_direct";
        reason = "全局策略：全部直连";
      } else if (this.config.mode === "system" || this.config.mode === "custom") {
        effectiveRoute = activeProxy ? "proxy" : "direct";
        decisionSource = activeProxy ? "global_proxy" : "no_active_proxy";
        reason = activeProxy ? "全局策略：跟随代理" : "代理未开启，回退直连";
      } else if (probe) {
        effectiveRoute = probe.recommendedRoute === "proxy" && activeProxy ? "proxy" : "direct";
        decisionSource = "smart_probe";
        reason = `智能测速：${probe.reason}`;
      } else if (!domestic && activeProxy) {
        effectiveRoute = "proxy";
        decisionSource = "smart_overseas_proxy";
        reason = "智能分流：海外渠道优先走系统代理";
      }

      return {
        providerId: p.id,
        providerName: p.name,
        endpointUrl: p.baseUrl,
        host: p.baseUrl ? (() => { try { return new URL(p.baseUrl).hostname; } catch { return p.id; } })() : p.id,
        manualRoute: manual?.route ?? "auto",
        effectiveRoute,
        ...(effectiveRoute === "proxy" && activeProxy ? { proxyUrl: activeProxy } : {}),
        decisionSource,
        reason,
        probe,
      };
    });

    return {
      config: structuredClone(this.config),
      systemProxy: structuredClone(this.systemProxy),
      activeProxyUrl: activeProxy,
      channels,
      tun: { active: false, interfaces: [], detectedAt: Date.now() },
      gateway: { running: true, url: "http://127.0.0.1:49150", port: 49150 },
      builtinTunnel: structuredClone(this.builtinTunnel),
    };
  }

  private listAccountChannels(providers: readonly ProviderSummary[]): AccountChannelInfo[] {
    const byId = new Map(providers.map((p) => [p.id, p] as const));
    return [
      {
        id: "chatgpt",
        titleZh: "ChatGPT 账号订阅",
        titleEn: "ChatGPT Account Subscription",
        tierLabelZh: "ChatGPT Plus / Pro / Team",
        tierLabelEn: "ChatGPT Plus / Pro / Team",
        summaryZh: "复用 ChatGPT Plus/Pro 订阅额度登录 OpenAI Codex 与 Responses API。",
        summaryEn: "Use your ChatGPT Plus/Pro subscription for OpenAI Codex and Responses API.",
        primaryProviderId: "openai-codex",
        relatedProviderIds: ["openai-codex", "openai"],
        configured: this.connectedAccounts.has("openai-codex") || Boolean(byId.get("openai")?.configured),
        accountHint: this.connectedAccounts.get("openai-codex"),
        models: [
          { providerId: "openai-codex", id: "gpt-6.2-sol", name: "GPT-6.2 Sol", contextWindow: 500000, reasoning: true },
          { providerId: "openai-codex", id: "gpt-6-luna", name: "GPT-6 Luna", contextWindow: 272000, reasoning: true },
        ],
        methods: [
          {
            id: "chatgpt-codex-browser",
            kind: "oauth_browser",
            labelZh: "浏览器登录 ChatGPT",
            labelEn: "Sign in with ChatGPT",
            descriptionZh: "打开 OpenAI 官方 OAuth 授权页。",
            descriptionEn: "Open OpenAI official OAuth login.",
            providerId: "openai-codex",
            oauthMethod: "browser",
          },
          {
            id: "chatgpt-codex-cli",
            kind: "cli_import",
            labelZh: "导入本机 Codex CLI 登录态",
            labelEn: "Import Local Codex CLI Auth",
            descriptionZh: "导入 ~/.codex/auth.json。",
            descriptionEn: "Import ~/.codex/auth.json.",
            providerId: "openai-codex",
          },
        ],
        acquisitionStepsZh: ["准备 ChatGPT Plus/Pro 账号，点击登录或导入 ~/.codex/auth.json。"],
        acquisitionStepsEn: ["Use a ChatGPT Plus/Pro account and click sign in or import ~/.codex/auth.json."],
      },
      {
        id: "gemini",
        titleZh: "Gemini 账号订阅",
        titleEn: "Gemini Account Subscription",
        tierLabelZh: "Google AI Ultra (一键直连) / AI Pro / Gemini CLI",
        tierLabelEn: "Google AI Ultra (1-Click) / AI Pro / Gemini CLI",
        summaryZh: "原生支持 Google AI Ultra 官方 OAuth + PKCE + DPoP 浏览器一键登录，同时兼容 Gemini CLI 与 AI Studio。",
        summaryEn: "Native Google AI Ultra OAuth + PKCE + DPoP 1-click browser login, plus Gemini CLI & AI Studio.",
        primaryProviderId: "google-ai-ultra",
        relatedProviderIds: ["google-ai-ultra", "google-gemini-cli", "google"],
        configured: this.connectedAccounts.has("google-ai-ultra") || this.connectedAccounts.has("google-gemini-cli") || Boolean(byId.get("google")?.configured),
        accountHint: this.connectedAccounts.get("google-ai-ultra") ?? this.connectedAccounts.get("google-gemini-cli"),
        models: [
          { providerId: "google-ai-ultra", id: "gemini-4-neon", name: "Gemini 4 Neon (AI Ultra)", contextWindow: 1048576, reasoning: true },
          { providerId: "google-ai-ultra", id: "gemini-4-carbon", name: "Gemini 4 Carbon (AI Ultra)", contextWindow: 1048576, reasoning: true },
          { providerId: "google-gemini-cli", id: "gemini-2.5-pro", name: "Gemini 2.5 Pro (Account)", contextWindow: 1048576, reasoning: true },
        ],
        methods: [
          {
            id: "gemini-ai-ultra-browser",
            kind: "oauth_browser",
            labelZh: "浏览器一键登录 Google AI Ultra 订阅",
            labelEn: "Sign in with Google (AI Ultra)",
            descriptionZh: "通过 Google 官方 OAuth + PKCE + DPoP 一键拉起浏览器授权。",
            descriptionEn: "1-click official Google OAuth + PKCE + DPoP browser sign-in.",
            providerId: "google-ai-ultra",
          },
          {
            id: "gemini-cli-import",
            kind: "cli_import",
            labelZh: "导入本机 Gemini CLI Google 账号",
            labelEn: "Import Local Gemini CLI Google Account",
            descriptionZh: "导入 ~/.gemini/oauth_creds.json。",
            descriptionEn: "Import ~/.gemini/oauth_creds.json.",
            providerId: "google-gemini-cli",
          },
          {
            id: "gemini-token-paste",
            kind: "token_paste",
            labelZh: "粘贴 Google OAuth 令牌",
            labelEn: "Paste Google OAuth Token",
            descriptionZh: "粘贴 Google OAuth Token 或 JSON。",
            descriptionEn: "Paste Google OAuth token or JSON.",
            providerId: "google-gemini-cli",
          },
        ],
        acquisitionStepsZh: ["点击「浏览器一键登录 Google AI Ultra 订阅」即可直接拉起 Google 授权，免配置 Client ID。"],
        acquisitionStepsEn: ["Click \"Sign in with Google (AI Ultra)\" to authorize directly in browser without Client ID setup."],
      },
      {
        id: "claude",
        titleZh: "Claude 账号订阅",
        titleEn: "Claude Account Subscription",
        tierLabelZh: "Claude Pro / Claude Max",
        tierLabelEn: "Claude Pro / Claude Max",
        summaryZh: "通过 Anthropic OAuth 登录 Claude Pro/Max 或导入 Claude Code 凭证。",
        summaryEn: "Sign in to Claude Pro/Max via Anthropic OAuth or import Claude Code credentials.",
        primaryProviderId: "anthropic",
        relatedProviderIds: ["anthropic"],
        configured: this.connectedAccounts.has("anthropic") || Boolean(byId.get("anthropic")?.configured),
        accountHint: this.connectedAccounts.get("anthropic"),
        models: [
          { providerId: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", contextWindow: 1000000, reasoning: true },
          { providerId: "anthropic", id: "claude-opus-4-6", name: "Claude Opus 4.6", contextWindow: 1000000, reasoning: true },
        ],
        methods: [
          {
            id: "claude-browser-oauth",
            kind: "oauth_browser",
            labelZh: "浏览器登录 Claude Pro / Max",
            labelEn: "Sign in with Claude Pro / Max",
            descriptionZh: "打开 claude.ai 官方授权页。",
            descriptionEn: "Open claude.ai OAuth page.",
            providerId: "anthropic",
            oauthMethod: "browser",
          },
          {
            id: "claude-setup-token",
            kind: "token_paste",
            labelZh: "粘贴 Setup Token",
            labelEn: "Paste Setup Token",
            descriptionZh: "粘贴 `claude setup-token` 令牌。",
            descriptionEn: "Paste `claude setup-token` token.",
            providerId: "anthropic",
          },
        ],
        acquisitionStepsZh: ["使用 Claude Pro/Max 账号点击浏览器登录，或导入 ~/.claude/.credentials.json。"],
        acquisitionStepsEn: ["Sign in with a Claude Pro/Max account or import ~/.claude/.credentials.json."],
      },
    ];
  }
}
