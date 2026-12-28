/**
 * @calcite/rpc v2 —— 模型目录 / 账号订阅 / 网络代理分流 / System One 校准决策域模块。
 */
import { RpcNotConfiguredError } from "../protocol-v2.ts";
import type { RpcV2Deps } from "./ports.ts";
import { S, need } from "./schemas.ts";
import type { RpcDomainModule } from "./types.ts";

const hasModel = (deps: RpcV2Deps): boolean => deps.model !== undefined;

export const modelsAndNetworkRpcModule: RpcDomainModule = {
  domain: "models_and_network",
  methods: {
    "model.list_providers": {
      enabled: hasModel,
      schema: {},
      handler: (_p, deps) => need("model", deps.model).listProviders(),
    },
    "model.list_models": {
      enabled: hasModel,
      schema: {
        providerId: { ...S.prefabId, optional: true },
        onlyConfigured: { type: "boolean", optional: true },
        onlyLoaded: { type: "boolean", optional: true },
      },
      handler: (p, deps) =>
        need("model", deps.model).listModels(
          p.providerId as string | undefined,
          p.onlyConfigured as boolean | undefined,
          p.onlyLoaded as boolean | undefined,
        ),
    },
    "model.set_provider_key": {
      enabled: hasModel,
      schema: { providerId: S.prefabId, apiKey: { type: "string" } },
      handler: (p, deps) =>
        need("model", deps.model).setProviderKey(p.providerId as string, p.apiKey as string),
    },
    "model.remove_provider_key": {
      enabled: hasModel,
      schema: { providerId: S.prefabId },
      handler: (p, deps) => need("model", deps.model).removeProviderKey(p.providerId as string),
    },
    "model.upsert_custom_provider": {
      enabled: hasModel,
      schema: { providerId: S.prefabId },
      handler: (p, deps) => need("model", deps.model).upsertCustomProvider(p),
    },
    "model.delete_custom_provider": {
      enabled: hasModel,
      schema: { providerId: S.prefabId },
      handler: (p, deps) => need("model", deps.model).deleteCustomProvider(p.providerId as string),
    },
    "model.test_connection": {
      enabled: hasModel,
      schema: {
        providerId: S.prefabId,
        modelId: { ...S.prefabId, optional: true },
        timeoutMs: { type: "number", optional: true },
      },
      handler: (p, deps) =>
        need("model", deps.model).testConnection(
          p.providerId as string,
          p.modelId as string | undefined,
          p.timeoutMs as number | undefined,
        ),
    },
    "model.set_defaults": {
      enabled: hasModel,
      schema: {},
      handler: (p, deps) => need("model", deps.model).setDefaults(p),
    },
    "model.discover_remote": {
      enabled: hasModel,
      schema: {
        baseUrl: { type: "string" },
        apiKey: { type: "string", optional: true },
        api: { type: "string", optional: true },
        timeoutMs: { type: "number", optional: true },
      },
      handler: (p, deps) =>
        need("model", deps.model).discoverRemoteModels({
          baseUrl: p.baseUrl as string,
          apiKey: p.apiKey as string | undefined,
          api: p.api as string | undefined,
          timeoutMs: p.timeoutMs as number | undefined,
        }),
    },
    "model.set_loaded_models": {
      enabled: hasModel,
      schema: { providerId: S.prefabId, modelIds: { type: "array" } },
      handler: (p, deps) =>
        need("model", deps.model).setLoadedModels(p.providerId as string, p.modelIds as string[]),
    },
    "model.rankings": {
      enabled: hasModel,
      schema: {
        action: { type: "string", optional: true },
        apiKey: { type: "string", optional: true },
        force: { type: "boolean", optional: true },
      },
      handler: (p, deps) => {
        const model = need("model", deps.model);
        if (typeof model.rankings !== "function") throw new Error("当前后端不支持模型排名数据");
        return model.rankings({
          action: p.action as string | undefined,
          apiKey: p.apiKey as string | undefined,
          force: p.force as boolean | undefined,
        });
      },
    },
    "model.list_account_channels": {
      enabled: hasModel,
      schema: {},
      handler: (_p, deps) => {
        const m = need("model", deps.model);
        if (!m.listAccountChannels) throw new RpcNotConfiguredError("model.list_account_channels");
        return m.listAccountChannels();
      },
    },
    "model.oauth_start": {
      enabled: hasModel,
      schema: { providerId: S.prefabId, method: { type: "string", optional: true } },
      handler: (p, deps) => {
        const m = need("model", deps.model);
        if (!m.oauthStart) throw new RpcNotConfiguredError("model.oauth_start");
        return m.oauthStart({ providerId: p.providerId as string, method: p.method as string | undefined });
      },
    },
    "model.oauth_status": {
      enabled: hasModel,
      schema: { sessionId: { type: "string" } },
      handler: (p, deps) => {
        const m = need("model", deps.model);
        if (!m.oauthStatus) throw new RpcNotConfiguredError("model.oauth_status");
        return m.oauthStatus(p.sessionId as string);
      },
    },
    "model.oauth_submit": {
      enabled: hasModel,
      schema: { sessionId: { type: "string" }, value: { type: "string" } },
      handler: (p, deps) => {
        const m = need("model", deps.model);
        if (!m.oauthSubmit) throw new RpcNotConfiguredError("model.oauth_submit");
        return m.oauthSubmit(p.sessionId as string, p.value as string);
      },
    },
    "model.oauth_cancel": {
      enabled: hasModel,
      schema: { sessionId: { type: "string" } },
      handler: (p, deps) => {
        const m = need("model", deps.model);
        if (!m.oauthCancel) throw new RpcNotConfiguredError("model.oauth_cancel");
        return m.oauthCancel(p.sessionId as string);
      },
    },
    "model.oauth_logout": {
      enabled: hasModel,
      schema: { providerId: S.prefabId },
      handler: (p, deps) => {
        const m = need("model", deps.model);
        if (!m.oauthLogout) throw new RpcNotConfiguredError("model.oauth_logout");
        return m.oauthLogout(p.providerId as string);
      },
    },
    "model.import_cli_auth": {
      enabled: hasModel,
      schema: {
        providerId: S.prefabId,
        rawJson: { type: "string", optional: true },
        token: { type: "string", optional: true },
        refreshToken: { type: "string", optional: true },
        projectId: { type: "string", optional: true },
      },
      handler: (p, deps) => {
        const m = need("model", deps.model);
        if (!m.importLocalCliAuth) throw new RpcNotConfiguredError("model.import_cli_auth");
        return m.importLocalCliAuth({
          providerId: p.providerId as string,
          rawJson: p.rawJson as string | undefined,
          token: p.token as string | undefined,
          refreshToken: p.refreshToken as string | undefined,
          projectId: p.projectId as string | undefined,
        });
      },
    },
    "model.network_get": {
      enabled: hasModel,
      schema: { refreshSystem: { type: "boolean", optional: true } },
      handler: (p, deps) => {
        const m = need("model", deps.model);
        if (!m.getNetworkProxyState) throw new RpcNotConfiguredError("model.network_get");
        return m.getNetworkProxyState(p.refreshSystem as boolean | undefined);
      },
    },
    "model.network_set": {
      enabled: hasModel,
      schema: {},
      handler: (p, deps) => {
        const m = need("model", deps.model);
        if (!m.setNetworkProxyConfig) throw new RpcNotConfiguredError("model.network_set");
        return m.setNetworkProxyConfig(p);
      },
    },
    "model.network_refresh_system_proxy": {
      enabled: hasModel,
      schema: {},
      handler: (_p, deps) => {
        const m = need("model", deps.model);
        if (!m.refreshSystemProxy) throw new RpcNotConfiguredError("model.network_refresh_system_proxy");
        return m.refreshSystemProxy();
      },
    },
    "model.network_probe": {
      enabled: hasModel,
      schema: {
        providerIds: { type: "array", optional: true },
        timeoutMs: { type: "number", optional: true },
      },
      handler: (p, deps) => {
        const m = need("model", deps.model);
        if (!m.probeNetworkChannels) throw new RpcNotConfiguredError("model.network_probe");
        return m.probeNetworkChannels({
          providerIds: p.providerIds as string[] | undefined,
          timeoutMs: p.timeoutMs as number | undefined,
        });
      },
    },
    "model.network_core_detect": {
      enabled: hasModel,
      schema: {},
      handler: (_p, deps) => {
        const m = need("model", deps.model);
        if (!m.detectBuiltinProxyCore) throw new RpcNotConfiguredError("model.network_core_detect");
        return m.detectBuiltinProxyCore();
      },
    },
    "model.network_core_import": {
      enabled: hasModel,
      schema: {
        sourcePath: { type: "string" },
        copyToManaged: { type: "boolean", optional: true },
      },
      handler: (p, deps) => {
        const m = need("model", deps.model);
        if (!m.importBuiltinProxyCore) throw new RpcNotConfiguredError("model.network_core_import");
        return m.importBuiltinProxyCore({
          sourcePath: p.sourcePath as string,
          copyToManaged: p.copyToManaged as boolean | undefined,
        });
      },
    },
    "model.network_core_install": {
      enabled: hasModel,
      schema: { version: { type: "string", optional: true } },
      handler: (p, deps) => {
        const m = need("model", deps.model);
        if (!m.installBuiltinProxyCore) throw new RpcNotConfiguredError("model.network_core_install");
        return m.installBuiltinProxyCore({
          version: p.version as string | undefined,
        });
      },
    },
    "model.network_sub_upsert": {
      enabled: hasModel,
      schema: {
        id: { type: "string", optional: true },
        name: { type: "string", optional: true },
        url: { type: "string" },
        refresh: { type: "boolean", optional: true },
      },
      handler: (p, deps) => {
        const m = need("model", deps.model);
        if (!m.upsertProxySubscription) throw new RpcNotConfiguredError("model.network_sub_upsert");
        return m.upsertProxySubscription({
          id: p.id as string | undefined,
          name: p.name as string | undefined,
          url: p.url as string,
          refresh: p.refresh as boolean | undefined,
        });
      },
    },
    "model.network_sub_refresh": {
      enabled: hasModel,
      schema: { id: { type: "string", optional: true } },
      handler: (p, deps) => {
        const m = need("model", deps.model);
        if (!m.refreshProxySubscription) throw new RpcNotConfiguredError("model.network_sub_refresh");
        return m.refreshProxySubscription({
          id: p.id as string | undefined,
        });
      },
    },
    "model.network_sub_remove": {
      enabled: hasModel,
      schema: { id: { type: "string" } },
      handler: (p, deps) => {
        const m = need("model", deps.model);
        if (!m.removeProxySubscription) throw new RpcNotConfiguredError("model.network_sub_remove");
        return m.removeProxySubscription({ id: p.id as string });
      },
    },
    "model.network_node_select": {
      enabled: hasModel,
      schema: {
        nodeName: { type: "string", optional: true },
        selectionMode: { type: "string", optional: true },
      },
      handler: (p, deps) => {
        const m = need("model", deps.model);
        if (!m.selectProxyTunnelNode) throw new RpcNotConfiguredError("model.network_node_select");
        return m.selectProxyTunnelNode({
          nodeName: p.nodeName as string | undefined,
          selectionMode: p.selectionMode as "manual" | "auto_fastest" | undefined,
        });
      },
    },
    "model.network_node_probe": {
      enabled: hasModel,
      schema: {
        nodeNames: { type: "array", optional: true },
        timeoutMs: { type: "number", optional: true },
      },
      handler: (p, deps) => {
        const m = need("model", deps.model);
        if (!m.probeProxyTunnelNodes) throw new RpcNotConfiguredError("model.network_node_probe");
        return m.probeProxyTunnelNodes({
          nodeNames: p.nodeNames as string[] | undefined,
          timeoutMs: p.timeoutMs as number | undefined,
        });
      },
    },

    // ── System One 校准决策模型 ──
    "decision.status": {
      schema: {},
      handler: (_p, deps) =>
        deps.decision
          ? deps.decision.getStatus()
          : {
              available: false,
              activeProvider: "llm_fallback",
              activeModel: "default-llm",
              providers: {
                google: { configured: false, defaultModel: "gemini-decision-1" },
                openrouter: { configured: false, defaultModel: "typesafe/jev-latest" },
                ollama: { configured: false, defaultModel: "clef-flash", baseUrl: "http://127.0.0.1:11434" },
              },
            },
    },
    "decision.test_router": {
      schema: {
        input: { type: "string" },
        routes: { type: "array" },
        config: { type: "object", optional: true },
        nodePersona: { type: "string", optional: true },
      },
      handler: (p, deps) => {
        if (!deps.decision) throw new RpcNotConfiguredError("decision.test_router");
        return deps.decision.evaluateRouterGate({
          input: String(p.input ?? ""),
          routes: Array.isArray(p.routes) ? p.routes.map((r) => String(r)) : [],
          config: (p.config && typeof p.config === "object" ? p.config : {}) as Record<string, unknown>,
          ...(typeof p.nodePersona === "string" ? { nodePersona: p.nodePersona } : {}),
        });
      },
    },
  },
};
