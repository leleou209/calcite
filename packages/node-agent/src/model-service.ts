/**
 * @calcite/node-agent —— 内置 Pi 独立 `ModelService`（U07 · CB-01 / CB-02 / commander-default）。
 *
 * 铁律：
 * - 严格隔离 `~/.calcite/agent`（`CALCITE_AGENT_DIR` / `--agent-dir`），绝不读取 `~/.pi`；
 * - `auth.json` 0600 原子写 + 串行写队列（经 D-17 `atomicWriteFile`）；`models.json` 不存明文 Key；
 * - 对外只返回 `maskApiKey` 脱敏预览；
 * - `setRuntimeApiKey` 仅写内存，因此 setProviderKey 必须同时 credStore.modify 落盘。
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import {
  ArchiveCorruptError,
  ResourceNotFoundError,
  assertSafeId,
  classifyModelCatalog,
  pickBestModel,
  type AccountChannelInfo,
  type ChannelSpeedProbeResult,
  type CustomProviderApi,
  type ModelCatalogItem,
  type ModelClassificationView,
  type ModelDefaultsConfig,
  type NetworkProxyState,
  type OAuthLoginSessionSnapshot,
  type ProviderSummary,
  type SystemProxySnapshot,
  type UpsertCustomProviderInput,
} from "@calcite/contract";
import { maxImagesPerRequestForModel } from "./media-model-capabilities.ts";
import { ModelRankingService, type ModelRankingsStatus } from "./model-rankings-service.ts";
import { GEMINI_ACCOUNT_PROVIDER_ID, createGeminiAccountProvider } from "./gemini-account-provider.ts";
import {
  OAuthLoginSessionManager,
  buildAccountChannelsList,
  extractAccountHint,
  parseImportedCliCredential,
} from "./account-channels.ts";
import {
  CalciteNetworkProxyRouter,
  maskProxyUrl,
  type NetworkProxyConfigPatch,
  type RouteDecision,
} from "./network-proxy.ts";
import {
  ProviderAvailabilityService,
  fingerprintCredential,
  formatQuotaWaitMessage,
  type QuotaGateResult,
} from "./availability/index.ts";
import {
  BUILTIN_RESERVED,
  CalciteFileCredentialStore,
  atomicWriteFile,
  buildProviderSummaryEntry,
  detectAmbiguousCommanderNodes,
  fetchRemoteModels,
  maskApiKey,
  normalizeCommanderDefault,
  normalizeCustomModels,
  normalizeProviderEndpoint,
  redactErrorText,
  resolveCalciteAgentDir,
  resolveModelForGovernanceRoleWithResolver,
  sortProviderSummaries,
  toRuntimeProviderConfig,
  type CommanderDefaultSelection,
  type DiscoverRemoteModelsInput,
  type DiscoverRemoteModelsResult,
  type ExtendedModelDefaultsConfig,
  type GovernanceModelResolutionParams,
  type GovernanceModelResolutionResult,
  type ModelsFileProvider,
  type NormalizeEndpointResult,
} from "./models-and-network/index.ts";

export {
  CalciteFileCredentialStore,
  detectAmbiguousCommanderNodes,
  maskApiKey,
  normalizeCommanderDefault,
  normalizeProviderEndpoint,
  redactErrorText,
  resolveCalciteAgentDir,
  type AmbiguousCommanderNodeInput,
  type AmbiguousCommanderNodeReport,
  type CommanderDefaultSelection,
  type DiscoverRemoteModelsInput,
  type DiscoverRemoteModelsResult,
  type ExtendedModelDefaultsConfig,
  type GovernanceModelResolutionFailure,
  type GovernanceModelResolutionParams,
  type GovernanceModelResolutionResult,
  type GovernanceModelResolutionSuccess,
  type GovernanceModelRole,
  type GovernanceResolvedSource,
  type ModelConfigPair,
  type ModelSelectionSource,
  type NormalizeEndpointResult,
} from "./models-and-network/index.ts";

interface LoadedModelsFileShape {
  schemaVersion: 1;
  providers: Record<string, string[]>;
}

/** upsert 入参：允许 `openai-compatible` 别名（内部自动转 `openai-completions`）。 */
export type UpsertCustomProviderInputV2 = Omit<UpsertCustomProviderInput, "api"> & {
  api: CustomProviderApi | "openai-compatible";
};

export interface CalciteModelServiceOptions {
  agentDir?: string;
  runtime?: ModelRuntime;
  /** 可选自定义系统代理探测器（测试隔离用）。 */
  systemProxyDetector?: () => Promise<SystemProxySnapshot>;
  /** 是否自动安装全局 fetch 代理分流拦截器（默认 true）。 */
  installGlobalFetch?: boolean;
  /** 可选覆盖 Gemini 账号订阅通道端点（测试用）。 */
  geminiAccountBaseUrl?: string;
  /** 可选覆盖 Artificial Analysis 排名请求（测试用；默认走与模型厂商相同的网络代理路由）。 */
  rankingsFetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** F-01：可选注入共享服务可用性与配额熔断服务（缺省按 agentDir 自动创建）。 */
  availability?: ProviderAvailabilityService;
}

export interface ResolveModelSuccess {
  ok: true;
  providerId: string;
  modelId: string;
  model: Model<Api>;
  source: "node_explicit" | "node_model_lookup" | "defaults" | "copilot_defaults" | "auto_first_configured";
  /** F-01：当前解析模型的共享额度门控快照（不破坏既有返回值结构）。 */
  availability?: QuotaGateResult;
}

export interface ResolveModelFailure {
  ok: false;
  code: "MODEL_NOT_CONFIGURED" | "MODEL_NOT_FOUND";
  reason: string;
  providerId?: string;
  modelId?: string;
}

export type ResolvedModelResult = ResolveModelSuccess | ResolveModelFailure;

export class CalciteModelService {
  readonly agentDir: string;
  private readonly runtime: ModelRuntime;
  private readonly credStore: CalciteFileCredentialStore;
  private readonly modelsFile: string;
  private readonly defaultsFile: string;
  private readonly loadedFile: string;
  private readonly deviceIdFile: string;
  private readonly builtinIds = new Set<string>();
  private readonly keyMasks = new Map<string, string>();
  private readonly oauthHints = new Map<string, string>();
  /** F-01：供应商当前凭据的非可逆短指纹（用于隔离同供应商下的独立账号配额域）。 */
  private readonly credentialFingerprints = new Map<string, string>();
  private readonly availability: ProviderAvailabilityService;
  private readonly networkProxy: CalciteNetworkProxyRouter;
  private readonly oauthSessions: OAuthLoginSessionManager;
  private customProviders: Record<string, ModelsFileProvider> = {};
  private defaults: ExtendedModelDefaultsConfig = { schemaVersion: 1, commanderDefault: null };
  /** W6-1：已载入模型池（providerId → 显式勾选的模型 id）。 */
  private loadedByProvider: Record<string, string[]> = {};
  /** 整个内置注册表的“世界相对”模型分类缓存（按 provider 数 / 模型总数签名失效）。 */
  private worldClassification: { signature: string; byKey: Map<string, ModelClassificationView> } | null = null;
  /** Artificial Analysis 排名数据（用户自备 Key；无 Key 时整个功能静默关闭，分类回退到名称规则）。 */
  private readonly rankings: ModelRankingService;

  private constructor(
    agentDir: string,
    runtime: ModelRuntime,
    credStore: CalciteFileCredentialStore,
    opts: CalciteModelServiceOptions,
  ) {
    this.agentDir = agentDir;
    this.runtime = runtime;
    this.credStore = credStore;
    this.modelsFile = join(agentDir, "models.json");
    this.defaultsFile = join(agentDir, "defaults.json");
    this.loadedFile = join(agentDir, "loaded-models.json");
    this.deviceIdFile = join(agentDir, "device-id.txt");
    this.availability = opts.availability ?? new ProviderAvailabilityService({ agentDir });
    this.networkProxy = new CalciteNetworkProxyRouter({
      agentDir,
      systemProxyDetector: opts.systemProxyDetector,
      installGlobalFetch: opts.installGlobalFetch,
    });
    this.rankings = new ModelRankingService({
      agentDir,
      fetchFn: opts.rankingsFetch ?? ((url, init) => this.networkProxy.runWithContext({}, () => fetch(url, init))),
    });
    this.oauthSessions = new OAuthLoginSessionManager({
      runtime: this.runtime,
      getDeviceId: () => this.getOrCreateDeviceId(),
      runWithNetworkContext: (providerId, fn) => this.networkProxy.runWithContext({ providerId }, fn),
      onLoginSucceeded: async (providerId, cred) => {
        const hint = extractAccountHint(cred);
        if (hint) this.oauthHints.set(providerId, hint);
        const rawAccess = (cred as { access?: unknown }).access;
        if (typeof rawAccess === "string" && rawAccess.trim().length > 0) {
          this.credentialFingerprints.set(providerId, fingerprintCredential(rawAccess.trim()));
        }
        this.availability.clearOnConfigChange(providerId);
        await this.runtime.refresh({ allowNetwork: false, providers: [providerId] }).catch(() => {});
      },
      redactError: redactErrorText,
    });
    this.wrapRuntimeWithNetworkContext();
  }

  static async create(opts: CalciteModelServiceOptions = {}): Promise<CalciteModelService> {
    const agentDir = resolveCalciteAgentDir(opts.agentDir);
    mkdirSync(agentDir, { recursive: true });
    const credStore = new CalciteFileCredentialStore(join(agentDir, "auth.json"));
    const runtime =
      opts.runtime ??
      (await ModelRuntime.create({
        credentials: credStore,
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
        modelsStorePath: join(agentDir, "models-store.json"),
        allowModelNetwork: false,
        refreshOnCreate: false,
      }));
    if (runtime.getProvider(GEMINI_ACCOUNT_PROVIDER_ID) === undefined) {
      runtime.registerNativeProvider(createGeminiAccountProvider({ baseUrl: opts.geminiAccountBaseUrl }));
    }
    const service = new CalciteModelService(agentDir, runtime, credStore, opts);
    await service.loadCustomProviders();
    await service.loadDefaults();
    await service.loadLoadedModels();
    await service.warmupMasks();
    service.syncProviderEndpointsToProxy();
    if (opts.systemProxyDetector) {
      await service.networkProxy.refreshSystemProxy(true);
    } else {
      void service.networkProxy.refreshSystemProxy(true);
    }
    return service;
  }

  private getOrCreateDeviceId(): string {
    if (existsSync(this.deviceIdFile)) {
      const existing = readFileSync(this.deviceIdFile, "utf8").trim();
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(existing)) {
        return existing;
      }
    }
    const id = randomUUID();
    atomicWriteFile(this.deviceIdFile, id, 0o600);
    return id;
  }

  private wrapRuntimeWithNetworkContext(): void {
    const rt = this.runtime as unknown as Record<string, unknown>;
    const wrapMethod = (name: "stream" | "streamSimple" | "complete" | "completeSimple") => {
      const orig = this.runtime[name].bind(this.runtime) as (...args: unknown[]) => unknown;
      rt[name] = (model: Model<Api>, ...rest: unknown[]) =>
        this.networkProxy.runWithContext(
          { providerId: model?.provider, modelId: model?.id },
          () => orig(model, ...rest),
        );
    };
    wrapMethod("stream");
    wrapMethod("streamSimple");
    wrapMethod("complete");
    wrapMethod("completeSimple");
  }

  private syncProviderEndpointsToProxy(): void {
    this.networkProxy.registerProviderEndpoints(
      this.runtime.getProviders().map((p) => ({
        id: p.id,
        baseUrl: p.baseUrl ?? this.runtime.getModels(p.id)[0]?.baseUrl,
      })),
    );
  }

  getNetworkProxyRouter(): CalciteNetworkProxyRouter {
    return this.networkProxy;
  }

  /** F-01：获取全进程共享的供应商可用性与配额熔断服务。 */
  getAvailabilityService(): ProviderAvailabilityService {
    return this.availability;
  }

  /** F-01：返回某供应商当前凭据的非可逆短指纹（绝不暴露明文 Key/Token）。 */
  getCredentialFingerprint(providerId: string): string | undefined {
    return this.credentialFingerprints.get(providerId);
  }

  private quotaContextFor(providerId: string, modelId?: string) {
    const accountId = this.oauthHints.get(providerId);
    const credentialFingerprint = this.credentialFingerprints.get(providerId);
    return {
      providerId,
      ...(modelId ? { modelId } : {}),
      ...(accountId ? { accountId } : {}),
      ...(credentialFingerprint ? { credentialFingerprint } : {}),
    };
  }

  private withAvailability(result: ResolveModelSuccess): ResolveModelSuccess {
    const gate = this.availability.checkQuotaGate(this.quotaContextFor(result.providerId, result.modelId));
    return { ...result, availability: gate };
  }

  getRuntime(): ModelRuntime {
    return this.runtime;
  }

  getDefaults(): ExtendedModelDefaultsConfig {
    return structuredClone(this.defaults);
  }

  /** U07#commander-default：读取当前指挥官默认模型（null 表示沿用原有设置）。 */
  getCommanderDefault(): CommanderDefaultSelection | null {
    const val = this.defaults.commanderDefault;
    return val ? { providerId: val.providerId, modelId: val.modelId } : null;
  }

  /** U07#commander-default：保存或清空指挥官默认模型（仅用户显式选择后写入）。 */
  async setCommanderDefault(
    selection: CommanderDefaultSelection | null,
  ): Promise<CommanderDefaultSelection | null> {
    const normalized = normalizeCommanderDefault(selection);
    if (normalized !== null) {
      if (this.runtime.getProvider(normalized.providerId) === undefined) {
        throw new Error(`指挥官默认 Provider 不存在：${normalized.providerId}`);
      }
      if (this.runtime.getModel(normalized.providerId, normalized.modelId) === undefined) {
        throw new Error(`指挥官默认模型不存在：${normalized.providerId}/${normalized.modelId}`);
      }
    }
    this.defaults = { ...this.defaults, commanderDefault: normalized, schemaVersion: 1 };
    await this.persistDefaults();
    return this.getCommanderDefault();
  }

  /** U07#commander-default：治理角色单源模型解析（commander / assistant / worker / node）。 */
  resolveModelForGovernanceRole(
    params: GovernanceModelResolutionParams,
  ): GovernanceModelResolutionResult {
    const commanderDefault = params.commanderDefault !== undefined
      ? params.commanderDefault
      : this.getCommanderDefault();
    return resolveModelForGovernanceRoleWithResolver(
      { ...params, commanderDefault },
      (config, role) => this.resolveModelForNode(config, role),
    );
  }

  private async loadCustomProviders(): Promise<void> {
    if (!existsSync(this.modelsFile)) {
      this.customProviders = {};
      this.refreshBuiltinIds();
      return;
    }
    let raw: string;
    try {
      raw = readFileSync(this.modelsFile, "utf8");
    } catch (err) {
      throw new ArchiveCorruptError(this.modelsFile, (err as Error).message);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new ArchiveCorruptError(this.modelsFile, (err as Error).message);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new ArchiveCorruptError(this.modelsFile, "models.json 顶层必须是对象");
    }
    const providers = (parsed as { providers?: unknown }).providers;
    if (providers !== undefined && (typeof providers !== "object" || providers === null || Array.isArray(providers))) {
      throw new ArchiveCorruptError(this.modelsFile, "models.json providers 必须是对象");
    }
    this.customProviders = (providers ?? {}) as Record<string, ModelsFileProvider>;
    for (const id of Object.keys(this.customProviders)) assertSafeId(id, "providerId");
    for (const [id, def] of Object.entries(this.customProviders)) {
      this.runtime.registerProvider(id, toRuntimeProviderConfig(id, def));
    }
    this.refreshBuiltinIds();
  }

  private refreshBuiltinIds(): void {
    this.builtinIds.clear();
    for (const p of this.runtime.getProviders()) {
      if (this.customProviders[p.id] === undefined) this.builtinIds.add(p.id);
    }
  }

  private async loadDefaults(): Promise<void> {
    if (!existsSync(this.defaultsFile)) {
      this.defaults = { schemaVersion: 1, commanderDefault: null };
      return;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.defaultsFile, "utf8")) as ExtendedModelDefaultsConfig;
      if (parsed && typeof parsed === "object") {
        const commanderDefault = parsed.commanderDefault
          ? normalizeCommanderDefault(parsed.commanderDefault)
          : null;
        this.defaults = { ...parsed, commanderDefault, schemaVersion: 1 };
      }
    } catch (err) {
      throw new ArchiveCorruptError(this.defaultsFile, (err as Error).message);
    }
  }

  /** W6-1：读取已载入模型池（last-wins 单文件，损坏 fail-loud）。 */
  private async loadLoadedModels(): Promise<void> {
    this.loadedByProvider = {};
    if (!existsSync(this.loadedFile)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.loadedFile, "utf8"));
    } catch (err) {
      throw new ArchiveCorruptError(this.loadedFile, (err as Error).message);
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ArchiveCorruptError(this.loadedFile, "loaded-models.json 顶层必须是对象");
    }
    const providers = (parsed as { providers?: unknown }).providers;
    if (providers === undefined) return;
    if (typeof providers !== "object" || providers === null || Array.isArray(providers)) {
      throw new ArchiveCorruptError(this.loadedFile, "loaded-models.json providers 必须是对象");
    }
    for (const [providerId, ids] of Object.entries(providers as Record<string, unknown>)) {
      assertSafeId(providerId, "providerId");
      if (!Array.isArray(ids)) {
        throw new ArchiveCorruptError(this.loadedFile, `loaded-models.json  Provider ${providerId} 必须是数组`);
      }
      this.loadedByProvider[providerId] = ids.filter((id): id is string => typeof id === "string" && id.trim() !== "");
    }
  }

  private async persistLoadedModels(): Promise<void> {
    const payload: LoadedModelsFileShape = {
      schemaVersion: 1,
      providers: Object.fromEntries(
        Object.entries(this.loadedByProvider).map(([providerId, ids]) => [providerId, [...new Set(ids)].sort()]),
      ),
    };
    atomicWriteFile(this.loadedFile, JSON.stringify(payload, null, 2), 0o600);
  }

  /** W6-1：显式设置某 Provider 的已载入模型池（空数组 = 清空）。 */
  async setLoadedModels(
    providerId: string,
    modelIds: string[],
  ): Promise<{ ok: true; providerId: string; loadedModelIds: string[] }> {
    assertSafeId(providerId, "providerId");
    if (!Array.isArray(modelIds)) throw new Error("modelIds 必须是数组");
    const ids = [...new Set(modelIds.filter((id) => typeof id === "string" && id.trim() !== ""))].sort();
    this.loadedByProvider[providerId] = ids;
    await this.persistLoadedModels();
    return { ok: true, providerId, loadedModelIds: ids };
  }

  /** W6-1：URL 规整（实例方法，供 RPC / 内部复用）。 */
  normalizeEndpoint(baseUrl: string, api?: string): NormalizeEndpointResult {
    return normalizeProviderEndpoint(baseUrl, api);
  }

  /** W6-1：远端 `/models` 发现（网络/HTTP 失败不抛，返回结构化 ok:false 且错误脱敏）。 */
  async discoverRemoteModels(input: DiscoverRemoteModelsInput): Promise<DiscoverRemoteModelsResult> {
    return fetchRemoteModels(input, (fn) => this.networkProxy.runWithContext({}, fn));
  }

  private isProviderConfigured(providerId: string): boolean {
    return (
      this.runtime.hasConfiguredAuth(providerId) ||
      this.runtime.getProviderAuthStatus(providerId).configured === true
    );
  }

  /**
   * 同步 ModelRuntime 的 availability 快照：
   * `registerNativeProvider` / `registerProvider` 会触发不 await 的后台 `refresh({ allowNetwork: false })`，
   * 与紧随其后的 `setRuntimeApiKey` 并发时会互相递增 `availabilityRefreshSeq` / `providerAvailabilitySeq`，
   * 导致某些已配置凭据的 Provider 没能写入 `snapshot.configuredProviders`（`hasConfiguredAuth` 误报 false）。
   */
  private async syncRuntimeAvailability(expectedConfiguredIds: readonly string[] = []): Promise<void> {
    await this.runtime.refresh({ allowNetwork: false }).catch(() => {});
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const missing = expectedConfiguredIds.filter(
        (pid) => this.runtime.getProvider(pid) !== undefined && !this.runtime.hasConfiguredAuth(pid),
      );
      if (missing.length === 0) return;
      await this.runtime.getAvailable().catch(() => {});
    }
  }

  private async warmupMasks(): Promise<void> {
    const infos = await this.credStore.list();
    const expectedConfiguredIds: string[] = [];
    for (const info of infos) {
      const cred = await this.credStore.read(info.providerId);
      if (cred && cred.type === "api_key" && typeof cred.key === "string" && cred.key.trim().length > 0) {
        this.keyMasks.set(info.providerId, maskApiKey(cred.key));
        this.credentialFingerprints.set(info.providerId, fingerprintCredential(cred.key.trim()));
        if (this.runtime.getProvider(info.providerId) !== undefined) {
          await this.runtime.setRuntimeApiKey(info.providerId, cred.key);
          expectedConfiguredIds.push(info.providerId);
        }
      } else if (cred && cred.type === "oauth" && typeof cred.access === "string" && cred.access.trim().length > 0) {
        const hint = extractAccountHint(cred) ?? "OAuth";
        this.oauthHints.set(info.providerId, hint);
        this.credentialFingerprints.set(info.providerId, fingerprintCredential(cred.access.trim()));
        if (this.runtime.getProvider(info.providerId) !== undefined) {
          expectedConfiguredIds.push(info.providerId);
        }
      }
    }
    await this.syncRuntimeAvailability(expectedConfiguredIds);
  }

  private buildProviderSummary(p: Provider): ProviderSummary {
    return buildProviderSummaryEntry(p, {
      status: this.runtime.getProviderAuthStatus(p.id),
      models: this.runtime.getModels(p.id),
      customDef: this.customProviders[p.id],
      isUsingOAuth: this.runtime.isUsingOAuth(p.id),
      keyMask: this.keyMasks.get(p.id),
      oauthHint: this.oauthHints.get(p.id),
    });
  }

  async listProviders(): Promise<ProviderSummary[]> {
    return sortProviderSummaries(this.runtime.getProviders().map((p) => this.buildProviderSummary(p)));
  }

  private classifyWorld(): Map<string, ModelClassificationView> {
    const providers = this.runtime.getProviders();
    const all: Array<{ providerId: string; id: string; name: string; reasoning: boolean; contextWindow: number; cost?: { input: number; output: number }; input?: ReadonlyArray<string> }> = [];
    for (const p of providers) {
      for (const m of this.runtime.getModels(p.id)) {
        all.push({
          providerId: p.id,
          id: m.id,
          name: m.name,
          reasoning: m.reasoning === true,
          contextWindow: m.contextWindow,
          ...(m.cost ? { cost: { input: m.cost.input ?? 0, output: m.cost.output ?? 0 } } : {}),
          ...(m.input ? { input: m.input } : {}),
        });
      }
    }
    const rankings = this.rankings.getSnapshot();
    const signature = `${providers.length}:${all.length}:${rankings?.fetchedAt ?? 0}`;
    if (this.worldClassification?.signature === signature) return this.worldClassification.byKey;
    const byKey = new Map<string, ModelClassificationView>();
    for (const item of classifyModelCatalog(all, { rankings })) byKey.set(`${item.providerId}::${item.id}`, item.classification);
    this.worldClassification = { signature, byKey };
    return byKey;
  }

  rankingsStatus(): ModelRankingsStatus {
    return this.rankings.status();
  }

  getRankingSnapshot(): ReturnType<ModelRankingService["getSnapshot"]> {
    return this.rankings.getSnapshot();
  }

  async rankingsAction(input: { action?: string; apiKey?: string; force?: boolean }): Promise<ModelRankingsStatus> {
    switch (input.action ?? "status") {
      case "status":
        return this.rankings.status();
      case "set_key": {
        this.rankings.setApiKey(String(input.apiKey ?? ""));
        this.worldClassification = null;
        const status = await this.rankings.refresh({ force: true });
        this.worldClassification = null;
        return status;
      }
      case "clear_key": {
        const status = this.rankings.clearApiKey();
        this.worldClassification = null;
        return status;
      }
      case "refresh": {
        const status = await this.rankings.refresh({ force: input.force === true });
        this.worldClassification = null;
        return status;
      }
      default:
        throw new Error(`未知的排名操作：${String(input.action)}`);
    }
  }

  async listModels(
    providerId?: string,
    onlyConfigured = false,
    onlyLoaded = false,
  ): Promise<Array<ModelCatalogItem & { loaded?: boolean }>> {
    const providerIds = providerId !== undefined ? [providerId] : this.runtime.getProviders().map((p) => p.id);
    if (providerId !== undefined && this.runtime.getProvider(providerId) === undefined) {
      throw new ResourceNotFoundError("provider", providerId);
    }
    const out: Array<ModelCatalogItem & { loaded?: boolean }> = [];
    this.rankings.maybeRefreshInBackground();
    const classified = this.classifyWorld();
    for (const pid of providerIds) {
      const configured = this.isProviderConfigured(pid);
      const explicit = Object.prototype.hasOwnProperty.call(this.loadedByProvider, pid);
      const loadedSet = explicit ? new Set(this.loadedByProvider[pid] ?? []) : undefined;
      for (const m of this.runtime.getModels(pid)) {
        const loaded = configured ? (loadedSet !== undefined ? loadedSet.has(m.id) : true) : false;
        if (onlyConfigured && !configured) continue;
        if (onlyLoaded && !(configured && loaded)) continue;
        out.push({
          providerId: pid,
          id: m.id,
          name: m.name,
          reasoning: m.reasoning === true,
          contextWindow: m.contextWindow,
          maxTokens: m.maxTokens,
          cost: m.cost
            ? { input: m.cost.input ?? 0, output: m.cost.output ?? 0, cacheRead: m.cost.cacheRead ?? 0, cacheWrite: m.cost.cacheWrite ?? 0 }
            : undefined,
          configured,
          loaded,
          input: m.input ?? ["text", "image"],
          maxImagesPerRequest: maxImagesPerRequestForModel(m.id),
          ...(classified.get(`${pid}::${m.id}`) ? { classification: classified.get(`${pid}::${m.id}`)! } : {}),
        });
      }
    }
    return out;
  }

  async setProviderKey(providerId: string, apiKey: string): Promise<{ ok: true; providerId: string; configured: true; keyMask: string }> {
    if (this.runtime.getProvider(providerId) === undefined) throw new ResourceNotFoundError("provider", providerId);
    const trimmed = apiKey.trim();
    if (trimmed.length === 0 || /[\r\n\t]/.test(trimmed)) {
      throw new Error("API Key 非法：不能为空或含控制字符");
    }
    await this.credStore.modify(providerId, async () => ({ type: "api_key" as const, key: trimmed }));
    await this.runtime.setRuntimeApiKey(providerId, trimmed);
    if (!this.runtime.hasConfiguredAuth(providerId)) {
      await this.syncRuntimeAvailability([providerId]);
    }
    const mask = maskApiKey(trimmed);
    this.keyMasks.set(providerId, mask);
    this.credentialFingerprints.set(providerId, fingerprintCredential(trimmed));
    this.availability.clearOnConfigChange(providerId);
    return { ok: true, providerId, configured: true, keyMask: mask };
  }

  async removeProviderKey(providerId: string): Promise<{ ok: true; providerId: string; configured: boolean }> {
    if (this.runtime.getProvider(providerId) === undefined) throw new ResourceNotFoundError("provider", providerId);
    await this.credStore.delete(providerId);
    await this.runtime.removeRuntimeApiKey(providerId).catch(() => {});
    await this.runtime.logout(providerId).catch(() => {});
    this.keyMasks.delete(providerId);
    this.oauthHints.delete(providerId);
    this.credentialFingerprints.delete(providerId);
    this.availability.clearOnConfigChange(providerId);
    return { ok: true, providerId, configured: this.isProviderConfigured(providerId) };
  }

  async upsertCustomProvider(input: UpsertCustomProviderInputV2): Promise<ProviderSummary> {
    assertSafeId(input.providerId, "providerId");
    if (this.builtinIds.has(input.providerId) || BUILTIN_RESERVED.has(input.providerId)) {
      throw new Error(`禁止覆写内置保留 Provider：${input.providerId}`);
    }
    const api: CustomProviderApi = input.api === "openai-compatible" ? "openai-completions" : input.api;
    const normalized = normalizeProviderEndpoint(input.baseUrl, api);
    let url: URL;
    try {
      url = new URL(normalized.baseUrl);
    } catch {
      throw new Error(`非法 baseUrl：${input.baseUrl}`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error(`baseUrl 仅允许 http/https：${input.baseUrl}`);
    }
    const baseUrl = normalized.baseUrl;
    const models = normalizeCustomModels(input.models);

    const def: ModelsFileProvider = { baseUrl, api, ...(input.headers ? { headers: input.headers } : {}), models };
    this.customProviders[input.providerId] = def;
    await this.persistCustomProviders();
    this.refreshBuiltinIds();
    this.runtime.registerProvider(input.providerId, toRuntimeProviderConfig(input.providerId, def));

    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
    const apiKey = input.apiKey !== undefined && input.apiKey.trim().length > 0
      ? input.apiKey
      : loopback ? "local-no-key" : undefined;
    if (apiKey !== undefined) {
      await this.setProviderKey(input.providerId, apiKey);
      await this.syncRuntimeAvailability([input.providerId]);
    } else {
      this.availability.clearOnConfigChange(input.providerId);
    }
    this.syncProviderEndpointsToProxy();
    const summary = (await this.listProviders()).find((p) => p.id === input.providerId);
    if (!summary) throw new Error(`自定义 Provider 注册失败：${input.providerId}`);
    return summary;
  }

  async deleteCustomProvider(providerId: string): Promise<{ ok: true; providerId: string }> {
    if (this.builtinIds.has(providerId)) throw new Error(`禁止删除内置 Provider：${providerId}`);
    if (this.customProviders[providerId] === undefined) throw new ResourceNotFoundError("provider", providerId);
    delete this.customProviders[providerId];
    await this.persistCustomProviders();
    this.runtime.unregisterProvider(providerId);
    await this.credStore.delete(providerId);
    await this.runtime.removeRuntimeApiKey(providerId).catch(() => {});
    await this.runtime.refresh({ allowNetwork: false }).catch(() => {});
    this.keyMasks.delete(providerId);
    this.credentialFingerprints.delete(providerId);
    this.availability.clearOnConfigChange(providerId);
    if (this.defaults.defaultProviderId === providerId) {
      this.defaults.defaultProviderId = undefined;
      this.defaults.defaultModelId = undefined;
    }
    if (this.defaults.copilotProviderId === providerId) {
      this.defaults.copilotProviderId = undefined;
      this.defaults.copilotModelId = undefined;
    }
    if (this.defaults.commanderDefault?.providerId === providerId) {
      this.defaults.commanderDefault = null;
    }
    await this.persistDefaults();
    this.syncProviderEndpointsToProxy();
    return { ok: true, providerId };
  }

  private async persistCustomProviders(): Promise<void> {
    atomicWriteFile(this.modelsFile, JSON.stringify({ providers: this.customProviders }, null, 2));
  }

  private async persistDefaults(): Promise<void> {
    atomicWriteFile(this.defaultsFile, JSON.stringify(this.defaults, null, 2));
  }

  async setDefaults(patch: Partial<ExtendedModelDefaultsConfig>): Promise<ExtendedModelDefaultsConfig> {
    const cleanOptId = (raw: unknown): string | undefined => {
      if (typeof raw !== "string") return undefined;
      const trimmed = raw.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    };
    const next: ExtendedModelDefaultsConfig = { ...this.defaults, ...patch, schemaVersion: 1 };
    if ("defaultProviderId" in patch) {
      next.defaultProviderId = cleanOptId(patch.defaultProviderId);
      if (next.defaultProviderId === undefined) next.defaultModelId = undefined;
    } else {
      next.defaultProviderId = cleanOptId(next.defaultProviderId);
    }
    if ("defaultModelId" in patch) {
      next.defaultModelId = cleanOptId(patch.defaultModelId);
    } else {
      next.defaultModelId = cleanOptId(next.defaultModelId);
    }
    if ("copilotProviderId" in patch) {
      next.copilotProviderId = cleanOptId(patch.copilotProviderId);
      if (next.copilotProviderId === undefined) next.copilotModelId = undefined;
    } else {
      next.copilotProviderId = cleanOptId(next.copilotProviderId);
    }
    if ("copilotModelId" in patch) {
      next.copilotModelId = cleanOptId(patch.copilotModelId);
    } else {
      next.copilotModelId = cleanOptId(next.copilotModelId);
    }
    if (next.defaultProviderId !== undefined && this.runtime.getProvider(next.defaultProviderId) === undefined) {
      throw new Error(`默认 Provider 不存在：${next.defaultProviderId}`);
    }
    if (next.copilotProviderId !== undefined && this.runtime.getProvider(next.copilotProviderId) === undefined) {
      throw new Error(`Copilot Provider 不存在：${next.copilotProviderId}`);
    }
    if (patch.commanderDefault !== undefined) {
      const normalized = normalizeCommanderDefault(patch.commanderDefault);
      if (normalized !== null) {
        if (this.runtime.getProvider(normalized.providerId) === undefined) {
          throw new Error(`指挥官默认 Provider 不存在：${normalized.providerId}`);
        }
        if (this.runtime.getModel(normalized.providerId, normalized.modelId) === undefined) {
          throw new Error(`指挥官默认模型不存在：${normalized.providerId}/${normalized.modelId}`);
        }
      }
      next.commanderDefault = normalized;
    }
    if (next.defaultProviderId === undefined) delete next.defaultProviderId;
    if (next.defaultModelId === undefined) delete next.defaultModelId;
    if (next.copilotProviderId === undefined) delete next.copilotProviderId;
    if (next.copilotModelId === undefined) delete next.copilotModelId;
    this.defaults = next;
    await this.persistDefaults();
    return this.getDefaults();
  }

  async testConnection(
    providerId: string,
    modelId?: string,
    timeoutMs = 15000,
  ): Promise<import("@calcite/contract").ConnectionTestResult> {
    if (this.runtime.getProvider(providerId) === undefined) throw new ResourceNotFoundError("provider", providerId);
    const model = modelId !== undefined ? this.runtime.getModel(providerId, modelId) : this.runtime.getModels(providerId)[0];
    if (!model) throw new Error(`模型不存在：${providerId}/${modelId ?? "(first)"}`);

    const started = Date.now();
    const quotaCtx = this.quotaContextFor(providerId, model.id);
    const gate = this.availability.checkQuotaGate(quotaCtx);
    let acquiredProbeScopeId: string | undefined;
    if (!gate.allowed) {
      if (gate.probeNeeded && this.availability.acquireRecoveryProbe(gate.state.scopeId)) {
        acquiredProbeScopeId = gate.state.scopeId;
      } else {
        return {
          ok: false,
          providerId,
          modelId: model.id,
          latencyMs: Date.now() - started,
          error: redactErrorText(formatQuotaWaitMessage(gate.state)),
        };
      }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let lastDecision: RouteDecision | undefined;
    let probeResolved = false;
    try {
      const reply = await this.networkProxy.runWithContext(
        { providerId, modelId: model.id, onDecision: (d) => { lastDecision = d; } },
        () =>
          this.runtime.completeSimple(
            model,
            { messages: [{ role: "user", content: "Reply with OK only.", timestamp: Date.now() }] } as never,
            { maxTokens: 8, signal: controller.signal, sessionId: `test-${randomUUID()}` } as never,
          ),
      );
      const routeMeta = lastDecision
        ? { routeUsed: lastDecision.route, ...(lastDecision.proxyUrl ? { proxyUrl: maskProxyUrl(lastDecision.proxyUrl) } : {}), routeReason: lastDecision.reason }
        : {};
      const text = Array.isArray(reply?.content)
        ? reply.content.map((c) => (typeof c === "string" ? c : (c as { text?: string }).text ?? "")).join("")
        : String(reply?.content ?? "");
      const stopReason = (reply as { stopReason?: string } | undefined)?.stopReason;
      const errorMessage = (reply as { errorMessage?: string } | undefined)?.errorMessage;
      if (stopReason === "error" || errorMessage) {
        const obs = this.availability.observeError(quotaCtx, errorMessage ?? `stopReason=${String(stopReason)}`);
        probeResolved = true;
        return {
          ok: false,
          providerId,
          modelId: model.id,
          latencyMs: Date.now() - started,
          error: redactErrorText(obs.sanitizedReason || errorMessage || `stopReason=${String(stopReason)}`),
          ...routeMeta,
        };
      }
      this.availability.recordSuccess(quotaCtx);
      probeResolved = true;
      return { ok: true, providerId, modelId: model.id, latencyMs: Date.now() - started, replyPreview: text.slice(0, 40), ...routeMeta };
    } catch (err) {
      this.availability.observeError(quotaCtx, err);
      probeResolved = true;
      const routeMeta = lastDecision
        ? { routeUsed: lastDecision.route, ...(lastDecision.proxyUrl ? { proxyUrl: maskProxyUrl(lastDecision.proxyUrl) } : {}), routeReason: lastDecision.reason }
        : {};
      return { ok: false, providerId, modelId: model.id, latencyMs: Date.now() - started, error: redactErrorText(err instanceof Error ? err.message : String(err)), ...routeMeta };
    } finally {
      clearTimeout(timer);
      if (acquiredProbeScopeId && !probeResolved) this.availability.releaseRecoveryProbe(acquiredProbeScopeId);
    }
  }

  /** 三级动态解析：节点 provider+model → 纯 modelId 查找 → defaults → 首个已配 Provider。 */
  resolveModelForNode(config: { model?: string; provider?: string }, role: "node" | "copilot" = "node"): ResolvedModelResult {
    const runtime = this.runtime;
    let reqProvider = config.provider?.trim() || undefined;
    let reqModel = config.model?.trim() || undefined;
    if (!reqProvider && reqModel && reqModel.includes("/")) {
      const idx = reqModel.indexOf("/");
      const maybe = reqModel.slice(0, idx);
      if (runtime.getProvider(maybe) !== undefined) {
        reqProvider = maybe;
        reqModel = reqModel.slice(idx + 1);
      }
    }

    if (reqProvider && reqModel) {
      const m = runtime.getModel(reqProvider, reqModel);
      if (!m) {
        return { ok: false, code: "MODEL_NOT_FOUND", reason: `模型不存在：${reqProvider}/${reqModel}`, providerId: reqProvider, modelId: reqModel };
      }
      if (!this.isProviderConfigured(reqProvider)) {
        return { ok: false, code: "MODEL_NOT_CONFIGURED", reason: `Provider '${reqProvider}' 尚未配置 API Key`, providerId: reqProvider, modelId: reqModel };
      }
      return this.withAvailability({ ok: true, providerId: reqProvider, modelId: m.id, model: m, source: "node_explicit" });
    }

    if (reqModel) {
      for (const p of this.listProvidersSync().filter((x) => x.configured)) {
        const m = runtime.getModel(p.id, reqModel);
        if (m) return this.withAvailability({ ok: true, providerId: p.id, modelId: m.id, model: m, source: "node_model_lookup" });
      }
      for (const p of runtime.getProviders()) {
        const m = runtime.getModel(p.id, reqModel);
        if (m) {
          return {
            ok: false,
            code: "MODEL_NOT_CONFIGURED",
            reason: `模型 '${reqModel}' 所属 Provider '${p.id}' 尚未配置 API Key`,
            providerId: p.id,
            modelId: reqModel,
          };
        }
      }
      return { ok: false, code: "MODEL_NOT_FOUND", reason: `未在模型目录中找到 '${reqModel}'`, modelId: reqModel };
    }

    const defaults = this.defaults;
    const candidatePairs: Array<{ providerId: string; modelId: string; source: "copilot_defaults" | "defaults" }> = [];
    if (role === "copilot" && defaults.copilotProviderId && defaults.copilotModelId) {
      candidatePairs.push({ providerId: defaults.copilotProviderId, modelId: defaults.copilotModelId, source: "copilot_defaults" });
    }
    if (defaults.defaultProviderId && defaults.defaultModelId) {
      candidatePairs.push({ providerId: defaults.defaultProviderId, modelId: defaults.defaultModelId, source: "defaults" });
    }
    for (const pair of candidatePairs) {
      const m = runtime.getModel(pair.providerId, pair.modelId);
      if (m && this.isProviderConfigured(pair.providerId)) {
        return this.withAvailability({ ok: true, providerId: pair.providerId, modelId: m.id, model: m, source: pair.source });
      }
    }

    const pool: Array<{ providerId: string; id: string; name: string; reasoning: boolean; contextWindow: number; cost?: { input: number; output: number }; model: Model<Api> }> = [];
    for (const p of this.listProvidersSync().filter((x) => x.configured)) {
      const models = runtime.getModels(p.id);
      if (models.length === 0) continue;
      const loadedIds = this.loadedByProvider[p.id];
      const candidates = Array.isArray(loadedIds) && loadedIds.length > 0 ? models.filter((m) => loadedIds.includes(m.id)) : models;
      for (const m of candidates.length > 0 ? candidates : models) {
        pool.push({
          providerId: p.id,
          id: m.id,
          name: m.name,
          reasoning: m.reasoning === true,
          contextWindow: m.contextWindow,
          ...(m.cost ? { cost: { input: m.cost.input ?? 0, output: m.cost.output ?? 0 } } : {}),
          model: m,
        });
      }
    }
    const best = pickBestModel(pool, "general", this.rankings.getSnapshot()) ?? pool[0];
    if (best) {
      return this.withAvailability({ ok: true, providerId: best.providerId, modelId: best.id, model: best.model, source: "auto_first_configured" });
    }

    return {
      ok: false,
      code: "MODEL_NOT_CONFIGURED",
      reason: "尚未配置任何可用模型，请前往「05 设置 → 模型与 Provider」配置 API Key 或自定义端点",
    };
  }

  // ── 账号订阅渠道与 OAuth 登录流 ─────────────────────────────────

  async listAccountChannels(): Promise<AccountChannelInfo[]> {
    return buildAccountChannelsList({ runtime: this.runtime, providers: await this.listProviders() });
  }
  async oauthStart(input: { providerId: string; method?: string }): Promise<OAuthLoginSessionSnapshot> {
    if (this.runtime.getProvider(input.providerId) === undefined) throw new ResourceNotFoundError("provider", input.providerId);
    return this.oauthSessions.start(input);
  }
  oauthStatus(sessionId: string): OAuthLoginSessionSnapshot { return this.oauthSessions.getStatus(sessionId); }
  async oauthSubmit(sessionId: string, value: string): Promise<OAuthLoginSessionSnapshot> { return this.oauthSessions.submit(sessionId, value); }
  oauthCancel(sessionId: string): OAuthLoginSessionSnapshot { return this.oauthSessions.cancel(sessionId); }

  async oauthLogout(providerId: string): Promise<{ ok: true; providerId: string; configured: boolean }> {
    if (this.runtime.getProvider(providerId) === undefined) throw new ResourceNotFoundError("provider", providerId);
    const existing = await this.credStore.read(providerId);
    if (existing?.type === "api_key") {
      this.oauthHints.delete(providerId);
      return { ok: true, providerId, configured: this.isProviderConfigured(providerId) };
    }
    if (existing?.type === "oauth") await this.credStore.delete(providerId);
    if (existing?.type === "oauth" || this.runtime.isUsingOAuth(providerId)) await this.runtime.logout(providerId).catch(() => {});
    this.oauthHints.delete(providerId);
    this.credentialFingerprints.delete(providerId);
    this.availability.clearOnConfigChange(providerId);
    await this.runtime.refresh({ allowNetwork: false, providers: [providerId] }).catch(() => {});
    return { ok: true, providerId, configured: this.isProviderConfigured(providerId) };
  }

  async importLocalCliAuth(input: {
    providerId: string;
    rawJson?: string;
    token?: string;
    refreshToken?: string;
    projectId?: string;
    skipProjectDiscovery?: boolean;
  }): Promise<{ ok: true; providerId: string; configured: boolean; accountHint?: string }> {
    if (this.runtime.getProvider(input.providerId) === undefined) throw new ResourceNotFoundError("provider", input.providerId);
    const cred = await this.networkProxy.runWithContext({ providerId: input.providerId }, () => parseImportedCliCredential(input));
    await this.credStore.modify(input.providerId, async () => cred);
    const hint = extractAccountHint(cred) ?? "OAuth";
    this.oauthHints.set(input.providerId, hint);
    this.keyMasks.delete(input.providerId);
    const rawAccess = (cred as { access?: unknown }).access;
    if (typeof rawAccess === "string" && rawAccess.trim().length > 0) {
      this.credentialFingerprints.set(input.providerId, fingerprintCredential(rawAccess.trim()));
    }
    this.availability.clearOnConfigChange(input.providerId);
    await this.runtime.refresh({ allowNetwork: false, providers: [input.providerId] }).catch(() => {});
    return { ok: true, providerId: input.providerId, configured: this.isProviderConfigured(input.providerId), accountHint: hint };
  }

  // ── 网络代理跟随系统 / 手动分流规则 / 双路智能测速 ────────────────

  async getNetworkProxyState(refreshSystem = false): Promise<NetworkProxyState> {
    await this.networkProxy.refreshSystemProxy(refreshSystem);
    await this.networkProxy.detectBuiltinCore(refreshSystem);
    this.syncProviderEndpointsToProxy();
    const providers = await this.listProviders();
    const relevant = providers.filter((p) => p.configured || p.kind === "custom" || p.featured);
    return this.networkProxy.buildState(relevant);
  }

  async setNetworkProxyConfig(patch: NetworkProxyConfigPatch): Promise<NetworkProxyState> {
    this.networkProxy.updateConfig(patch);
    await this.networkProxy.syncBuiltinTunnelRuntime();
    return this.getNetworkProxyState(false);
  }

  async refreshSystemProxy(): Promise<NetworkProxyState> {
    return this.getNetworkProxyState(true);
  }

  async startLocalProxyGateway() {
    const snap = await this.networkProxy.startLocalGateway();
    await this.networkProxy.detectBuiltinCore(false);
    await this.networkProxy.syncBuiltinTunnelRuntime();
    return snap;
  }

  async detectBuiltinProxyCore(): Promise<NetworkProxyState> {
    await this.networkProxy.detectBuiltinCore(true);
    return this.getNetworkProxyState(false);
  }
  async importBuiltinProxyCore(input: { sourcePath: string; copyToManaged?: boolean }): Promise<NetworkProxyState> {
    await this.networkProxy.getBuiltinTunnelManager().importCore(input);
    await this.networkProxy.syncBuiltinTunnelRuntime();
    return this.getNetworkProxyState(false);
  }
  async installBuiltinProxyCore(input?: { version?: string }): Promise<NetworkProxyState> {
    await this.networkProxy.getBuiltinTunnelManager().installOfficialCore(input?.version);
    await this.networkProxy.syncBuiltinTunnelRuntime();
    return this.getNetworkProxyState(false);
  }
  async upsertProxySubscription(input: { id?: string; name?: string; url: string; refresh?: boolean }): Promise<NetworkProxyState> {
    await this.networkProxy.getBuiltinTunnelManager().upsertSubscription(input);
    await this.networkProxy.syncBuiltinTunnelRuntime();
    return this.getNetworkProxyState(false);
  }
  async refreshProxySubscription(input?: { id?: string }): Promise<NetworkProxyState> {
    await this.networkProxy.getBuiltinTunnelManager().refreshSubscription(input?.id);
    await this.networkProxy.syncBuiltinTunnelRuntime();
    return this.getNetworkProxyState(false);
  }
  async removeProxySubscription(input: { id: string }): Promise<NetworkProxyState> {
    await this.networkProxy.getBuiltinTunnelManager().removeSubscription(input.id);
    await this.networkProxy.syncBuiltinTunnelRuntime();
    return this.getNetworkProxyState(false);
  }
  async selectProxyTunnelNode(input: { nodeName?: string; selectionMode?: "manual" | "auto_fastest" }): Promise<NetworkProxyState> {
    await this.networkProxy.getBuiltinTunnelManager().selectNode(input);
    return this.getNetworkProxyState(false);
  }
  async probeProxyTunnelNodes(input?: { nodeNames?: string[]; timeoutMs?: number }): Promise<NetworkProxyState> {
    await this.networkProxy.getBuiltinTunnelManager().probeNodes(input);
    return this.getNetworkProxyState(false);
  }

  async probeNetworkChannels(input?: {
    providerIds?: string[];
    timeoutMs?: number;
  }): Promise<{ results: ChannelSpeedProbeResult[]; state: NetworkProxyState }> {
    await this.networkProxy.refreshSystemProxy(true);
    this.syncProviderEndpointsToProxy();
    const providers = await this.listProviders();
    const targetIds = input?.providerIds && input.providerIds.length > 0
      ? input.providerIds
      : providers.filter((p) => (p.configured || p.kind === "custom" || p.featured) && Boolean(p.baseUrl)).map((p) => p.id);
    const targets = targetIds
      .map((id) => providers.find((p) => p.id === id))
      .filter((p): p is ProviderSummary => Boolean(p && p.baseUrl));

    const results: ChannelSpeedProbeResult[] = [];
    for (let i = 0; i < targets.length; i += 4) {
      const batch = targets.slice(i, i + 4);
      results.push(
        ...(await Promise.all(
          batch.map((p) =>
            this.networkProxy.probeChannel({ providerId: p.id, endpointUrl: p.baseUrl!, timeoutMs: input?.timeoutMs }),
          ),
        )),
      );
    }
    return { results, state: await this.getNetworkProxyState(false) };
  }

  private listProvidersSync(): ProviderSummary[] {
    return this.runtime.getProviders().map((p) => this.buildProviderSummary(p));
  }

  /** 非破坏性资源释放（供 Daemon/生产优雅停机使用）：绝不删除 defaults.json。 */
  async dispose(): Promise<void> {
    this.oauthSessions.cancelAll();
    this.networkProxy.close();
    try { await this.runtime.settleCredentialWrites(); } catch { /* 忽略 */ }
  }
  /** 清理（测试用）。 */
  async close(): Promise<void> {
    await this.dispose();
    rmSync(this.defaultsFile, { force: true });
  }
}
