import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  missionBrief,
  type CompiledNodePlan,
  type Governance as G,
} from "@calcite/contract";
import {
  assertWritableCabinetPath,
  buildVaultTools,
  GlobalVaultStore,
  initJurisdictionCabinet,
  PiNodeExecutorV2,
  resolveGovernanceWritableCabinetFolders,
  type PiSessionCreateArgs,
  type PiSessionLike,
} from "@calcite/node-agent";
import { delegate, edit, reviewReport, submitReport } from "../../apps/daemon/src/governance/order.ts";
import { deriveThreads, pendingChildThreadsFor, pinEscalation, returnedEscalationsFor } from "../../apps/daemon/src/governance/threads.ts";
import type { Projection } from "../../apps/daemon/src/governance/store.ts";

const domain: G.Domain = { rootGraphId: "g-mr", branchId: "main" };
const cmd = (nodeUid: string): G.Endpoint => ({ ...domain, nodeUid, chamberPath: [], incarnation: "inc-" + nodeUid, kind: "commander" });
const criteria: G.Order["criteria"] = [{ id: "c1", text: "交付可验证功能" }];
const limits: G.Limits = { costMicros: 0, maxNodes: 16, maxDepth: 4, parallelism: 3, maxAttempts: 2, maxIdleTurns: 6 };

function makePair() {
  const parent: G.OrderWrite = {
    expectedRevision: 1,
    goals: [{ id: "g1", title: "总目标", status: "active" }],
    order: {
      id: "parent-1", revision: 2, attempt: 1, assignee: cmd("C1"),
      issuer: { ...domain, kind: "assistant", threadId: "root" },
      objective: "统筹模块交付", criteria, limits, deadlineMs: Date.now() + 600_000,
      status: "running", mode: "bounded", policyRevision: 1,
    },
    steps: [
      { id: "sub", goalId: "g1", needs: [], assignee: cmd("C2"), status: "ready", expected: "子模块实现" },
    ],
  };
  const { parent: p2, child } = delegate(parent, "sub", "child-1", "实现接口模块", criteria, { ...limits, maxDepth: 3 });
  const runningChild = edit(child);
  runningChild.order.status = "running";
  runningChild.goals = [{ id: "cg1", title: "实现与联调", status: "active" }];
  runningChild.steps = [
    { id: "s_impl", goalId: "cg1", needs: [], assignee: cmd("C2"), status: "ready", expected: "实现核心方案" },
    { id: "s_other", goalId: "cg1", needs: [], assignee: cmd("C2"), status: "ready", expected: "实现独立外围部分" },
  ];
  return { parent: p2, child: runningChild };
}

test("同一议题的进度和新问题不吞待办，已回传的答复在后续提问和返工时不复活",()=>{
  const {parent,child}=makePair();
  const state={orders:new Map([[parent.order.id,parent],[child.order.id,child]]),
    reports:new Map(),rulings:new Map(),requests:new Map(),resolutions:new Map()} as unknown as Projection;
  function post(id:string,kind:G.ReportKind="help") {
    const report:G.Report={id,orderId:child.order.id,seq:state.reports.size+1,attempt:child.order.attempt,
      final:false,kind,threadId:"design",summary:id,basedOnRevision:child.order.revision,proofs:[]};
    state.reports.set(id,report);
    return report;
  }
  const pending=()=>pendingChildThreadsFor(state,parent.order.id).map(t=>t.latestReportId);
  const replies=()=>returnedEscalationsFor(state,parent.order.id).map(r=>r.childReportId);
  const q1=post("q1");
  post("p1","progress");
  assert.deepEqual(pending(),["q1"]);
  const topic={orderId:child.order.id,threadId:"design"};
  const link=pinEscalation(state,parent.order.id,topic);
  assert.equal(link.reportId,"q1");
  post("q2");
  assert.deepEqual(pending(),["q1","q2"]);
  assert.throws(()=>pinEscalation(state,parent.order.id,topic),/唯一/);
  const target={orderId:q1.orderId,attempt:1,reportId:q1.id,reportSeq:q1.seq,expectedRevision:q1.basedOnRevision};
  state.rulings.set("q1",[{target,decision:{kind:"hold_escalated",reason:"待确认"}}]);
  state.requests.set("user",{id:"user",attempt:1,orderId:parent.order.id,revision:1,digest:"d",
    requester:parent.order.assignee,recipient:"user",state:"applied",
    input:{kind:"support",reason:"请确认",question:"q1",escalatedFrom:link}});
  state.resolutions.set("user",{requestId:"user",expectedRequestRevision:1,digest:"d",outcome:"answer",reason:"A"});
  assert.deepEqual(replies(),["q1"]);
  assert.deepEqual(pending(),["q2"]);
  state.rulings.get("q1")!.push({target,decision:{kind:"answer",reason:"A"}});
  assert.deepEqual(replies(),[]);
  post("q3");
  assert.deepEqual(replies(),[]);
  assert.deepEqual(pending(),["q2","q3"]);
  child.order.attempt++;
  post("q4");
  assert.deepEqual(pending(),["q4"]);
  assert.deepEqual(replies(),[]);
  assert.equal(deriveThreads(state).length,2);
});

test("第一阶段：五类交流行为与同线程多轮批阅不重建订单、不消耗返工次数", () => {
  const { parent, child } = makePair();
  const reports = new Map<string, G.Report>();
  const rulings = new Map<string, G.Ruling[]>();

  // 1. 进度汇报（progress）：无需证据、无需回复、保持 running
  const rProgress: G.Report = {
    id: "rep-prog", orderId: "child-1", attempt: 1, seq: 1,
    basedOnRevision: child.order.revision, final: false, kind: "progress",
    threadId: "th-prog", summary: "已完成前期调研，准备出方案", proofs: [],
  };
  const c1 = submitReport(child, rProgress);
  reports.set(rProgress.id, rProgress);
  assert.equal(c1.order.status, "running");
  assert.equal(c1.order.attempt, 1);

  // 2. 方案请示（proposal）：同线程首条
  const rProposal: G.Report = {
    id: "rep-prop", orderId: "child-1", attempt: 1, seq: 2,
    basedOnRevision: c1.order.revision, final: false, kind: "proposal",
    threadId: "th-arch", stepId: "s_impl", summary: "目前有两种实现方案，我倾向于 A", proofs: [],
  };
  const c2 = submitReport(c1, rProposal);
  reports.set(rProposal.id, rProposal);
  assert.equal(c2.order.status, "running");

  // 不允许用 accept 直接结单非最终请示
  assert.throws(() => reviewReport(c2, rProposal, {
    target: { orderId: "child-1", attempt: 1, reportId: rProposal.id, reportSeq: 2, expectedRevision: c2.order.revision },
    decision: { kind: "accept" },
  }, parent), /不能用 accept 结单/);

  // 3. 上级批阅（revise）并附带文件柜设计规范引用
  const ruling1: G.Ruling = {
    target: { orderId: "child-1", attempt: 1, reportId: rProposal.id, reportSeq: 2, expectedRevision: c2.order.revision },
    decision: {
      kind: "revise",
      reason: "考虑后续兼容性，采用 B，参考文件柜中的设计规范",
      references: [{ source: "vault", ref: "fileId://spec-001", purpose: "兼容性设计规范" }],
    },
  };
  const rev1 = reviewReport(c2, rProposal, ruling1, parent);
  rulings.set(rProposal.id, [ruling1]);
  assert.equal(rev1.child.order.status, "running");
  assert.equal(rev1.child.order.attempt, 1, "方案批改不应消耗正式返工次数");
  assert.equal(rev1.child.order.references?.some(r => r.ref === "fileId://spec-001"), true, "批阅附带引用必须合并入子单");

  // 4. 下属在同一线程续报冲突（help）
  const rHelp: G.Report = {
    id: "rep-help", orderId: "child-1", attempt: 1, seq: 3,
    basedOnRevision: rev1.child.order.revision, final: false, kind: "help",
    threadId: "th-arch", inReplyTo: rProposal.id, stepId: "s_impl",
    summary: "B 已推进，但发现规范与现有实现冲突", proofs: [],
  };
  const c3 = submitReport(rev1.child, rHelp);
  reports.set(rHelp.id, rHelp);

  // 5. 上级暂缓确认（hold_escalated）并指示先做其他部分
  const ruling2: G.Ruling = {
    target: { orderId: "child-1", attempt: 1, reportId: rHelp.id, reportSeq: 3, expectedRevision: c3.order.revision },
    decision: {
      kind: "hold_escalated",
      reason: "我向上级确认，你先完成其他部分",
      nextGuidance: "先推进 s_other 独立模块",
    },
  };
  const rev2 = reviewReport(c3, rHelp, ruling2, rev1.parent);
  rulings.set(rHelp.id, [ruling2]);
  assert.equal(rev2.child.order.status, "running");
  assert.equal(rev2.child.order.attempt, 1);

  // 6. 校验线程投影状态机
  const fakeProj = {
    orders: new Map([["parent-1", rev2.parent!], ["child-1", rev2.child]]),
    reports,
    rulings,
    requests: new Map(),
    resolutions: new Map(),
  } as unknown as Projection;
  const threads = deriveThreads(fakeProj);
  const progThread = threads.find(t => t.threadId === "th-prog");
  const archThread = threads.find(t => t.threadId === "th-arch");
  assert.equal(progThread?.status, "closed", "progress 汇报不产生待回复挂起");
  assert.equal(archThread?.status, "escalated", "hold_escalated 线程状态应为 escalated");
  assert.equal(archThread?.entries.length, 4, "同一线程保留两轮报告 + 两轮批阅完整上下文");
});

test("第三阶段：辖区文件柜可选模板初始化与治理回合写围栏（挂载柜可写、未挂载目录与越界路径严格拒绝）", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-phase3-vault-"));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const vault = new GlobalVaultStore(join(ws, "vault"));

  // 可选建柜：总指挥部不强制铺文档，前端辖区按需生成默认骨架，重复调用不覆盖已有内容
  const hq = initJurisdictionCabinet(vault, {
    folder: "方解石项目/总指挥部文件柜",
    title: "总指挥部文件柜",
    kind: "headquarters",
    graphId: "g1",
    seedDefaultDocs: false,
  });
  assert.equal(hq.createdDocs.length, 0, "seedDefaultDocs=false 时不强制创建全套文档");

  const fe = initJurisdictionCabinet(vault, {
    folder: "方解石项目/前端辖区文件柜",
    title: "前端辖区文件柜",
    kind: "jurisdiction",
    graphId: "g1",
    seedDefaultDocs: true,
    updatedBy: "FE-Lead",
  });
  assert.equal(fe.createdDocs.length, 4);
  vault.write({ path: `${fe.folder}/工作计划.md`, content: "# 自定义前端计划\n保留原内容" });
  const feAgain = initJurisdictionCabinet(vault, {
    folder: "方解石项目/前端辖区文件柜",
    title: "前端辖区文件柜",
    kind: "jurisdiction",
    graphId: "g1",
    seedDefaultDocs: true,
  });
  assert.equal(feAgain.cabinet.id, fe.cabinet.id);
  assert.equal(feAgain.createdDocs.length, 0);
  assert.match(vault.read(`${fe.folder}/工作计划.md`)!.content, /保留原内容/);

  // 路径围栏校验
  assert.equal(
    assertWritableCabinetPath(`${fe.folder}/开发日志.md`, [fe.folder]),
    `${fe.folder}/开发日志.md`,
  );
  assert.throws(() => assertWritableCabinetPath(`${hq.folder}/重要决策.md`, [fe.folder]), /不在本节点已挂载的可写辖区文件柜内/);
  assert.throws(() => assertWritableCabinetPath(`${fe.folder}/../总指挥部文件柜/重要决策.md`, [fe.folder]), /相对跳转段/);
  assert.throws(() => assertWritableCabinetPath("全局知识/越权写入.md", [fe.folder]), /不在本节点已挂载的可写辖区文件柜内/);

  // buildVaultTools 实测：挂载柜内可写，柜外拒写
  const fencedTools = buildVaultTools({ vault, agentLabel: "FE-Lead", readOnly: false, writableFolders: [fe.folder] });
  const writeTool = fencedTools.find(item => item.name === "vault_write")!;
  assert.ok(writeTool);
  await writeTool.execute("c1", { path: `${fe.folder}/待解决问题.md`, content: "# 冲突记录\n等待上级确认" } as never, undefined as never, undefined as never, undefined as never);
  assert.match(vault.read(`${fe.folder}/待解决问题.md`)!.content, /等待上级确认/);
  await assert.rejects(
    writeTool.execute("c2", { path: `${hq.folder}/重要决策.md`, content: "越权" } as never, undefined as never, undefined as never, undefined as never),
    /不在本节点已挂载的可写辖区文件柜内/,
  );

  // PiNodeExecutorV2：治理回合挂了 cabinetMounts 才暴露围栏写工具；未挂则严格只读
  const foldersWithMount = resolveGovernanceWritableCabinetFolders(
    { cabinetMounts: [fe.cabinet.id], toolMode: "readwrite" },
    vault,
  );
  assert.deepEqual(foldersWithMount, [fe.folder]);
  const foldersWithoutMount = resolveGovernanceWritableCabinetFolders(
    { cabinetMounts: [], toolMode: "readwrite" },
    vault,
  );
  assert.deepEqual(foldersWithoutMount, []);
  for (const toolMode of ["readonly","none"] as const) {
    for (const mode of [undefined,"readwrite","readonly","off"] as const) {
      assert.deepEqual(resolveGovernanceWritableCabinetFolders({
        toolMode, cabinetMounts: [fe.cabinet.id], knowledgeAccess:{vault:mode},
      }, vault), []);
    }
  }

  let capturedWithMount: PiSessionCreateArgs | undefined;
  const node: CompiledNodePlan = {
    uid: "FE-Lead",
    primitive: "worker",
    prefabId: "builtin:commander",
    execMode: "active",
    configHash: "fe-lead-hash",
    incoming: [],
    outgoing: [],
    barrierIncoming: [],
    rejectIncoming: [],
    rejectOutgoing: [],
    errorOutgoing: [],
    conditionalOutgoing: {},
    config: {
      label: "前端指挥官",
      persona: "前端负责人",
      toolMode: "readwrite",
      tools: ["read", "write", "bash"],
      cabinetMounts: [fe.cabinet.id],
      authority: { role: "commander", commanderId: "FE-Lead", level: 2 },
    } as CompiledNodePlan["config"],
  };
  const createExecutor = (node: CompiledNodePlan) => new PiNodeExecutorV2({
    node,
    ctx: { workspaceDir: ws, graphId: "g1", runId: "r-gov-cab", branchId: "main" },
    vault,
    governanceTurn: () => ({
      ctx: { actor: cmd("FE-Lead"), orderId: "o1", attempt: 1, lease: 1, revision: 1 },
      inbox: [],
      port: new Proxy({} as G.CommanderPort, { get: () => async () => ({}) }),
    }),
    sessionFactory: async (args) => {
      capturedWithMount = args;
      const fake: PiSessionLike = {
        subscribe: () => () => {},
        prompt: async () => {},
        sendUserMessage: async () => {},
        abort: async () => {},
        refreshContext: () => {},
        getLastAssistantText: () => "ok",
        getSessionStats: () => ({ tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
        getActiveToolNames: () => args.tools,
        dispose: () => {},
      };
      return fake;
    },
  });
  const ex = createExecutor(node);
  await ex.execute({ node, input: "", entry: 1, blackboardSlice: {}, cwd: ws });
  assert.ok(capturedWithMount);
  assert.ok(capturedWithMount!.tools.includes("vault_write"), "挂载辖区文件柜的指挥官应开放受控写工具");
  assert.ok(!capturedWithMount!.tools.includes("write") && !capturedWithMount!.tools.includes("bash"), "源码写与命令执行仍严格隔离");
  const renderedSystemPrompt = [
    capturedWithMount!.resourceLoader.getSystemPrompt() ?? "",
    ...capturedWithMount!.resourceLoader.getAppendSystemPrompt(),
  ].join("\n");
  assert.match(renderedSystemPrompt, /辖区文件柜与知识仓库（受控读写/);
  await ex.dispose();

  for (const mode of ["readonly", "none"] as const) {
    const restricted = { ...node, config: { ...node.config, toolMode: mode, tools: ["read"] } };
    const executor = createExecutor(restricted);
    const previousSession = capturedWithMount;
    try {
      await executor.execute({ node: restricted, input: "", entry: 1, blackboardSlice: {}, cwd: ws });
      assert.notEqual(capturedWithMount, previousSession, "应重新装配独立的治理会话");
      for (const tool of ["vault_write", "vault_append", "vault_kv_set"]) {
        assert.ok(!capturedWithMount.tools.includes(tool), mode + " 禁止激活 " + tool);
        assert.ok(!capturedWithMount.customTools.some(t => t.name === tool), mode + " 禁止装配 " + tool);
      }
    } finally {
      await executor.dispose();
    }
  }
});

test("第四阶段：missionBrief 恢复与持续统筹六问首屏摘要（目标/进度/待决定/待回传/等待确认/文件柜入口）", () => {
  const { parent } = makePair();
  parent.handoff = {
    revision: 2,
    attempt: 1,
    note: {
      strategy: "先锁定兼容接口，再并行推进前后端",
      decision: "采纳方案 B 以保护历史持久化日志",
      next: "等待助手确认规范冲突并推进外围步骤",
    },
  };
  const lines = missionBrief(parent, {
    pendingChildThreads: [{
      threadId: "th-arch", orderId: "child-1", attempt: 1, latestKind: "help",
      latestReportId: "rep-help", latestReportSeq: 3, status: "open",
      entries: [{ kind: "report", id: "rep-help", seq: 3, atRevision: 4, reportKind: "help", summary: "规范与现实现冲突", proofsCount: 0 }],
    }],
    returnedEscalations: [{
      fromOrderId: "parent-1", threadId: "esc-1", answer: "优先兼容现实现，补适配层",
      childOrderId: "child-1", childThreadId: "th-arch",
    }],
    ownThreads: [{
      threadId: "esc-2", orderId: "parent-1", attempt: 1, latestKind: "proposal",
      latestReportId: "rep-p2", latestReportSeq: 2, status: "escalated", entries: [],
    }],
    mountedCabinets: [{ id: "cab-hq", title: "总指挥部文件柜", folder: "方解石项目/总指挥部文件柜", writable: true }],
  });
  const text = lines.join("\n");
  assert.match(text, /总体方案 先锁定兼容接口/);
  assert.match(text, /上次决定与理由 采纳方案 B/);
  assert.match(text, /步骤已验收 0\/1/);
  assert.match(text, /待我决定（1）：child-1\/th-arch\[help\] 规范与现实现冲突/);
  assert.match(text, /上级已答复待回传（1）：子单 child-1\/th-arch ← 优先兼容现实现/);
  assert.match(text, /等待上级确认（1，其他无冲突步骤可继续）：esc-2\[上级确认中\]/);
  assert.match(text, /辖区文件柜入口：总指挥部文件柜（cabinetId:\/\/cab-hq，目录 方解石项目\/总指挥部文件柜，可写）/);
});
