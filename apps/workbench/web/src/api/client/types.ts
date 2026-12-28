/**
 * DaemonClient shared types, errors, and option interfaces.
 */
import type { Governance } from "@calcite/contract";
import type {
  Layout,
  MediaAttachment,
  MountAccess,
  MountKind,
  Prefab,
  SlotMeta,
  Topology,
} from "../../types.ts";

type ContractGovernanceStartParams = Parameters<Governance.GovernanceRpc["governance.start"]>[0];
/** 新协议允许完全不带 limits；旧 Daemon 仍可通过同一入口接收兼容载荷。 */
export type GovernanceStartParams = Omit<ContractGovernanceStartParams, "limits"> & {
  limits?: Governance.Limits;
};
export type GovernanceViewParams = Parameters<Governance.GovernanceRpc["governance.view"]>[0];
export type GovernanceControlParams = Parameters<Governance.GovernanceRpc["governance.control"]>[0];
export type GovernanceReviewParams = Parameters<Governance.GovernanceRpc["governance.review"]>[0];
export type GovernanceRequestParams = Parameters<Governance.GovernanceRpc["governance.request"]>[0];
export type GovernanceResolveParams = Parameters<Governance.GovernanceRpc["governance.resolve"]>[0];
export type GovernancePolicyParams = Parameters<Governance.GovernanceRpc["governance.policy"]>[0];
export type GovernanceActionParams = Parameters<Governance.GovernanceRpc["governance.action"]>[0];

export type GovernanceStartResult = Awaited<ReturnType<Governance.GovernanceRpc["governance.start"]>>;
export type GovernanceViewResult = Awaited<ReturnType<Governance.GovernanceRpc["governance.view"]>>;
export type GovernanceControlResult = Awaited<ReturnType<Governance.GovernanceRpc["governance.control"]>>;
export type GovernanceReviewResult = Awaited<ReturnType<Governance.GovernanceRpc["governance.review"]>>;
export type GovernanceRequestResult = Awaited<ReturnType<Governance.GovernanceRpc["governance.request"]>>;
export type GovernanceResolveResult = Awaited<ReturnType<Governance.GovernanceRpc["governance.resolve"]>>;
export type GovernancePolicyResult = Awaited<ReturnType<Governance.GovernanceRpc["governance.policy"]>>;
export type GovernanceActionResult = Awaited<ReturnType<Governance.GovernanceRpc["governance.action"]>>;

/** 面板只依赖这 8 个入口；DaemonClient / DemoDaemon / 适配器都可提供。 */
export interface GovernanceApi {
  start(params: GovernanceStartParams): Promise<GovernanceStartResult>;
  view(params: GovernanceViewParams): Promise<GovernanceViewResult>;
  control(params: GovernanceControlParams): Promise<GovernanceControlResult>;
  review(params: GovernanceReviewParams): Promise<GovernanceReviewResult>;
  request(params: GovernanceRequestParams): Promise<GovernanceRequestResult>;
  resolve(params: GovernanceResolveParams): Promise<GovernanceResolveResult>;
  policy(params: GovernancePolicyParams): Promise<GovernancePolicyResult>;
  action(params: GovernanceActionParams): Promise<GovernanceActionResult>;
}


export interface RpcErrorPayload {
  code: number;
  message: string;
  httpStatus?: number;
  data?: Record<string, unknown>;
}

export class DaemonError extends Error {
  readonly code: number;
  readonly httpStatus: number;
  readonly domainCode?: string;
  readonly data?: Record<string, unknown>;
  readonly method: string;

  constructor(method: string, payload: RpcErrorPayload, fallbackStatus = 500) {
    super(payload.message);
    this.name = "DaemonError";
    this.method = method;
    this.code = payload.code;
    this.httpStatus = payload.httpStatus ?? fallbackStatus;
    const domain = payload.data?.domainCode;
    this.domainCode = typeof domain === "string" ? domain : undefined;
    this.data = payload.data;
  }

  get isConflict(): boolean {
    return this.httpStatus === 409 || this.code === -32009 || this.domainCode === "GRAPH_VERSION_CONFLICT";
  }
  get isValidation(): boolean {
    return this.httpStatus === 422 || this.code === -32022;
  }
  get isBudget(): boolean {
    return this.httpStatus === 402 || this.domainCode === "BUDGET_EXCEEDED";
  }
  get isNotFound(): boolean {
    return this.httpStatus === 404 || this.code === -32601;
  }
  get isAuthFailure(): boolean {
    return this.httpStatus === 401 || this.domainCode === "UNAUTHORIZED" || this.domainCode === "AUTH_FAILED";
  }
}

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<FetchResponseLike>;

export interface MessageEventLike {
  data: string;
}
export interface EventSourceLike {
  onopen?: (() => void) | null;
  onmessage: ((event: MessageEventLike) => void) | null;
  onerror: (() => void) | null;
  close(): void;
}
export type EventSourceFactory = (url: string) => EventSourceLike;

export interface DaemonClientOptions {
  baseUrl: string;
  token: string;
  fetchImpl?: FetchLike;
  eventSourceFactory?: EventSourceFactory;
  /** 测试用退避基数；缺省使用 1s → 2s → 4s → 8s → 15s。 */
  reconnectDelayMs?: number;
}

/** W3-8 默认指数退避阶梯（毫秒）。 */
export const DEFAULT_RECONNECT_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000] as const;

let rpcSeq = 0;


export interface MediaTicket {
  ticket: string;
  expiresAt: number;
}

export interface AddMountInput {
  alias: string;
  label?: string;
  path: string;
  kind: MountKind;
  access?: MountAccess;
  include?: string[];
  exclude?: string[];
  vcsStrategy?: "worktree" | "copy-fallback" | "direct";
}

export interface UpdateMountInput {
  alias: string;
  label?: string;
  kind?: MountKind;
  access?: MountAccess;
  include?: string[];
  exclude?: string[];
  enabled?: boolean;
  vcsStrategy?: "worktree" | "copy-fallback" | "direct";
}

export interface MountTreeParams {
  alias: string;
  subPath?: string;
  depth?: number;
  mediaOnly?: boolean;
}

export interface MountReadTextResult {
  uri: string;
  content: string;
  truncated: boolean;
  sizeBytes: number;
}

export interface PortableWorkflowBundle {
  schemaVersion?: number;
  bundleFormat?: string;
  format?: string;
  exportedAt?: number | string;
  portable?: boolean;
  graph: Topology;
  layout?: Layout | null;
  customPrefabs?: Prefab[];
  prefabs?: Prefab[];
  sanitized?: {
    strippedMountGrants?: number;
    strippedPaths?: number;
    redactedSecrets?: number;
  };
  warnings?: string[];
  [key: string]: unknown;
}

export interface ImportGraphParams {
  bundle: unknown;
  graphId?: string;
  name?: string;
}

export interface ImportGraphResult {
  graphId: string;
  name: string;
  version: number;
  importedPrefabsCount?: number;
  importedPrefabs?: number;
  importedCustomPrefabs?: number;
  importedPrefabIds?: string[];
  strippedMountGrants?: number;
  warnings?: string[];
  [key: string]: unknown;
}

export interface ImportLocalAssetInput {
  graphId: string;
  sourcePath: string;
  mountAlias?: string;
}

// ═══════════════════════════════════════════════════════════════════════
// Wave 4 · W4-1 引导码换 Token（POST /auth/bootstrap，一次性 60s）
// ═══════════════════════════════════════════════════════════════════════

export interface BootstrapCredentials {
  token: string;
  baseUrl: string;
}

/**
 * `?bootstrap=<nonce>` → 同源 `POST /auth/bootstrap` 换真实 Token。
 * 只消费内存中的一次性 nonce；401 表示无效/已消费/过期，绝不重试。
 */

export interface SlotsBatchParams {
  graphId: string;
  branchId?: string;
  nodeUids?: string[];
}

export interface SlotsBatchResult {
  graphId: string;
  branchId?: string;
  slots: Record<string, SlotMeta>;
  /** 老 Daemon 缺 `archive.get_slots_batch` 时走并发 `archive.get_slot` 回退。 */
  fallbackUsed?: boolean;
}

export type SlotsRpcCaller = <T = unknown>(method: string, params?: unknown) => Promise<T>;

/** 跨 DaemonError / DemoRpcError 结构判定 METHOD_NOT_FOUND。 */
export function isMethodNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; domainCode?: unknown };
  return e.code === -32601 || e.domainCode === "METHOD_NOT_FOUND";
}

/**
 * 单次 `archive.get_slots_batch`；老 Daemon 返回 `-32601 METHOD_NOT_FOUND` 时
 * 并发回退逐节点 `archive.get_slot`，保持 N-1 完全兼容。
 */

/** Daemon 重启换 Token 后 HTTP 401；也兼容网关返回的非 JSON 401 文本。 */
export function isAuthFailure(err: unknown): boolean {
  if (err instanceof DaemonError) return err.isAuthFailure;
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return /\b401\b|unauthori[sz]ed/i.test(message);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

