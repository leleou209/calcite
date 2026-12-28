import { canonicalJson, sha256Hex, type Governance as G } from "@calcite/contract";

/**
 * 图效果与提案预演共用的动作编号。同一编号贯穿预演、批准与落图：
 * 连线标识由它派生，所以三处展开出的图操作可以逐字节复核。
 */
export function graphActionId(actionId: string): string {
  return "graph/" + actionId;
}

/** 预演引用：对整份批次（期望修订、预制件摘要、意图、授权产物摘要）做内容寻址。 */
export function previewRefFor(batch: G.ScopeBatch): string {
  return "pv_" + sha256Hex(canonicalJson(batch)).slice(0, 32);
}
