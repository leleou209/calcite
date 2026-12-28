import type { Governance as G } from "@calcite/contract";

/** 模型调用账本中与统一可用额相关的字段（由 ModelCallLedger.accountSummary 提供）。 */
export interface ModelAccountSummary {
  reserved: number;
  unknown: number;
  spent: number;
  directSpent: number;
  transferred: number;
  overrun: number;
}

export interface UnifiedAccount {
  orderId: string;
  authorized: number;
  orderSpent: number;
  orderReserved: number;
  orderAvailable: number;
  modelSpent: number;
  modelDirectSpent: number;
  modelTransferred: number;
  modelReserved: number;
  modelUnknown: number;
  modelOverrun: number;
  /**
   * 统一可用额 = 订单可用额 − 模型已消费 − 模型已预留 − 模型未核实。
   * 允许为负：负数表示债务，必须原样保留并禁止任何新预留，绝不钳成 0。
   */
  available: number;
  /** 债务 = max(0, -available)；不得当作账单超支，只是可用额透支。 */
  debtMicros: number;
  /** 未核对预留 = 模型已预留 + 未核实；验收前必须为 0。 */
  unreconciledReservedMicros: number;
}

function safe(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/**
 * 统一可用额：所有出资入口（委派、预算追加、runStep、模型调用）都使用这一口径。
 * 公式：
 *   available = authorized - orderSpent - orderReserved
 *               - modelSpent - modelReserved - modelUnknown
 * 恒等式：
 *   authorized = orderSpent + orderReserved + modelSpent + modelReserved
 *                + modelUnknown + available
 */
export function unifiedAccount(
  balance: G.Balance | undefined,
  model?: Partial<ModelAccountSummary> | undefined,
): UnifiedAccount {
  const orderId = balance?.orderId ?? "";
  const authorized = safe(balance?.authorized);
  const orderSpent = safe(balance?.spent);
  const orderReserved = safe(balance?.reserved);
  const orderAvailable = balance === undefined ? 0 : safe(balance.available);
  const modelSpent = safe(model?.spent);
  const modelReserved = safe(model?.reserved);
  const modelUnknown = safe(model?.unknown);
  const available = orderAvailable - modelSpent - modelReserved - modelUnknown;
  return {
    orderId,
    authorized,
    orderSpent,
    orderReserved,
    orderAvailable,
    modelSpent,
    modelDirectSpent: safe(model?.directSpent),
    modelTransferred: safe(model?.transferred),
    modelReserved,
    modelUnknown,
    modelOverrun: safe(model?.overrun),
    available,
    debtMicros: Math.max(0, -available),
    unreconciledReservedMicros: modelReserved + modelUnknown,
  };
}

/** 展示用合并余额：spent/reserved/available 与订单账本、模型账本逐项分列。 */
export function mergedAccount(unified: UnifiedAccount): G.Balance & {
  orderSpent: number;
  orderReserved: number;
  orderAvailable: number;
  modelSpent: number;
  modelDirectSpent: number;
  modelTransferred: number;
  modelReserved: number;
  modelUnknown: number;
  modelOverrun: number;
  debtMicros: number;
  unreconciledReservedMicros: number;
} {
  const spent = unified.orderSpent + unified.modelSpent;
  const reserved = unified.orderReserved + unified.modelReserved + unified.modelUnknown;
  return {
    orderId: unified.orderId,
    authorized: unified.authorized,
    spent,
    reserved,
    available: unified.available,
    orderSpent: unified.orderSpent,
    orderReserved: unified.orderReserved,
    orderAvailable: unified.orderAvailable,
    modelSpent: unified.modelSpent,
    modelDirectSpent: unified.modelDirectSpent,
    modelTransferred: unified.modelTransferred,
    modelReserved: unified.modelReserved,
    modelUnknown: unified.modelUnknown,
    modelOverrun: unified.modelOverrun,
    debtMicros: unified.debtMicros,
    unreconciledReservedMicros: unified.unreconciledReservedMicros,
  };
}
