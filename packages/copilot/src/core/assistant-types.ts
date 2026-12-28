/**
 * @calcite/copilot/core —— 助手核心公共类型与端口契约。
 *
 * 从 assistant-service.ts 拆分而来（U06 · AG-06）。
 * 保留 F-01 AssistantAvailabilityPort 与 G22 AssistantModelCallBudget 完整结构。
 */
import type { Governance as G } from "@calcite/contract";
import type { AssistantGovernanceClaim, AssistantGovernanceHost } from "../governance-tools.ts";
import type { AssistantInspectPorts } from "../tools.ts";
import type { CopilotThinkingLevel, SessionRunner } from "../service.ts";

export interface AssistantContextRef {
  nodeUid?: string;
  runId?: string;
  error?: string;
}

export interface AssistantAttachmentRef {
  uri: string;
  mimeType?: string;
  name?: string;
}

/** Route B Stage 1：IDE 活动编辑器上下文（仅下沉至 <turn_context> 信封，绝不污染静态 systemPrompt）。 */
export interface IdeEditorDiagnostic {
  message: string;
  severity?: string;
  line?: number;
}

export interface IdeEditorContext {
  filePath?: string;
  languageId?: string;
  selectionText?: string;
  startLine?: number;
  endLine?: number;
  diagnostics?: IdeEditorDiagnostic[];
}

export interface AssistantSendOptions {
  contextRefs?: AssistantContextRef[];
  modelOverride?: string | { provider?: string; model?: string };
  thinkingLevel?: CopilotThinkingLevel;
  toolGroupMode?: import("../tools.ts").AssistantToolGroupMode;
  permissionTier?: import("../tools.ts").AssistantPermissionTier;
  attachments?: AssistantAttachmentRef[];
  selectionBundle?: import("@calcite/contract").SelectionBundle;
  ideEditorContext?: IdeEditorContext;
  branchId?: string;
  governance?: string;
  governanceTurn?: AssistantGovernanceTurn;
  governanceTools?: "auto" | "none";
  directWrites?: "allow" | "deny";
  governanceTimeoutMs?: number;
  onGovernanceTimeout?: () => void;
  onEvent?: (ev: AssistantStreamEvent) => void;
}

export interface AssistantStreamEvent {
  type:
    | "assistant_turn_start"
    | "assistant_secrets_captured"
    | "assistant_text_delta"
    | "assistant_thinking_delta"
    | "assistant_tool_start"
    | "assistant_tool_end"
    | "assistant_clarification"
    | "assistant_proposal_ready"
    | "assistant_turn_done"
    | "assistant_turn_error";
  threadId: string;
  turnId: string;
  [key: string]: unknown;
}

export interface AssistantServiceOptions {
  workspaceDir: string;
  store: import("@calcite/graph").GraphPackageStore;
  prefabs: import("@calcite/prefab").PrefabRegistry;
  /** 会话工厂（测试可注入假 runner）。 */
  sessionRunner?: SessionRunner;
  runner?: SessionRunner;
  inspect?: AssistantInspectPorts;
  /** 可选助手内置全局密钥库（缺省复用 inspect.secretVault）。 */
  secretVault?: import("../vault/index.ts").AssistantSecretVaultStore;
  /** 可选助手内置全局记忆库（缺省复用 inspect.assistantMemory）。 */
  assistantMemory?: import("../vault/index.ts").AssistantMemoryStore;
  /** SSE 发布出口。 */
  publish?: (threadId: string, ev: AssistantStreamEvent) => void;
  now?: () => number;
  maxRounds?: number;
  modelOverride?: { provider?: string; model?: string };
  /** AI-3：助手默认推理深度（可被线程或单轮 opts.thinkingLevel 覆盖）。 */
  thinkingLevel?: CopilotThinkingLevel;
  /** AI-3：触发滚动摘要压缩的历史消息条数阈值（默认 20 条 = 10 轮）。 */
  maxRecentHistoryMessages?: number;
  /** AI-3：滚动摘要后保留的最近完整消息条数（默认 12 条 = 6 轮）。 */
  keepRecentHistoryMessages?: number;
  /** Wave B (AI-1)：渐进式工具分组模式（默认 "progressive" 精简核心 + activate_tool_group；可显式设 "full"）。 */
  toolGroupMode?: import("../tools.ts").AssistantToolGroupMode;
  /** G22：工作区模型调用账本（开单前的有界会话额度也记在这里）。 */
  modelCalls?: AssistantModelCallBudget;
  /** G22：每个助手线程在开单前可用的有界模型额度（微美元）。 */
  sessionAllowanceMicros?: number;
  /** G22：会话额度的模型费率（美元/百万 tokens）；缺省按 0 计但仍受输出硬上限约束。 */
  modelRates?: { input: number; output: number };
  /** G22：会话额度计算使用的输出硬上限，默认 4096。 */
  maxOutputTokens?: number;
  /** 治理宿主工厂：线程首次参与治理时按 graph/branch 建立绑定。 */
  governance?: AssistantGovernanceConfig;
  /** F-01：可选注入共享供应商可用性与配额熔断端口（结构化类型，零新增跨包依赖）。 */
  availability?: AssistantAvailabilityPort;
  /** F-01：把当前助手模型覆盖解析为配额上下文（含 providerId/modelId/accountId/credentialFingerprint）。 */
  resolveQuotaContext?: (
    override?: { provider?: string; model?: string },
  ) => { providerId?: string; modelId?: string; accountId?: string; credentialFingerprint?: string } | undefined;
}

/** F-01：助手会话需要的模型可用性与共享配额熔断端口。 */
export interface AssistantAvailabilityPort {
  checkQuotaGate(ctx: {
    providerId: string;
    modelId?: string;
    accountId?: string;
    credentialFingerprint?: string;
  }):
    | { allowed: true }
    | {
        allowed: false;
        state: {
          scopeId: string;
          providerId: string;
          resetAtMs?: number;
          sanitizedReason: string;
          unit?: string;
          source?: string;
        };
        probeNeeded?: boolean;
      };
  acquireRecoveryProbe(scopeId: string): boolean;
  releaseRecoveryProbe?(scopeId: string): void;
  observeError(
    ctx: {
      providerId: string;
      modelId?: string;
      accountId?: string;
      credentialFingerprint?: string;
    },
    rawErr: unknown,
  ): {
    category: "shared_quota_exhausted" | "transient_rate_limit" | "auth_invalid" | "unknown";
    sharedQuotaScopeId?: string;
    resetAtMs?: number;
    sanitizedReason: string;
  };
  recordSuccess(ctx: {
    providerId: string;
    modelId?: string;
    accountId?: string;
    credentialFingerprint?: string;
  }): void;
}

/** 助手会话需要的模型调用预算端口（daemon 的 ModelCallLedger 结构化实现它）。 */
export interface AssistantModelCallBudget {
  reserve(input: {
    callId: string;
    accountId: string;
    kind: "assistant-preissue";
    governanceAvailableMicros: number;
    inputTokens: number;
    maxOutputTokens: number;
    rates: { input: number; output: number };
    now?: number;
  }): { ok: true; micros: number } | { ok: false; reason: string };
  settle(callId: string, actualMicros: number, usage?: AssistantTurnUsage): unknown;
  markUnknown(callId: string, reason: string): unknown;
  release(callId: string, reason: string): unknown;
  transferSession(entryId: string, from: string, to: string, micros: number, now?: number): boolean;
}

/** 治理绑定配置。host 必须把 threadId 与 domain 一起固化，禁止模型自报身份。 */
export interface AssistantGovernanceConfig {
  host(input: { threadId: string; domain: G.Domain }): AssistantGovernanceHost | Promise<AssistantGovernanceHost>;
  /** 单次唤醒最多推进的治理回合数（默认 6，上限 16）。 */
  maxTurnsPerWake?: number;
  /** 用户对话结束后是否自动延后到空闲推进治理（默认 true）。 */
  autoSchedule?: boolean;
  /** 用户对话结束/线程空闲时通知宿主 wake(domain)，确保停泊中的根任务同一 tick 可重新领取。 */
  onThreadIdle?: (input: { threadId: string; domain: G.Domain }) => void;
  /** 单个治理回合的模型超时（默认 45s，必须小于调度租约 60s）。 */
  turnTimeoutMs?: number;
  /** 每个会话线程允许通过 governance_start 开出的根任务上限（默认 8，上限 64）。 */
  maxRootsPerThread?: number;
}

/** 治理回合句柄：由 host 领取，身份、租约与动作编号已绑定。 */
export interface AssistantGovernanceTurn {
  claim: AssistantGovernanceClaim;
}

export interface AssistantGovernanceStatus {
  bound: boolean;
  running: boolean;
  lastError?: string;
}

/** 助手回合的模型用量（来自 provider usage 事件；未上报时整轮缺省）。 */
export interface AssistantTurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  estimatedUsd: number;
  model?: string;
}

export interface GovernanceBinding {
  host: AssistantGovernanceHost;
  domain: G.Domain;
  generation: number;
  running: boolean;
  rerun: boolean;
  requested: boolean;
  current?: Promise<void>;
  lastError?: string;
  maxTurns: number;
}

export interface AppliedOutcome {
  version: number;
  /** true = 小变化（未生成新版本）。 */
  minor: boolean;
  /** 本次 apply_proposal 应用的提案 ID（若有）。 */
  proposalId?: string;
}
