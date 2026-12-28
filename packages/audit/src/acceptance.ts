/**
 * @calcite/audit —— AcceptanceVerifier（逐字冻结校验，specs/03 §4.3 / 阶段 4）
 *
 * 铁律：
 *  - `c.criterion` 与 `declared[i]` 必须严格全等：禁止 trim / 大小写忽略 / 同义改写 / 模糊匹配；
 *  - 缺条或被改写 → 记入 violations 且该条按未满足处理（阻断 PASS）；
 *  - `met === true` 但证据不存在或已过期 → 强制改标 `met: "unverifiable"` 并阻断 PASS；
 *  - `declared === undefined` 放行（未声明验收清单）；`declared = []` 放行并给 warning；
 *  - 绝不计算百分比或总分（只有 ok / 不 ok）。
 */
import type { ConditionCheck } from "@calcite/contract";
import type { ToolTraceLine } from "./tool-trace.ts";

export type AcceptanceViolationReason = "missing" | "rewritten" | "not_met" | "unverifiable";

export interface AcceptanceViolation {
  criterion: string;
  reason: AcceptanceViolationReason;
  detail?: string;
}

export interface AcceptanceVerifyResult {
  ok: boolean;
  checked: ConditionCheck[];
  violations: AcceptanceViolation[];
  warning?: string;
}

export interface AcceptanceVerifyOptions {
  /** 证据过期判定的时间基准；缺省 = Date.now()。测试可显式传入以保确定性。 */
  now?: number;
  /** W21-5：证据核验策略；默认 `"tool_trace"` 强制工具留痕，`"none"` 仅限无工具纯文本评审。 */
  evidencePolicy?: "tool_trace" | "none";
}

interface EvidenceCheck {
  valid: boolean;
  reason?: string;
}

export class AcceptanceVerifier {
  verify(
    declared: string[] | undefined,
    submitted: ConditionCheck[] | undefined,
    traces: ToolTraceLine[],
    opts: AcceptanceVerifyOptions = {},
  ): AcceptanceVerifyResult {
    // 未声明验收清单：直接放行（不是「通过」，是「无约束」）。
    if (declared === undefined) {
      return { ok: true, checked: [], violations: [] };
    }
    // 空清单：放行但显式 warning（绝不静默当成满分）。
    if (declared.length === 0) {
      return {
        ok: true,
        checked: [],
        violations: [],
        warning: "验收清单为空（declared = []）",
      };
    }

    const now = opts.now ?? Date.now();
    const candidates = submitted ?? [];
    const checked: ConditionCheck[] = [];
    const violations: AcceptanceViolation[] = [];

    for (const criterion of declared) {
      // 严格全等：不做任何归一化。
      const match = candidates.find((c) => c.criterion === criterion);

      if (match === undefined) {
        violations.push({
          criterion,
          reason: "missing",
          detail: "submitted 中找不到逐字全等的 criterion（缺条或被改写）",
        });
        checked.push({ criterion, met: false });
        continue;
      }

      const notePart = match.evidenceNote !== undefined ? { evidenceNote: match.evidenceNote } : {};

      if (match.met === true) {
        if (opts.evidencePolicy === "none") {
          checked.push({
            criterion,
            met: true,
            ...(match.evidenceRef ? { evidenceRef: match.evidenceRef } : {}),
            ...(match.evidenceNote ? { evidenceNote: match.evidenceNote } : {}),
          });
          continue;
        }
        const evidence = this.resolveEvidence(match.evidenceRef, traces, now);
        if (!evidence.valid) {
          // 证据不可用：强制降级，禁止 PASS。
          violations.push({ criterion, reason: "unverifiable", detail: evidence.reason });
          checked.push({
            criterion,
            met: "unverifiable",
            evidenceRef: match.evidenceRef,
            ...notePart,
          });
        } else {
          checked.push({
            criterion,
            met: true,
            evidenceRef: match.evidenceRef,
            ...notePart,
          });
        }
        continue;
      }

      if (match.met === false) {
        violations.push({ criterion, reason: "not_met", detail: "提交判定为未满足" });
        checked.push({ criterion, met: false, evidenceRef: match.evidenceRef, ...notePart });
        continue;
      }

      // match.met === "unverifiable"
      violations.push({ criterion, reason: "unverifiable", detail: "提交即为不可核验" });
      checked.push({ criterion, met: "unverifiable", evidenceRef: match.evidenceRef, ...notePart });
    }

    const ok = violations.length === 0 && checked.every((c) => c.met === true);
    return { ok, checked, violations };
  }

  private resolveEvidence(
    ref: string | undefined,
    traces: ToolTraceLine[],
    now: number,
  ): EvidenceCheck {
    if (ref === undefined || ref === "") {
      return { valid: false, reason: "缺少 evidenceRef" };
    }
    const matches = traces.filter((t) => t.id === ref);
    const trace = matches.findLast((t) => t.status !== "running") ?? matches[matches.length - 1];
    if (trace === undefined) {
      return { valid: false, reason: `证据不存在：${ref}` };
    }
    if (trace.status !== "ok") {
      return { valid: false, reason: `证据状态非 ok：${ref}（${trace.status}）` };
    }
    if (trace.expired === true) {
      return { valid: false, reason: `证据已过期：${ref}` };
    }
    if (trace.retainUntil !== undefined && trace.retainUntil <= now) {
      return { valid: false, reason: `证据保留期已过：${ref}` };
    }
    return { valid: true };
  }
}
