import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, type Governance as G } from "@calcite/contract";
import { writeFileAtomic } from "@calcite/store";

interface Reservation {
  accountId: string;
  forOrderId: string;
  remaining: number;
}

export interface Ledger {
  accounts: Map<string, G.Balance>;
  reservations: Map<string, Reservation>;
  entries: Map<string, string>;
  approvals: Set<string>;
  forwarded: Map<string, number>;
  /**
   * 已折入订单账本 spent 的模型直接消费（按子单累计）。
   * 统一可用额必须从模型账本中扣除这一部分，否则同一笔费用会被二次扣减成债务。
   */
  modelFolded?: Map<string, number>;
}

export function emptyLedger(): Ledger {
  return { accounts: new Map(), reservations: new Map(), entries: new Map(), approvals: new Set(), forwarded: new Map(),
    modelFolded: new Map() };
}

function validateBalance(b: G.Balance): void {
  const values = [b.authorized, b.spent, b.reserved, b.available];
  if (values.some(n => !Number.isSafeInteger(n) || n < 0) || b.available !== b.authorized - b.spent - b.reserved) {
    throw new Error(`任务 ${b.orderId} 余额不足或金额无效，请检查剩余额度和未结算的工作`);
  }
}

// Validate an entire transaction without leaking partially applied balances to another caller.
export function applyBudget(previous: Ledger, ops: readonly G.BudgetOp[]): Ledger {
  if (!ops.length) return previous;
  const next = structuredClone(previous);
  function account(orderId: string) {
    const b = next.accounts.get(orderId) ?? { orderId, authorized: 0, available: 0, reserved: 0, spent: 0 };
    next.accounts.set(orderId, b);
    return b;
  }
  for (const op of ops) {
    const { accountId, entryId, reservationId, micros } = op;
    if (![accountId, entryId, reservationId].every(v => typeof v === "string" && v.trim()) ||
        !Number.isSafeInteger(micros) || micros < 0) throw new Error("预算凭证缺失或金额不是非负整数");
    const fingerprint = canonicalJson(op);
    const prior = next.entries.get(entryId);
    if (prior !== undefined) {
      if (prior !== fingerprint) throw new Error(`预算流水 ${entryId} 内容冲突，请核对原始凭证`);
      continue;
    }
    const b = account(accountId);
    if (op.kind === "grant") {
      if (!op.approvalId?.trim() || next.approvals.has(op.approvalId)) throw new Error("预算批准凭证无效或已使用");
      next.approvals.add(op.approvalId);
      b.authorized += micros;
      b.available += micros;
    } else if (op.kind === "reserve") {
      if (next.reservations.has(reservationId) || !op.forOrderId?.trim() || !op.stepId?.trim()) {
        throw new Error(`任务 ${accountId} 预留重复或缺少目标步骤`);
      }
      b.available -= micros;
      b.reserved += micros;
      next.reservations.set(reservationId, { accountId, forOrderId: op.forOrderId, remaining: micros });
      // Same-account reservations cover local execution. Delegations fund a child account.
      if (op.forOrderId !== accountId) {
        const child = account(op.forOrderId);
        child.available += micros;
        child.authorized += micros;
        validateBalance(child);
      }
    } else if (op.kind === "settle" || op.kind === "release") {
      const hold = next.reservations.get(reservationId);
      if (!op.sourceActionId?.trim() || !hold || hold.accountId !== accountId || micros > hold.remaining) {
        throw new Error(`任务 ${accountId} 无法核对预留额度，请检查来源和已结算金额`);
      }
      if (hold.forOrderId !== accountId) {
        const child = account(hold.forOrderId);
        if (child.reserved) {
          throw new Error(`子任务 ${child.orderId} 仍有在途工作或账目未核对`);
        }
        // Propagate accounted expenditure to the parent only once. Child history stays visible.
        if (op.kind === "settle") {
          const forwarded = (next.forwarded.get(child.orderId) ?? 0) + micros;
          if (forwarded > child.spent) throw new Error("子任务实际支出与结算金额不符");
          next.forwarded.set(child.orderId, forwarded);
        } else {
          child.available -= micros;
          child.authorized -= micros;
          validateBalance(child);
        }
      }
      hold.remaining -= micros;
      b.reserved -= micros;
      if (op.kind === "settle") b.spent += micros;
      else b.available += micros;
      // 模型直接消费折入子单订单账本后，记下已折入金额；统一可用额据此避免二次扣减。
      if (op.kind === "settle" && reservationId.startsWith("model-settle/") && hold.forOrderId === accountId) {
        const folded = next.modelFolded ?? new Map<string, number>();
        next.modelFolded = folded;
        folded.set(accountId, (folded.get(accountId) ?? 0) + micros);
      }
    } else {
      throw new Error("不支持的预算操作");
    }
    validateBalance(b);
    next.entries.set(entryId, fingerprint);
  }
  return next;
}

// ── 模型调用预算（G22）──
//
// 治理账本只记录订单/步骤预算；模型调用是另一种可独立审计的资源，必须
// 「先预留后调用」：无法给出可验证上界时暂停，而不是先烧钱再对账。
// 本账本按调用标识持久化（工作区级原子快照），与订单账本分开记账：
// - 订单账本的 available 仍是父子分配与运行预留的依据；
// - 本账本额外扣减本任务已预留/已消费的模型费用，防止重复动用同一笔额度。
// 两者都只能由单一 daemon 写入（治理日志已强制单写者）。

export type ModelCallKind =
  | "assistant-preissue"
  | "assistant-governance"
  | "commander"
  | "worker"
  | "retry";

export interface ModelCallRates {
  /** 美元 / 1M 输入 tokens。 */
  input: number;
  /** 美元 / 1M 输出 tokens。 */
  output: number;
}

export interface ModelCallUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  estimatedUsd?: number;
  model?: string;
}

export interface ModelCallQuoteInput {
  inputTokens: number;
  maxOutputTokens: number;
  rates: ModelCallRates;
}

export interface ModelCallRecord {
  callId: string;
  accountId: string;
  kind: ModelCallKind;
  reservationId: string;
  micros: number;
  inputTokens: number;
  maxOutputTokens: number;
  rates: ModelCallRates;
  createdAt: number;
  state: "reserved" | "unknown" | "settled" | "released";
  actualMicros?: number;
  settledMicros?: number;
  overrunMicros?: number;
  usage?: ModelCallUsage;
  reason?: string;
  retryOf?: string;
}

export interface ModelCallReserveInput extends ModelCallQuoteInput {
  callId: string;
  accountId: string;
  kind: ModelCallKind;
  /** 订单账本当前可用额（已扣除订单级预留；不含本账本的模型预留）。 */
  governanceAvailableMicros: number;
  retryOf?: string;
  now?: number;
}

export type ModelCallReserveResult =
  | { ok: true; record: ModelCallRecord; micros: number }
  | { ok: false; reason: string };

export interface ModelCallLedgerSnapshot {
  version: 1;
  calls: Record<string, ModelCallRecord>;
  transfers: Record<string, { entryId: string; from: string; to: string; micros: number; at: number }>;
}

function assertMicros(value: unknown, label: string, allowZero = true): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new Error(`${label} 必须是${allowZero ? "非负" : "正"}安全整数微美元`);
  }
  return value;
}

function assertRate(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} 必须是非负有限数（美元/百万 tokens）`);
  }
  return value;
}

/**
 * 可验证的费用上界：输入按 token 上界、输出按调用方硬上限计价。
 * 费率单位为“美元 / 1M tokens”，因此微美元 = tokens × 费率（取整）。
 */
export function modelCallUpperBoundMicros(input: ModelCallQuoteInput): number {
  const inputTokens = assertMicros(input.inputTokens, "输入 token 上界");
  const outputTokens = assertMicros(input.maxOutputTokens, "输出 token 上限");
  const inputRate = assertRate(input.rates.input, "输入费率");
  const outputRate = assertRate(input.rates.output, "输出费率");
  const micros = Math.ceil(inputTokens * inputRate + outputTokens * outputRate);
  if (!Number.isSafeInteger(micros) || micros < 0) {
    throw new Error("模型调用费用上界超出安全整数范围，请降低输出上限或核对费率");
  }
  return micros;
}

function emptyModelCallSnapshot(): ModelCallLedgerSnapshot {
  return { version: 1, calls: {}, transfers: {} };
}

function validateModelCallSnapshot(raw: unknown, path: string): ModelCallLedgerSnapshot {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`模型调用账本损坏：${path}`);
  }
  const value = raw as Record<string, unknown>;
  if (
    value.version !== 1 ||
    typeof value.calls !== "object" ||
    value.calls === null ||
    Array.isArray(value.calls) ||
    typeof value.transfers !== "object" ||
    value.transfers === null ||
    Array.isArray(value.transfers)
  ) {
    throw new Error(`模型调用账本版本或结构无效：${path}`);
  }
  const calls = value.calls as Record<string, unknown>;
  for (const [callId, entry] of Object.entries(calls)) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`模型调用账本 ${path} 的 ${callId} 记录无效`);
    }
    const rec = entry as Record<string, unknown>;
    if (
      rec.callId !== callId ||
      typeof rec.accountId !== "string" ||
      !rec.accountId.trim() ||
      typeof rec.reservationId !== "string" ||
      !rec.reservationId.trim() ||
      !["reserved", "unknown", "settled", "released"].includes(String(rec.state))
    ) {
      throw new Error(`模型调用账本 ${path} 的 ${callId} 字段缺失或状态无效`);
    }
    for (const key of ["micros", "inputTokens", "maxOutputTokens", "createdAt"] as const) {
      assertMicros(rec[key], `模型调用账本 ${callId}.${key}`);
    }
  }
  const transfers = value.transfers as Record<string, unknown>;
  for (const [entryId, entry] of Object.entries(transfers)) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`模型调用账本 ${path} 的转入记录 ${entryId} 无效`);
    }
    const tr = entry as Record<string, unknown>;
    if (
      tr.entryId !== entryId ||
      typeof tr.from !== "string" ||
      !tr.from.trim() ||
      typeof tr.to !== "string" ||
      !tr.to.trim()
    ) {
      throw new Error(`模型调用账本 ${path} 的转入记录 ${entryId} 字段缺失或无效`);
    }
    assertMicros(tr.micros, `模型调用账本转入 ${entryId}.micros`);
    assertMicros(tr.at, `模型调用账本转入 ${entryId}.at`);
  }
  return value as unknown as ModelCallLedgerSnapshot;
}

/**
 * 工作区级模型调用预算账本。每个操作先写快照再返回成功；崩溃后最坏丢掉
 * 最后一次未落盘的结算，预留仍然保留，只能由核对流程处理，绝不自动清零。
 */
export class ModelCallLedger {
  private readonly path: string;
  private data: ModelCallLedgerSnapshot;

  private constructor(path: string, data: ModelCallLedgerSnapshot) {
    this.path = path;
    this.data = data;
  }

  static open(workspaceDir: string): ModelCallLedger {
    const path = join(workspaceDir, ".calcite", "governance", "model-calls.json");
    let data = emptyModelCallSnapshot();
    try {
      const text = readFileSync(path, "utf8");
      data = validateModelCallSnapshot(JSON.parse(text), path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    return new ModelCallLedger(path, data);
  }

  get filePath(): string {
    return this.path;
  }

  snapshot(): ModelCallLedgerSnapshot {
    return structuredClone(this.data);
  }

  record(callId: string): ModelCallRecord | undefined {
    const record = this.data.calls[callId];
    return record ? structuredClone(record) : undefined;
  }

  records(): ModelCallRecord[] {
    return Object.values(this.data.calls).map((record) => structuredClone(record));
  }

  /** 仍在途（已预留、尚未结算）的金额；未核实的 unknown 单独统计，不混入本项。 */
  reservedMicros(accountId: string): number {
    let total = 0;
    for (const record of Object.values(this.data.calls)) {
      if (record.accountId === accountId && record.state === "reserved") total += record.micros;
    }
    return total;
  }

  /** 保留待核对（unknown）的预留金额：既没有释放，也没有可核实凭证。 */
  unknownMicros(accountId: string): number {
    let total = 0;
    for (const record of Object.values(this.data.calls)) {
      if (record.accountId === accountId && record.state === "unknown") total += record.micros;
    }
    return total;
  }

  /** 已核实的实际消费：按 actualMicros 只计一次，不重复叠加预留额。 */
  directSpentMicros(accountId: string): number {
    let total = 0;
    for (const record of Object.values(this.data.calls)) {
      if (record.accountId !== accountId || record.state !== "settled") continue;
      total += record.actualMicros ?? record.settledMicros ?? record.micros;
    }
    return total;
  }

  /** 已从会话额度转入本任务的已核实消费（按转入记录计一次）。 */
  transferredMicros(accountId: string): number {
    let total = 0;
    for (const transfer of Object.values(this.data.transfers)) {
      if (transfer.to === accountId) total += transfer.micros;
    }
    return total;
  }

  /**
   * 迟到回执归属修正：子单验收结算后，仍在途/迟到的模型调用必须先幂等改归属到父单，
   * 再按父单结算，绝不让已验收子单出现负可用额或债务。重复调用同一目标为无操作。
   */
  reassign(callId: string, toAccountId: string): boolean {
    if (typeof toAccountId !== "string" || !toAccountId.trim()) {
      throw new Error("模型调用改归属缺少目标任务");
    }
    const existing = this.data.calls[callId];
    if (existing === undefined) return false;
    if (existing.accountId === toAccountId) return false;
    this.commit((draft) => {
      const record = draft.calls[callId]!;
      record.accountId = toAccountId;
      record.reason = [`late receipt reassigned to ${toAccountId}`, record.reason]
        .filter((part): part is string => typeof part === "string" && part.length > 0)
        .join("; ")
        .slice(0, 300);
    });
    return true;
  }

  /**
   * 已核实消费 = 直接调用 + 会话转入归属。
   * 转入只按 entryId 记一次，且不再增加订单 authorized；它表示“开单前会话消费
   * 归属到该订单”，不是第二次扣费。视图须把 transferred 作为 spent 的明细展示，
   * 不得在 spent 之外再加一次。
   */
  spentMicros(accountId: string): number {
    return this.directSpentMicros(accountId) + this.transferredMicros(accountId);
  }

  /** 实际用量超过预留但未被额外计费的金额（仅记录，不重复扣减）。 */
  overrunMicros(accountId: string): number {
    let total = 0;
    for (const record of Object.values(this.data.calls)) {
      if (record.accountId === accountId && record.state === "settled") total += record.overrunMicros ?? 0;
    }
    return total;
  }

  /**
   * 按调用记录里的费率，把 provider 上报的 token 用量换算成已核实微美元。
   * 只有调用标识存在时才可核算；无记录返回 undefined。
   */
  usageMicros(callId: string, usage: ModelCallUsage): number | undefined {
    const record = this.data.calls[callId];
    if (record === undefined) return undefined;
    const input = usage.inputTokens ?? 0;
    const output = usage.outputTokens ?? 0;
    const cacheRead = usage.cacheReadTokens ?? 0;
    if (![input, output, cacheRead].every((n) => Number.isSafeInteger(n) && n >= 0)) return undefined;
    // provider 费用优先；缺失时用预留时的费率把 token 换算成微美元（缓存读按输入费率）。
    const estimated = usage.estimatedUsd;
    const micros = typeof estimated === "number" && Number.isFinite(estimated) && estimated > 0
      ? Math.ceil(estimated * 1e6)
      : Math.ceil((input + cacheRead) * record.rates.input + output * record.rates.output);
    return Number.isSafeInteger(micros) && micros >= 0 ? micros : undefined;
  }

  /** 账本对账摘要：预留/未核实/已核实/溢出/转入分别列出，便于视图与助手引用。 */
  accountSummary(accountId: string, governanceAvailableMicros: number): {
    reserved: number; unknown: number; spent: number; directSpent: number; transferred: number;
    overrun: number; available: number;
  } {
    assertMicros(governanceAvailableMicros, "订单可用额");
    const reserved = this.reservedMicros(accountId);
    const unknown = this.unknownMicros(accountId);
    const spent = this.spentMicros(accountId);
    return {
      reserved,
      unknown,
      spent,
      // directSpent 只含本任务直接模型调用；spent = directSpent + transferred。
      // 转入是已结算会话消费的记账归属，不是第二次扣费；消费者不得再把
      // transfers() 加在 spent 之上。
      directSpent: this.directSpentMicros(accountId),
      transferred: this.transferredMicros(accountId),
      overrun: this.overrunMicros(accountId),
      available: governanceAvailableMicros - reserved - unknown - spent,
    };
  }

  /** 订单账本可用额再扣除本账本的模型预留/未核实/已消费后的真实可用额。 */
  availableMicros(accountId: string, governanceAvailableMicros: number): number {
    return this.accountSummary(accountId, governanceAvailableMicros).available;
  }

  /**
   * 原子预留一次模型调用的费用上界。同一 callId 重复预留必须内容一致；
   * 内容冲突直接拒绝，避免重试复用旧代号。
   */
  reserve(input: ModelCallReserveInput): ModelCallReserveResult {
    const { callId, accountId } = input;
    if (typeof callId !== "string" || !callId.trim()) return { ok: false, reason: "缺少持久化调用标识" };
    if (typeof accountId !== "string" || !accountId.trim()) return { ok: false, reason: "缺少调用归属任务" };
    const micros = modelCallUpperBoundMicros(input);
    const existing = this.data.calls[callId];
    if (existing !== undefined) {
      if (existing.accountId !== accountId || existing.micros !== micros ||
          existing.inputTokens !== input.inputTokens || existing.maxOutputTokens !== input.maxOutputTokens ||
          canonicalJson(existing.rates) !== canonicalJson(input.rates)) {
        return { ok: false, reason: `调用标识 ${callId} 已被不同请求占用，请重新领取任务` };
      }
      return { ok: true, record: structuredClone(existing), micros: existing.micros };
    }
    const available = this.availableMicros(accountId, input.governanceAvailableMicros);
    if (micros > available) {
      return {
        ok: false,
        reason: `模型预算不足：需要 ${micros} 微美元，任务可用 ${Math.max(0, available)} 微美元`,
      };
    }
    const record: ModelCallRecord = {
      callId,
      accountId,
      kind: input.kind,
      reservationId: `model:${callId}`,
      micros,
      inputTokens: input.inputTokens,
      maxOutputTokens: input.maxOutputTokens,
      rates: { ...input.rates },
      createdAt: input.now ?? Date.now(),
      state: "reserved",
      ...(input.retryOf ? { retryOf: input.retryOf } : {}),
    };
    this.commit((draft) => {
      draft.calls[callId] = record;
    });
    return { ok: true, record: structuredClone(record), micros };
  }

  /**
   * 按持久化调用标识结算。实际用量超过预留时只结算预留额并记录溢出；
   * 重复回执（同 callId 再次结算）幂等，不改余额；已结算后的不同回执不覆盖首次结果。
   */
  settle(
    callId: string,
    actualMicros: number,
    usage?: ModelCallUsage,
  ): { changed: boolean; record?: ModelCallRecord; overrunMicros: number } {
    const existing = this.data.calls[callId];
    if (existing === undefined) return { changed: false, overrunMicros: 0 };
    if (existing.state === "settled" || existing.state === "released") {
      return { changed: false, record: structuredClone(existing), overrunMicros: existing.overrunMicros ?? 0 };
    }
    if (!Number.isSafeInteger(actualMicros) || actualMicros < 0) {
      throw new Error("模型调用实际消费必须是非负安全整数微美元");
    }
    const settled = Math.min(actualMicros, existing.micros);
    this.commit((draft) => {
      const record = draft.calls[callId]!;
      record.state = "settled";
      record.actualMicros = actualMicros;
      record.settledMicros = settled;
      if (actualMicros > record.micros) record.overrunMicros = actualMicros - record.micros;
      if (usage !== undefined) record.usage = structuredClone(usage);
    });
    const updated = this.data.calls[callId]!;
    return { changed: true, record: structuredClone(updated), overrunMicros: updated.overrunMicros ?? 0 };
  }

  /** 确认未使用的预留（只在能证明未发起外部调用时使用；未知用量绝不自动释放）。 */
  release(callId: string, reason: string): boolean {
    const existing = this.data.calls[callId];
    if (existing === undefined || existing.state === "settled" || existing.state === "released") return false;
    this.commit((draft) => {
      const record = draft.calls[callId]!;
      record.state = "released";
      record.reason = reason.slice(0, 300);
    });
    return true;
  }

  /**
   * 核对入口：按 callId 用已核实用量结算一次。
   * - 已结算/已释放的调用不会被迟到回执覆盖（重启后同样幂等）；
   * - 只提供 usage 时按调用记录费率换算，绝不自动清零未核实金额；
   * - 无法核算的记录保持 unknown，调用方可在视图中看到未核实金额。
   */
  reconcile(input: {
    callId: string;
    actualMicros?: number;
    usage?: ModelCallUsage;
    reason?: string;
  }): { changed: boolean; record?: ModelCallRecord; reason?: string } {
    const record = this.data.calls[input.callId];
    if (record === undefined) {
      return { changed: false, reason: `未找到模型调用记录：${input.callId}` };
    }
    if (record.state === "settled" || record.state === "released") {
      // 迟到回执只读返回首次结果，绝不二次修改余额。
      return { changed: false, record: structuredClone(record) };
    }
    let actual = input.actualMicros;
    if (actual === undefined && input.usage !== undefined) {
      actual = this.usageMicros(input.callId, input.usage);
    }
    if (actual === undefined) {
      return {
        changed: false,
        record: structuredClone(record),
        reason: "缺少可核实用量，保留未知预留（可提供 actualMicros 或 usage 后重试）",
      };
    }
    assertMicros(actual, "模型调用实际消费");
    const settled = this.settle(input.callId, actual, input.usage);
    return { changed: settled.changed, record: settled.record };
  }

  /** 所有待核对（unknown）调用；供宿主视图/核对入口列出。 */
  unknownRecords(): ModelCallRecord[] {
    return Object.values(this.data.calls)
      .filter((record) => record.state === "unknown")
      .map((record) => structuredClone(record));
  }

  /** 调用中途取消/崩溃：保留预留待核对，不释放。 */
  markUnknown(callId: string, reason: string): boolean {
    const existing = this.data.calls[callId];
    if (existing === undefined || existing.state !== "reserved") return false;
    this.commit((draft) => {
      const record = draft.calls[callId]!;
      record.state = "unknown";
      record.reason = reason.slice(0, 300);
    });
    return true;
  }

  /** 会话额度转入订单只记一次（按订单 id 幂等），不重复计算消费。 */
  transferSession(entryId: string, from: string, to: string, micros: number, now = Date.now()): boolean {
    assertMicros(micros, "转入额度");
    if (this.data.transfers[entryId] !== undefined) return false;
    this.commit((draft) => {
      draft.transfers[entryId] = { entryId, from, to, micros, at: now };
    });
    return true;
  }

  transfers(): ModelCallLedgerSnapshot["transfers"] {
    return structuredClone(this.data.transfers);
  }

  /** 写前复制 + 原子落盘（含 Windows EBUSY/EPERM 重试）；落盘失败时不污染内存账本。 */
  private commit(mutate: (draft: ModelCallLedgerSnapshot) => void): void {
    const next = structuredClone(this.data);
    mutate(next);
    this.persistSnapshot(next);
    this.data = next;
  }

  private persistSnapshot(snapshot: ModelCallLedgerSnapshot): void {
    writeFileAtomic(this.path, canonicalJson(snapshot));
  }
}
