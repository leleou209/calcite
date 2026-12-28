/**
 * Daemon 通信客户端（JSON-RPC 2.0 + SSE ticket + afterSeq 断线续传）。
 *
 * Thin orchestration shell delegating types, HTTP helpers, governance validation,
 * and SSE stream runners to `./client/*`. Preserves 100% of exports.
 */
import type {
  AssistantContextRef,
  AssistantMessage,
  AssistantStreamEvent,
  AssistantThreadDetail,
  AssistantThreadSummary,
  ContextFileResult,
  ContextReadInput,
  ContextWriteInput,
  ContextWriteResult,
  DaemonTransport,
  DiscoverRemoteModelsResult,
  LoadedModelsResult,
  ProjectListResult,
  ProjectOpenInput,
  ProjectOpenResult,
  RunSubscription,
  SubscribeAssistantOptions,
  SubscribeOptions,
  TerminalStreamEvent,
  TransportEvent,
} from "./transport.ts";
import type {
  CustomModelInput,
  GraphTemplateId,
  Layout,
  MediaAttachment,
  ModelCatalogItem,
  ModelDefaultsConfig,
  MountEntry,
  MountListResult,
  MountTreeResult,
  Prefab,
  ProviderSummary,
  RunEfficiencyMetrics,
  TestConnectionResult,
  Topology,
  UpsertCustomProviderInput,
} from "../types.ts";
import { GOVERNANCE_PAGE_DEFAULT, GOVERNANCE_PAGE_MAX } from "../lib/governance-view.ts";
import {
  DEFAULT_RECONNECT_BACKOFF_MS,
  DaemonError,
  isAuthFailure,
  isMethodNotFoundError,
  isRecord,
  type AddMountInput,
  type BootstrapCredentials,
  type DaemonClientOptions,
  type EventSourceFactory,
  type EventSourceLike,
  type FetchLike,
  type FetchResponseLike,
  type GovernanceActionParams,
  type GovernanceActionResult,
  type GovernanceApi,
  type GovernanceControlParams,
  type GovernanceControlResult,
  type GovernancePolicyParams,
  type GovernancePolicyResult,
  type GovernanceRequestParams,
  type GovernanceRequestResult,
  type GovernanceResolveParams,
  type GovernanceResolveResult,
  type GovernanceReviewParams,
  type GovernanceReviewResult,
  type GovernanceStartParams,
  type GovernanceStartResult,
  type GovernanceViewParams,
  type GovernanceViewResult,
  type ImportGraphParams,
  type ImportGraphResult,
  type ImportLocalAssetInput,
  type MediaTicket,
  type MessageEventLike,
  type MountReadTextResult,
  type MountTreeParams,
  type PortableWorkflowBundle,
  type RpcErrorPayload,
  type SlotsBatchParams,
  type SlotsBatchResult,
  type SlotsRpcCaller,
  type UpdateMountInput,
} from "./client/types.ts";
import {
  buildAssistantSseUrl,
  buildGraphSseUrl,
  buildMountRawUrl,
  buildSseUrl,
  exchangeBootstrapNonce,
  loadSlotsBatch,
  normalizeBase,
  parseAssistantEvent,
  writeMountFile,
} from "./client/helpers.ts";
import {
  assertGovernanceDomain,
  assertGovernanceKey,
  assertGovernanceLimits,
  assertGovernanceMutation,
  assertGovernancePolicy,
  assertGovernanceRequestInput,
  assertGovernanceReviewTarget,
  assertGovernanceRevision,
  governanceApiFromTransport,
  governanceInvalidParams,
} from "./client/governance.ts";
import {
  subscribeAssistantStream,
  subscribeSseStream,
  subscribeTerminalStream,
  type DaemonStreamContext,
} from "./client/streams.ts";

export {
  DEFAULT_RECONNECT_BACKOFF_MS,
  DaemonError,
  buildAssistantSseUrl,
  buildGraphSseUrl,
  buildMountRawUrl,
  buildSseUrl,
  exchangeBootstrapNonce,
  governanceApiFromTransport,
  isAuthFailure,
  isMethodNotFoundError,
  loadSlotsBatch,
  parseAssistantEvent,
  writeMountFile,
};
export type {
  AddMountInput,
  BootstrapCredentials,
  CustomModelInput,
  DaemonClientOptions,
  EventSourceFactory,
  EventSourceLike,
  FetchLike,
  FetchResponseLike,
  GovernanceActionParams,
  GovernanceActionResult,
  GovernanceApi,
  GovernanceControlParams,
  GovernanceControlResult,
  GovernancePolicyParams,
  GovernancePolicyResult,
  GovernanceRequestParams,
  GovernanceRequestResult,
  GovernanceResolveParams,
  GovernanceResolveResult,
  GovernanceReviewParams,
  GovernanceReviewResult,
  GovernanceStartParams,
  GovernanceStartResult,
  GovernanceViewParams,
  GovernanceViewResult,
  ImportGraphParams,
  ImportGraphResult,
  ImportLocalAssetInput,
  MediaTicket,
  MessageEventLike,
  ModelDefaultsConfig,
  MountReadTextResult,
  MountTreeParams,
  PortableWorkflowBundle,
  ProviderSummary,
  RpcErrorPayload,
  RunEfficiencyMetrics,
  SlotsBatchParams,
  SlotsBatchResult,
  SlotsRpcCaller,
  TestConnectionResult,
  UpdateMountInput,
};

export class DaemonClient implements DaemonTransport {
  private rpcSeq = 0;
  readonly mode = "live" as const;
  private readonly baseUrl: string;
  private token: string;
  private readonly fetchImpl: FetchLike;
  private readonly eventSourceFactory: EventSourceFactory;
  private readonly backoffMs: readonly number[];
  /** 每个活跃订阅的“立即重连”句柄；updateToken 时统一触发。 */
  private readonly restarts = new Set<() => void>();

  constructor(opts: DaemonClientOptions) {
    this.baseUrl = normalizeBase(opts.baseUrl);
    this.token = opts.token;
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    this.eventSourceFactory =
      opts.eventSourceFactory ?? ((url) => new EventSource(url) as unknown as EventSourceLike);
    this.backoffMs =
      opts.reconnectDelayMs !== undefined
        ? DEFAULT_RECONNECT_BACKOFF_MS.map((ms) => ms * opts.reconnectDelayMs! / 1000)
        : DEFAULT_RECONNECT_BACKOFF_MS;
  }

  /** 一键热重连：Daemon 重启换 Token 后调用，所有活跃订阅立即用新 Token 重连。 */
  updateToken(newToken: string): void {
    this.token = newToken;
    for (const restart of [...this.restarts]) restart();
  }

  /** 返回当前 Bearer Token，供 /api/workspace 等 REST 客户端复用。 */
  getToken(): string {
    return this.token;
  }

  async rpc<T = unknown>(method: string, params: unknown = {}): Promise<T> {
    const id = ++this.rpcSeq;
    let res: FetchResponseLike;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });
    } catch (err) {
      throw new DaemonError(method, {
        code: -32000,
        message: `无法连接 Daemon：${(err as Error).message}`,
        httpStatus: 0,
      });
    }

    let body: unknown;
    try {
      body = await res.json();
    } catch {
      const text = await res.text().catch(() => "");
      throw new DaemonError(
        method,
        { code: -32000, message: text || `HTTP ${res.status}`, httpStatus: res.status },
        res.status,
      );
    }

    if (isRecord(body) && isRecord(body.error)) {
      const error = body.error;
      throw new DaemonError(
        method,
        {
          code: typeof error.code === "number" ? error.code : -32000,
          message: typeof error.message === "string" ? error.message : `RPC ${method} 失败`,
          ...(typeof error.httpStatus === "number" ? { httpStatus: error.httpStatus } : {}),
          ...(isRecord(error.data) ? { data: error.data } : {}),
        },
        res.status,
      );
    }
    if (!res.ok) {
      throw new DaemonError(method, { code: -32000, message: `HTTP ${res.status}`, httpStatus: res.status }, res.status);
    }
    if (!isRecord(body) || !("result" in body)) {
      throw new DaemonError(method, { code: -32000, message: `RPC ${method} 响应缺少 result`, httpStatus: res.status }, res.status);
    }
    return body.result as T;
  }

  // ── Wave 3 · model.* / run.metrics / 模板创建（类型化薄封装） ───────────

  listProviders(): Promise<ProviderSummary[]> {
    return this.rpc<ProviderSummary[]>("model.list_providers", {});
  }

  listModels(params: {
    providerId?: string;
    onlyConfigured?: boolean;
    /** W6：只看已载入模型池（老 Daemon 忽略未知参数，N-1 安全）。 */
    onlyLoaded?: boolean;
  } = {}): Promise<Array<ModelCatalogItem & { loaded?: boolean }>> {
    return this.rpc<Array<ModelCatalogItem & { loaded?: boolean }>>("model.list_models", params);
  }

  setProviderKey(providerId: string, apiKey: string): Promise<{ ok: true; providerId: string; configured: boolean; keyMask: string }> {
    return this.rpc("model.set_provider_key", { providerId, apiKey });
  }

  removeProviderKey(providerId: string): Promise<{ ok: true; providerId: string; configured: boolean }> {
    return this.rpc("model.remove_provider_key", { providerId });
  }

  upsertCustomProvider(input: UpsertCustomProviderInput): Promise<ProviderSummary> {
    return this.rpc<ProviderSummary>("model.upsert_custom_provider", input);
  }

  deleteCustomProvider(providerId: string): Promise<{ ok: true; providerId: string }> {
    return this.rpc("model.delete_custom_provider", { providerId });
  }

  testModelConnection(params: { providerId: string; modelId?: string; timeoutMs?: number }): Promise<TestConnectionResult> {
    return this.rpc<TestConnectionResult>("model.test_connection", params);
  }

  setModelDefaults(input: Partial<ModelDefaultsConfig>): Promise<ModelDefaultsConfig> {
    return this.rpc<ModelDefaultsConfig>("model.set_defaults", input);
  }

  getRunMetrics(runId: string): Promise<RunEfficiencyMetrics> {
    return this.rpc<RunEfficiencyMetrics>("run.metrics", { runId });
  }

  // ── Wave 6 · W6-6 多项目工作区 / Markdown 真源 / 模型发现（薄封装） ──
  //
  // 这些方法只是 `rpc` 的类型化包装；老 Daemon 返回 -32601 时由上层
  // （App / ProjectModal / ProviderMenu）自行降级，绝不在这里静默兜底。

  listProjects(): Promise<ProjectListResult> {
    return this.rpc<ProjectListResult>("project.list", {});
  }

  openProject(input: ProjectOpenInput): Promise<ProjectOpenResult> {
    return this.rpc<ProjectOpenResult>("project.open", input);
  }

  switchProject(projectId: string): Promise<ProjectOpenResult> {
    return this.rpc<ProjectOpenResult>("project.switch", { projectId });
  }

  removeProject(projectId: string): Promise<{ ok: true; projectId: string }> {
    return this.rpc("project.remove", { projectId });
  }

  readContext(input: ContextReadInput): Promise<ContextFileResult> {
    return this.rpc<ContextFileResult>("context.read", input);
  }

  writeContext(input: ContextWriteInput): Promise<ContextWriteResult> {
    return this.rpc<ContextWriteResult>("context.write", input);
  }

  discoverRemoteModels(input: {
    baseUrl: string;
    apiKey?: string;
    api?: string;
    timeoutMs?: number;
  }): Promise<DiscoverRemoteModelsResult> {
    return this.rpc<DiscoverRemoteModelsResult>("model.discover_remote", input);
  }

  setLoadedModels(providerId: string, modelIds: string[]): Promise<LoadedModelsResult> {
    return this.rpc<LoadedModelsResult>("model.set_loaded_models", { providerId, modelIds });
  }

  // ── Wave 5 · W5-2 多轮助手（老 Daemon -32601 由上层降级到 copilot.propose） ──

  assistantListThreads(graphId: string): Promise<AssistantThreadSummary[]> {
    return this.rpc<AssistantThreadSummary[]>("assistant.list_threads", { graphId });
  }

  assistantCreateThread(graphId: string, title?: string): Promise<AssistantThreadSummary> {
    return this.rpc<AssistantThreadSummary>("assistant.create_thread", {
      graphId,
      ...(title ? { title } : {}),
    });
  }

  assistantGetThread(graphId: string, threadId: string): Promise<AssistantThreadDetail> {
    return this.rpc<AssistantThreadDetail>("assistant.get_thread", { graphId, threadId });
  }

  assistantSendMessage(params: {
    graphId: string;
    threadId: string;
    content: string;
    contextRefs?: AssistantContextRef[];
    modelOverride?: { provider?: string; model?: string };
    permissionTier?: string;
    attachments?: Array<{ uri: string; mimeType?: string; name?: string }>;
    selectionBundle?: import("./transport.ts").SelectionBundle;
    /** 治理绑定分支；缺省由 daemon 回落 main。 */
    branchId?: string;
  }): Promise<{ turnId: string; threadId: string; message?: AssistantMessage; deduped?: boolean; inProgress?: boolean }> {
    return this.rpc("assistant.send_message", params);
  }

  assistantGetSelectionImage(params: {
    graphId: string;
    threadId: string;
    messageId: string;
    digest: string;
  }): Promise<import("./transport.ts").SelectionImagePayload> {
    return this.rpc("assistant.get_selection_image", params);
  }

  assistantAbortTurn(threadId: string, turnId?: string): Promise<{ aborted: boolean }> {
    return this.rpc("assistant.abort_turn", { threadId, ...(turnId ? { turnId } : {}) });
  }

  assistantDraftField(params: {
    graphId: string;
    nodeUid: string;
    field: "persona" | "acceptance" | "script";
    instruction?: string;
  }): Promise<{ draft: string; rationale?: string }> {
    return this.rpc("assistant.draft_field", params);
  }

  // ── G19 · 监督治理八入口（沿用 rpc 薄封装；入参与域在客户端先做可诊断校验） ──

  governanceStart(params: GovernanceStartParams): Promise<GovernanceStartResult> {
    assertGovernanceDomain("governance.start", params);
    assertGovernanceKey("governance.start", params.idempotencyKey);
    if (!params.threadId.trim()) {
      throw governanceInvalidParams("governance.start", "threadId 不能为空", "threadId");
    }
    if (!params.objective.trim()) {
      throw governanceInvalidParams("governance.start", "objective 不能为空", "objective");
    }
    if (!Array.isArray(params.criteria) || params.criteria.length === 0) {
      throw governanceInvalidParams("governance.start", "至少冻结一条验收标准", "criteria");
    }
    if (params.deadlineMs !== undefined && (!Number.isSafeInteger(params.deadlineMs) || params.deadlineMs <= 0)) {
      throw governanceInvalidParams("governance.start", "deadlineMs 必须是正整数毫秒", "deadlineMs");
    }
    assertGovernanceLimits("governance.start", params.limits);
    return this.rpc<GovernanceStartResult>("governance.start", params);
  }

  async governanceView(params: GovernanceViewParams): Promise<GovernanceViewResult> {
    assertGovernanceDomain("governance.view", params);
    if (params.limit !== undefined) {
      if (!Number.isInteger(params.limit) || params.limit < 1 || params.limit > GOVERNANCE_PAGE_MAX) {
        throw governanceInvalidParams(
          "governance.view",
          `limit 必须是 1–${GOVERNANCE_PAGE_MAX} 的整数（缺省 ${GOVERNANCE_PAGE_DEFAULT}）`,
          "limit",
        );
      }
    }
    const view = await this.rpc<GovernanceViewResult>("governance.view", params);
    if (
      !view ||
      view.rootGraphId !== params.rootGraphId ||
      view.branchId !== params.branchId
    ) {
      throw new DaemonError("governance.view", {
        code: -32000,
        message: `治理视图域不匹配：请求 ${params.rootGraphId}/${params.branchId}，响应 ${
          view?.rootGraphId ?? "?"
        }/${view?.branchId ?? "?"}`,
        httpStatus: 500,
        data: {
          domainCode: "GOVERNANCE_DOMAIN_MISMATCH",
          expectedRootGraphId: params.rootGraphId,
          expectedBranchId: params.branchId,
        },
      });
    }
    return view;
  }

  governanceControl(params: GovernanceControlParams): Promise<GovernanceControlResult> {
    assertGovernanceMutation("governance.control", params);
    if (
      params.action !== "pause" &&
      params.action !== "resume" &&
      params.action !== "stop" &&
      params.action !== "takeover" &&
      params.action !== "setDeadline"
    ) {
      throw governanceInvalidParams("governance.control", `不支持的控制动作：${String((params as { action?: unknown }).action)}`, "action");
    }
    if (params.action === "setDeadline") {
      if (params.deadlineMs !== null && (!Number.isSafeInteger(params.deadlineMs) || params.deadlineMs <= 0)) {
        throw governanceInvalidParams("governance.control", "setDeadline 的 deadlineMs 必须是正整数毫秒或 null", "deadlineMs");
      }
      if (typeof params.resumeAfterChange !== "boolean") {
        throw governanceInvalidParams("governance.control", "setDeadline 必须提供布尔值 resumeAfterChange", "resumeAfterChange");
      }
    }
    if (!params.reason.trim()) {
      throw governanceInvalidParams("governance.control", "控制动作必须填写原因", "reason");
    }
    return this.rpc<GovernanceControlResult>("governance.control", params);
  }

  governanceReview(params: GovernanceReviewParams): Promise<GovernanceReviewResult> {
    assertGovernanceMutation("governance.review", params);
    assertGovernanceReviewTarget("governance.review", params);
    const decision = params.decision;
    if (decision.kind !== "accept") {
      if (!decision.reason.trim()) {
        throw governanceInvalidParams("governance.review", "退回必须填写原因", "decision.reason");
      }
      if ((decision.kind === "supplement" || decision.kind === "rework") &&
          (!Array.isArray(decision.criterionIds) || decision.criterionIds.length === 0)) {
        throw governanceInvalidParams("governance.review", "退回必须选择至少一条验收标准", "decision.criterionIds");
      }
    }
    return this.rpc<GovernanceReviewResult>("governance.review", params);
  }

  governanceRequest(params: GovernanceRequestParams): Promise<GovernanceRequestResult> {
    assertGovernanceMutation("governance.request", params);
    assertGovernanceRequestInput("governance.request", params.input);
    return this.rpc<GovernanceRequestResult>("governance.request", params);
  }

  governanceResolve(params: GovernanceResolveParams): Promise<GovernanceResolveResult> {
    assertGovernanceMutation("governance.resolve", params);
    const resolution = params.resolution;
    if (!resolution.requestId.trim()) {
      throw governanceInvalidParams("governance.resolve", "requestId 不能为空", "resolution.requestId");
    }
    if (!Number.isInteger(resolution.expectedRequestRevision) || resolution.expectedRequestRevision < 0) {
      throw governanceInvalidParams(
        "governance.resolve",
        "expectedRequestRevision 必须是非负整数",
        "resolution.expectedRequestRevision",
      );
    }
    if (!resolution.digest.trim()) {
      throw governanceInvalidParams("governance.resolve", "必须回传原申请摘要", "resolution.digest");
    }
    if (resolution.outcome !== "approve" && resolution.outcome !== "reject" && resolution.outcome !== "answer") {
      throw governanceInvalidParams("governance.resolve", `不支持的决定：${String(resolution.outcome)}`, "resolution.outcome");
    }
    if (!resolution.reason.trim()) {
      throw governanceInvalidParams("governance.resolve", "决定必须填写原因", "resolution.reason");
    }
    return this.rpc<GovernanceResolveResult>("governance.resolve", params);
  }

  governancePolicy(params: GovernancePolicyParams): Promise<GovernancePolicyResult> {
    assertGovernanceMutation("governance.policy", params);
    if (!Number.isInteger(params.expectedPolicyRevision) || params.expectedPolicyRevision < 0) {
      throw governanceInvalidParams(
        "governance.policy",
        "expectedPolicyRevision 必须是非负整数",
        "expectedPolicyRevision",
      );
    }
    assertGovernancePolicy("governance.policy", params.policy);
    return this.rpc<GovernancePolicyResult>("governance.policy", params);
  }

  governanceAction(params: GovernanceActionParams): Promise<GovernanceActionResult> {
    assertGovernanceDomain("governance.action", params);
    assertGovernanceKey("governance.action", params.idempotencyKey);
    return this.rpc<GovernanceActionResult>("governance.action", params);
  }


  /** W4-1：居中转交引导码换取逻辑（App 也可直接调用导出的同名函数）。 */
  static exchangeBootstrapNonce(baseUrl: string, nonce: string, fetchImpl?: FetchLike): Promise<BootstrapCredentials> {
    return exchangeBootstrapNonce(baseUrl, nonce, fetchImpl);
  }

  /** W4-2：一次 RPC 返回全部节点 SlotMeta；老 Daemon `-32601` 自动回退逐节点 `archive.get_slot`。 */
  getSlotsBatch(graphId: string, branchId?: string, nodeUids?: string[]): Promise<SlotsBatchResult> {
    return loadSlotsBatch((method, params) => this.rpc(method, params), {
      graphId,
      ...(branchId ? { branchId } : {}),
      ...(nodeUids ? { nodeUids } : {}),
    });
  }

  /** W4-3 后端契约（前端薄封装）：清理旧快照与过期 `.trash`。 */
  systemGc(opts: { maxTrashAgeMs?: number; dryRun?: boolean } = {}): Promise<{
    prunedSnapshots: number;
    prunedTrashDirs: number;
    keptSnapshots: number;
  }> {
    return this.rpc("system.gc", opts);
  }

  /** `workspace.create_graph` 可选 `template`，旧调用（无 template）行为完全不变。 */
  createGraph(params: {
    graphId: string;
    name?: string;
    description?: string;
    profileTags?: string[];
    template?: GraphTemplateId;
  }): Promise<{ graphId: string; name: string; profileTags: string[]; version: number }> {
    return this.rpc("workspace.create_graph", params);
  }

  /** 导出工作流包（`portable: true` 自动脱敏本地路径与敏感密钥，并打包关联自定义预制件）。 */
  exportGraph(
    graphId: string,
    opts?: { portable?: boolean; includePrefabs?: boolean; redactSecrets?: boolean },
  ): Promise<PortableWorkflowBundle> {
    return this.rpc<PortableWorkflowBundle>("workspace.export_graph", {
      graphId,
      ...(opts?.portable !== undefined ? { portable: opts.portable } : {}),
      ...(opts?.includePrefabs !== undefined ? { includePrefabs: opts.includePrefabs } : {}),
      ...(opts?.redactSecrets !== undefined ? { redactSecrets: opts.redactSecrets } : {}),
    });
  }

  /** 导入 `.calcite.json` 工作流包（含安全校验与外部挂载授权剥离提示）。 */
  importGraph(params: ImportGraphParams): Promise<ImportGraphResult> {
    return this.rpc<ImportGraphResult>("workspace.import_graph", params);
  }

  // ── Wave 7 · W7-2 / W7-6 Resource Mounter（7 个新 RPC + 媒体票据） ─────

  /** #94 `mounts.list`：主工作区 + 全部外部挂载（绝不返回磁盘明文以外的内容）。 */
  listMounts(): Promise<MountListResult> {
    return this.rpc<MountListResult>("mounts.list", {});
  }

  /** #95 `mounts.add`：新增外部挂载；`path` 是本地绝对路径，由后端做真实存在性校验。 */
  addMount(input: AddMountInput): Promise<MountEntry> {
    return this.rpc<MountEntry>("mounts.add", input);
  }

  /** #96 `mounts.update`：改标签 / 权限 / 过滤规则 / 启停。 */
  updateMount(input: UpdateMountInput): Promise<MountEntry> {
    return this.rpc<MountEntry>("mounts.update", input);
  }

  /** #97 `mounts.remove`：仅移除登记，绝不删除磁盘文件。 */
  removeMount(alias: string): Promise<{ ok: true; alias: string }> {
    return this.rpc("mounts.remove", { alias });
  }

  /** #98 `mounts.tree`：目录懒展开 / 媒体网格共用。 */
  mountTree(params: MountTreeParams): Promise<MountTreeResult> {
    return this.rpc<MountTreeResult>("mounts.tree", params);
  }

  /** #99 `mounts.read_text`：安全读取文本挂载文件（旧 Daemon 返回 METHOD_NOT_FOUND）。 */
  readMountText(params: { alias: string; relativePath: string; maxBytes?: number }): Promise<MountReadTextResult> {
    return this.rpc<MountReadTextResult>("mounts.read_text", params);
  }

  /** #100 `assets.import_local`：本地文件落盘为图附件或生成 mount:// 引用。 */
  importLocalAsset(input: ImportLocalAssetInput): Promise<MediaAttachment> {
    return this.rpc<MediaAttachment>("assets.import_local", input);
  }

  /**
   * `POST /api/media/ticket`：签发 5 分钟本机只读媒体 ticket。
   * `<img src>` / `<video src>` 无法带 Authorization Header，只能走 `?ticket=`。
   */
  async issueMediaTicket(): Promise<MediaTicket> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/media/ticket`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.token}` },
    });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (res.status === 401) {
      throw new DaemonError(
        "media.ticket",
        {
          code: -32001,
          message: "媒体票据鉴权失败（HTTP 401）：Daemon 可能已重启，请更新 Token 后重连",
          httpStatus: 401,
          data: { domainCode: "UNAUTHORIZED" },
        },
        401,
      );
    }
    if (!res.ok || !isRecord(body) || typeof body.ticket !== "string") {
      throw new DaemonError(
        "media.ticket",
        { code: -32000, message: `获取媒体票据失败（HTTP ${res.status}）`, httpStatus: res.status },
        res.status,
      );
    }
    const expiresAt = typeof body.expiresAt === "number" ? body.expiresAt : Date.now() + 5 * 60 * 1000;
    return { ticket: body.ticket, expiresAt };
  }

  /** POST /sse-ticket 换短期 ticket；后端契约是 { kind: "run"|"graph", id }。 */
  async sseTicket(kind: "run" | "graph", id: string): Promise<string> {
    const res = await this.fetchImpl(`${this.baseUrl}/sse-ticket`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.token}` },
      body: JSON.stringify({ kind, id }),
    });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    // Daemon 重启后 Token 失效：401 必须让上层立刻停止重试并提示更新 Token。
    if (res.status === 401) {
      throw new DaemonError(
        "sse.ticket",
        {
          code: -32001,
          message: "SSE ticket 鉴权失败（HTTP 401）：Daemon 可能已重启，请更新 Token 后重连",
          httpStatus: 401,
          data: { domainCode: "UNAUTHORIZED" },
        },
        401,
      );
    }
    if (!res.ok || !isRecord(body) || typeof body.ticket !== "string") {
      throw new DaemonError(
        "sse.ticket",
        { code: -32000, message: `获取 SSE ticket 失败（HTTP ${res.status}）`, httpStatus: res.status },
        res.status,
      );
    }
    return body.ticket;
  }

  subscribeRun(runId: string, onEvent: (event: TransportEvent) => void, opts: SubscribeOptions = {}): RunSubscription {
    return subscribeSseStream(this.streamCtx(), "run", runId, onEvent, opts);
  }

  /** graph 级控制通道：graph_version_bumped / staleness_updated / blackboard_updated / branch_switched。 */
  subscribeGraph(graphId: string, onEvent: (event: TransportEvent) => void, opts: SubscribeOptions = {}): RunSubscription {
    return subscribeSseStream(this.streamCtx(), "graph", graphId, onEvent, opts);
  }


  private streamCtx(): DaemonStreamContext {
    const self = this;
    return {
      baseUrl: this.baseUrl,
      get token() {
        return self.token;
      },
      fetchImpl: this.fetchImpl,
      eventSourceFactory: this.eventSourceFactory,
      backoffMs: this.backoffMs,
      restarts: this.restarts,
      sseTicket: (kind, id) => this.sseTicket(kind, id),
    };
  }

  subscribeAssistant(
    threadId: string,
    onEvent: (event: AssistantStreamEvent) => void,
    opts: SubscribeAssistantOptions = {},
  ): RunSubscription {
    return subscribeAssistantStream(this.streamCtx(), threadId, onEvent, opts);
  }

  subscribeTerminal(
    sessionId: string,
    onEvent: (event: TerminalStreamEvent) => void,
    opts: SubscribeAssistantOptions = {},
  ): RunSubscription {
    return subscribeTerminalStream(this.streamCtx(), sessionId, onEvent, opts);
  }
}
