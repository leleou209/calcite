/**
 * @calcite/copilot —— 精简增量治理回合提示渲染（Turn-1 上下文瘦身 60%+）。
 *
 * 设计原则：
 * - 状态块仅投影本轮可行动增量（当前目标、冻结标准、任务知识架指针/约束摘要、活跃与待办步骤、
 *   精简成员索引、待决申请、待批阅线程/待验收报告、最近 6 条可行动消息）；
 * - 剥离重复的 teamBrief.members、全量 missionBrief 复述、步骤内 delegationBrief/graphRevision、
 *   Endpoint 域重复字段与已完成历史详情（完整历史按需通过 governance_view 展开）；
 * - 附精悍的作战手册与 2 条 5 行级批派 JSON 范式（无硬编码预制件前缀）。
 */
import type { Governance as G } from "@calcite/contract";
import type { GovernanceTurnPromptInput } from "./types.ts";
import { isRecord } from "./validators.ts";
import { endpointLabel, sameEndpoint } from "./view-projection.ts";

const MAX_INLINE_MESSAGES = 6;
const MAX_STEP_EXPECTED = 160;
const MAX_SUMMARY = 240;

function trimText(value: string, max: number): string {
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function compactHandoffMission(state: G.OrderWrite): string[] | undefined {
  const lines: string[] = [];
  const { order, handoff } = state;
  if (order.blockedByDeadlineMs !== undefined) {
    const due = new Date(order.blockedByDeadlineMs);
    lines.push(`已因硬截止（${Number.isFinite(due.valueOf()) ? due.toISOString() : order.blockedByDeadlineMs}）暂停新派发`);
  }
  if (handoff && handoff.attempt === order.attempt) {
    if (handoff.note.strategy) lines.push(`总体方案 ${trimText(handoff.note.strategy, 200)}`);
    if (handoff.note.decision) lines.push(`上次决定 ${trimText(handoff.note.decision, 200)}`);
    if (handoff.note.next) lines.push(`上次拟办 ${trimText(handoff.note.next, 200)}`);
  } else if (handoff) {
    lines.push("已进入新一轮返工，旧决定见 governance_view(journal:true)");
  }
  return lines.length > 0 ? lines : undefined;
}

function compactAssigneeRef(step: G.Step, members: readonly G.Member[]): string | undefined {
  if (!("nodeUid" in step.assignee)) return undefined;
  const assignee = step.assignee;
  if (assignee.incarnation.startsWith("ephemeral:")) {
    return `ephemeral:${assignee.nodeUid}`;
  }
  const matched = members.find(
    (m) => m.key.nodeUid === assignee.nodeUid && m.incarnation === assignee.incarnation,
  );
  return matched?.memberRef ?? assignee.nodeUid;
}

function compactRequestInput(input: G.RequestRecord["input"]): Record<string, unknown> {
  if (input.kind === "budget") {
    return { kind: input.kind, additionalMicros: input.additionalMicros, reason: trimText(input.reason, 160) };
  }
  if (input.kind === "support") {
    return { kind: input.kind, question: trimText(input.question, 200), reason: trimText(input.reason, 140) };
  }
  if (input.kind === "permission") {
    return { kind: input.kind, requestedPrefabIds: input.requestedPrefabIds, reason: trimText(input.reason, 140) };
  }
  if (input.kind === "graph") {
    return { kind: input.kind, previewRef: input.previewRef, reason: trimText(input.reason, 160) };
  }
  return { kind: input.kind, reason: trimText(input.reason, 160) };
}

function compactMissionCabinet(cabinet: G.MissionCabinetInfo | undefined) {
  if (!cabinet) return undefined;
  return {
    cabinetRef: cabinet.cabinetRef,
    folderPath: cabinet.folderPath,
    ...(cabinet.writable !== undefined ? { writable: cabinet.writable } : {}),
    ...(cabinet.constraintsDigest ? { constraintsDigest: cabinet.constraintsDigest } : {}),
    ...(cabinet.constraintsExcerpt ? { constraintsExcerpt: trimText(cabinet.constraintsExcerpt, 220) } : {}),
  };
}

const ROOT_PLAYBOOK_CORE =
  "手册：画布已有子指挥且允许委派(或需分层协作)时，在plan中用成员`memberRef`并batch并行`delegate`给子指挥(由子指挥派临时工人)，严禁绕过指定子指挥；无子指挥的1–4独立模块用Depth-1临时工人(assigneeRef `ephemeral:<label>`+`runStep.target.ephemeral`互斥`ownedPaths`，不改画布)；" +
  "知识架SOP：(1)扇出前写契约至`missions/<orderId>/contracts.md`(2)派工传`vault://missions/<orderId>/contracts.md`(3)遇`@all`先更新`constraints.md`再重派；" +
  "验收铁律：凭真实`runId`/退出码/Diff(禁写根目录`delivery-evidence.txt`)、逐条核对criteria+`constraints.md`、最小返工最多2次后升级、同级先`governance_board_post`(`@sibling`)协商。";

const ROOT_PLAYBOOK_DELEGATE_RECIPE =
  `范式3(分层委派已有子指挥):{"actions":[{"action":"plan","args":{"goals":[{"id":"g1","title":"deliver"}],"steps":[{"id":"s_1","goalId":"g1","expected":"sub1","assigneeRef":"<commanderMemberRef1>"},{"id":"s_2","goalId":"g1","expected":"sub2","assigneeRef":"<commanderMemberRef2>"}]}},{"action":"delegate","args":{"stepId":"s_1","objective":"sub-obj1","criteria":[{"id":"c1","text":"crit1"}],"references":[{"source":"vault","ref":"missions/<orderId>/contracts.md"}]}},{"action":"delegate","args":{"stepId":"s_2","objective":"sub-obj2","criteria":[{"id":"c2","text":"crit2"}],"references":[{"source":"vault","ref":"missions/<orderId>/contracts.md"}]}}]}`;

const ROOT_PLAYBOOK_RECIPES =
  `范式1:{"actions":[{"action":"plan","args":{"goals":[{"id":"g1","title":"deliver"}],"steps":[{"id":"s_a","goalId":"g1","expected":"modA","assigneeRef":"ephemeral:a"},{"id":"s_b","goalId":"g1","expected":"modB","assigneeRef":"ephemeral:b"},{"id":"s_t","goalId":"g1","needs":["s_a","s_b"],"expected":"tests","assigneeRef":"ephemeral:t"}]}},{"action":"runStep","args":{"stepId":"s_a","target":{"ephemeral":{"prefabId":"<prefabId>","label":"a","ownedPaths":["src/a.ts"]}}}},{"action":"runStep","args":{"stepId":"s_b","target":{"ephemeral":{"prefabId":"<prefabId>","label":"b","ownedPaths":["src/b.ts"]}}}}]}\n` +
  `范式2:{"actions":[{"action":"reviewStep","args":{"stepId":"s_a","runId":"<runId>","decision":{"kind":"accept"}}},{"action":"runStep","args":{"stepId":"s_t","target":{"ephemeral":{"prefabId":"<prefabId>","label":"t","ownedPaths":["test/"]}}}}]}`;

/**
 * 治理回合的精简合成输入：人类可读要点 + 瘦身增量状态块；
 * 状态块只用于投影，不是授权依据——所有工具调用仍由 host 重新校验。
 */
export function renderGovernanceTurnPrompt(input: GovernanceTurnPromptInput): string {
  const { endpoint, claim, view } = input;
  const order = claim.state.order;
  const pendingRequests = claim.requests
    .filter((record) => record.state === "pending" &&
      record.recipient !== "user" && sameEndpoint(record.recipient, endpoint))
    .map((record) => ({
      id: record.id,
      revision: record.revision,
      orderId: record.orderId,
      attempt: record.attempt,
      requester: endpointLabel(record.requester),
      input: compactRequestInput(record.input),
    }));

  const childReports = claim.children
    .filter((child) => child.status === "awaiting_review" && child.activeReportId)
    .flatMap((child) => {
      const report = claim.reports.find((item) => item.id === child.activeReportId);
      if (!report) return [];
      const evidence = claim.childReports?.find(
        (item) => item.orderId === child.id && item.reportId === report.id,
      ) ?? view.reviewEvidenceByOrder?.[child.id];
      return [{
        orderId: child.id,
        attempt: child.attempt,
        revision: child.revision,
        report: {
          id: report.id,
          seq: report.seq,
          attempt: report.attempt,
          summary: trimText(report.summary, MAX_SUMMARY),
          final: report.final,
        },
        ...(evidence ? { evidence } : {}),
      }];
    });

  const rootReports = view.roots
    .filter((entry) => entry.order.status === "awaiting_review" &&
      sameEndpoint(entry.order.issuer, endpoint) && !sameEndpoint(entry.order.assignee, endpoint))
    .flatMap((entry) => {
      const pending = view.pending.find((item) => item.orderId === entry.order.id &&
        item.report.id === entry.order.activeReportId);
      return pending ? [{
        orderId: entry.order.id,
        attempt: entry.order.attempt,
        revision: entry.order.revision,
        report: {
          id: pending.report.id,
          seq: pending.report.seq,
          attempt: pending.report.attempt,
          summary: trimText(pending.report.summary, MAX_SUMMARY),
          final: pending.report.final,
        },
      }] : [];
    });

  const pendingChildThreads = (claim.pendingChildThreads ?? []).map((t) => {
    const entry = t.entries.find((e) => e.kind === "report" && e.id === t.latestReportId);
    return {
      orderId: t.orderId,
      threadId: t.threadId,
      latestReportId: t.latestReportId,
      latestKind: t.latestKind,
      ...(t.stepId ? { stepId: t.stepId } : {}),
      ...(entry?.kind === "report" ? { summary: entry.summary.slice(0, MAX_SUMMARY) } : {}),
    };
  });
  const returnedEscalations = claim.returnedEscalations ?? [];
  const referencedChildIds = new Set<string>();
  for (const step of claim.state.steps) {
    if (step.execution?.kind === "child") referencedChildIds.add(step.execution.orderId);
  }
  const compactChildren = claim.children
    .filter((child) =>
      !["cancelled", "superseded"].includes(child.status) || referencedChildIds.has(child.id),
    )
    .map((child) => ({
      id: child.id,
      status: child.status,
      attempt: child.attempt,
      revision: child.revision,
      activeReportId: child.activeReportId ?? null,
    }));

  const compactSteps = claim.state.steps.map((step) => {
    if (step.status === "accepted" || step.status === "void") {
      return {
        id: step.id,
        status: step.status,
        ...(step.execution ? { execution: step.execution } : {}),
      };
    }
    const assigneeRef = compactAssigneeRef(step, claim.members);
    return {
      id: step.id,
      goalId: step.goalId,
      status: step.status,
      ...(step.needs.length > 0 ? { needs: step.needs } : {}),
      expected: trimText(step.expected, MAX_STEP_EXPECTED),
      ...(assigneeRef ? { assigneeRef } : {}),
      ...(step.execution ? { execution: step.execution } : {}),
    };
  });

  const compactGoals = claim.state.goals.map((g) => ({
    id: g.id,
    title: trimText(g.title, 120),
    status: g.status,
  }));

  const compactMembers = claim.members.map((member) => ({
    memberRef: member.memberRef,
    nodeUid: member.key.nodeUid,
    commanderId: member.commanderId ?? null,
  }));

  const compactMessages = claim.messages.slice(-MAX_INLINE_MESSAGES).map((mail) => {
    const rawPayload: unknown = mail.payload;
    const payload = isRecord(rawPayload) ? rawPayload : undefined;
    const requirementText = payload?.kind === "requirement" && typeof payload.text === "string"
      ? trimText(payload.text, 200)
      : undefined;
    return {
      id: mail.id,
      ...(mail.orderId !== claim.ctx.orderId ? { orderId: mail.orderId } : {}),
      kind: payload?.kind === "requirement"
        ? "requirement"
        : payload && typeof payload.id === "string" &&
          (payload.orderId !== undefined || payload.requestId !== undefined)
          ? String(payload.id)
          : "message",
      ...(requirementText === undefined ? {} : { requirement: requirementText }),
    };
  });

  const missionCabinet = compactMissionCabinet(claim.missionCabinet ?? view.missionCabinet);
  const activeEphemeral = (claim.ephemeralWorkers ?? view.ephemeralWorkers ?? [])
    .filter((w) => w.status !== "retired")
    .map((w) => ({
      workerId: w.workerId,
      label: w.label,
      prefabId: w.prefabId,
      status: w.status,
      ...(w.stepId ? { stepId: w.stepId } : {}),
      ...(w.currentTool ? { currentTool: w.currentTool } : {}),
    }));

  const handoffMission = compactHandoffMission(claim.state);
  const compactTeam = claim.teamBrief
    ? {
        mode: claim.teamBrief.mode,
        parallelism: claim.teamBrief.parallelism,
        active: claim.teamBrief.active,
        queued: claim.teamBrief.queued,
        writeBlocked: claim.teamBrief.writeBlocked,
        ...(claim.teamBrief.creation !== undefined ? { creation: claim.teamBrief.creation } : {}),
        ...(claim.teamBrief.delegation !== undefined ? { delegation: claim.teamBrief.delegation } : {}),
      }
    : undefined;

  const state = {
    ...(compactTeam ? { team: compactTeam } : {}),
    claim: {
      orderId: claim.ctx.orderId,
      attempt: claim.ctx.attempt,
      revision: claim.ctx.revision,
      status: order.status,
      ...(order.hold ? { hold: order.hold } : {}),
      objective: order.objective,
      ...(handoffMission ? { mission: handoffMission } : {}),
      criteria: order.criteria,
      ...(order.requirements?.length ? { requirements: order.requirements } : {}),
      mode: order.mode,
      limits: order.limits,
      ...(order.deadlineMs !== undefined ? { deadlineMs: order.deadlineMs } : {}),
      ...(order.deadlineSource !== undefined ? { deadlineSource: order.deadlineSource } : {}),
      ...(order.blockedByDeadlineMs !== undefined ? { blockedByDeadlineMs: order.blockedByDeadlineMs } : {}),
      assignee: { kind: order.assignee.kind },
      goals: compactGoals,
      steps: compactSteps,
    },
    ...(missionCabinet ? { missionCabinet } : {}),
    ...(activeEphemeral.length ? { ephemeralWorkers: activeEphemeral } : {}),
    ...(claim.mountedCabinets?.length && !missionCabinet ? { mountedCabinets: claim.mountedCabinets } : {}),
    pendingRequests,
    ...(pendingChildThreads.length ? { pendingChildThreads } : {}),
    ...(returnedEscalations.length ? { returnedEscalations } : {}),
    childReports,
    rootReports,
    children: compactChildren,
    members: compactMembers,
    messages: compactMessages,
  };

  const threadId = endpoint.kind === "assistant" ? endpoint.threadId : "";
  const isInitialTurn = claim.state.steps.length === 0;
  const hasDelegatableCommanders =
    claim.members.some((m) => Boolean(m.commanderId)) && claim.teamBrief?.delegation !== false;
  return [
    `[治理回合] 助手根(${threadId}) · ${claim.ctx.orderId} #${claim.ctx.attempt}。当前任务见下块，常用工具与可展开入口见 governance_view / governance_dispatch_batch。`,
    ...((order.requirements?.length ?? 0) > 0
      ? [`追加需求：${order.requirements!.map((item) => item.text).join("；")}`]
      : []),
    "边界：宿主注入身份，每回合最多一次写入(只读/boardPost除外)，改图仅用governance_organize，自任根由用户签收；final 报告要求未验收步骤先完成或从计划中显式移除，验收前逐条核对冻结标准与证据(childReports/evidenceHint)。",
    ROOT_PLAYBOOK_CORE,
    ...(isInitialTurn && hasDelegatableCommanders ? [ROOT_PLAYBOOK_DELEGATE_RECIPE] : []),
    ...(isInitialTurn ? [ROOT_PLAYBOOK_RECIPES] : []),
    pendingRequests.length ? `待决申请(${pendingRequests.length})：${pendingRequests.map((r) => `${r.id}(${r.input.kind})`).join("、")}` : "",
    pendingChildThreads.length ? `待批阅交流(${pendingChildThreads.length})：按 latestReportId 批阅，全文见 governance_view。` : "",
    returnedEscalations.length ? `待回传答复(${returnedEscalations.length})：${returnedEscalations.map((e) => `${e.childOrderId}/${e.childThreadId ?? e.sourceId}`).join("、")}` : "",
    childReports.length ? `待验收子报告(${childReports.length})：${childReports.map((r) => `${r.orderId}/${r.report.id}`).join("、")}` : "",
    rootReports.length ? `待签收根报告(${rootReports.length})：${rootReports.map((r) => `${r.orderId}/${r.report.id}`).join("、")}` : "",
    "GOVERNANCE_TURN_STATE_BEGIN",
    JSON.stringify(state),
    "GOVERNANCE_TURN_STATE_END",
  ].filter(Boolean).join("\n");
}
