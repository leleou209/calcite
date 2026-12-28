/**
 * @calcite/copilot/core —— F-03 轻量级增量决策简报生成器（零模型调用）。
 *
 * 遵守 docs/unitization-refactor/12-on-demand-model-decisions.md#decision-context：
 * - 打开面板、刷新、恢复或权限变化时由纯程序生成增量简报，**绝不触发额外模型请求**；
 * - 按 (projectId, threadId, taskId) 隔离增量游标（cursor）；
 * - 权限收敛时自动过滤无权访问的证据引用（evidenceRefs）；
 * - 保留上次处理位置之后的变更项（deltas）、待决定事项（pendingItems）与证据索引（evidenceRefs）。
 */

export interface IncrementalBriefScope {
  readonly projectId: string;
  readonly threadId: string;
  readonly taskId?: string;
}

export interface IncrementalBriefChange {
  readonly id: string;
  readonly kind: "proposal" | "run" | "gate" | "selection" | "message" | "governance" | "error";
  readonly summary: string;
  readonly timestamp: number;
  readonly seq: number;
  readonly evidenceRefId?: string;
}

export interface IncrementalBriefPendingItem {
  readonly id: string;
  readonly kind: "proposal_review" | "clarification" | "gate_approval" | "reauth_required" | "local_draft";
  readonly title: string;
  readonly severity: "info" | "warn" | "blocking";
  readonly actionHint?: string;
  readonly evidenceRefId?: string;
}

export interface IncrementalBriefEvidenceRef {
  readonly id: string;
  readonly kind: "message" | "run" | "proposal" | "selection" | "file" | "governance_report";
  readonly label: string;
  readonly uri?: string;
  readonly revision?: string;
  readonly requiredAccess?: "read" | "write" | "governance";
}

export interface IncrementalBriefInput {
  readonly scope: IncrementalBriefScope;
  /** 上次用户已处理或已查看的序号游标；缺省为 0（展示全量增量）。 */
  readonly sinceSeq?: number;
  /** 当前目标摘要。 */
  readonly objective?: string;
  /** 当前会话权限集合，用于过滤无权引用的证据。 */
  readonly allowedAccess?: readonly ("read" | "write" | "governance")[];
  readonly changes: readonly IncrementalBriefChange[];
  readonly pendingItems: readonly IncrementalBriefPendingItem[];
  readonly evidenceRefs: readonly IncrementalBriefEvidenceRef[];
  readonly maxChanges?: number;
  readonly generatedAt?: number;
}

export interface IncrementalDecisionBrief {
  readonly scopeKey: string;
  readonly scope: IncrementalBriefScope;
  readonly generatedAt: number;
  readonly modelCallsTriggered: 0;
  readonly fromSeq: number;
  readonly latestSeq: number;
  readonly objective?: string;
  readonly hasUpdates: boolean;
  readonly deltaCount: number;
  readonly deltas: readonly IncrementalBriefChange[];
  readonly pendingItems: readonly IncrementalBriefPendingItem[];
  readonly evidenceRefs: readonly IncrementalBriefEvidenceRef[];
  readonly filteredEvidenceCount: number;
  readonly summaryText: string;
}

export function buildBriefScopeKey(scope: IncrementalBriefScope): string {
  const project = scope.projectId.trim() || "default";
  const thread = scope.threadId.trim() || "default";
  const task = scope.taskId?.trim();
  return task ? `${project}::${thread}::${task}` : `${project}::${thread}`;
}

/**
 * 纯函数生成增量决策简报：零 I/O、零模型调用、严格按 scopeKey 与 allowedAccess 隔离过滤。
 */
export function buildIncrementalDecisionBrief(input: IncrementalBriefInput): IncrementalDecisionBrief {
  const scopeKey = buildBriefScopeKey(input.scope);
  const fromSeq = Number.isFinite(input.sinceSeq) && (input.sinceSeq as number) >= 0 ? (input.sinceSeq as number) : 0;
  const maxChanges = Math.max(1, Math.min(50, input.maxChanges ?? 12));
  const generatedAt = input.generatedAt ?? Date.now();
  const allowedSet = new Set<"read" | "write" | "governance">(
    input.allowedAccess ?? ["read", "write", "governance"],
  );

  const visibleEvidence: IncrementalBriefEvidenceRef[] = [];
  const visibleEvidenceIds = new Set<string>();
  let filteredEvidenceCount = 0;
  for (const ref of input.evidenceRefs) {
    const req = ref.requiredAccess ?? "read";
    if (!allowedSet.has(req)) {
      filteredEvidenceCount += 1;
      continue;
    }
    visibleEvidence.push(ref);
    visibleEvidenceIds.add(ref.id);
  }

  let latestSeq = fromSeq;
  const unseenChanges = input.changes
    .filter((change) => {
      if (change.seq > latestSeq) latestSeq = change.seq;
      return change.seq > fromSeq;
    })
    .sort((a, b) => a.seq - b.seq);

  const sanitizedDeltas = unseenChanges.slice(-maxChanges).map((change) =>
    change.evidenceRefId && !visibleEvidenceIds.has(change.evidenceRefId)
      ? { ...change, evidenceRefId: undefined }
      : change,
  );

  const sanitizedPending = input.pendingItems.map((item) =>
    item.evidenceRefId && !visibleEvidenceIds.has(item.evidenceRefId)
      ? { ...item, evidenceRefId: undefined }
      : item,
  );

  const hasUpdates = unseenChanges.length > 0 || sanitizedPending.length > 0;
  const parts: string[] = [];
  if (input.objective?.trim()) {
    parts.push(`目标：${input.objective.trim()}`);
  }
  if (unseenChanges.length > 0) {
    parts.push(`新增变化 ${unseenChanges.length} 项`);
  } else {
    parts.push("自上次查看以来无新增变化");
  }
  if (sanitizedPending.length > 0) {
    const blocking = sanitizedPending.filter((p) => p.severity === "blocking").length;
    parts.push(
      blocking > 0
        ? `待决定 ${sanitizedPending.length} 项（其中 ${blocking} 项阻塞）`
        : `待决定 ${sanitizedPending.length} 项`,
    );
  }
  if (visibleEvidence.length > 0) {
    parts.push(`可查看证据 ${visibleEvidence.length} 条`);
  }
  if (filteredEvidenceCount > 0) {
    parts.push(`已按当前权限隐藏 ${filteredEvidenceCount} 条引用`);
  }

  return {
    scopeKey,
    scope: input.scope,
    generatedAt,
    modelCallsTriggered: 0,
    fromSeq,
    latestSeq,
    ...(input.objective?.trim() ? { objective: input.objective.trim() } : {}),
    hasUpdates,
    deltaCount: unseenChanges.length,
    deltas: sanitizedDeltas,
    pendingItems: sanitizedPending,
    evidenceRefs: visibleEvidence,
    filteredEvidenceCount,
    summaryText: parts.join("；"),
  };
}
