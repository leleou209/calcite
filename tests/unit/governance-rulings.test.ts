import { test } from "node:test";
import assert from "node:assert/strict";
import type { Governance as G } from "@calcite/contract";
import { delegate, edit, reviewReport, submitReport } from "../../apps/daemon/src/governance/order.ts";

const domain = { rootGraphId: "g", branchId: "main" };
const actor = (nodeUid: string): G.Endpoint => ({ ...domain, nodeUid, chamberPath: [], incarnation:"1",kind:"commander" });
const criteria = [{ id:"e", text:"可复核的成果" }];
const limits = { costMicros: 300, maxNodes: 4, maxDepth: 3, parallelism: 2, maxAttempts: 2, maxIdleTurns: 3 };
function setup() {
  const current: G.OrderWrite = {
    expectedRevision: 6, goals: [{id:"g",title:"check",status:"active"}],
    order: { id:"A", revision:7, attempt:1, assignee:actor("A"), issuer:{...domain,kind:"assistant",threadId:"root"},
      objective:"review", criteria, limits, deadlineMs: 10000, status:"running", mode:"bounded",policyRevision:1 },
    steps: [
      {id:"p2",goalId:"g",needs:[],assignee:actor("B"),status:"accepted",expected:"b"},
      {id:"p3",goalId:"g",needs:[],assignee:actor("C"),status:"ready",expected:"c"},
      {id:"p4",goalId:"g",needs:["p2","p3"],assignee:actor("A"),status:"pending",expected:"all"},
    ],
  };
  const { parent, child } = delegate(current,"p3","C","check",criteria,{...limits,maxDepth:2});
  const running = edit(child);
  running.order.status = "running";
  return { current, parent, running };
}
function final(state: G.OrderWrite, seq: number) {
  const report: G.Report = { id:"r"+seq, seq, basedOnRevision:state.order.revision, orderId:"C",
    summary:"proof", final:true, attempt:state.order.attempt, proofs:[{criterionId:"e",ref:"p",digest:"h"}] };
  const waiting = submitReport(state, report);
  const target: G.ReviewTarget = { orderId:"C", reportId:report.id, reportSeq:seq, attempt:report.attempt,
    expectedRevision:waiting.order.revision };
  return { waiting, report, target };
}
function withAcceptedRun(state: G.OrderWrite, runId: string): G.OrderWrite {
  const next = edit(state);
  next.steps.push({id:"run-"+runId, goalId:"g", needs:[], expected:"run", assignee:actor("C"),
    status:"accepted", execution:{kind:"run", runId, actionId:"action-"+runId}});
  return next;
}
const accept: G.Decision = {kind:"accept"};
const rework: G.Decision = {kind:"rework",reason:"补文件位置",criterionIds:["e"]};

test("C rework then supplement invalidates older reports without charging B again", () => {
  const {current,parent,running} = setup();
  assert.equal(current.steps[1].status,"ready");
  assert.equal(parent.order.revision,8);
  assert.throws(() => delegate(parent,"p3","other","check",criteria,limits));
  const r1 = final(running,1);
  const retry = reviewReport(r1.waiting,r1.report,{target:r1.target,decision:rework},parent);
  assert.equal(retry.child.order.attempt,2);
  assert.equal(retry.parent!.steps[2].status,"pending");
  const r2 = final(retry.child,2);
  assert.throws(() => reviewReport(r2.waiting,r1.report,{target:r1.target,decision:accept},retry.parent));
  const more = reviewReport(r2.waiting,r2.report,{target:r2.target,decision:{...rework,kind:"supplement"}},retry.parent);
  assert.equal(more.child.order.attempt,2);
  const r3 = final(more.child,3);
  assert.throws(() => reviewReport(r3.waiting,r2.report,{target:r2.target,decision:accept},more.parent));
  const done = reviewReport(r3.waiting,r3.report,{target:r3.target,decision:accept},more.parent);
  assert.equal(done.child.order.status,"accepted");
  assert.deepEqual(done.parent!.steps.map(s=>s.status),["accepted","accepted","ready"]);
  assert.throws(() => reviewReport(done.child,r3.report,{target:r3.target,decision:accept},done.parent));
  const capped = reviewReport(r3.waiting,r3.report,{target:r3.target,decision:rework},more.parent);
  assert.equal(capped.child.order.hold,"blocked");
  assert.equal(capped.child.order.attempt,2);
});

test("progress is not acceptance; missing proof and active work block final reports", () => {
  const { running } = setup();
  const progressed = withAcceptedRun(running,"run-g-1");
  const progress: G.Report = { id:"rp", seq:1, basedOnRevision:progressed.order.revision, orderId:"C",
    summary:"progress", final:false, attempt:1, proofs:[{criterionId:"e",ref:"run-g-1",digest:"h"}] };
  assert.equal(submitReport(progressed,progress,{priorReports:[]}).order.status,"running");
  const { report } = final(running,1);
  assert.throws(() => submitReport(running,{...report,proofs:[]}), /缺少验收证据/);
  running.steps.push({id:"p",goalId:"g",needs:[],expected:"x",assignee:actor("C"),status:"running"});
  assert.throws(() => submitReport(running,report), /未验收/);
});

test("non-final communication kinds (progress/proposal/help/milestone) allow multi-round discussion without forced proofs while final stays strict", () => {
  const { running } = setup();
  const withRun = withAcceptedRun(running,"run-1");
  const state = edit(withRun);
  state.steps.push({id:"s2",goalId:"g",needs:[],expected:"next",assignee:actor("C"),status:"ready"});
  // 方案请示 / 进度汇报无需强制携带新增证据，且保持 running 不锁死其他步骤。
  const proposal: G.Report = { id:"r1", seq:1, basedOnRevision:state.order.revision, orderId:"C",
    summary:"有两种方案，倾向 A", final:false, kind:"proposal", threadId:"th-1", attempt:1, proofs:[] };
  const afterProp = submitReport(state,proposal,{priorReports:[]});
  assert.equal(afterProp.order.status,"running");
  // 同线程后续补充求助无需新建订单、也不受旧版“重复非最终报告”限制。
  const followUp: G.Report = { id:"r2", seq:2, basedOnRevision:afterProp.order.revision, orderId:"C",
    summary:"按 B 实现后发现与现有实现冲突", final:false, kind:"help", threadId:"th-1", inReplyTo:"r1", attempt:1, proofs:[] };
  const afterHelp = submitReport(afterProp,followUp,{priorReports:[proposal]});
  assert.equal(afterHelp.order.status,"running");
  // kind 与 final 冲突必须显式拒绝。
  assert.throws(() => submitReport(afterHelp, { ...followUp, id:"r-bad", seq:3, basedOnRevision:afterHelp.order.revision, final:true }),
    /冲突/);
  // 全部步骤 accepted 后，final 报告正常进入 awaiting_review。
  const allDone = edit(afterHelp);
  allDone.steps.find(step=>step.id==="s2")!.status = "accepted";
  allDone.steps.find(step=>step.id==="s2")!.execution = {kind:"run",runId:"run-3",actionId:"action-run-3"};
  const finalReport: G.Report = { id:"r4", seq:3, basedOnRevision:allDone.order.revision, orderId:"C",
    summary:"最终交付", final:true, kind:"final", attempt:1, proofs:[{criterionId:"e",ref:"run-1",digest:"h"}] };
  const waiting = submitReport(allDone,finalReport,{priorReports:[proposal,followUp]});
  assert.equal(waiting.order.status,"awaiting_review");
  assert.equal(waiting.order.activeReportId,"r4");
});

test("every proof must match frozen criteria: an extra unfamiliar id rejects the whole report, while duplicate evidence for one criterion stays legal", () => {
  const { running } = setup();
  const before = structuredClone(running);
  const { report } = final(running,1);
  const ghost: G.Report = {
    ...report,
    proofs: [...report.proofs,{criterionId:"ghost",ref:"p2",digest:"h2"}],
  };
  assert.throws(() => submitReport(running,ghost), /不属于冻结验收标准|ghost/);
  assert.deepEqual(running,before,"被拒绝的报告不能改变待审版本");
  assert.equal(running.order.status,"running");
  assert.equal(running.order.activeReportId,undefined);

  const multi: G.Report = {
    ...report,
    proofs: [
      {criterionId:"e",ref:"p1",digest:"h1"},
      {criterionId:"e",ref:"p2",digest:"h2"},
      {criterionId:"e",ref:"p3",digest:"h3"},
    ],
  };
  const waiting = submitReport(running,multi);
  assert.equal(waiting.order.status,"awaiting_review");
  assert.equal(waiting.order.activeReportId,multi.id);
  assert.equal(waiting.order.revision,before.order.revision+1);
  assert.equal(multi.proofs.length,3,"同一标准允许多份有效证据");
});

test("G23：final 不再把 pending 且无 execution 的步骤自动置 void，未验收步骤必须由计划显式移除", () => {
  const { running } = setup();
  const state = edit(running);
  state.goals = [{ id:"g", title:"check", status:"active" }];
  state.steps = [
    { id:"run-1", goalId:"g", needs:[], expected:"可复核的成果", assignee:actor("C"),
      status:"accepted", execution:{kind:"run",runId:"run-1",actionId:"action-1"} },
    { id:"s3", goalId:"g", needs:[], expected:"交叉契约复核", assignee:actor("C"), status:"pending" },
  ];
  const report: G.Report = { id:"rf", seq:1, basedOnRevision:state.order.revision, orderId:"C",
    summary:"final 汇总", final:true, attempt:1,
    proofs:[{criterionId:"e",ref:"run-1",digest:"h"}] };
  const before = structuredClone(state);
  assert.throws(() => submitReport(state, report, { priorReports:[] }), /还有步骤未验收.*s3/);
  assert.deepEqual(state, before, "被拒绝的 final 不得改写步骤或把未完成工作置 void");
  assert.equal(state.steps.find(step=>step.id==="s3")!.status, "pending");

  // 模型显式重组计划（移除未开工步骤）后才允许 final。
  const withoutS3 = edit(state);
  withoutS3.steps = withoutS3.steps.filter(step=>step.id!=="s3");
  const waiting = submitReport(withoutS3, {...report, basedOnRevision: withoutS3.order.revision}, { priorReports:[] });
  assert.equal(waiting.order.status, "awaiting_review");
  assert.equal(waiting.order.activeReportId, "rf");
  assert.equal(waiting.goals[0].status, "done");
});

test("A15：已有 execution 的未验收步骤仍拒绝 final", () => {
  const { running } = setup();
  const state = edit(running);
  state.steps = [
    { id:"run-1", goalId:"g", needs:[], expected:"可复核的成果", assignee:actor("C"),
      status:"accepted", execution:{kind:"run",runId:"run-1",actionId:"action-1"} },
    { id:"s3", goalId:"g", needs:[], expected:"交叉契约复核", assignee:actor("C"),
      status:"review", execution:{kind:"run",runId:"run-2",actionId:"action-2"} },
  ];
  const report: G.Report = { id:"rf", seq:1, basedOnRevision:state.order.revision, orderId:"C",
    summary:"final 汇总", final:true, attempt:1,
    proofs:[{criterionId:"e",ref:"run-1",digest:"h"}] };
  assert.throws(() => submitReport(state, report, { priorReports:[] }), /还有步骤未验收/);
});

test("A15：覆盖不足时 pending 无 execution 步骤同样不会被 void 掉", () => {
  const { running } = setup();
  const state = edit(running);
  state.steps = [
    { id:"c2", goalId:"g", needs:[], expected:"另一条没有证据的标准", assignee:actor("C"), status:"pending" },
  ];
  const report: G.Report = { id:"rf", seq:1, basedOnRevision:state.order.revision, orderId:"C",
    summary:"final 汇总", final:true, attempt:1,
    proofs:[{criterionId:"e",ref:"run-1",digest:"h"}] };
  assert.throws(() => submitReport(state, report, { priorReports:[] }), /还有步骤未验收.*c2/);
  assert.equal(state.steps[0]!.status, "pending");
});
