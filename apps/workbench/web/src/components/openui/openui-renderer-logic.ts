/**
 * Wave 27 · OpenUI 前端渲染纯逻辑层（零 React/DOM 依赖，可直接被 node --test 导入）。
 *
 * 负责：
 * - 将 `CalciteUiArtifact` 的初始状态、交互态变更、局部裁决与 Gate 提交载荷做纯函数化处理；
 * - 决定一个 `GateRequest` 或 `SlotEntry` 是否可安全升格为 OpenUI 控制台（异常自动回退经典模式）。
 */
import {
  evaluateUiArtifact,
  extractOpenUiSegments,
  type CalciteUiArtifact,
  type UiActionPayload,
  type UiEvalResult,
  type VerdictItemAction,
  type VerdictItemDecision,
} from "@calcite/openui";

export interface OpenUiGateSubmitMapping {
  action: "approve" | "reject" | "route" | "edit_and_approve";
  route?: string;
  chosenOption?: string;
  reason?: string;
  comment?: string;
  editedPayload?: string;
  formValues?: Record<string, unknown>;
  itemDecisions?: Record<string, VerdictItemDecision>;
  uiState: Record<string, unknown>;
}

/** 判断 uiArtifact 是否具备可安全渲染的有效根节点（无致命错误）。 */
export function canRenderUiArtifact(
  artifact: CalciteUiArtifact | undefined | null,
  options?: { streaming?: boolean },
): { ok: boolean; evaluated: UiEvalResult | null } {
  if (!artifact || artifact.format !== "openui-v1" || !artifact.dsl || !artifact.dsl.trim()) {
    return { ok: false, evaluated: null };
  }
  const evaluated = evaluateUiArtifact(artifact, undefined, { streaming: options?.streaming });
  const fatal = evaluated.diagnostics.some((d) => d.severity === "error");
  return { ok: Boolean(evaluated.root) && !fatal, evaluated };
}

/** 构造局部裁决映射的不可变更新。 */
export function updateVerdictItemDecision(
  prevState: Record<string, unknown>,
  stateKey: string,
  itemId: string,
  patch: { decision?: VerdictItemAction; note?: string },
): Record<string, unknown> {
  const rawMap = prevState[stateKey];
  const prevMap: Record<string, VerdictItemDecision> =
    rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)
      ? { ...(rawMap as Record<string, VerdictItemDecision>) }
      : {};
  const existing = prevMap[itemId] ?? { decision: "approve" as const };
  prevMap[itemId] = {
    decision: patch.decision ?? existing.decision,
    ...(patch.note !== undefined ? { note: patch.note } : existing.note !== undefined ? { note: existing.note } : {}),
  };
  return { ...prevState, [stateKey]: prevMap };
}

/** 切换 OptionCompare 单选或多选状态。 */
export function toggleOptionCompareSelection(
  prevState: Record<string, unknown>,
  stateKey: string,
  optionValue: string,
  multiple: boolean,
): Record<string, unknown> {
  if (!multiple) {
    return { ...prevState, [stateKey]: optionValue };
  }
  const cur = Array.isArray(prevState[stateKey]) ? (prevState[stateKey] as unknown[]).map(String) : [];
  const next = cur.includes(optionValue)
    ? cur.filter((v) => v !== optionValue)
    : [...cur, optionValue];
  return { ...prevState, [stateKey]: next };
}

/**
 * 将 OpenUI 按钮动作与当前交互态映射为标准的 `supervise.answer_gate` 提交载荷。
 */
export function mapOpenUiActionToGateAnswer(
  payload: UiActionPayload,
  opts?: { allowEditPayload?: boolean; currentPayload?: string },
): OpenUiGateSubmitMapping {
  const state = { ...payload.state };
  const comment = typeof state.comment === "string" && state.comment.trim() ? state.comment.trim() : undefined;
  const rawItemDecisions = state.itemDecisions;
  const itemDecisions =
    rawItemDecisions && typeof rawItemDecisions === "object" && !Array.isArray(rawItemDecisions)
      ? (rawItemDecisions as Record<string, VerdictItemDecision>)
      : undefined;

  // 提取用户填写的表单键值（排除内置保留键）
  const formValues: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(state)) {
    if (k === "comment" || k === "itemDecisions" || k.startsWith("_")) continue;
    formValues[k] = v;
  }
  const hasFormValues = Object.keys(formValues).length > 0;

  if (payload.action === "reject") {
    const rejectedNotes = itemDecisions
      ? Object.entries(itemDecisions)
          .filter(([, d]) => d.decision === "reject")
          .map(([id, d]) => (d.note?.trim() ? `[${id}] ${d.note.trim()}` : `[${id}] 未通过`))
      : [];
    const reason =
      comment ??
      (rejectedNotes.length > 0 ? `以下条目定向打回：${rejectedNotes.join("；")}` : "人工打回");
    return {
      action: "reject",
      reason,
      ...(comment ? { comment } : {}),
      ...(hasFormValues ? { formValues } : {}),
      ...(itemDecisions ? { itemDecisions } : {}),
      uiState: state,
    };
  }

  if (payload.action === "route") {
    const routeRaw = payload.value ?? state.selectedOption;
    const route = Array.isArray(routeRaw)
      ? routeRaw.map(String).filter(Boolean).join(", ")
      : typeof routeRaw === "string"
        ? routeRaw.trim()
        : "";
    return {
      action: "route",
      route: route || "approve",
      chosenOption: route || "approve",
      ...(comment ? { comment, reason: comment } : {}),
      ...(hasFormValues ? { formValues } : {}),
      ...(itemDecisions ? { itemDecisions } : {}),
      uiState: state,
    };
  }

  const editedText =
    typeof state.editedPayload === "string" &&
    opts?.allowEditPayload &&
    state.editedPayload !== opts.currentPayload
      ? state.editedPayload
      : undefined;

  return {
    action: editedText ? "edit_and_approve" : "approve",
    ...(comment ? { comment } : {}),
    ...(editedText ? { editedPayload: editedText } : {}),
    ...(hasFormValues ? { formValues } : {}),
    ...(itemDecisions ? { itemDecisions } : {}),
    uiState: state,
  };
}

/** 检验 Markdown 文本是否包含可渲染的 openui 代码块。 */
export function hasOpenUiFence(text: string): boolean {
  return typeof text === "string" && text.includes("```openui") && extractOpenUiSegments(text).some((s) => s.kind === "openui");
}

/** 切换 ChoiceGroup 的单选或多选状态。 */
export function toggleChoiceGroupValue(
  prevState: Record<string, unknown>,
  stateKey: string,
  optionValue: string,
  multiple: boolean,
  defaultValue?: unknown,
): Record<string, unknown> {
  if (!multiple) {
    return { ...prevState, [stateKey]: optionValue };
  }
  const base = prevState[stateKey] ?? defaultValue;
  const cur = Array.isArray(base) ? base.map(String) : [];
  const next = cur.includes(optionValue)
    ? cur.filter((v) => v !== optionValue)
    : [...cur, optionValue];
  return { ...prevState, [stateKey]: next };
}

/** 切换 Checklist 多选待办项的勾选状态。 */
export function toggleChecklistSelection(
  prevState: Record<string, unknown>,
  stateKey: string,
  itemId: string,
  defaultCheckedIds: readonly string[] = [],
): Record<string, unknown> {
  const cur = Array.isArray(prevState[stateKey])
    ? (prevState[stateKey] as unknown[]).map(String)
    : [...defaultCheckedIds];
  const next = cur.includes(itemId)
    ? cur.filter((v) => v !== itemId)
    : [...cur, itemId];
  return { ...prevState, [stateKey]: next };
}

/**
 * 将助手侧 OpenUI 表单/选择交互整理成清晰自然语言（附紧凑结构化摘要），
 * 替代往输入框塞 raw JSON 的生硬体验。
 */
export function formatOpenUiFormSubmission(
  payload: UiActionPayload,
  locale: "zh-CN" | "en-US" = "zh-CN",
): string {
  const title = payload.label?.trim() || payload.action;
  const entries = Object.entries(payload.state).filter(([k, v]) => !k.startsWith("_") && v !== undefined && v !== "");
  const lines: string[] = [];

  if (payload.value !== undefined && payload.value !== null && String(payload.value).trim()) {
    lines.push(
      locale === "en-US"
        ? `Action "${title}": ${String(payload.value)}`
        : `执行「${title}」：${String(payload.value)}`,
    );
  } else {
    lines.push(locale === "en-US" ? `Submitted "${title}":` : `已确认「${title}」：`);
  }

  for (const [key, val] of entries) {
    if (Array.isArray(val)) {
      const rendered = val.length > 0 ? val.map(String).join("、") : (locale === "en-US" ? "(none)" : "（未选）");
      lines.push(`- ${key}: ${rendered}`);
    } else if (typeof val === "boolean") {
      lines.push(`- ${key}: ${val ? (locale === "en-US" ? "On" : "开启") : (locale === "en-US" ? "Off" : "关闭")}`);
    } else if (val && typeof val === "object") {
      const compact = Object.entries(val as Record<string, unknown>)
        .map(([subK, subV]) => {
          if (subV && typeof subV === "object" && "decision" in (subV as object)) {
            const dec = subV as { decision: string; note?: string };
            return dec.note ? `${subK}=${dec.decision}(${dec.note})` : `${subK}=${dec.decision}`;
          }
          return `${subK}=${String(subV)}`;
        })
        .join("；");
      if (compact) lines.push(`- ${key}: ${compact}`);
    } else {
      lines.push(`- ${key}: ${String(val)}`);
    }
  }

  return lines.join("\n");
}
