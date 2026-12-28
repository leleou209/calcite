/**
 * DemoDaemon domain handlers — demo-tools-models-handlers.
 */
import type {
  CustomModelInput,
  McpServerConfig,
  McpToolInfo,
  ModelCatalogItem,
  ModelDefaultsConfig,
  ProviderSummary,
  UpsertCustomProviderInput,
} from "../../types.ts";

import {
  DEMO_BUILTIN_TOOLS,
  DEMO_MCP_PRESETS,
  type DemoBuiltinToolItem,
  type DemoMcpPresetItem,
  badRequest,
  clone,
  notFound,
  now,
  sanitizeDemoMcpId,
  simulatedToolsForMcp,
} from "./demo-constants.ts";

import {
  FEATURED_PROVIDER_IDS,
  builtinProviderCatalog,
  maskApiKey,
} from "./demo-seed-data.ts";

import type { DemoDaemonState } from "./demo-state.ts";

export function seedMcpServers(d: DemoDaemonState): void {
    const preset = DEMO_MCP_PRESETS[0]!;
    d.mcpServers = [
      {
        id: preset.id,
        name: preset.name,
        transport: preset.transport,
        ...(preset.command ? { command: preset.command, args: [...(preset.args ?? [])] } : {}),
        description: preset.description,
        enabled: true,
        cachedTools: simulatedToolsForMcp({
          id: preset.id,
          name: preset.name,
          transport: preset.transport,
          enabled: true,
        }),
        lastCheckedAt: now - 120_000,
        lastStatus: "ok",
      },
    ];
  }

  /** W7-6：预置两个内建挂载，打开资源引入器即可双视图浏览与拖拽。 */

export function seedModelProviders(d: DemoDaemonState): void {
    for (const [id, def] of Object.entries(builtinProviderCatalog())) {
      d.providerModels.set(id, clone(def.models));
      const enabledModelIds = def.models.map((model) => model.id);
      d.providers.set(id, {
        id,
        name: def.name,
        kind: "builtin",
        configured: false,
        modelCount: enabledModelIds.length,
        enabledModelIds,
        sampleModelIds: enabledModelIds.slice(0, 3),
        featured: (FEATURED_PROVIDER_IDS as readonly string[]).includes(id),
      });
    }
    // Demo 预配 Anthropic，首屏即可看到「已就绪 + 脱敏 mask + 模型列表」完整形态。
    const anthropic = d.providers.get("anthropic");
    if (anthropic) {
      const demoKey = "demo-anthropic-key-9f2a";
      d.providerKeys.set("anthropic", demoKey);
      anthropic.configured = true;
      anthropic.authSource = "stored";
      anthropic.keyMask = maskApiKey(demoKey);
    }
    const ollamaModels: ModelCatalogItem[] = [{
      providerId: "ollama-local",
      id: "qwen2.5-coder:14b",
      name: "Qwen2.5 Coder 14B",
      reasoning: false,
      contextWindow: 32768,
      maxTokens: 8192,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      configured: true,
    }];
    d.providerModels.set("ollama-local", ollamaModels);
    d.providers.set("ollama-local", {
      id: "ollama-local",
      name: "本机 Ollama",
      kind: "custom",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      configured: true,
      authSource: "stored",
      keyMask: maskApiKey("local-no-key"),
      modelCount: 1,
      enabledModelIds: ["qwen2.5-coder:14b"],
      sampleModelIds: ["qwen2.5-coder:14b"],
      featured: false,
    });
    d.modelDefaults = {
      schemaVersion: 1,
      defaultProviderId: "anthropic",
      defaultModelId: "claude-sonnet-5-5",
      thinkingLevel: "medium",
    };
  }

export function catalogModels(d: DemoDaemonState, providerId: string): ModelCatalogItem[] {
    const configured = d.providers.get(providerId)?.configured === true;
    return (d.providerModels.get(providerId) ?? []).map((model) => ({ ...model, configured }));
  }

export function withDerived(d: DemoDaemonState, summary: ProviderSummary): ProviderSummary {
    const enabledModelIds = catalogModels(d, summary.id).map((model) => model.id);
    return {
      ...summary,
      modelCount: enabledModelIds.length,
      enabledModelIds,
      sampleModelIds: enabledModelIds.slice(0, 3),
      ...(summary.id === d.modelDefaults.defaultProviderId && d.modelDefaults.defaultModelId
        ? { defaultModelId: d.modelDefaults.defaultModelId }
        : {}),
    };
  }

export function sortedProviders(d: DemoDaemonState): ProviderSummary[] {
    const featuredRank = (id: string): number => {
      const index = (FEATURED_PROVIDER_IDS as readonly string[]).indexOf(id);
      return index < 0 ? FEATURED_PROVIDER_IDS.length + 1 : index;
    };
    return [...d.providers.values()]
      .map((summary) => withDerived(d, summary))
      .sort((a, b) => {
        if (a.configured !== b.configured) return a.configured ? -1 : 1;
        const aCustom = a.kind === "custom" ? 0 : 1;
        const bCustom = b.kind === "custom" ? 0 : 1;
        if (aCustom !== bCustom) return aCustom - bCustom;
        const rankDelta = featuredRank(a.id) - featuredRank(b.id);
        if (rankDelta !== 0) return rankDelta;
        return a.id.localeCompare(b.id);
      });
  }

export function upsertCustomProvider(d: DemoDaemonState, input: UpsertCustomProviderInput): ProviderSummary {
    const providerId = String(input?.providerId ?? "").trim();
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(providerId)) {
      throw badRequest("providerId 非法：仅允许字母数字与 . _ -，且不得以符号开头");
    }
    const existing = d.providers.get(providerId);
    if (existing?.kind === "builtin") throw badRequest(`禁止覆写内置保留 Provider：${providerId}`);
    const rawUrl = String(input?.baseUrl ?? "").trim();
    if (/[\r\n\u0000-\u001f]/.test(rawUrl)) throw badRequest("baseUrl 不得包含控制字符");
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw badRequest(`baseUrl 不是合法 URL：${rawUrl}`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw badRequest("baseUrl 仅允许 http:// 或 https://（拒绝 file:// / javascript:）");
    }
    const api = String(input?.api ?? "");
    const allowedApis = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"];
    if (!allowedApis.includes(api)) throw badRequest(`不支持的 api 协议：${api}`);
    const rawModels = Array.isArray(input?.models) ? input.models : [];
    if (rawModels.length === 0) throw badRequest("自定义 Provider 至少需要 1 个模型");
    const models: ModelCatalogItem[] = rawModels.map((model: CustomModelInput) => {
      const id = String(model?.id ?? "").trim();
      if (!id) throw badRequest("模型 id 不能为空");
      return {
        providerId,
        id,
        name: typeof model.name === "string" && model.name.trim() ? model.name.trim() : id,
        reasoning: Boolean(model.reasoning),
        contextWindow: Number.isFinite(model.contextWindow) ? Number(model.contextWindow) : 128000,
        maxTokens: Number.isFinite(model.maxTokens) ? Number(model.maxTokens) : 8192,
        cost: {
          input: Number(model.inputCostPerMillion ?? 0),
          output: Number(model.outputCostPerMillion ?? 0),
          cacheRead: Number(model.cacheReadCostPerMillion ?? 0),
          cacheWrite: 0,
        },
        configured: false,
      };
    });
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
    const providedKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
    if (providedKey) d.providerKeys.set(providerId, providedKey);
    else if (loopback && !d.providerKeys.has(providerId)) d.providerKeys.set(providerId, "local-no-key");
    const configured = d.providerKeys.has(providerId) || existing?.configured === true;
    const keyMask = configured ? d.providers.get(providerId)?.keyMask ?? maskApiKey(d.providerKeys.get(providerId) ?? "local-no-key") : undefined;
    const summary: ProviderSummary = {
      id: providerId,
      name: typeof input.name === "string" && input.name.trim() ? input.name.trim() : providerId,
      kind: "custom",
      api,
      baseUrl: rawUrl,
      configured,
      ...(configured ? { authSource: "stored" as const } : {}),
      ...(keyMask ? { keyMask } : {}),
      modelCount: models.length,
      enabledModelIds: models.map((model) => model.id),
      sampleModelIds: models.slice(0, 3).map((model) => model.id),
      featured: false,
    };
    d.providerModels.set(providerId, models);
    d.providers.set(providerId, summary);
    return withDerived(d, summary);
  }

export function setModelDefaults(d: DemoDaemonState, p: Record<string, unknown>): ModelDefaultsConfig {
    const next: ModelDefaultsConfig = { ...d.modelDefaults };
    const mutable = next as Record<string, unknown>;
    const pairs: Array<[keyof ModelDefaultsConfig, keyof ModelDefaultsConfig]> = [
      ["defaultProviderId", "defaultModelId"],
      ["copilotProviderId", "copilotModelId"],
    ];
    for (const [providerKey, modelKey] of pairs) {
      for (const key of [providerKey, modelKey]) {
        if (typeof p[key] === "string") {
          if ((p[key] as string).length > 0) mutable[key] = (p[key] as string).trim();
          else delete mutable[key];
        }
      }
    }
    if (typeof p.thinkingLevel === "string") {
      const level = p.thinkingLevel;
      if (level !== "off" && level !== "low" && level !== "medium" && level !== "high") {
        throw badRequest(`thinkingLevel 非法：${level}`);
      }
      next.thinkingLevel = level;
    }
    for (const [providerKey, modelKey] of pairs) {
      const providerId = next[providerKey] as string | undefined;
      const modelId = next[modelKey] as string | undefined;
      if (providerId && !d.providers.has(providerId)) throw badRequest(`Provider 不在注册表中：${providerId}`);
      if (modelId && !findModel(d, providerId, modelId)) throw badRequest(`模型不在注册表中：${providerId ?? "*"}/${modelId}`);
    }
    d.modelDefaults = next;
    return clone(d.modelDefaults);
  }

export function findModel(d: DemoDaemonState, providerId: string | undefined, modelId: string): ModelCatalogItem | undefined {
    if (providerId) return catalogModels(d, providerId).find((model) => model.id === modelId);
    for (const id of d.providers.keys()) {
      const found = catalogModels(d, id).find((model) => model.id === modelId);
      if (found) return found;
    }
    return undefined;
  }

export function isModelLoaded(d: DemoDaemonState, providerId: string, modelId: string): boolean {
    const explicit = d.loadedModelIds.get(providerId);
    if (explicit) return explicit.has(modelId);
    return d.providers.get(providerId)?.configured === true;
  }

  /** W4-6/7：历史 Run 的持久化工具留痕（`run.tools`），与真实 Daemon 的 tools.jsonl 摘要同构。 */

export function listTools(d: DemoDaemonState): {
    builtinTools: DemoBuiltinToolItem[];
    presets: DemoMcpPresetItem[];
    mcpServers: McpServerConfig[];
  } {
    return {
      builtinTools: clone([...DEMO_BUILTIN_TOOLS]),
      presets: clone([...DEMO_MCP_PRESETS]),
      mcpServers: d.mcpServers.map((s) => clone(s)),
    };
  }

export function upsertMcp(d: DemoDaemonState, p: Record<string, unknown>): McpServerConfig {
    const idRaw = typeof p.id === "string" && p.id.trim() ? p.id : typeof p.name === "string" ? p.name : "mcp";
    const id = sanitizeDemoMcpId(idRaw);
    const url = typeof p.url === "string" ? p.url.trim() : "";
    const command = typeof p.command === "string" ? p.command.trim() : "";
    const transportRaw = typeof p.transport === "string" ? p.transport : undefined;
    const transport: "stdio" | "http" | "sse" =
      transportRaw === "http" || transportRaw === "sse" || transportRaw === "stdio"
        ? transportRaw
        : url
          ? "http"
          : "stdio";
    if (transport === "stdio" && !command) {
      throw badRequest("stdio 类型 MCP 服务器必须填写启动命令（command）");
    }
    if ((transport === "http" || transport === "sse") && !/^https?:\/\//i.test(url)) {
      throw badRequest("HTTP/SSE 类型 MCP 服务器必须填写以 http:// 或 https:// 开头的有效 URL");
    }
    const existing = d.mcpServers.find((s) => s.id === id);
    const envObj =
      p.env && typeof p.env === "object" && !Array.isArray(p.env)
        ? Object.fromEntries(Object.entries(p.env as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
        : existing?.env;
    const headersObj =
      p.headers && typeof p.headers === "object" && !Array.isArray(p.headers)
        ? Object.fromEntries(Object.entries(p.headers as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
        : existing?.headers;
    const next: McpServerConfig = {
      id,
      name: (typeof p.name === "string" ? p.name : existing?.name ?? id).trim() || id,
      transport,
      ...(transport === "stdio"
        ? {
            command,
            args: Array.isArray(p.args) ? p.args.map(String) : existing?.args ?? [],
            ...(envObj ? { env: envObj } : {}),
          }
        : {
            url,
            ...(headersObj ? { headers: headersObj } : {}),
          }),
      ...(typeof p.description === "string"
        ? { description: p.description }
        : existing?.description
          ? { description: existing.description }
          : {}),
      enabled: typeof p.enabled === "boolean" ? p.enabled : existing?.enabled ?? true,
      ...(existing?.cachedTools ? { cachedTools: clone(existing.cachedTools) } : {}),
      ...(existing?.lastCheckedAt !== undefined ? { lastCheckedAt: existing.lastCheckedAt } : {}),
      ...(existing?.lastStatus ? { lastStatus: existing.lastStatus } : {}),
      ...(existing?.lastError ? { lastError: existing.lastError } : {}),
    };
    d.mcpServers = [...d.mcpServers.filter((s) => s.id !== id), next];
    return clone(next);
  }

export function importMcpJson(d: DemoDaemonState, p: Record<string, unknown>): { imported: McpServerConfig[]; skipped: string[] } {
    let parsed: unknown;
    if (typeof p.rawJson === "string") {
      try {
        parsed = JSON.parse(p.rawJson);
      } catch (err) {
        throw badRequest(`JSON 格式无效：${(err as Error).message}`);
      }
    } else if (typeof p.json === "string") {
      try {
        parsed = JSON.parse(p.json);
      } catch (err) {
        throw badRequest(`JSON 格式无效：${(err as Error).message}`);
      }
    } else if (p.mcpServers && typeof p.mcpServers === "object" && !Array.isArray(p.mcpServers)) {
      parsed = { mcpServers: p.mcpServers };
    } else {
      throw badRequest("请粘贴包含 mcpServers 对象的合法 JSON");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw badRequest("请粘贴包含 mcpServers 对象的合法 JSON");
    }
    const container = ((parsed as Record<string, unknown>).mcpServers ?? parsed) as Record<string, unknown>;
    if (!container || typeof container !== "object" || Array.isArray(container)) {
      throw badRequest("未找到 mcpServers 映射对象");
    }
    const imported: McpServerConfig[] = [];
    const skipped: string[] = [];
    for (const [key, val] of Object.entries(container)) {
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        skipped.push(key);
        continue;
      }
      const rec = val as Record<string, unknown>;
      const url = typeof rec.url === "string" ? rec.url : typeof rec.serverUrl === "string" ? rec.serverUrl : undefined;
      const command = typeof rec.command === "string" ? rec.command : undefined;
      if (!url && !command) {
        skipped.push(key);
        continue;
      }
      const transport: "stdio" | "http" | "sse" =
        rec.transport === "sse" || rec.type === "sse"
          ? "sse"
          : url
            ? "http"
            : "stdio";
      const saved = upsertMcp(d, {
        id: key,
        name: typeof rec.name === "string" ? rec.name : key,
        transport,
        ...(command ? { command, args: Array.isArray(rec.args) ? rec.args.map(String) : [] } : {}),
        ...(rec.env && typeof rec.env === "object" && !Array.isArray(rec.env) ? { env: rec.env } : {}),
        ...(url ? { url } : {}),
        ...(rec.headers && typeof rec.headers === "object" && !Array.isArray(rec.headers) ? { headers: rec.headers } : {}),
        enabled: rec.disabled === true ? false : true,
        ...(typeof rec.description === "string" ? { description: rec.description } : {}),
      });
      imported.push(saved);
    }
    return { imported, skipped };
  }

export function toggleMcp(d: DemoDaemonState, p: Record<string, unknown>): McpServerConfig {
    const id = String(p.id ?? p.name ?? "").trim();
    if (!id) throw badRequest("MCP 服务器 id 不能为空");
    const target = d.mcpServers.find((s) => s.id === id || s.name === id);
    if (!target) throw notFound(`未找到 MCP 服务器：${id}`);
    target.enabled = typeof p.enabled === "boolean" ? p.enabled : !target.enabled;
    return clone(target);
  }

export function testMcp(d: DemoDaemonState, p: Record<string, unknown>): {
    ok: true;
    id: string;
    tools: McpToolInfo[];
    durationMs: number;
    latencyMs: number;
  } {
    const id = String(p.id ?? p.name ?? "").trim();
    if (!id) throw badRequest("MCP 服务器 id 不能为空");
    const server = d.mcpServers.find((s) => s.id === id || s.name === id);
    if (!server) throw notFound(`未找到 MCP 服务器：${id}`);
    const tools = simulatedToolsForMcp(server);
    server.cachedTools = clone(tools);
    server.lastCheckedAt = Date.now();
    server.lastStatus = "ok";
    delete server.lastError;
    return {
      ok: true,
      id: server.id,
      tools: clone(tools),
      durationMs: 18,
      latencyMs: 18,
    };
  }

export function removeMcp(d: DemoDaemonState, p: Record<string, unknown>): { ok: true; removed: boolean; id: string } {
    const id = String(p.id ?? p.name ?? "").trim();
    if (!id) throw badRequest("MCP 服务器 id 不能为空");
    const before = d.mcpServers.length;
    d.mcpServers = d.mcpServers.filter((s) => s.id !== id && s.name !== id);
    return { ok: true, removed: d.mcpServers.length !== before, id };
  }

  /** 安全内存模拟脚本试跑（绝不 eval 不可信代码）。 */

export function dryRunScript(d: DemoDaemonState, p: Record<string, unknown>): {
    ok: boolean;
    durationMs: number;
    content: string;
    stdout: string;
    stderr: string;
    portOutputs?: Record<string, { content: string }>;
    outputs?: Record<string, string>;
    error?: string;
  } {
    const runtime = typeof p.runtime === "string" ? p.runtime : "js";
    if (!["js", "python", "command", "system"].includes(runtime)) {
      throw badRequest(`不支持的脚本运行时：${runtime}`);
    }
    const sampleInputText = typeof p.sampleInputText === "string" ? p.sampleInputText : "";
    const samplePorts: Record<string, string> =
      p.samplePorts && typeof p.samplePorts === "object" && !Array.isArray(p.samplePorts)
        ? Object.fromEntries(Object.entries(p.samplePorts as Record<string, unknown>).map(([k, v]) => [k, String(v ?? "")]))
        : {};

    if (runtime === "command") {
      const cmd = typeof p.command === "string" ? p.command.trim() : "";
      if (!cmd) {
        return { ok: false, durationMs: 2, content: "", stdout: "", stderr: "命令不能为空", error: "命令不能为空" };
      }
      const stdout = [
        `[Demo 沙箱模拟 · command] $ ${cmd}`,
        ...(sampleInputText ? [`stdin: ${sampleInputText.slice(0, 160)}`] : []),
        "exit code: 0",
      ].join("\n");
      return { ok: true, durationMs: 14, content: stdout, stdout, stderr: "" };
    }

    if (runtime === "system") {
      const op = typeof p.systemOp === "string" ? p.systemOp.trim() : "";
      if (!op) {
        return {
          ok: false,
          durationMs: 2,
          content: "",
          stdout: "",
          stderr: "未指定系统功能操作（systemOp）",
          error: "未指定系统功能操作（systemOp）",
        };
      }
      const stdout = `[Demo 沙箱模拟 · system/${op}] 已处理输入（${sampleInputText.length} 字符，${Object.keys(samplePorts).length} 个端口入参）`;
      const portOutputs =
        Object.keys(samplePorts).length > 0
          ? Object.fromEntries(Object.entries(samplePorts).map(([k, v]) => [k, { content: v }]))
          : undefined;
      return {
        ok: true,
        durationMs: 9,
        content: stdout,
        stdout,
        stderr: "",
        ...(portOutputs ? { portOutputs, outputs: { ...samplePorts } } : {}),
      };
    }

    const code = typeof p.code === "string" ? p.code : "";
    if (!code.trim()) {
      return { ok: false, durationMs: 2, content: "", stdout: "", stderr: "脚本代码为空", error: "脚本代码为空" };
    }
    const lineCount = code.split(/\r?\n/).length;
    const declaredOuts = [...code.matchAll(/(?:\/\/|#)\s*@out\s+([a-zA-Z0-9_-]+)/g)]
      .map((m) => m[1]!)
      .filter((v, idx, arr) => arr.indexOf(v) === idx);
    const portOutputs: Record<string, { content: string }> = {};
    const outputs: Record<string, string> = {};
    for (const outId of declaredOuts) {
      const val = sampleInputText
        ? `[${outId}] ${sampleInputText.slice(0, 80)}`
        : `[Demo ${runtime}] ${outId} 模拟输出`;
      portOutputs[outId] = { content: val };
      outputs[outId] = val;
    }
    if (declaredOuts.length === 0 && Object.keys(samplePorts).length > 0) {
      for (const [k, v] of Object.entries(samplePorts)) {
        portOutputs[k] = { content: v };
        outputs[k] = v;
      }
    }
    const stdout = [
      `[Demo 沙箱模拟 · ${runtime}] 已校验 ${lineCount} 行脚本（安全静态预览，未执行宿主机进程）`,
      ...(sampleInputText ? [`输入摘要：${sampleInputText.slice(0, 160)}`] : []),
      ...(Object.keys(samplePorts).length > 0 ? [`端口入参：${Object.keys(samplePorts).join(", ")}`] : []),
    ].join("\n");
    return {
      ok: true,
      durationMs: 12,
      content: stdout,
      stdout,
      stderr: "",
      ...(Object.keys(portOutputs).length > 0 ? { portOutputs, outputs } : {}),
    };
  }

