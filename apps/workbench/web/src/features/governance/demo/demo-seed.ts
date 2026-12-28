import type { Governance } from "@calcite/contract";
import { governanceDomainKey } from "../../../lib/governance-view.ts";
import {
  assistantEndpoint,
  cloneValue,
  commanderEndpoint,
  OPEN_LIMITS,
  pickNode,
  workerEndpoint,
  type DemoGovernanceContext,
  type DemoOrderBundle,
} from "./demo-types.ts";

export interface DemoSeedTargets {
  ctx: DemoGovernanceContext;
  bundles: Map<string, DemoOrderBundle>;
  members: Governance.Member[];
  requests: Governance.RequestRecord[];
  balances: Map<string, Governance.Balance>;
  policies: Map<string, Governance.Policy>;
  previews: Map<string, Governance.View["previews"][string]>;
  nextOrderId: () => string;
}

export function addDemoMember(members: Governance.Member[], member: Governance.Member): void {
  if (members.some((candidate) => candidate.memberRef === member.memberRef)) return;
  members.push(member);
}

export function ensureDemoDomainMembers(
  ctx: DemoGovernanceContext,
  members: Governance.Member[],
  domain: Governance.Domain,
  commanderNode = pickNode(ctx.nodeUids(domain.rootGraphId), ["n_planner", "n_engineer", "n_root"]),
  workerNode = pickNode(ctx.nodeUids(domain.rootGraphId), ["n_engineer", "n_worker"]),
  judgeNode = pickNode(ctx.nodeUids(domain.rootGraphId), ["n_inspector", "n_judge"]),
): void {
  const domainKey = governanceDomainKey(domain);
  addDemoMember(members, {
    key: { ...domain, chamberPath: [], nodeUid: "n_assistant" },
    memberRef: `assistant:${domainKey}:thread-demo-1`,
    incarnation: `inc-assistant-${domainKey}`,
    owner: { kind: "assistant" },
    active: true,
  });
  addDemoMember(members, {
    key: { ...domain, chamberPath: [], nodeUid: commanderNode },
    memberRef: `commander:${domainKey}:${commanderNode}`,
    incarnation: `inc-${commanderNode}-1`,
    owner: { kind: "assistant" },
    commanderId: "C-01",
    active: true,
  });
  for (const [nodeUid, commanderId] of [[workerNode, "C-01"], [judgeNode, "C-01"]] as const) {
    addDemoMember(members, {
      key: { ...domain, chamberPath: [], nodeUid },
      memberRef: `worker:${domainKey}:${nodeUid}`,
      incarnation: `inc-${nodeUid}-1`,
      owner: { kind: "commander", commanderId },
      commanderId,
      active: true,
    });
  }
}

export function seedDemoGraph(
  targets: DemoSeedTargets,
  graphId: string,
  branchId: string,
  rich: boolean,
): void {
  const { ctx, bundles, members, requests, balances, policies, previews, nextOrderId } = targets;
  const domain: Governance.Domain = { rootGraphId: graphId, branchId };
  const uids = ctx.nodeUids(graphId);
  const commanderNode = pickNode(uids, ["n_planner", "n_engineer", "n_root"]);
  const workerNode = pickNode(uids, ["n_engineer", "n_worker", "n_planner"]);
  const judgeNode = pickNode(uids, ["n_inspector", "n_judge", "n_sink", "n_engineer"]);
  ensureDemoDomainMembers(ctx, members, domain, commanderNode, workerNode, judgeNode);
  const assistant = assistantEndpoint(domain, "thread-demo-1");
  const commander = commanderEndpoint(domain, commanderNode);
  const worker = workerEndpoint(domain, workerNode);

  const primaryId = nextOrderId();
  const primaryRevision = rich ? 4 : 1;
  const primaryReport: Governance.Report | undefined = rich
    ? {
        id: `report-${primaryId}`,
        orderId: primaryId,
        attempt: 1,
        seq: 2,
        basedOnRevision: primaryRevision,
        final: true,
        summary:
          "已补齐非法端口用例并通过本地测试；测试 15/15 通过，但文件 Diff 证据尚未附上。",
        proofs: [
          {
            criterionId: "c1",
            ref: "run-demo-1203#3",
            digest: "sha256:proof-tests-15-15",
            runId: "run-demo-1203",
          },
          {
            criterionId: "c2",
            ref: "artifacts/report.md",
            digest: "sha256:proof-no-todo",
          },
        ],
      }
    : undefined;
  const primary: Governance.Order = {
    id: primaryId,
    issuer: assistant,
    assignee: commander,
    attempt: 1,
    revision: primaryRevision,
    mode: "bounded",
    policyRevision: 1,
    ...(primaryReport ? { activeReportId: primaryReport.id } : {}),
    objective: rich
      ? "在端口校验模块补齐非法输入用例，并交质检逐条验收"
      : `完成 ${graphId} 的当前交付目标`,
    criteria: [
      { id: "c1", text: "测试全部通过" },
      { id: "c2", text: "无未处理 TODO" },
      { id: "c3", text: "文件 Diff 已复核" },
    ],
    limits: rich
      ? {
          costMicros: 2_000_000,
          maxNodes: 6,
          maxDepth: 3,
          parallelism: 2,
          maxAttempts: 3,
          maxIdleTurns: 4,
        }
      : { ...OPEN_LIMITS },
    deadlineMs: Date.now() + 24 * 60 * 60 * 1000,
    status: rich ? "awaiting_review" : "running",
    ...(rich ? { hold: "waiting" as const } : {}),
  };
  bundles.set(primaryId, {
    domain,
    order: primary,
    goals: [
      { id: "g1", title: rich ? "补齐非法端口用例" : "完成当前目标", status: rich ? "done" : "active" },
      { id: "g2", title: "通过质检复核", status: rich ? "active" : "pending" },
      { id: "g3", title: "交付最终报告", status: "pending" },
    ],
    steps: [
      {
        id: "s1",
        goalId: "g1",
        needs: [],
        expected: "新增 0 / 65536 / 负数 / 非数字四类用例",
        assignee: worker,
        status: rich ? "accepted" : "running",
        execution: { kind: "run", runId: "run-demo-1203", actionId: "act-gov-seed-1" },
      },
      {
        id: "s2",
        goalId: "g2",
        needs: ["s1"],
        expected: "质检逐条核对证据并给出结论",
        assignee: worker,
        status: rich ? "review" : "pending",
      },
      {
        id: "s3",
        goalId: "g3",
        needs: ["s2"],
        expected: "生成交付报告",
        assignee: commander,
        status: "pending",
      },
    ],
    ...(primaryReport ? { report: primaryReport } : {}),
  });
  policies.set(primaryId, {
    revision: 1,
    allowedPrefabIds: ["builtin:engineer", "builtin:inspector", "builtin:script-test"],
    allowCreation: true,
    allowDelegation: true,
    humanFinalReview: true,
  });
  if (rich) {
    balances.set(primaryId, {
      orderId: primaryId,
      authorized: 2_000_000,
      spent: 850_000,
      reserved: 300_000,
      available: 850_000,
    });
    previews.set("preview-gov-1", {
      digest: "sha256:preview-gov-1",
      changes: [
        "新增测试脚本节点 n_test_1（内置：测试脚本）",
        "新增工作边 n_engineer → n_test_1",
        "新增工作边 n_test_1 → n_inspector",
        "预计额外成本 $0.32，不改变现有成员的直属关系",
      ],
      estimatedMicros: 320_000,
      recovery: "拒绝后保持当前产线与预算不变；重新预演后需重新提交申请。",
    });
    const makeRequest = (
      id: string,
      input: Governance.RequestRecord["input"],
      digest: string,
    ): Governance.RequestRecord => ({
      id,
      orderId: primaryId,
      attempt: 1,
      revision: 1,
      requester: cloneValue(commander),
      recipient: "user",
      digest,
      state: "pending",
      input,
    });
    requests.push(
      makeRequest(
        "req-gov-budget",
        {
          kind: "budget",
          additionalMicros: 600_000,
          reason: "新增 200 条边界用例需要额外 $0.60 预算",
          stepId: "s1",
        },
        "sha256:req-gov-budget",
      ),
      makeRequest(
        "req-gov-permission",
        {
          kind: "permission",
          requestedPrefabIds: ["builtin:script-test"],
          reason: "补一个确定性测试脚本节点，先跑测试再交质检",
          stepId: "s2",
        },
        "sha256:req-gov-permission",
      ),
      makeRequest(
        "req-gov-graph",
        {
          kind: "graph",
          reason: "在工程师与质检之间插入测试脚本节点",
          previewRef: "preview-gov-1",
          expected: {
            version: 7,
            minorSeq: 0,
            hash: "sha256:preview-gov-1",
            authorityHash: "sha256:auth-7",
          },
        },
        "sha256:req-gov-graph",
      ),
      makeRequest(
        "req-gov-support",
        {
          kind: "support",
          question: "是否允许把单测超时从 15 分钟放宽到 25 分钟？",
          reason: "新增用例后本地测试耗时预计超过原超时",
          stepId: "s2",
        },
        "sha256:req-gov-support",
      ),
    );

    const acceptedId = nextOrderId();
    const accepted: Governance.Order = {
      id: acceptedId,
      issuer: assistant,
      assignee: commander,
      attempt: 1,
      revision: 5,
      mode: "bounded",
      policyRevision: 1,
      objective: "修复 IPv6 边界用例并完成验收",
      criteria: [
        { id: "c1", text: "IPv6 用例全部通过" },
        { id: "c2", text: "报告包含证据引用" },
      ],
      limits: {
        costMicros: 1_200_000,
        maxNodes: 4,
        maxDepth: 2,
        parallelism: 2,
        maxAttempts: 2,
        maxIdleTurns: 3,
      },
      deadlineMs: Date.now() - 60 * 60 * 1000,
      status: "accepted",
    };
    bundles.set(acceptedId, {
      domain,
      order: accepted,
      goals: [{ id: "g1", title: "修复 IPv6 边界", status: "done" }],
      steps: [
        {
          id: "s1",
          goalId: "g1",
          needs: [],
          expected: "补齐 IPv6 边界并提交证据",
          assignee: worker,
          status: "accepted",
        },
      ],
    });
    policies.set(acceptedId, {
      revision: 1,
      allowedPrefabIds: ["builtin:engineer", "builtin:inspector"],
      allowCreation: true,
      allowDelegation: false,
      humanFinalReview: true,
    });
    balances.set(acceptedId, {
      orderId: acceptedId,
      authorized: 1_200_000,
      spent: 700_000,
      reserved: 0,
      available: 500_000,
    });
  }
}
