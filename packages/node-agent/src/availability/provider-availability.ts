/**
 * U07 · F-01 模型服务可用性与共享额度熔断核心服务（ProviderAvailabilityService）。
 *
 * 核心不变量：
 * 1. 核心层零厂商硬编码，全部厂商规则经 `ProviderQuotaAdapter` 插件执行；
 * 2. 确认的 `shared_quota_exhausted` 范围原子持久化（0600）至 `<agentDir>/provider-availability.json`，
 *    确保切线程、换同额度模型、重启 Daemon、收到进度事件均不可绕过等待；
 * 3. 不同 `accountId` / `credentialFingerprint` 拥有独立 `scopeId`，绝不连带冻结无关账号；
 * 4. 已知 `resetAtMs` 到点时同一调度域内仅允许一个调用方通过 `acquireRecoveryProbe` 获取探针租约（合并恢复）；
 * 5. `resetAtMs` 未知时保持暂停，直至显式 `manualRecheck(scopeId)` 或 `clearOnConfigChange(providerId, accountId?)`；
 * 6. 对外快照与错误信息全程脱敏，绝不写入或回传任何明文 API Key / Token。
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createOpenCodeGoQuotaAdapter } from "./adapters/opencode-go.adapter.ts";
import {
  classifyGenericQuotaError,
  defaultQuotaScopeId,
  sanitizeQuotaText,
  type ProviderQuotaAdapter,
  type QuotaContext,
  type QuotaObservation,
} from "./quota-adapter.ts";

export const PROVIDER_AVAILABILITY_FILE = "provider-availability.json";
const DEFAULT_PROBE_LEASE_TTL_MS = 30_000;

export interface SharedQuotaWaitState {
  scopeId: string;
  providerId: string;
  accountId?: string;
  credentialFingerprint?: string;
  modelId?: string;
  category: "shared_quota_exhausted";
  sanitizedReason: string;
  source?: string;
  unit?: string;
  used?: number;
  limit?: number;
  observedAtMs: number;
  resetAtMs?: number;
  probeInFlight?: boolean;
  probeStartedAtMs?: number;
}

export type QuotaGateResult =
  | { allowed: true }
  | {
      allowed: false;
      state: SharedQuotaWaitState;
      probeNeeded?: boolean;
    };

export interface ProviderAvailabilityServiceOptions {
  /** 提供时原子持久化（0600）至 `<agentDir>/provider-availability.json`；缺省仅内存态。 */
  agentDir?: string;
  /** 可选自定义适配器列表；默认注册内置 `OpenCodeGoQuotaAdapter`。 */
  adapters?: ProviderQuotaAdapter[];
  now?: () => number;
  /** 单次恢复探针租约时长（防止探针调用方崩溃导致永久锁死）。默认 30s。 */
  probeLeaseTtlMs?: number;
}

interface AvailabilityFileShape {
  schemaVersion: 1;
  waits: Record<string, SharedQuotaWaitState>;
}

/** 构造凭据的非可逆短哈希指纹（用于区分同供应商下的独立账号/密钥）。 */
export function fingerprintCredential(secret: string): string {
  return createHash("sha256").update(secret).digest("hex").slice(0, 12);
}

/** 原子 0600 写文件（含 Windows EPERM/EBUSY 退避重试）。 */
function atomicWriteSecureFile(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now().toString(36)}.tmp`;
  writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      renameSync(tmp, filePath);
      if (process.platform !== "win32") {
        try { chmodSync(filePath, 0o600); } catch { /* 部分文件系统不支持 chmod */ }
      }
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES") {
        try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
        throw err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
    }
  }
  try { rmSync(filePath, { force: true }); } catch { /* ignore */ }
  renameSync(tmp, filePath);
  if (process.platform !== "win32") {
    try { chmodSync(filePath, 0o600); } catch { /* ignore */ }
  }
}

export class QuotaExhaustedError extends Error {
  readonly code = "SHARED_QUOTA_EXHAUSTED" as const;
  readonly state: SharedQuotaWaitState;

  constructor(state: SharedQuotaWaitState) {
    super(formatQuotaWaitMessage(state));
    this.name = "QuotaExhaustedError";
    this.state = cloneState(state);
  }
}

export function isQuotaExhaustedError(err: unknown): err is QuotaExhaustedError {
  if (err instanceof QuotaExhaustedError) return true;
  if (err && typeof err === "object") {
    const rec = err as { code?: unknown; name?: unknown; state?: unknown };
    if (rec.code === "SHARED_QUOTA_EXHAUSTED" && rec.state && typeof rec.state === "object") {
      return true;
    }
  }
  return false;
}

export function formatQuotaWaitMessage(state: SharedQuotaWaitState): string {
  const resetInfo = state.resetAtMs !== undefined
    ? `，预计恢复时间 ${new Date(state.resetAtMs).toISOString()}`
    : "，恢复时间未知（需手动复查或更换配置）";
  const reason = sanitizeQuotaText(state.sanitizedReason);
  return `共享额度已用尽（${state.scopeId}）${resetInfo}${reason ? `：${reason}` : ""}`;
}

function cloneState(state: SharedQuotaWaitState): SharedQuotaWaitState {
  return { ...state };
}

export class ProviderAvailabilityService {
  private readonly filePath?: string;
  private readonly adapters: ProviderQuotaAdapter[];
  private readonly now: () => number;
  private readonly probeLeaseTtlMs: number;
  private readonly waits = new Map<string, SharedQuotaWaitState>();

  constructor(opts: ProviderAvailabilityServiceOptions = {}) {
    this.filePath = opts.agentDir ? join(resolve(opts.agentDir), PROVIDER_AVAILABILITY_FILE) : undefined;
    this.adapters = [...(opts.adapters ?? [createOpenCodeGoQuotaAdapter()])];
    this.now = opts.now ?? (() => Date.now());
    this.probeLeaseTtlMs = Math.max(1_000, opts.probeLeaseTtlMs ?? DEFAULT_PROBE_LEASE_TTL_MS);
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<AvailabilityFileShape>;
      if (!parsed || typeof parsed !== "object" || !parsed.waits || typeof parsed.waits !== "object") {
        return;
      }
      for (const [scopeId, entry] of Object.entries(parsed.waits)) {
        if (!entry || typeof entry !== "object") continue;
        if (entry.category !== "shared_quota_exhausted" || typeof entry.providerId !== "string") continue;
        this.waits.set(scopeId, {
          scopeId: typeof entry.scopeId === "string" && entry.scopeId.trim() ? entry.scopeId : scopeId,
          providerId: entry.providerId,
          ...(typeof entry.accountId === "string" ? { accountId: entry.accountId } : {}),
          ...(typeof entry.credentialFingerprint === "string" ? { credentialFingerprint: entry.credentialFingerprint } : {}),
          ...(typeof entry.modelId === "string" ? { modelId: entry.modelId } : {}),
          category: "shared_quota_exhausted",
          sanitizedReason: sanitizeQuotaText(typeof entry.sanitizedReason === "string" ? entry.sanitizedReason : ""),
          ...(typeof entry.source === "string" ? { source: entry.source } : {}),
          ...(typeof entry.unit === "string" ? { unit: entry.unit } : {}),
          ...(typeof entry.used === "number" && Number.isFinite(entry.used) ? { used: entry.used } : {}),
          ...(typeof entry.limit === "number" && Number.isFinite(entry.limit) ? { limit: entry.limit } : {}),
          observedAtMs: typeof entry.observedAtMs === "number" && Number.isFinite(entry.observedAtMs)
            ? entry.observedAtMs
            : this.now(),
          ...(typeof entry.resetAtMs === "number" && Number.isFinite(entry.resetAtMs) ? { resetAtMs: entry.resetAtMs } : {}),
          // 重启后旧进程的探针租约已失效，不阻塞新的单一恢复探针。
          probeInFlight: false,
        });
      }
    } catch {
      /* 损坏的状态文件不阻断 Daemon 启动；后续新观测会原子覆盖修复。 */
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    const waitsObj: Record<string, SharedQuotaWaitState> = {};
    for (const [scopeId, state] of this.waits.entries()) {
      waitsObj[scopeId] = {
        scopeId: state.scopeId,
        providerId: state.providerId,
        ...(state.accountId !== undefined ? { accountId: state.accountId } : {}),
        ...(state.credentialFingerprint !== undefined ? { credentialFingerprint: state.credentialFingerprint } : {}),
        ...(state.modelId !== undefined ? { modelId: state.modelId } : {}),
        category: "shared_quota_exhausted",
        sanitizedReason: sanitizeQuotaText(state.sanitizedReason),
        ...(state.source !== undefined ? { source: state.source } : {}),
        ...(state.unit !== undefined ? { unit: state.unit } : {}),
        ...(state.used !== undefined ? { used: state.used } : {}),
        ...(state.limit !== undefined ? { limit: state.limit } : {}),
        observedAtMs: state.observedAtMs,
        ...(state.resetAtMs !== undefined ? { resetAtMs: state.resetAtMs } : {}),
      };
    }
    const payload: AvailabilityFileShape = {
      schemaVersion: 1,
      waits: waitsObj,
    };
    atomicWriteSecureFile(this.filePath, JSON.stringify(payload, null, 2));
  }

  /** 按上下文计算唯一配额域 ID（确保不同账号/凭据指纹绝不共享）。 */
  private scopeForContext(ctx: QuotaContext): string {
    return defaultQuotaScopeId(ctx);
  }

  /** 上报一次推理/连接错误：匹配已注册适配器，确认共享额度耗尽时持久化等待态。 */
  observeError(ctx: QuotaContext, rawErr: unknown): QuotaObservation {
    const observedAtMs = ctx.nowMs ?? this.now();
    const enrichedCtx: QuotaContext = { ...ctx, nowMs: observedAtMs };

    // 防自环覆写：本地门控拒绝文案（"共享额度已用尽（...）"）或 QuotaExhaustedError 不是新的上游响应，
    // 绝不可重新喂给适配器，否则会擦除并发恢复探针的 probeInFlight 与 resetAtMs！
    const localMsg =
      typeof rawErr === "string"
        ? rawErr
        : rawErr instanceof Error
          ? rawErr.message
          : rawErr && typeof rawErr === "object" && typeof (rawErr as { message?: unknown }).message === "string"
            ? (rawErr as { message: string }).message
            : "";
    if (isQuotaExhaustedError(rawErr) || localMsg.trimStart().startsWith("共享额度已用尽")) {
      const scopeId = isQuotaExhaustedError(rawErr) ? rawErr.state.scopeId : this.scopeForContext(enrichedCtx);
      const existing = this.waits.get(scopeId);
      if (existing) {
        return {
          category: "shared_quota_exhausted",
          providerId: existing.providerId,
          sharedQuotaScopeId: existing.scopeId,
          sanitizedReason: existing.sanitizedReason,
          ...(existing.source !== undefined ? { source: existing.source } : {}),
          ...(existing.unit !== undefined ? { unit: existing.unit } : {}),
          ...(existing.used !== undefined ? { used: existing.used } : {}),
          ...(existing.limit !== undefined ? { limit: existing.limit } : {}),
          observedAtMs: existing.observedAtMs,
          ...(existing.resetAtMs !== undefined ? { resetAtMs: existing.resetAtMs } : {}),
        };
      }
      return {
        category: "shared_quota_exhausted",
        providerId: isQuotaExhaustedError(rawErr) ? rawErr.state.providerId : enrichedCtx.providerId,
        sharedQuotaScopeId: scopeId,
        sanitizedReason: sanitizeQuotaText(localMsg),
        observedAtMs,
        ...(isQuotaExhaustedError(rawErr) && rawErr.state.resetAtMs !== undefined
          ? { resetAtMs: rawErr.state.resetAtMs }
          : {}),
      };
    }

    let observation: QuotaObservation | null = null;
    for (const adapter of this.adapters) {
      if (adapter.matches(enrichedCtx)) {
        observation = adapter.classifyError(enrichedCtx, rawErr);
        if (observation) break;
      }
    }
    if (!observation) {
      observation = classifyGenericQuotaError(enrichedCtx, rawErr);
    }

    const sanitized: QuotaObservation = {
      ...observation,
      sanitizedReason: sanitizeQuotaText(observation.sanitizedReason),
      observedAtMs,
    };

    if (sanitized.category === "shared_quota_exhausted") {
      const scopeId = sanitized.sharedQuotaScopeId ?? this.scopeForContext(enrichedCtx);
      const next: SharedQuotaWaitState = {
        scopeId,
        providerId: enrichedCtx.providerId,
        ...(enrichedCtx.accountId !== undefined ? { accountId: enrichedCtx.accountId } : {}),
        ...(enrichedCtx.credentialFingerprint !== undefined
          ? { credentialFingerprint: enrichedCtx.credentialFingerprint }
          : {}),
        ...(enrichedCtx.modelId !== undefined ? { modelId: enrichedCtx.modelId } : {}),
        category: "shared_quota_exhausted",
        sanitizedReason: sanitized.sanitizedReason,
        ...(sanitized.source !== undefined ? { source: sanitized.source } : {}),
        ...(sanitized.unit !== undefined ? { unit: sanitized.unit } : {}),
        ...(sanitized.used !== undefined ? { used: sanitized.used } : {}),
        ...(sanitized.limit !== undefined ? { limit: sanitized.limit } : {}),
        observedAtMs,
        ...(sanitized.resetAtMs !== undefined ? { resetAtMs: sanitized.resetAtMs } : {}),
        probeInFlight: false,
      };
      this.waits.set(scopeId, next);
      this.persist();
      return { ...sanitized, sharedQuotaScopeId: scopeId };
    }

    return sanitized;
  }

  /**
   * 推理前门控检查：
   * - 未被冻结 → `{ allowed: true }`
   * - 已过 `resetAtMs` 且无活跃探针 → `{ allowed: false, state, probeNeeded: true }`
   * - 其余（未到点 / 无恢复时刻 / 已有其他调用方在探针中）→ `{ allowed: false, state, probeNeeded: false }`
   */
  checkQuotaGate(ctx: QuotaContext): QuotaGateResult {
    const scopeId = this.scopeForContext(ctx);
    const state = this.waits.get(scopeId);
    if (!state) return { allowed: true };

    const now = ctx.nowMs ?? this.now();
    if (state.resetAtMs !== undefined && now >= state.resetAtMs) {
      const probeActive =
        state.probeInFlight === true &&
        state.probeStartedAtMs !== undefined &&
        now - state.probeStartedAtMs < this.probeLeaseTtlMs;
      return {
        allowed: false,
        state: cloneState(state),
        probeNeeded: !probeActive,
      };
    }

    return {
      allowed: false,
      state: cloneState(state),
      probeNeeded: false,
    };
  }

  /**
   * 单一调用方合并恢复探针租约：
   * 同一调度域内到 `resetAtMs` 时，仅首个调用方返回 `true`，其余并发调用方返回 `false`。
   */
  acquireRecoveryProbe(scopeId: string): boolean {
    const state = this.waits.get(scopeId);
    if (!state) return false;
    if (state.resetAtMs === undefined) return false;

    const now = this.now();
    if (now < state.resetAtMs) return false;

    const probeActive =
      state.probeInFlight === true &&
      state.probeStartedAtMs !== undefined &&
      now - state.probeStartedAtMs < this.probeLeaseTtlMs;
    if (probeActive) return false;

    state.probeInFlight = true;
    state.probeStartedAtMs = now;
    return true;
  }

  /** 探针调用方在未获得明确结果（例如被取消）时释放探针租约。 */
  releaseRecoveryProbe(scopeId: string): void {
    const state = this.waits.get(scopeId);
    if (!state) return;
    if (state.probeInFlight) {
      state.probeInFlight = false;
      state.probeStartedAtMs = undefined;
    }
  }

  /** 探针或正常调用成功后解除该配额域的等待态。 */
  recordSuccess(ctx: QuotaContext): void {
    const scopeId = this.scopeForContext(ctx);
    if (this.waits.delete(scopeId)) {
      this.persist();
    }
  }

  /** 手动复查：解除指定 scope 的暂停态，允许下一次请求实际探测服务端。 */
  manualRecheck(scopeId: string): boolean {
    if (!this.waits.delete(scopeId)) return false;
    this.persist();
    return true;
  }

  /** 配置或凭据变更后清除对应供应商（或指定账号）的等待态。 */
  clearOnConfigChange(providerId: string, accountId?: string): number {
    const targetProvider = providerId.trim().toLowerCase();
    let cleared = 0;
    for (const [scopeId, state] of [...this.waits.entries()]) {
      if (state.providerId.trim().toLowerCase() !== targetProvider) continue;
      if (accountId !== undefined && state.accountId !== accountId) continue;
      this.waits.delete(scopeId);
      cleared += 1;
    }
    if (cleared > 0) this.persist();
    return cleared;
  }

  /** 获取当前全部活跃等待态的脱敏快照（供 UI / 诊断面板读取）。 */
  listStates(): SharedQuotaWaitState[] {
    return [...this.waits.values()].map(cloneState);
  }
}
