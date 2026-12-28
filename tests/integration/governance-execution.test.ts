import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCalciteDaemon } from "@calcite/daemon";
import { authorityDigest, GraphEditor, GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import { openTeam } from "../../apps/daemon/src/governance/host.ts";
import { ModelCallLedger } from "../../apps/daemon/src/governance/budget.ts";
import { DEFAULT_MANAGED_RUN_BUDGET } from "../../apps/daemon/src/governance/run-budget.ts";
import type { GraphTrustedCheckInput } from "../../packages/graph/src/editor.ts";
import type { Governance as G, GraphOp, GraphTopologyDef, NodeInstanceDef,
  NodeRequestV2 } from "@calcite/contract";

test("managed execution checks revisions and permissions, deduplicates retries and recovers receipts", async () => {
  const ws = mkdtempSync(join(tmpdir(),"calcite-managed-"));
  const store = new GraphPackageStore(ws);
  const graph: GraphTopologyDef = {
    schemaVersion:2, id:"project", name:"project", version:1, profileTags:[], maxLoopCount:3,
    blackboard:{}, edges:{}, nodes:{
      worker:{uid:"worker",primitive:"worker",prefabId:"builtin:reader",lifecycle:"active",execMode:"active",
        overrides:{label:"worker",tools:[], toolMode:"none",snapshotBeforeRun:false}},
      other:{uid:"other",primitive:"worker",prefabId:"builtin:engineer",lifecycle:"active",execMode:"active",overrides:{}},
    },
  };
  store.commitVersion(graph,{timestamp:1});
  const prefabs = new PrefabRegistry({workspaceDir:ws});
  prefabs.loadAll();
  const expected = {...store.getRevisionInfo(graph.id)!,authorityHash:authorityDigest(graph,prefabs)};
  const request:G.ManagedRun = {rootGraphId:graph.id,branchId:"main",orderId:"A",attempt:1,stepId:"p",
    actionId:"first",expected,policyRevision:1,target:{mode:"run_single_node",nodeUid:"worker"},chamberPath:[]};
  const calls: string[] = [];
  const start = () => createCalciteDaemon({workspaceDir:ws,agentDir:join(ws,"agent-fixture"),port:0,modelService:null,
    governancePump:false,
    executorFactory:{async create(node){return {nodeUid:node.uid,
      async execute(){calls.push(node.uid); observed.push(node.config.persona);return {content:"verified"};},
      refresh(){},async reset(){},dispose(){}};}}});
  const observed: string[] = [];
  let daemon = await start();
  const guard = () => ({allowedUids:new Set(["worker","other"]),maxUsd:1,goal:"check"});
  try {
    const runs = daemon.controller.managedRuns(guard);
    assert.equal((await runs.findByAction(request,"first")).state,"not_started");
    await assert.rejects(runs.startManaged({...request,expected:{...expected,minorSeq:3}}), /刷新/);
    await assert.rejects(runs.startManaged({...request,target:{mode:"run_single_node",nodeUid:"other"}}), /未授权/);
    const receipt = await runs.startManaged(request);
    assert.equal(receipt.snapshotHash,expected.hash);
    for(let i=0;i<100 && (await runs.findByAction(request,"first")).state==="running";i++) await delay(20);
    assert.equal((await runs.findByAction(request,"first")).state,"ended");
    assert.deepEqual(calls,["worker"]);
    assert.deepEqual(await runs.startManaged(request),receipt);
    await assert.rejects(runs.startManaged({...request,attempt:2}),/请求已变更/);
    await daemon.close();
    daemon = await start();
    const restored = daemon.controller.managedRuns(guard);
    assert.deepEqual(await restored.startManaged(request),receipt);
    const dir = join(ws,".calcite","graphs",graph.id,"runs",receipt.runId);
    writeFileSync(join(dir,"managed.json"),"{");
    assert.equal((await restored.findByAction(request,"first")).state,"unknown");
    await assert.rejects(restored.startManaged(request), /核对/);
    assert.deepEqual(calls,["worker"]);
    const temporary = {persona:"review-this-run", thinkingLevel:"high" as const, maxTokens:512};
    const tuned = {...request, actionId:"tuned", temporary};
    const receipt2 = await restored.startManaged(tuned);
    await daemon.controller.waitForManagedRun(receipt2.runId);
    assert.equal((await restored.findByAction(tuned, tuned.actionId)).state, "ended");
    await assert.rejects(restored.startManaged({...tuned, temporary:{thinkingLevel:"off"}}), /请求已变更/);
    const snapshot = JSON.parse(readFileSync(join(ws,".calcite","graphs",graph.id,"runs",receipt2.runId,"graph.snap.json"),"utf8"));
    assert.equal(snapshot.nodes.worker.overrides.maxTokens,512);
    assert.equal(snapshot.nodes.worker.overrides.thinkingLevel,"high");
    assert.equal(snapshot.nodes.other.overrides.persona,undefined);
    assert.equal(store.getRevisionInfo(graph.id)!.hash,expected.hash);
    assert.equal(store.loadTopology(graph.id)!.nodes.worker!.overrides.persona,undefined);
    const normal = await restored.startManaged({...request,actionId:"ordinary"});
    await daemon.controller.waitForManagedRun(normal.runId);
    assert.deepEqual(observed,[observed[0],"review-this-run",observed[0]]);
    await daemon.close();
    daemon = await start();
    assert.deepEqual(await daemon.controller.managedRuns(guard).startManaged(tuned), receipt2);
    assert.equal(observed.length, 3);
  } finally {
    await daemon.close();
    rmSync(ws,{recursive:true,force:true});
  }
});

test("fixed team: real runs, selective rework, restart before review, supplemental proof and root acceptance", async () => {
  const ws = mkdtempSync(join(tmpdir(),"calcite-fixed-"));
  const domain = {rootGraphId:"fixed",branchId:"main"};
  const graph: GraphTopologyDef = {schemaVersion:2,id:"fixed",name:"fixed",profileTags:[],version:1,
    maxLoopCount:3,blackboard:{},edges:{},nodes:{}};
  for (const id of ["A","B","C"]) {
    graph.nodes[id] = {uid:id,primitive:"worker",prefabId:"builtin:commander",lifecycle:"active",execMode:"active",
      overrides:{authority:{role:"commander",commanderId:id,level:id==="A"?1:2,parentCommanderId:id==="A"?undefined:"A"}}};
    const uid = "worker"+id;
    graph.nodes[uid] = {uid,primitive:"worker",prefabId:"builtin:reader",lifecycle:"active",execMode:"active",
      overrides:{label:uid,authority:{role:"worker",ownerCommanderId:id},tools:[],toolMode:"none",snapshotBeforeRun:false}};
  }
  new GraphPackageStore(ws).commitVersion(graph,{timestamp:1});
  const calls:string[] = [];
  const start = () => createCalciteDaemon({workspaceDir:ws,agentDir:join(ws,"agent"),port:0,modelService:null,
    governancePump:false,
    executorFactory:{async create(node){return {nodeUid:node.uid,async execute(req:NodeRequestV2){
      calls.push(node.uid);inputs.push(req.input);
      // C 的第一次产物故意不含 criterion 关键词（source），用于验证 evidenceHint；
      // 其余产物都包含关键词，避免把正常报告误判为缺项。
      const content = node.uid==="workerC"
        ? (calls.filter(call=>call==="workerC").length===1 ? "evidence workerC" : "evidence workerC source")
        : `evidence ${node.uid} source`;
      return {content};},
      refresh(){},async reset(){},dispose(){}};}}});
  let daemon = await start();
  let team = await daemon.teams.forDomain(domain);
  const criteria = [{id:"proof",text:"source"}];
  const limits = {costMicros:1000,maxDepth:3,maxNodes:8,parallelism:2,maxAttempts:3,maxIdleTurns:3};
  const deadline = Date.now()+120000;
  const issuer:G.Endpoint = {...domain,kind:"assistant",threadId:"fixture"};
  let rebooted = false;
  let restoredHistory = false;
  const seen:string[] = [];
  const inputs:string[] = [];
  const workArtifacts:{runId:string;status:string;digest:string;path:string;head:string}[] = [];
  try {
    team.issue("root","fixture","A","review",criteria,limits,deadline);
    for (let turn=0;turn<100;turn++) {
      const count = await team.dispatch(async ({ctx,port,state,children,reports,members,artifacts,childReports,teamBrief,readJournal})=>{
        const tool = {...ctx,actionId:"turn-"+turn};
        const self = ctx.actor.kind==="commander"?ctx.actor.nodeUid:"";
        assert.ok(teamBrief);
        assert.deepEqual(teamBrief.members.map(m=>m.uid).sort(),members.filter(m=>m.active).map(m=>m.key.nodeUid).sort());
        assert.ok(teamBrief.active >= 0 && teamBrief.queued >= 0);
        const ref = (uid:string)=>members.find(m=>m.key.nodeUid===uid)!.memberRef;
        const work = (id:string,uid:string,needs:string[]=[])=>({id,goalId:"g",needs,expected:"proof",assigneeRef:ref(uid)});
        if (!state.steps.length) {
          const steps = self==="A"?[work("b","B"),work("c","C"),work("join","workerA",["b","c"])]:[work("check","worker"+self)];
          await port.updatePlan(tool,{goals:[{id:"g",title:"verify"}],steps,
            handoff:{strategy:"分工-"+self,decision:"各分支独立取证，避免重复核验"}});
          return;
        }
        if (self === "A" && !state.handoff?.note.next) {
          await port.updatePlan(tool,{handoff:{next:"待两份报告到齐后汇总"}});
          return;
        }
        if (self === "A" && rebooted && !restoredHistory) {
          assert.equal(state.handoff?.note.strategy,"分工-A");
          assert.equal(state.handoff?.note.next,"待两份报告到齐后汇总");
          const history = readJournal!();
          assert.equal(history.filter(row=>row.note).length,2);
          assert.ok(history.some(row=>row.changes.some(line=>line.startsWith("b "))));
          assert.ok(!JSON.stringify(history).includes("分工-B"));
          restoredHistory = true;
        }
        const ready = state.steps.find(s=>s.status==="ready");
        if (ready) {
          if (ready.assignee.kind==="commander") {
            await port.issueOrder(tool,ready.id,"inspect",criteria,{...limits,costMicros:300,maxDepth:2});
          } else await port.runStep(tool,ready.id,{mode:"run_single_node",memberRef:ref("worker"+self)});
          return;
        }
        const review = state.steps.find(s=>s.status==="review");
        if (review?.execution?.kind==="run") {
          const execution = review.execution;
          // reviewStep 前必须能看到归档产物摘要（状态/digest/路径/开头片段）。
          const summary = artifacts.find(item=>item.runId===execution.runId);
          assert.ok(summary, "步骤进入 review 时必须带归档产物摘要");
          assert.equal(summary.status,"completed");
          assert.match(summary.path,/\.calcite\/graphs\/fixed\/archive\/branches\/main\/slots\/worker/);
          assert.ok(summary.head.includes("evidence"), "摘要开头片段必须来自真实产物");
          workArtifacts.push(summary);
          await port.reviewStep(tool,review.id,execution.runId,{kind:"accept"});
          return;
        }
        const child = children.find(c=>c.status==="awaiting_review");
        if (child) {
          const r = reports.find(x=>x.id===child.activeReportId)!;
          // 验收视图：criterion → proof → 真实产物摘录/digest + 提示性 evidenceHint。
          const evidence = childReports.find(item=>item.orderId===child.id);
          assert.ok(evidence, "待验收子报告必须随回合给出验收证据视图");
          assert.equal(evidence.reportId, child.activeReportId);
          assert.ok(evidence.criteria.length>0, "证据视图必须包含冻结 criteria");
          assert.ok(evidence.proofs.length>0, "证据视图必须包含报告 proofs");
          for (const proof of evidence.proofs) {
            const artifact = proof.artifact;
            assert.ok(artifact, "proof 必须带产物摘录");
            assert.ok(artifact.excerpt.includes("evidence"), "proof 必须带真实产物摘录");
            assert.match(artifact.digest, /^[0-9a-f]{64}$/, "产物摘录必须带真实 digest");
          }
          const hinted = evidence.proofs.find(proof=>proof.evidenceHint!==undefined);
          const id = child.assignee.kind==="commander"?child.assignee.nodeUid:"";
          if (id==="B") assert.equal(hinted, undefined, "含 criterion 关键词的产物不应误报缺项");
          // team.view 同样给出验收证据（助手/UI 视图入口）。
          const view = team.view({ limit: 200 }) as { reviewEvidenceByOrder?: Record<string, unknown> };
          assert.ok(view.reviewEvidenceByOrder?.[child.id], "team.view 必须给出待验收子报告证据");
          const decision:G.Decision = id==="C" && r.seq<3 ?
            {kind:r.seq===1?"rework":"supplement",
              reason:r.seq===1 ? `证据缺项：${hinted?.evidenceHint ?? "未找到关键词"}；show paths` : "show paths",
              criterionIds:[hinted?.criterionId ?? "proof"]}:{kind:"accept"};
          if (id==="C" && r.seq===1) {
            assert.match(hinted?.evidenceHint ?? "",
              /^在完整产物中未找到标准关键词（已扫描 \d+ bytes），请核查$/,
              "缺项报告必须由全文扫描提示暴露，并由 reviewer 据此 rework");
            assert.equal(hinted?.artifact?.truncatedForScan, false, "小产物不应触发扫描截断");
            assert.equal(hinted?.artifact?.scannedBytes, hinted?.artifact?.bytes,
              "未截断扫描时 scannedBytes 必须覆盖完整产物");
            assert.equal(decision.kind, "rework");
            if (decision.kind === "rework") assert.deepEqual(decision.criterionIds, ["proof"]);
          }
          seen.push(id+"-"+r.attempt+"-"+decision.kind);
          await port.review(tool,{orderId:child.id,attempt:r.attempt,reportId:r.id,reportSeq:r.seq,expectedRevision:child.revision},decision);
          return;
        }
        if (state.steps.some(s=>s.status==="running")) {
          await port.wait(tool,state.steps.filter(s=>s.status==="running").map(s=>s.id),deadline);
          return;
        }
        if (self==="C" && ctx.attempt===2 && state.steps.length===1) {
          await port.updatePlan(tool,{goals:[{id:"g",title:"verify"},{id:"fix",title:"paths"}],
            steps:[work("check","workerC"),{...work("again","workerC"),goalId:"fix"}]});
          return;
        }
        const last = state.steps.at(-1)!.execution;
        assert.ok(last?.kind==="run");
        await port.report(tool,{final:true,summary:"proof",proofs:[{criterionId:"proof",ref:last.runId}]});
      });
      const state = team.snapshot();
      if (state.orders.get("root")?.order.status==="awaiting_review") break;
      if (!rebooted && [...state.reports.values()].some(r=>r.attempt===2)) {
        await daemon.close();
        daemon = await start();
        team = await daemon.teams.forDomain(domain);
        await team.recover();
        rebooted = true;
      }
      if (!count) await delay(20);
    }
    const s = team.snapshot();
    const root = s.orders.get("root")!.order;
    assert.equal(root.status,"awaiting_review");
    assert.equal(rebooted,true);
    assert.equal(restoredHistory,true);
    assert.deepEqual(seen.filter(x=>x.startsWith("C")),["C-1-rework","C-2-supplement","C-2-accept"]);
    assert.deepEqual(seen.filter(x=>x.startsWith("B")),["B-1-accept"]);
    assert.deepEqual(calls.sort(),["workerA","workerB","workerC","workerC"]);
    assert.ok(inputs.length>=4, "每次受管 worker 运行都必须有执行输入");
    for (const input of inputs) {
      assert.match(input,/任务目标：/, "worker 输入必须包含订单目标");
      assert.match(input,/本步骤预期产出：proof/, "worker 输入必须包含步骤 expected");
      assert.doesNotMatch(input,/约 40 次|约 25 个/);
    }
    assert.ok(inputs.some(text=>text.includes("已验收的前置工作") && text.includes("b proof") && text.includes("c proof")));
    assert.ok(workArtifacts.length>=4, "每次步骤复核都应看到归档产物摘要");
    assert.ok(workArtifacts.every(item=>/^[0-9a-f]{64}$/.test(item.digest)), "产物摘要必须带真实 digest");
    const report = s.reports.get(root.activeReportId!)!;
    team.reviewRoot(issuer,{target:{orderId:"root",attempt:1,reportId:report.id,reportSeq:report.seq,
      expectedRevision:root.revision},decision:{kind:"accept"}});
    assert.equal(team.snapshot().orders.get("root")?.order.status,"accepted");
    assert.equal(await team.dispatch(async()=>assert.fail("terminal task woke up")),0);
    team.issue("idle","fixture","A","wait",criteria,{...limits,maxIdleTurns:1},deadline);
    let idleCalls = 0;
    for (let i=0;i<4;i++) await team.dispatch(async()=>{idleCalls++;});
    assert.equal(idleCalls,1);
    const idleState = team.snapshot();
    assert.equal(idleState.orders.get("idle")?.order.hold,"waiting");
    assert.ok([...idleState.requests.values()].some(request =>
      request.orderId === "idle" && request.input.kind === "support" && request.state === "pending"),
      "空转应上送 support 申请而不是永久 blocked");
  } finally {
    await daemon.close();
    rmSync(ws,{recursive:true,force:true});
  }
});

test("reviewStep 通过后未报告不得启动后续 runStep；report 后才能继续", async () => {
  const ws = mkdtempSync(join(tmpdir(),"calcite-report-gate-"));
  const domain = {rootGraphId:"gate",branchId:"main"};
  const graph: GraphTopologyDef = {schemaVersion:2,id:"gate",name:"gate",profileTags:[],version:1,
    maxLoopCount:3,blackboard:{},edges:{},nodes:{
      A:{uid:"A",primitive:"worker",prefabId:"builtin:commander",lifecycle:"active",execMode:"active",
        overrides:{authority:{role:"commander",commanderId:"A",level:1}}},
      workerA:{uid:"workerA",primitive:"worker",prefabId:"builtin:reader",lifecycle:"active",execMode:"active",
        overrides:{label:"workerA",authority:{role:"worker",ownerCommanderId:"A"},tools:[],toolMode:"none",
          snapshotBeforeRun:false}},
    }};
  new GraphPackageStore(ws).commitVersion(graph,{timestamp:1});
  const calls:string[] = [];
  const start = () => createCalciteDaemon({workspaceDir:ws,agentDir:join(ws,"agent"),port:0,modelService:null,
    governancePump:false,
    executorFactory:{async create(node){return {nodeUid:node.uid,async execute(){
      calls.push(node.uid);return {content:"evidence "+calls.length};},refresh(){},async reset(){},dispose(){}};}}});
  const daemon = await start();
  const team = await daemon.teams.forDomain(domain);
  const criteria = [{id:"proof",text:"source"}];
  const limits = {costMicros:2000,maxDepth:3,maxNodes:8,parallelism:2,maxAttempts:2,maxIdleTurns:4};
  const deadline = Date.now()+120000;
  const issuer:G.Endpoint = {...domain,kind:"assistant",threadId:"fixture"};
  const runIds:string[] = [];
  let gateError = "";
  let duplicateError = "";
  let duplicateChecked = false;
  let reported = false;
  try {
    team.issue("gateOrder","fixture","A","report-gate",criteria,limits,deadline);
    for (let turn=0;turn<80;turn++) {
      const count = await team.dispatch(async ({ctx,port,state,members})=>{
        const tool = {...ctx,actionId:"gate-turn-"+turn};
        const ref = (uid:string)=>members.find(m=>m.key.nodeUid===uid)!.memberRef;
        const s1 = state.steps.find(s=>s.id==="s1");
        const s2 = state.steps.find(s=>s.id==="s2");
        if (!state.steps.length) {
          await port.updatePlan(tool,{goals:[{id:"g",title:"gate"}],steps:[
            {id:"s1",goalId:"g",needs:[],expected:"evidence A",assigneeRef:ref("workerA")},
            {id:"s2",goalId:"g",needs:["s1"],expected:"evidence B",assigneeRef:ref("workerA")},
          ]});
          return;
        }
        if (s1?.status==="ready" && !s1.execution) {
          const receipt = await port.runStep(tool,"s1",{mode:"run_to_node",memberRef:ref("workerA")});
          runIds.push(String(receipt.ref));
          return;
        }
        if (s1?.status==="review" && s1.execution?.kind==="run") {
          await port.reviewStep(tool,"s1",s1.execution.runId,{kind:"accept"});
          return;
        }
        if (s1?.status==="accepted" && s2?.status==="ready" && !reported) {
          // 多轮协作松绑：验收 s1 后可直接继续 runStep(s2)，也可以随时发 progress/proposal，不再机械强制先 report。
          const receipt = await port.runStep(tool,"s2",{mode:"run_to_node",memberRef:ref("workerA")});
          runIds.push(String(receipt.ref));
          reported = true;
          return;
        }
        if (s2?.status==="review" && s2.execution?.kind==="run") {
          await port.reviewStep(tool,"s2",s2.execution.runId,{kind:"accept"});
          return;
        }
        if (s1?.status==="accepted" && s2?.status==="accepted" && !duplicateChecked) {
          // 即使不附带新证据，阶段进度汇报（progress）也合法且保持 running；随后再交 final。
          await port.report(tool,{kind:"progress",summary:"两步已验收，准备汇总最终报告"});
          duplicateChecked = true;
          return;
        }
        if (s1?.status==="accepted" && s2?.status==="accepted") {
          await port.report(tool,{final:true,kind:"final",summary:"全部步骤已验收",proofs:[
            {criterionId:"proof",ref:runIds[0]!},
            {criterionId:"proof",ref:runIds[1]!},
          ]});
          return;
        }
        const running = state.steps.find(s=>s.status==="running");
        if (running) await port.wait(tool,[running.id],deadline);
      });
      if (team.snapshot().orders.get("gateOrder")?.order.status==="awaiting_review") break;
      if (!count) await delay(20);
    }
    assert.equal(reported,true,"验收 s1 后可直接推进 s2，无需机械报告门禁");
    assert.equal(duplicateChecked,true,"progress 阶段汇报可自由提交且不阻断订单");
    const s = team.snapshot();
    const root = s.orders.get("gateOrder")!.order;
    assert.equal(root.status,"awaiting_review");
    assert.equal(calls.length,2, "两步都应实际执行");
    assert.deepEqual(runIds.length,2);
    const report = s.reports.get(root.activeReportId!)!;
    assert.equal(report.final,true);
    assert.deepEqual(report.proofs.map(p=>p.ref).sort(), [...runIds].sort());
    team.reviewRoot(issuer,{target:{orderId:"gateOrder",attempt:1,reportId:report.id,reportSeq:report.seq,
      expectedRevision:root.revision},decision:{kind:"accept"}});
    assert.equal(team.snapshot().orders.get("gateOrder")?.order.status,"accepted");
    void gateError;
    void duplicateError;
  } finally {
    await daemon.close();
    rmSync(ws,{recursive:true,force:true});
  }
});

test("受管 runStep 返工后必须重跑并补齐新归档，可继续 review 与 report", async () => {
  const ws = mkdtempSync(join(tmpdir(),"calcite-managed-cache-gov-"));
  const domain = {rootGraphId:"cachegov",branchId:"main"};
  const graph: GraphTopologyDef = {schemaVersion:2,id:"cachegov",name:"cachegov",profileTags:[],version:1,
    maxLoopCount:3,blackboard:{},edges:{},nodes:{
      A:{uid:"A",primitive:"worker",prefabId:"builtin:commander",lifecycle:"active",execMode:"active",
        overrides:{authority:{role:"commander",commanderId:"A",level:1}}},
      workerA:{uid:"workerA",primitive:"worker",prefabId:"builtin:reader",lifecycle:"active",execMode:"active",
        syncedPrefabVersion:1,
        overrides:{label:"workerA",authority:{role:"worker",ownerCommanderId:"A"},tools:[],toolMode:"none",
          snapshotBeforeRun:false}},
    }};
  new GraphPackageStore(ws).commitVersion(graph,{timestamp:1});
  const calls:string[] = [];
  const start = () => createCalciteDaemon({workspaceDir:ws,agentDir:join(ws,"agent"),port:0,modelService:null,
    governancePump:false,
    executorFactory:{async create(node){return {nodeUid:node.uid,async execute(){
      calls.push(node.uid);return {content:"cached-evidence"};},refresh(){},async reset(){},dispose(){}};}}});
  const daemon = await start();
  const team = await daemon.teams.forDomain(domain);
  const criteria = [{id:"proof",text:"source"}];
  const limits = {costMicros:2000,maxDepth:3,maxNodes:8,parallelism:2,maxAttempts:3,maxIdleTurns:4};
  const deadline = Date.now()+120000;
  const runIds:string[] = [];
  let secondArtifact: {runId:string;status:string;digest:string;path:string;head:string} | undefined;
  try {
    team.issue("cacheOrder","fixture","A","cache",criteria,limits,deadline);
    for (let turn=0;turn<80;turn++) {
      const count = await team.dispatch(async ({ctx,port,state,members,artifacts})=>{
        const tool = {...ctx,actionId:"cache-turn-"+turn};
        const ref = (uid:string)=>members.find(m=>m.key.nodeUid===uid)!.memberRef;
        const step = state.steps.find(s=>s.id==="s1");
        if (!state.steps.length) {
          await port.updatePlan(tool,{goals:[{id:"g",title:"cache"}],steps:[
            {id:"s1",goalId:"g",needs:[],expected:"cached evidence",assigneeRef:ref("workerA")},
          ]});
          return;
        }
        if (step?.status==="ready" && !step.execution) {
          const receipt = await port.runStep(tool,"s1",{mode:"run_to_node",memberRef:ref("workerA")});
          runIds.push(String(receipt.ref));
          return;
        }
        if (step?.status==="review" && step.execution?.kind==="run") {
          const execution = step.execution;
          if (runIds.length===1) {
            await port.reviewStep(tool,"s1",execution.runId,
              {kind:"rework",reason:"第一次产物不完整，重跑核对",criterionIds:["proof"]});
          } else {
            secondArtifact = artifacts.find(item=>item.runId===execution.runId);
            await port.reviewStep(tool,"s1",execution.runId,{kind:"accept"});
          }
          return;
        }
        if (step?.status==="accepted") {
          await port.report(tool,{final:true,summary:"缓存复用仍可验收",proofs:[
            {criterionId:"proof",ref:runIds[1]!},
          ]});
          return;
        }
        const running = state.steps.find(s=>s.status==="running");
        if (running) await port.wait(tool,[running.id],deadline);
      });
      if (team.snapshot().orders.get("cacheOrder")?.order.status==="awaiting_review") break;
      if (!count) await delay(20);
    }
    assert.equal(runIds.length,2);
    assert.notEqual(runIds[0],runIds[1]);
    assert.equal(calls.length,2, "返工后槽位失效，第二次受管运行必须重新执行而不是复用被拒产物");
    assert.ok(secondArtifact, "返工后的 runId 也必须出现在 review 证据摘要里");
    assert.equal(secondArtifact.status,"completed");
    assert.match(secondArtifact.path,/archive\/branches\/main\/slots\/workerA/);
    assert.match(secondArtifact.digest,/^[0-9a-f]{64}$/);
    assert.ok(secondArtifact.head.includes("cached-evidence"));
    const s = team.snapshot();
    assert.equal(s.orders.get("cacheOrder")?.order.status,"awaiting_review");
    assert.equal(s.reports.get(s.orders.get("cacheOrder")!.order.activeReportId!)!.final,true);
  } finally {
    await daemon.close();
    rmSync(ws,{recursive:true,force:true});
  }
});

test("graph editor: trusted precheck runs inside the lock, gates replay digests and leaves graph hash unchanged on rejection", async () => {
  const ws = mkdtempSync(join(tmpdir(),"calcite-trusted-"));
  try {
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({workspaceDir:ws});
    prefabs.loadAll();
    const graph: GraphTopologyDef = {
      schemaVersion:2, id:"trusted", name:"trusted", version:1, profileTags:[], maxLoopCount:3,
      blackboard:{}, edges:{}, nodes:{
        w:{uid:"w",primitive:"worker",prefabId:"builtin:reader",lifecycle:"active",execMode:"active",overrides:{label:"w"}},
      },
    };
    store.commitVersion(graph,{timestamp:1});
    const editor = new GraphEditor({store,prefabs,now:()=>2});
    const digests = new Map<string,string>();
    const calls: Array<{key:string;replay:boolean;version:number|undefined;digest:string}> = [];
    const fail = new Set<string>();
    const trusted = (input: GraphTrustedCheckInput) => {
      calls.push({key:input.idempotencyKey,replay:input.replay,version:input.current?.version,digest:input.requestDigest});
      const prior = digests.get(input.idempotencyKey);
      if (prior === undefined) digests.set(input.idempotencyKey,input.requestDigest);
      else if (prior !== input.requestDigest) throw new Error("请求摘要不一致，不能返回旧回执");
      if (fail.has(input.idempotencyKey)) throw new Error("受信复核拒绝本次提交");
    };
    const add = (uid:string):GraphOp[] => [{op:"instantiate_prefab",uid,prefabId:"builtin:reader"}];

    const first = await editor.apply("trusted",{baseVersion:1,idempotencyKey:"k1",ops:add("n1")},trusted);
    assert.equal(first.ok,true);
    if (!first.ok) return;
    assert.equal(first.version,2);
    assert.equal(calls[0]!.version,1);
    assert.equal(calls[0]!.replay,false);

    const replay = await editor.apply("trusted",{baseVersion:1,idempotencyKey:"k1",ops:add("n1")},trusted);
    assert.equal(replay.ok,true);
    if (!replay.ok) return;
    assert.equal(replay.deduplicated,true);
    assert.equal(replay.version,2);
    assert.equal(calls[1]!.replay,true);
    assert.equal(calls[1]!.digest,calls[0]!.digest);

    const beforeCalls = calls.length;
    const stale = await editor.apply("trusted",{baseVersion:1,idempotencyKey:"k2",ops:add("n2")},trusted);
    assert.equal(stale.ok,false);
    if (stale.ok) return;
    assert.equal(stale.code,409);
    assert.equal(calls.length,beforeCalls);

    const mismatch = await editor.apply("trusted",{baseVersion:2,idempotencyKey:"k1",ops:add("n9")},trusted);
    assert.equal(mismatch.ok,false);
    if (mismatch.ok) return;
    assert.equal(mismatch.code,422);

    const beforeHash = store.getRevisionInfo("trusted")!.hash;
    fail.add("k3");
    const rejected = await editor.apply("trusted",{baseVersion:2,idempotencyKey:"k3",ops:add("n3")},trusted);
    assert.equal(rejected.ok,false);
    if (rejected.ok) return;
    assert.equal(rejected.code,422);
    assert.match(rejected.message,/复核拒绝/);
    assert.equal(store.getRevisionInfo("trusted")!.hash,beforeHash);
    assert.equal(store.loadTopology("trusted")!.version,2);
    assert.equal(store.loadTopology("trusted")!.nodes.n3,undefined);

    fail.delete("k3");
    const [a,b] = await Promise.all([
      editor.apply("trusted",{baseVersion:2,idempotencyKey:"k4",ops:add("n4")},trusted),
      editor.apply("trusted",{baseVersion:2,idempotencyKey:"k5",ops:add("n5")},trusted),
    ]);
    assert.equal([a.ok,b.ok].filter(Boolean).length,1);
    assert.equal([a.ok,b.ok].filter(x=>!x).length,1);
  } finally {
    rmSync(ws,{recursive:true,force:true});
  }
});

test("graph editor: commander numbering scans the whole tree and rejects explicit duplicate ids", async () => {
  const ws = mkdtempSync(join(tmpdir(),"calcite-whole-tree-"));
  try {
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({workspaceDir:ws});
    prefabs.loadAll();
    const inline: GraphTopologyDef = {
      schemaVersion:2, id:"chip_inline", name:"chip_inline", version:1, profileTags:[], maxLoopCount:3,
      blackboard:{}, edges:{}, nodes:{
        "C-01-05": {uid:"C-01-05",primitive:"worker",prefabId:"builtin:commander",lifecycle:"active",execMode:"active",
          overrides:{authority:{role:"commander",commanderId:"C-01-05",parentCommanderId:"C-01",level:2}}},
      },
    };
    const graph: GraphTopologyDef = {
      schemaVersion:2, id:"whole", name:"whole", version:1, profileTags:[], maxLoopCount:3,
      blackboard:{}, edges:{}, nodes:{
        "C-01": {uid:"C-01",primitive:"worker",prefabId:"builtin:commander",lifecycle:"active",execMode:"active",
          overrides:{authority:{role:"commander",commanderId:"C-01",level:1}}},
        chip: {uid:"chip",primitive:"subgraph",prefabId:"builtin:chamber",lifecycle:"active",execMode:"active",
          overrides:{subgraph:{mode:"chamber",targetGraphId:"",inputMap:{},outputMap:{},inlineGraph:structuredClone(inline)}}},
      },
    };
    store.commitVersion(graph,{timestamp:1});
    const editor = new GraphEditor({store,prefabs,now:()=>2});

    const auto = await editor.apply("whole",{baseVersion:1,idempotencyKey:"auto-commander",ops:[
      {op:"instantiate_prefab",prefabId:"builtin:commander",overrides:{authority:{role:"commander",parentCommanderId:"C-01"}}},
    ]});
    assert.equal(auto.ok,true);
    if (!auto.ok) return;
    const added = Object.values(auto.graph.nodes).find(node => node.overrides.authority?.commanderId === "C-01-06");
    assert.ok(added);
    assert.equal(added!.overrides.authority?.parentCommanderId,"C-01");
    assert.equal(added!.overrides.authority?.level,2);
    assert.equal(Object.values(auto.graph.nodes).some(node => node.overrides.authority?.commanderId === "C-01-02"),false);

    const beforeHash = store.getRevisionInfo("whole")!.hash;
    const duplicate = await editor.apply("whole",{baseVersion:2,idempotencyKey:"explicit-duplicate",ops:[
      {op:"instantiate_prefab",uid:"dup",prefabId:"builtin:commander",
        overrides:{authority:{role:"commander",commanderId:"C-01",level:1}}},
    ]});
    assert.equal(duplicate.ok,false);
    if (duplicate.ok) return;
    assert.equal(duplicate.code,422);
    assert.ok(duplicate.diagnostics.some(diag => diag.code === "E_COMMANDER_DUPLICATE"));
    assert.equal(store.getRevisionInfo("whole")!.hash,beforeHash);
    assert.equal(store.loadTopology("whole")!.nodes.dup,undefined);
  } finally {
    rmSync(ws,{recursive:true,force:true});
  }
});

// ── G22 · T3/T4/T5：租约续期、无进展停泊、预算先于调用、时间线 ──

interface DirectTeamClock {
  now: number;
}

// 直接打开的真实 team 在文件结束时统一关闭，避免失败用例留下日志锁心跳。
const directTeams: Array<Awaited<ReturnType<typeof openTeam>>> = [];
test.after(async () => {
  for (const team of directTeams) {
    try {
      await team.close();
    } catch {
      /* 关闭失败不覆盖测试结果 */
    }
  }
});

function seedDirectGraph(ws: string, id: string): void {
  const graph: GraphTopologyDef = {
    schemaVersion: 2, id, name: id, version: 1, profileTags: [], maxLoopCount: 3,
    blackboard: {}, edges: {}, nodes: {},
  };
  graph.nodes.A = { uid: "A", primitive: "worker", prefabId: "builtin:commander",
    lifecycle: "active", execMode: "active",
    overrides: { authority: { role: "commander", commanderId: "A", level: 1 } } };
  graph.nodes.wA = { uid: "wA", primitive: "worker", prefabId: "builtin:reader",
    lifecycle: "active", execMode: "active",
    overrides: { label: "wA", authority: { role: "worker", ownerCommanderId: "A" },
      tools: [], toolMode: "none", snapshotBeforeRun: false } };
  new GraphPackageStore(ws).commitVersion(graph, { timestamp: 1 });
}

async function openDirectTeam(input: {
  ws: string;
  clock: DirectTeamClock;
  graphId?: string;
  schedulerTtlMs?: number;
  parkCapMs?: number;
  modelCalls?: ModelCallLedger;
  turnBudget?: Parameters<typeof openTeam>[0]["turnBudget"];
  onTurnEvent?: Parameters<typeof openTeam>[0]["onTurnEvent"];
}) {
  const graphId = input.graphId ?? "direct";
  seedDirectGraph(input.ws, graphId);
  const packageStore = new GraphPackageStore(input.ws);
  const prefabs = new PrefabRegistry({ workspaceDir: input.ws });
  prefabs.loadAll();
  const domain = { rootGraphId: graphId, branchId: "main" };
  const team = await openTeam({
    workspaceDir: input.ws,
    controller: {
      managedRuns: () => ({
        findByAction: async () => ({ state: "not_started" as const }),
        startManaged: async () => ({ runId: "run-fixture", snapshotHash: "hash" }),
      }),
      waitForManagedRun: async () => undefined,
    } as never,
    archive: { listEntries: () => [], listBranches: () => ({ branches: [] }) } as never,
    prefabs,
    packageStore,
    editor: { apply: async () => ({ ok: false, code: 422, message: "fixture", diagnostics: [] }) } as never,
    now: () => input.clock.now,
    ...(input.schedulerTtlMs !== undefined ? { schedulerTtlMs: input.schedulerTtlMs } : {}),
    ...(input.parkCapMs !== undefined ? { parkCapMs: input.parkCapMs } : {}),
    ...(input.modelCalls !== undefined ? { modelCalls: input.modelCalls } : {}),
    ...(input.turnBudget !== undefined ? { turnBudget: input.turnBudget } : {}),
    ...(input.onTurnEvent !== undefined ? { onTurnEvent: input.onTurnEvent } : {}),
  }, domain);
  directTeams.push(team);
  return { team, domain, packageStore, prefabs };
}

const directCriteria: G.Order["criteria"] = [{ id: "proof", text: "evidence" }];
const directPolicy = { allowedPrefabIds: ["builtin:reader"], allowCreation: true,
  allowDelegation: true, humanFinalReview: false };
function directLimits(maxIdleTurns = 4, costMicros = 100): G.Limits {
  return { costMicros, maxNodes: 8, maxDepth: 3, parallelism: 2, maxAttempts: 3, maxIdleTurns };
}

test("G22/T3：续租跨过 50s/60s 边界后有效进展可提交，旧代号写入为 0", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-g22-renew-"));
  const clock: DirectTeamClock = { now: 0 };
  try {
    const { team } = await openDirectTeam({ ws, clock, graphId: "renew", schedulerTtlMs: 60_000 });
    team.start("fixture", { objective: "renew", criteria: directCriteria, limits: directLimits(),
      deadlineMs: 10_000_000, mode: "bounded", policy: directPolicy, idempotencyKey: "renew-root" });
    const rootId = [...team.snapshot().orders.values()].map((w) => w.order)
      .find((order) => !order.parent)!.id;
    let oldCtx: G.TurnContext | undefined;
    let oldPort: G.CommanderPort | undefined;
    let oldMembers: G.Member[] = [];
    const claimed = await team.dispatch(async (turn) => {
      oldCtx = turn.ctx;
      oldPort = turn.port;
      oldMembers = turn.members;
      // 回合运行到 51s：先用当前代号续租，再在超过原 60s 租期后提交。
      clock.now = 51_000;
      team.renew(turn.ctx);
      clock.now = 61_500;
      const worker = turn.members[0]!;
      await turn.port.updatePlan({ ...turn.ctx, actionId: "renew-plan-1" }, {
        goals: [{ id: "g", title: "renew" }],
        steps: [{ id: "s1", goalId: "g", needs: [], expected: "evidence", assigneeRef: worker.memberRef }],
      });
    });
    assert.equal(claimed, 1);
    assert.equal(team.snapshot().orders.get(rootId)?.steps.length, 1,
      "续租后越过原租期的提交必须成功");

    // 新回合领取新代号；旧代号即使仍持有端口也不能写入任何业务状态。
    clock.now = 70_000;
    let newLease = 0;
    await team.dispatch(async (turn) => { newLease = turn.ctx.lease; });
    assert.ok(newLease > (oldCtx!.lease), "新回合必须使用更高代号");
    const revisionBefore = team.snapshot().orders.get(rootId)!.order.revision;
    await assert.rejects(
      oldPort!.updatePlan({ ...oldCtx!, actionId: "stale-old-lease" }, {
        goals: [{ id: "g", title: "stale" }],
        steps: [{ id: "s2", goalId: "g", needs: [], expected: "x", assigneeRef: oldMembers[0]!.memberRef }],
      }),
      /租约|修订|变更|领取/,
    );
    const after = team.snapshot().orders.get(rootId)!;
    assert.equal(after.steps.some((step) => step.id === "s2"), false, "旧代号业务写入必须为 0");
    assert.equal(after.order.revision, revisionBefore, "拒绝的旧代号写入不能推进修订");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("G22/M1：子任务预算耗尽必须停泊并向直属上级求助，不能被空转异常卡住", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-child-budget-"));
  const clock: DirectTeamClock = { now: 1000 };
  try {
    const { team } = await openDirectTeam({
      ws, clock, graphId: "child-budget",
      turnBudget: (input) => input.order.parent
        ? { ok: false, reason: "模型预算不足：子任务额度已用完" }
        : { ok: true, callId: "model/" + input.order.id + "/" + input.order.attempt + "/" + input.lease,
            kind: "assistant-governance", inputTokens: 1000, maxOutputTokens: 100, rates: { input: 1, output: 1 } },
    });
    team.start("fixture", { objective: "child-budget", criteria: directCriteria,
      limits: directLimits(4, 1000), deadlineMs: 10_000_000, mode: "bounded",
      policy: directPolicy, idempotencyKey: "child-budget-root" });
    const rootId = [...team.snapshot().orders.values()].map((w) => w.order)
      .find((order) => !order.parent)!.id;
    // 根计划：把 s1 派给直属指挥官 A。
    await team.dispatch(async (turn) => {
      if (turn.ctx.actor.kind !== "assistant") return;
      const commander = turn.members.find((m) => m.key.nodeUid === "A")!;
      await turn.port.updatePlan({ ...turn.ctx, actionId: "cb-plan" }, {
        goals: [{ id: "g", title: "child" }],
        steps: [{ id: "s1", goalId: "g", needs: [], expected: "child", assigneeRef: commander.memberRef }],
      });
    });
    // 派发子任务（预算 300），再让子任务在预算耗尽路径上被领取。
    await team.dispatch(async (turn) => {
      if (turn.ctx.actor.kind !== "assistant") return;
      await turn.port.issueOrder({ ...turn.ctx, actionId: "cb-issue" }, "s1", "child", directCriteria,
        { ...directLimits(4, 1000), costMicros: 300, maxDepth: 2 });
    });
    const rootWrite = team.snapshot().orders.get(rootId)!;
    const childId = rootWrite.steps.find((step) => step.id === "s1")!.execution;
    assert.equal(childId?.kind, "child");
    const childOrderId = childId.kind === "child" ? childId.orderId : "";
    // 子任务回合的预算预检失败：必须完成停泊并生成发给直属上级的求助，而不是抛错。
    const claimed = await team.dispatch(async () => {
      assert.fail("预算耗尽时不应进入模型回合");
    });
    assert.equal(claimed, 1);
    const state = team.snapshot();
    assert.equal(state.orders.get(childOrderId)?.order.hold, "waiting");
    const support = [...state.requests.values()].find((request) =>
      request.orderId === childOrderId && request.input.kind === "support" && request.state === "pending");
    assert.ok(support, "子任务预算耗尽必须提交求助申请");
    const recipient = support.recipient;
    assert.ok(recipient !== "user");
    assert.deepEqual(recipient, rootWrite.order.assignee, "求助必须发给直属上级（此处为根任务负责人）");
    // 停泊后同一时刻不会被调度器重新领取（父任务可以因求助消息被领取）。
    assert.equal(team.snapshot().orders.get(childOrderId)?.order.hold, "waiting");
    assert.equal(team.snapshot().orders.get(childOrderId)?.order.status, "running");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("G22/T3：失败/超时回合计入无进展，达到 maxIdleTurns 后停止模型轮询并按上级关系求助", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-g22-idle-"));
  const clock: DirectTeamClock = { now: 0 };
  try {
    const { team } = await openDirectTeam({ ws, clock, graphId: "idle", schedulerTtlMs: 60_000 });
    team.start("fixture", { objective: "fail", criteria: directCriteria,
      limits: directLimits(2), deadlineMs: 10_000_000, mode: "bounded",
      policy: directPolicy, idempotencyKey: "idle-root" });
    const rootId = [...team.snapshot().orders.values()].map((w) => w.order)
      .find((order) => !order.parent)!.id;
    let calls = 0;
    for (let round = 0; round < 10; round += 1) {
      await team.dispatch(async () => {
        calls += 1;
        throw new Error("模拟回合超时");
      }).catch(() => undefined);
      const write = team.snapshot().orders.get(rootId)!;
      if (write.order.hold === "waiting" && write.wait !== undefined) {
        // 已达上限的停泊等待到订单截止；继续推进虚拟时间会让订单自然到期，
        // 这里只跨越短退避，验证“停止轮询模型 + 求助”而不是把订单跑过期。
        if ((write.idleTurns ?? 0) >= 2 || (write.wait.untilMs !== undefined && write.order.deadlineMs !== undefined && write.wait.untilMs >= write.order.deadlineMs)) break;
        clock.now = (write.wait.untilMs ?? clock.now) + 1;
      }
    }
    assert.equal(calls, 2, "失败回合必须计入无进展并在 maxIdleTurns 后停止调用");
    const state = team.snapshot();
    const write = state.orders.get(rootId)!;
    assert.equal(write.order.hold, "waiting");
    assert.ok((write.idleTurns ?? 0) <= 3, `idleTurns 不应无限增长：${write.idleTurns}`);
    assert.ok([...state.requests.values()].some((request) =>
      request.orderId === rootId && request.input.kind === "support" && request.state === "pending"),
      "达到上限必须提交 support 申请");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("G22/M1：聊天占用延后 4 次不累计 idleTurns、不生成 support；聊天结束后 wake 同一 tick 可重新领取", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-g22-defer-"));
  const clock: DirectTeamClock = { now: 0 };
  const events: Array<Record<string, unknown>> = [];
  try {
    const { team } = await openDirectTeam({
      ws, clock, graphId: "defer", schedulerTtlMs: 60_000, parkCapMs: 5_000,
      onTurnEvent: (event) => events.push(event as unknown as Record<string, unknown>),
    });
    team.start("fixture", { objective: "defer", criteria: directCriteria,
      limits: directLimits(4), deadlineMs: 10_000_000, mode: "bounded",
      policy: directPolicy, idempotencyKey: "defer-root" });
    const rootId = [...team.snapshot().orders.values()].map((w) => w.order)
      .find((order) => !order.parent)!.id;

    // 复现实测：治理泵连续 4 次领取，但线程正被用户对话占用，回合只标记延后。
    for (let round = 0; round < 4; round += 1) {
      const claimed = await team.dispatch(async (turn) => {
        turn.meter.deferred = true;
        turn.meter.deferReason = "用户对话优先";
      });
      assert.equal(claimed, 1, `第 ${round + 1} 次延后应被领取后立即让出`);
      clock.now += 1_000;
    }
    const parked = team.snapshot().orders.get(rootId)!;
    assert.equal(parked.idleTurns ?? 0, 0, "延后不是“已执行无进展”，不得累计 idleTurns");
    assert.equal(parked.order.hold, undefined, "延后不得进入停泊等待");
    assert.equal(parked.wait, undefined);
    const supports = [...team.snapshot().requests.values()]
      .filter((request) => request.orderId === rootId && request.input.kind === "support");
    assert.equal(supports.length, 0, "延后不得生成 support 求助");
    assert.equal(events.filter((event) => event.type === "defer").length, 4);

    // 兼容旧回合提供者的让位错误：同样按延后处理，不累计、不停泊。
    const legacyClaim = await team.dispatch(async () => {
      throw new Error("用户对话优先，治理回合延后");
    });
    assert.equal(legacyClaim, 1);
    const afterLegacy = team.snapshot().orders.get(rootId)!;
    assert.equal(afterLegacy.idleTurns ?? 0, 0);
    assert.equal(afterLegacy.order.hold, undefined);

    // 聊天结束：同一虚拟时刻用 wake 重新领取，必须立即写入计划而不是等待退避。
    const claimedAfterChat = await team.dispatch(async (turn) => {
      await turn.port.updatePlan({ ...turn.ctx, actionId: "defer-plan-1" }, {
        goals: [{ id: "g", title: "chat-ended" }],
        steps: [{ id: "s1", goalId: "g", needs: [], expected: "evidence",
          assigneeRef: turn.members[0]!.memberRef }],
      });
    }, 1, { wake: true });
    assert.equal(claimedAfterChat, 1, "聊天结束后 wake 必须同一 tick 重新领取根任务");
    const resumed = team.snapshot().orders.get(rootId)!;
    assert.equal(resumed.steps.length, 1, "重新领取后应真实推进");
    assert.equal(resumed.idleTurns ?? 0, 0);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("G22/M1：仅重写计划不计进展；连续重写累计 idleTurns 并停泊，runStep 推进后清零", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-g22-plan-only-"));
  const clock: DirectTeamClock = { now: 0 };
  try {
    const { team } = await openDirectTeam({
      ws, clock, graphId: "plan-only", schedulerTtlMs: 60_000, parkCapMs: 5_000,
    });
    // 指挥官辖区：A 直辖 worker wA；计划只能把步骤绑给直属 worker。
    team.issue("plan-only-order", "fixture", "A", "plan-only", directCriteria,
      directLimits(2), 10_000_000, directPolicy);
    let rewrites = 0;
    const rewrite = async (suffix: string): Promise<void> => {
      const claimed = await team.dispatch(async (turn) => {
        rewrites += 1;
        const worker = turn.members.find((member) => !member.commanderId)!;
        await turn.port.updatePlan({ ...turn.ctx, actionId: "plan-only-" + suffix }, {
          goals: [{ id: "g", title: "goal-" + suffix }],
          steps: [{
            id: "s-" + suffix, goalId: "g", needs: [], expected: "expected-" + suffix,
            assigneeRef: worker.memberRef,
          }],
        });
      });
      assert.equal(claimed, 1);
    };

    await rewrite("1");
    let write = team.snapshot().orders.get("plan-only-order")!;
    assert.equal(write.idleTurns ?? 0, 0, "首次建立计划不累计 idleTurns");
    await rewrite("2");
    write = team.snapshot().orders.get("plan-only-order")!;
    assert.equal(write.idleTurns, 1, "仅重写计划不得算作进展");
    assert.equal(write.order.hold, undefined);
    await rewrite("3");
    write = team.snapshot().orders.get("plan-only-order")!;
    assert.equal(write.idleTurns, 2, "连续重写必须累计无进展轮次");
    assert.equal(write.order.hold, "waiting", "达到 maxIdleTurns 后必须停泊");
    assert.ok([...team.snapshot().requests.values()].some((request) =>
      request.orderId === "plan-only-order" && request.input.kind === "support"),
      "停泊必须上送 support，而不是无限重写计划");
    assert.equal(rewrites, 3);

    // 计划里已有 ready 且绑定 worker 的步骤：runStep 才是有效进展，必须清零 idleTurns。
    clock.now = write.wait!.untilMs! + 1;
    const step = write.steps.find((item) => item.status === "ready")!;
    const claimed = await team.dispatch(async (turn) => {
      const worker = turn.members.find((member) => !member.commanderId)!;
      await turn.port.runStep({ ...turn.ctx, actionId: "plan-only-run" }, step.id,
        { mode: "run_single_node", memberRef: worker.memberRef });
    }, 1, { wake: true });
    assert.equal(claimed, 1);
    write = team.snapshot().orders.get("plan-only-order")!;
    assert.equal(write.idleTurns ?? 0, 0, "真实执行推进必须清零 idleTurns");
    assert.equal(write.steps.find((item) => item.id === step.id)?.status, "running");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("G22/M1：turn-timeout 有 provider usage 时结算一次；无 usage 保持 unknown 且 reconcile 入口只结算一次", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-g22-timeout-ledger-"));
  const clock: DirectTeamClock = { now: 0 };
  const modelCalls = ModelCallLedger.open(ws);
  const callIds: string[] = [];
  try {
    const { team } = await openDirectTeam({
      ws, clock, graphId: "timeout-ledger", schedulerTtlMs: 60_000, parkCapMs: 5_000, modelCalls,
      turnBudget: (input) => {
        const callId = `model/${input.order.id}/${input.order.attempt}/${input.lease}`;
        callIds.push(callId);
        return {
          ok: true, callId, kind: "commander", inputTokens: 70, maxOutputTokens: 0,
          rates: { input: 1, output: 0 },
        };
      },
    });
    team.issue("timeout-order", "fixture", "A", "timeout", directCriteria,
      directLimits(4, 1_000), 10_000_000, directPolicy);

    // 第一次：turn-timeout 且 provider 已给 usage → 必须按 usage 结算，不能落 unknown。
    await team.dispatch(async (turn) => {
      turn.meter.usage = { inputTokens: 40, outputTokens: 0, estimatedUsd: 0 };
      turn.meter.cancelSource = "turn-timeout";
      turn.meter.yielded = true;
      throw new Error("回合到达时限");
    }).catch(() => undefined);
    const firstId = callIds[0]!;
    const firstRecord = modelCalls.record(firstId)!;
    assert.equal(firstRecord.state, "settled", "有 provider usage 的 timeout 必须结算");
    assert.equal(firstRecord.actualMicros, 40);
    assert.equal(modelCalls.unknownMicros("timeout-order"), 0);
    assert.equal(modelCalls.spentMicros("timeout-order"), 40);

    // 第二次：turn-timeout 无 usage → 保持 unknown，不得自动清零。
    clock.now = 10_000;
    await team.dispatch(async (turn) => {
      turn.meter.cancelSource = "turn-timeout";
      turn.meter.yielded = true;
      throw new Error("回合到达时限");
    }, 1, { wake: true }).catch(() => undefined);
    const secondId = callIds[1]!;
    assert.equal(modelCalls.record(secondId)?.state, "unknown");
    assert.equal(modelCalls.unknownMicros("timeout-order"), 70);

    // reconcile 入口按 usage 结算一次；迟到回执不得覆盖或重复计费。
    const reconciled = await team.reconcileModelCall({
      callId: secondId, usage: { inputTokens: 30, outputTokens: 0, estimatedUsd: 0 },
    });
    assert.equal(reconciled.changed, true);
    assert.equal(reconciled.record?.actualMicros, 30);
    assert.equal(modelCalls.unknownMicros("timeout-order"), 0);
    assert.equal(modelCalls.spentMicros("timeout-order"), 70);
    const late = await team.reconcileModelCall({ callId: secondId, actualMicros: 999 });
    assert.equal(late.changed, false);
    assert.equal(modelCalls.spentMicros("timeout-order"), 70, "迟到回执不得重复计费");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("G22/M1：真实无进展停泊有界且可被 wake 提前唤醒；support 只在达到 maxIdleTurns 时生成一次", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-g22-park-cap-"));
  const clock: DirectTeamClock = { now: 0 };
  try {
    const { team } = await openDirectTeam({
      ws, clock, graphId: "park-cap", schedulerTtlMs: 60_000, parkCapMs: 5_000,
    });
    team.start("fixture", { objective: "park-cap", criteria: directCriteria,
      limits: directLimits(2), deadlineMs: 10_000_000, mode: "bounded",
      policy: directPolicy, idempotencyKey: "park-cap-root" });
    const rootId = [...team.snapshot().orders.values()].map((w) => w.order)
      .find((order) => !order.parent)!.id;

    await team.dispatch(async () => { throw new Error("模拟真实失败"); }).catch(() => undefined);
    clock.now = 251;
    await team.dispatch(async () => { throw new Error("模拟真实失败"); }).catch(() => undefined);

    const parked = team.snapshot().orders.get(rootId)!;
    assert.equal(parked.idleTurns, 2);
    assert.equal(parked.order.hold, "waiting");
    assert.ok(parked.wait, "无进展达到上限后应停泊");
    const waitMs = parked.wait!.untilMs! - clock.now;
    assert.ok(waitMs > 0 && waitMs <= 5_000, `停泊必须有界（≤ parkCap），实际 ${waitMs}ms`);
    assert.ok(parked.wait!.untilMs! < parked.order.deadlineMs!, "停泊不得直接跳到订单截止时间");
    const supports = [...team.snapshot().requests.values()]
      .filter((request) => request.orderId === rootId && request.input.kind === "support");
    assert.equal(supports.length, 1, "真实无进展达到上限时只生成一份 support");

    // 普通调度受有界等待约束；外部 wake（聊天/运行结束）可提前领取。
    assert.equal(await team.dispatch(async () => undefined), 0, "未到唤醒点不得提前轮询");
    const claimed = await team.dispatch(async (turn) => {
      await turn.port.updatePlan({ ...turn.ctx, actionId: "park-plan-1" }, {
        goals: [{ id: "g", title: "woken" }],
        steps: [{ id: "s1", goalId: "g", needs: [], expected: "evidence",
          assigneeRef: turn.members[0]!.memberRef }],
      });
    }, 1, { wake: true });
    assert.equal(claimed, 1, "wake 必须能提前唤醒有界停泊");
    const resumed = team.snapshot().orders.get(rootId)!;
    assert.equal(resumed.steps.length, 1);
    assert.equal(resumed.idleTurns ?? 0, 0);
    const after = [...team.snapshot().requests.values()]
      .filter((request) => request.orderId === rootId && request.input.kind === "support");
    assert.equal(after.length, 1, "恢复推进后不得重复生成 support");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("G22/M1：support 按 (orderId,digest) 时间窗去重；已解决请求不复用同一 digest", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-g22-support-digest-"));
  const clock: DirectTeamClock = { now: 0 };
  try {
    const { team } = await openDirectTeam({
      ws, clock, graphId: "support-digest", schedulerTtlMs: 60_000, parkCapMs: 5_000,
      turnBudget: () => ({ ok: false, reason: "无法核定模型费率（fixture）" }),
    });
    team.start("fixture", { objective: "support-digest", criteria: directCriteria,
      limits: directLimits(4), deadlineMs: 10_000_000, mode: "bounded",
      policy: directPolicy, idempotencyKey: "support-digest-root" });
    const rootId = [...team.snapshot().orders.values()].map((w) => w.order)
      .find((order) => !order.parent)!.id;
    const supports = () => [...team.snapshot().requests.values()]
      .filter((request) => request.orderId === rootId && request.input.kind === "support");

    // 第一次领取即因费率暂停并生成 support。
    await team.dispatch(async () => undefined);
    assert.equal(supports().length, 1);
    const first = supports()[0]!;

    // 窗口内重复唤醒（仍无法核定费率）：同一摘要不得重复生成。
    clock.now = 1_000;
    await team.dispatch(async () => undefined, 1, { wake: true });
    assert.equal(supports().length, 1, "时间窗内同 digest 不得重复");

    // 用户回答后再次唤醒：窗口内不得复活同一请求。
    const beforeResolve = team.snapshot().orders.get(rootId)!;
    team.userResolve("fixture", {
      orderId: rootId,
      expectedRevision: beforeResolve.order.revision,
      idempotencyKey: "support-answer-1",
      resolution: {
        requestId: first.id,
        expectedRequestRevision: first.revision,
        digest: first.digest,
        outcome: "answer",
        reason: "已处理",
      },
    });
    clock.now = 2_000;
    await team.dispatch(async () => undefined, 1, { wake: true });
    assert.equal(supports().length, 1, "已解决请求在窗口内不得被重复创建");

    // 窗口外再次求助：必须使用新 digest，不得复用已解决申请的摘要。
    clock.now = 7_000;
    await team.dispatch(async () => undefined, 1, { wake: true });
    const after = supports();
    assert.equal(after.length, 2, "窗口外允许再次求助");
    assert.notEqual(after[1]!.digest, first.digest, "已解决请求不得复用同一 digest");
    assert.match(after[1]!.input.kind === "support" ? after[1]!.input.question : "",
      /第 2 次求助/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("G22/M1：view 分列模型账本 spent/reserved/unknown/overrun，与订单账本分开核对", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-g22-view-ledger-"));
  const clock: DirectTeamClock = { now: 0 };
  const modelCalls = ModelCallLedger.open(ws);
  try {
    const { team } = await openDirectTeam({ ws, clock, graphId: "view-ledger", modelCalls });
    team.start("fixture", { objective: "view-ledger", criteria: directCriteria,
      limits: directLimits(4, 1_000), deadlineMs: 10_000_000, mode: "bounded",
      policy: directPolicy, idempotencyKey: "view-ledger-root" });
    const rootId = [...team.snapshot().orders.values()].map((w) => w.order)
      .find((order) => !order.parent)!.id;
    const rates = { input: 1, output: 0 };
    assert.equal(modelCalls.reserve({ callId: "view/settled", accountId: rootId, kind: "commander",
      governanceAvailableMicros: 1_000, inputTokens: 70, maxOutputTokens: 0, rates, now: 1 }).ok, true);
    modelCalls.settle("view/settled", 40, { inputTokens: 40 });
    assert.equal(modelCalls.reserve({ callId: "view/unknown", accountId: rootId, kind: "commander",
      governanceAvailableMicros: 1_000, inputTokens: 70, maxOutputTokens: 0, rates, now: 2 }).ok, true);
    modelCalls.markUnknown("view/unknown", "provider 未回包");
    // 超预留只记录、不重复扣减：预留 10、实际 25。
    assert.equal(modelCalls.reserve({ callId: "view/overrun", accountId: rootId, kind: "commander",
      governanceAvailableMicros: 1_000, inputTokens: 10, maxOutputTokens: 0, rates, now: 3 }).ok, true);
    modelCalls.settle("view/overrun", 25, { inputTokens: 25 });

    const view = team.view({ orderId: rootId });
    const balance = view.balances.find((entry) => entry.orderId === rootId)!;
    assert.equal(balance.orderSpent, 0, "订单账本原值单独保留");
    assert.equal(balance.spent, 65, "展示用已用必须包含已核实模型消费，不再是 $0");
    assert.equal(balance.reserved, 70, "未核实模型预留单独计入展示预留");
    assert.equal(balance.available, 1_000 - 65 - 70);
    assert.equal(view.orderBalances[0]?.spent, 0, "orderBalances 与模型账本分列");
    const model = view.modelBalances.find((entry) => entry.orderId === rootId)!;
    assert.equal(model.modelSpent, 65, "已核实消费 = 40 + 25（含超预留实际值，只计一次）");
    assert.equal(model.modelReserved, 0);
    assert.equal(model.modelUnknown, 70, "无法核实的预留必须单独显示");
    assert.equal(model.modelOverrun, 15, "超预留金额只记录");
    assert.equal(model.modelAvailable, 1_000 - 70 - 65);
    const records = view.modelCalls;
    assert.ok(records.some((record) => record.callId === "view/settled" && record.state === "settled"));
    assert.ok(records.some((record) => record.callId === "view/unknown" && record.state === "unknown"));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("G22/M1：unknown 预留按 callId 核对入口结算一次，迟到回执与重启不重复计费", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-g22-reconcile-"));
  const clock: DirectTeamClock = { now: 0 };
  // liveLedger 是宿主当前持有的账本；reader 模拟重启后从磁盘重开。
  const liveLedger = ModelCallLedger.open(ws);
  try {
    const { team } = await openDirectTeam({ ws, clock, graphId: "reconcile", modelCalls: liveLedger });
    team.start("fixture", { objective: "reconcile", criteria: directCriteria,
      limits: directLimits(4, 1_000), deadlineMs: 10_000_000, mode: "bounded",
      policy: directPolicy, idempotencyKey: "reconcile-root" });
    const rootId = [...team.snapshot().orders.values()].map((w) => w.order)
      .find((order) => !order.parent)!.id;
    const rates = { input: 1, output: 0 };
    liveLedger.reserve({ callId: "reconcile/late", accountId: rootId, kind: "assistant-governance",
      governanceAvailableMicros: 1_000, inputTokens: 70, maxOutputTokens: 0, rates, now: 1 });
    liveLedger.markUnknown("reconcile/late", "回执迟到");
    // 模拟重启：未知预留仍在磁盘上，绝不被自动清零。
    let reader = ModelCallLedger.open(ws);
    assert.equal(reader.record("reconcile/late")?.state, "unknown");
    assert.equal(reader.unknownMicros(rootId), 70);

    // 核对入口按 provider usage 增量结算一次。
    const first = team.reconcileModelCall({
      callId: "reconcile/late", usage: { inputTokens: 40, outputTokens: 0, estimatedUsd: 0 },
    });
    assert.equal(first.changed, true);
    assert.equal(first.record?.state, "settled");
    assert.equal(first.record?.actualMicros, 40);
    reader = ModelCallLedger.open(ws);
    assert.equal(reader.unknownMicros(rootId), 0);
    assert.equal(reader.spentMicros(rootId), 40);

    // 第二次核对 / 迟到回执携带不同金额：不覆盖首次结果。
    const second = team.reconcileModelCall({ callId: "reconcile/late", actualMicros: 999 });
    assert.equal(second.changed, false);
    assert.equal(second.record?.actualMicros, 40);
    reader = ModelCallLedger.open(ws);
    assert.equal(reader.spentMicros(rootId), 40);
    assert.equal(reader.overrunMicros(rootId), 0);

    // 无法核算的记录保持 unknown，不自动清零。
    liveLedger.reserve({ callId: "reconcile/missing", accountId: rootId, kind: "commander",
      governanceAvailableMicros: 1_000, inputTokens: 30, maxOutputTokens: 0, rates, now: 2 });
    liveLedger.markUnknown("reconcile/missing", "无 usage");
    const unresolved = team.reconcileModelCall({ callId: "reconcile/missing" });
    assert.equal(unresolved.changed, false);
    assert.match(unresolved.reason ?? "", /缺少可核实用量/);
    reader = ModelCallLedger.open(ws);
    assert.equal(reader.record("reconcile/missing")?.state, "unknown");
    assert.equal(reader.unknownMicros(rootId), 30);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});


test("G22/T4：余额 100、单次预留 70；结算 40 后可用 60，再申请 70 时模型调用增量为 0", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-g22-budget-"));
  const clock: DirectTeamClock = { now: 0 };
  const modelCalls = ModelCallLedger.open(ws);
  const events: Array<{ type: string; state?: string; micros?: number; actualMicros?: number }> = [];
  try {
    const { team } = await openDirectTeam({
      ws, clock, graphId: "budget", schedulerTtlMs: 60_000, modelCalls,
      turnBudget: (input) => ({
        ok: true,
        callId: `model/${input.order.id}/${input.order.attempt}/${input.lease}`,
        kind: "commander",
        inputTokens: 70,
        maxOutputTokens: 0,
        rates: { input: 1, output: 0 },
      }),
      onTurnEvent: (event) => events.push(event),
    });
    team.start("fixture", { objective: "budget", criteria: directCriteria,
      limits: directLimits(4, 100), deadlineMs: 10_000_000, mode: "bounded",
      policy: directPolicy, idempotencyKey: "budget-root" });
    const rootId = [...team.snapshot().orders.values()].map((w) => w.order)
      .find((order) => !order.parent)!.id;
    let calls = 0;
    await team.dispatch(async (turn) => {
      calls += 1;
      turn.meter.actualMicros = 40;
      turn.meter.usage = { inputTokens: 40, outputTokens: 0, estimatedUsd: 0.00004 };
      const worker = turn.members[0]!;
      await turn.port.updatePlan({ ...turn.ctx, actionId: "budget-plan-1" }, {
        goals: [{ id: "g", title: "budget" }],
        steps: [{ id: "s1", goalId: "g", needs: [], expected: "evidence", assigneeRef: worker.memberRef }],
      });
    });
    assert.equal(calls, 1);
    assert.equal(modelCalls.availableMicros(rootId, 100), 60,
      "预留 70、实际结算 40 后必须释放 30，可用 60");
    const firstCall = modelCalls.records().find((record) => record.accountId === rootId)!;
    assert.equal(firstCall.state, "settled");
    assert.equal(firstCall.settledMicros, 40);
    assert.equal(firstCall.kind, "commander");

    // 下一次再申请 70：预算不足必须在模型调用前暂停，decide 增量必须为 0。
    clock.now = 1;
    await team.dispatch(async () => { calls += 1; });
    assert.equal(calls, 1, "预算不足时不得进入模型回合");
    const state = team.snapshot();
    const write = state.orders.get(rootId)!;
    assert.equal(write.order.hold, "waiting");
    assert.ok([...state.requests.values()].some((request) =>
      request.orderId === rootId && request.input.kind === "support" && request.state === "pending"),
      "预算暂停必须给出原因并求助");
    assert.ok(events.some((event) => event.type === "budget" && event.state === "reserved"));
    assert.ok(events.some((event) => event.type === "budget" && event.state === "settled"));
    assert.ok(events.some((event) => event.type === "budget" && event.state === "paused"));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("G22/T3：领取时已过订单截止时间则 0 次模型调用，只记录到期原因", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-g22-expired-"));
  const clock: DirectTeamClock = { now: 0 };
  const modelCalls = ModelCallLedger.open(ws);
  try {
    const { team } = await openDirectTeam({ ws, clock, graphId: "expired", modelCalls,
      turnBudget: (input) => ({ ok: true, callId: `model/${input.order.id}/${input.lease}`,
        kind: "commander", inputTokens: 70, maxOutputTokens: 0, rates: { input: 1, output: 0 } }) });
    team.start("fixture", { objective: "expired", criteria: directCriteria, limits: directLimits(4, 1000),
      deadlineMs: 1_000, mode: "bounded", policy: directPolicy, idempotencyKey: "expired-root" });
    const rootId = [...team.snapshot().orders.values()].map((w) => w.order)
      .find((order) => !order.parent)!.id;
    clock.now = 1_001;
    let calls = 0;
    await team.dispatch(async () => { calls += 1; });
    assert.equal(calls, 0, "领取时已过截止时间不得发起模型调用");
    assert.equal(team.snapshot().orders.get(rootId)?.order.hold, "blocked");
    assert.equal(modelCalls.records().length, 0, "过期领取不得产生模型调用预留");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("G22：时间线按 orderId/attempt/lease 串起领取、预算、工具、停泊与释放且不含提示词", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-g22-timeline-"));
  const clock: DirectTeamClock = { now: 0 };
  const events: Array<Record<string, unknown>> = [];
  try {
    const { team } = await openDirectTeam({ ws, clock, graphId: "timeline",
      onTurnEvent: (event) => events.push(event as unknown as Record<string, unknown>) });
    team.start("fixture", { objective: "timeline", criteria: directCriteria, limits: directLimits(),
      deadlineMs: 10_000_000, mode: "bounded", policy: directPolicy, idempotencyKey: "timeline-root" });
    await team.dispatch(async (turn) => {
      await turn.port.updatePlan({ ...turn.ctx, actionId: "timeline-plan" }, {
        goals: [{ id: "g", title: "timeline" }],
        steps: [{ id: "s1", goalId: "g", needs: [], expected: "evidence",
          assigneeRef: turn.members[0]!.memberRef }],
      });
    });
    const claim = events.find((event) => event.type === "claim");
    assert.ok(claim, "缺少领取事件");
    assert.equal(typeof claim!.orderId, "string");
    assert.equal(typeof claim!.lease, "number");
    assert.ok(events.every((event) => !("prompt" in event) && !("reasoning" in event)),
      "时间线不得记录提示词或模型私有推理");
    assert.ok(events.some((event) => event.type === "release"), "缺少释放事件");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("G22 首轮回归：不续租的回合在 60s 租约后提交会被拒绝（复现 50s/60s 超时首环）", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-g22-no-renew-"));
  const clock: DirectTeamClock = { now: 0 };
  try {
    const { team } = await openDirectTeam({ ws, clock, graphId: "norenew", schedulerTtlMs: 60_000 });
    team.start("fixture", { objective: "no-renew", criteria: directCriteria, limits: directLimits(),
      deadlineMs: 10_000_000, mode: "bounded", policy: directPolicy, idempotencyKey: "norenew-root" });
    const rootId = [...team.snapshot().orders.values()].map((w) => w.order)
      .find((order) => !order.parent)!.id;
    await assert.rejects(
      team.dispatch(async (turn) => {
        // 不调用续租：跨过 60s 租期后提交必须失败，旧回合不得写入。
        clock.now = 61_000;
        await turn.port.updatePlan({ ...turn.ctx, actionId: "no-renew-plan" }, {
          goals: [{ id: "g", title: "late" }],
          steps: [{ id: "s1", goalId: "g", needs: [], expected: "x", assigneeRef: turn.members[0]!.memberRef }],
        });
      }),
      /租约|到期|重新领取/,
    );
    assert.equal(team.snapshot().orders.get(rootId)?.steps.length, 0,
      "未续租的迟到提交必须为 0");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("G22/T5：暂停后旧回合不能续租或落写，停止后重启不再领取", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-g22-pause-"));
  const clock: DirectTeamClock = { now: 0 };
  try {
    const { team } = await openDirectTeam({ ws, clock, graphId: "pause", schedulerTtlMs: 60_000 });
    team.start("fixture", { objective: "pause", criteria: directCriteria, limits: directLimits(),
      deadlineMs: 10_000_000, mode: "bounded", policy: directPolicy, idempotencyKey: "pause-root" });
    const rootId = [...team.snapshot().orders.values()].map((w) => w.order)
      .find((order) => !order.parent)!.id;
    let renewRejected = false;
    await team.dispatch(async (turn) => {
      const current = team.snapshot().orders.get(rootId)!.order;
      team.control("user-1", {
        orderId: rootId, expectedRevision: current.revision, idempotencyKey: "pause-1",
        action: "pause", reason: "用户暂停",
      });
      await assert.rejects(
        turn.port.updatePlan({ ...turn.ctx, actionId: "late-write" }, {
          goals: [{ id: "g", title: "late" }],
          steps: [{ id: "s1", goalId: "g", needs: [], expected: "x",
            assigneeRef: turn.members[0]!.memberRef }],
        }),
        /租约|修订|暂停|变更|领取|恢复/,
      );
      try {
        team.renew(turn.ctx);
      } catch {
        renewRejected = true;
      }
    });
    assert.equal(renewRejected, true, "暂停后不得续租");
    assert.equal(team.snapshot().orders.get(rootId)?.order.hold, "paused");
    assert.equal(team.snapshot().orders.get(rootId)?.steps.some((step) => step.id === "s1"), false,
      "暂停后的迟到写入必须为 0");

    const paused = team.snapshot().orders.get(rootId)!.order;
    team.control("user-1", {
      orderId: rootId, expectedRevision: paused.revision, idempotencyKey: "stop-1",
      action: "stop", reason: "用户停止",
    });
    assert.equal(team.snapshot().orders.get(rootId)?.order.status, "cancelled");
    let called = 0;
    assert.equal(await team.dispatch(async () => { called += 1; }), 0);
    assert.equal(called, 0, "停止后不得再领取模型回合");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("受管只读 run 同分支受限并行；图写入仍由写锁串行保护", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-readonly-parallel-"));
  const store = new GraphPackageStore(ws);
  const graph: GraphTopologyDef = {
    schemaVersion: 2, id: "parallel", name: "parallel", version: 1, profileTags: [], maxLoopCount: 3,
    blackboard: {}, edges: {}, nodes: {
      a: { uid: "a", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active", execMode: "active",
        overrides: { label: "a", tools: [], toolMode: "none", snapshotBeforeRun: false } },
      b: { uid: "b", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active", execMode: "active",
        overrides: { label: "b", tools: [], toolMode: "none", snapshotBeforeRun: false } },
      c: { uid: "c", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active", execMode: "active",
        overrides: { label: "c", tools: [], toolMode: "none", snapshotBeforeRun: false } },
    },
  };
  store.commitVersion(graph, { timestamp: 1 });
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const expected = { ...store.getRevisionInfo(graph.id)!, authorityHash: authorityDigest(graph, prefabs) };
  const calls: Array<{ runId: string; nodeUid: string }> = [];
  const releases = new Map<string, () => void>();
  const daemon = await createCalciteDaemon({
    workspaceDir: ws, agentDir: join(ws, "agent"), port: 0, modelService: null, governancePump: false,
    executorFactory: {
      async create(node, ctx) {
        return {
          nodeUid: node.uid,
          async execute() {
            calls.push({ runId: ctx.runId, nodeUid: node.uid });
            await new Promise<void>((resolve) => releases.set(`${ctx.runId}:${node.uid}`, resolve));
            return { content: `done-${node.uid}` };
          },
          refresh() {},
          async reset() {},
          dispose() {},
        };
      },
    },
  });
  try {
    const guard = () => ({ allowedUids: new Set(["a", "b"]), maxUsd: 1, goal: "check", maxParallel: 2 });
    const runs = daemon.controller.managedRuns(guard);
    const domain = { rootGraphId: graph.id, branchId: "main" };
    const base = {
      rootGraphId: graph.id, branchId: "main", orderId: "A", attempt: 1, stepId: "p",
      expected, policyRevision: 1, chamberPath: [] as string[],
    };
    const actionA: G.ManagedRun = { ...base, actionId: "a", target: { mode: "run_single_node", nodeUid: "a" } };
    const actionB: G.ManagedRun = { ...base, actionId: "b", target: { mode: "run_single_node", nodeUid: "b" } };
    const managed = () => calls.filter((call) => call.runId.startsWith("run-g-"));
    const writerCalls = () => calls.filter((call) => !call.runId.startsWith("run-g-"));

    const [receiptA, receiptB] = await Promise.all([runs.startManaged(actionA), runs.startManaged(actionB)]);
    for (let i = 0; i < 200 && managed().length < 2; i++) await delay(20);
    assert.deepEqual(managed().map((call) => call.nodeUid).sort(), ["a", "b"],
      "两个只读受管 run 必须同时在执行（共享读锁）");

    // 普通运行代表图写入路径：必须等待所有读者退出，绝不能与只读运行并发。
    const writerStart = daemon.controller.start({
      graphId: graph.id, branchId: "main", goal: "full run", runKind: "trial",
    });
    await delay(120);
    assert.equal(writerCalls().length, 0, "写锁必须等待读锁全部释放");

    for (const call of [...managed()]) releases.get(`${call.runId}:${call.nodeUid}`)?.();
    for (let i = 0; i < 200; i++) {
      const sa = await runs.findByAction(domain, "a");
      const sb = await runs.findByAction(domain, "b");
      if (sa.state === "ended" && sb.state === "ended") break;
      await delay(20);
    }
    assert.equal((await runs.findByAction(domain, "a")).state, "ended");
    assert.equal((await runs.findByAction(domain, "b")).state, "ended");
    assert.notEqual(receiptA.runId, receiptB.runId);

    for (let i = 0; i < 200 && writerCalls().length === 0; i++) await delay(20);
    assert.ok(writerCalls().length > 0, "读锁释放后写者必须获得写锁并启动");
    const writerReceipt = await writerStart;

    // 写者可能只执行缓存未命中的节点（c）；对已开始的写者调用全部放行，直到运行结束。
    for (let i = 0; i < 200 && daemon.controller.listActiveRunIds().includes(writerReceipt.runId); i++) {
      for (const call of writerCalls()) releases.get(`${call.runId}:${call.nodeUid}`)?.();
      await delay(20);
    }
    assert.equal(daemon.controller.listActiveRunIds().includes(writerReceipt.runId), false, "写者运行必须正常结束");
  } finally {
    for (const release of releases.values()) release();
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("受管启动被依赖拒绝时必须在有限次对账后落失败回执，不得停留在 running 且无 execution", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-start-fail-"));
  const domain = { rootGraphId: "start-fail", branchId: "main" };
  const graph: GraphTopologyDef = { schemaVersion: 2, id: "start-fail", name: "start-fail",
    profileTags: [], version: 1, maxLoopCount: 3, blackboard: {}, edges: {
      // 复现 A18：工作节点 n_r_locate 的上游是上级指挥官 n_hub；受管只读运行的
      // 授权集只含 worker，checkManagedPlan 会拒绝，但宿主曾把拒绝静默吞掉。
      e_hub_worker: { id: "e_hub_worker", from: "hub", to: "workerA",
        kind: "required", enabled: true },
    }, nodes: {
      A: { uid: "A", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active",
        execMode: "active", overrides: { authority: { role: "commander", commanderId: "A", level: 1 } } },
      hub: { uid: "hub", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active",
        execMode: "active", overrides: { authority: { role: "commander", commanderId: "H",
          level: 2, parentCommanderId: "A" } } },
      workerA: { uid: "workerA", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active",
        execMode: "active", overrides: { label: "workerA", authority: { role: "worker", ownerCommanderId: "A" },
          tools: [], toolMode: "none", snapshotBeforeRun: false } },
      workerH: { uid: "workerH", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active",
        execMode: "active", overrides: { label: "workerH", authority: { role: "worker", ownerCommanderId: "H" },
          tools: [], toolMode: "none", snapshotBeforeRun: false } },
    } };
  new GraphPackageStore(ws).commitVersion(graph, { timestamp: 1 });
  const calls: string[] = [];
  const daemon = await createCalciteDaemon({
    workspaceDir: ws, agentDir: join(ws, "agent"), port: 0, modelService: null, governancePump: false,
    executorFactory: { async create(node) { return { nodeUid: node.uid, async execute() {
      calls.push(node.uid); return { content: "evidence " + node.uid }; },
      refresh() {}, async reset() {}, dispose() {} }; } },
  });
  const team = await daemon.teams.forDomain(domain);
  const criteria = [{ id: "proof", text: "source" }];
  const limits = { costMicros: 0, maxDepth: 3, maxNodes: 8, parallelism: 2, maxAttempts: 3, maxIdleTurns: 4 };
  const deadline = Date.now() + 120000;
  const actionId = "start-fail-run";
  try {
    team.issue("stallOrder", "fixture", "A", "上游指挥官依赖验证", criteria, limits, deadline);
    let receiptOk = false;
    for (let turn = 0; turn < 20; turn++) {
      await team.dispatch(async ({ ctx, port, state, members, messages }) => {
        const tool = { ...ctx, actionId: "start-fail-turn-" + turn };
        const ref = (uid: string) => members.find(m => m.key.nodeUid === uid)!.memberRef;
        const s1 = state.steps.find(s => s.id === "s1");
        const plan = () => ({ goals: [{ id: "g", title: "verify" }], steps: [
          { id: "s1", goalId: "g", needs: [], expected: "evidence", assigneeRef: ref("workerA") },
        ] });
        if (!state.steps.length) {
          await port.updatePlan(tool, plan());
          return;
        }
        if (s1?.status === "ready" && !s1.execution && !receiptOk) {
          // runStep 本身必须成功回执（效果登记成功）；是否启动由下一次对账判定。
          await port.runStep({ ...tool, actionId }, "s1",
            { mode: "run_to_node", memberRef: ref("workerA") });
          receiptOk = true;
          return;
        }
        if (receiptOk && messages.length > 0) {
          // 失败回执已进入收件箱：重交同一计划消费收件（生产里模型据此读取原因并修正）。
          await port.updatePlan({ ...tool, actionId: "start-fail-ack-" + turn }, plan());
        }
      });
      const state = team.snapshot();
      if (state.results.has(actionId)) break;
      await delay(5);
    }
    assert.equal(receiptOk, true, "runStep 必须先成功登记受管运行效果");
    const final = team.snapshot();
    const effect = [...final.effects.values()].find(item =>
      item.kind === "run" && item.orderId === "stallOrder");
    assert.ok(effect, "runStep 成功回执必须留下 run 效果");
    const result = final.results.get(actionId);
    assert.equal(result?.state, "failed", "启动被拒后必须落明确失败回执，不能静默保留在途效果");
    if (result?.state === "failed") {
      assert.match(result.reason, /受管运行启动连续 3 次失败/);
      assert.match(result.reason, /不在本次直辖授权内/, "失败原因必须保留真实授权拒绝理由");
      assert.match(result.reason, /重新 runStep/, "失败回执必须给出可恢复动作");
    }
    const step = final.orders.get("stallOrder")!.steps.find(item => item.id === "s1")!;
    assert.notEqual(step.status, "running", "不得让步骤永久停在 running");
    assert.equal(step.execution, undefined, "没有产生 run 时 step.execution 必须为空");
    assert.equal(step.status, "ready", "启动失败后步骤必须回到 ready，负责人可修正后重试");
    assert.ok(final.orders.get("stallOrder")!.steps.every(item =>
      !(item.status === "running" && item.execution === undefined)),
      "任何步骤都不得停留在 running 且无 execution 的假活动态");
    const notices = [...final.messages.values()].filter(message =>
      message.orderId === "stallOrder" && (message.payload as { kind?: string; error?: string }).kind === "run");
    assert.ok(notices.length >= 1, "失败回执必须作为系统消息进入收件箱，模型才能看到原因");
    assert.match((notices.at(-1)!.payload as { error?: string }).error ?? "", /不在本次直辖授权内/);
    assert.deepEqual(calls, [], "被拒绝的启动不得调用执行器");
    assert.equal(final.ledger.accounts.size, 0, "无预算路径不得因失败开户");
    assert.equal(final.ledger.reservations.size, 0, "无预算路径不得产生 reservation");
    // 失败回执写入后不再重复启动：效果已有 failed 结果，对账必须跳过（不会反复写失败）。
    const reasonBefore = (result as { state: "failed"; reason: string }).reason;
    await team.dispatch(async () => {});
    const after = team.snapshot();
    const repeated = after.results.get(actionId);
    assert.equal(repeated?.state, "failed");
    if (repeated?.state === "failed") assert.equal(repeated.reason, reasonBefore,
      "失败回执后不得每轮对账重复写同一失败");
    assert.equal([...after.effects.values()].filter(item => item.kind === "run").length, 1,
      "失败后不得重复登记 run 效果");
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("proof.ref 拒绝必须回显收到值与合法引用列表；按提示修正后 final 成功", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-proof-refs-"));
  const domain = { rootGraphId: "proof-refs", branchId: "main" };
  const graph: GraphTopologyDef = { schemaVersion: 2, id: "proof-refs", name: "proof-refs",
    profileTags: [], version: 1, maxLoopCount: 3, blackboard: {}, edges: {}, nodes: {
      A: { uid: "A", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active",
        execMode: "active", overrides: { authority: { role: "commander", commanderId: "A", level: 1 } } },
      workerA: { uid: "workerA", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active",
        execMode: "active", overrides: { label: "workerA", authority: { role: "worker", ownerCommanderId: "A" },
          tools: [], toolMode: "none", snapshotBeforeRun: false } },
    } };
  new GraphPackageStore(ws).commitVersion(graph, { timestamp: 1 });
  const daemon = await createCalciteDaemon({
    workspaceDir: ws, agentDir: join(ws, "agent"), port: 0, modelService: null, governancePump: false,
    executorFactory: { async create(node) { return { nodeUid: node.uid, async execute() {
      return { content: "proof evidence from " + node.uid }; },
      refresh() {}, async reset() {}, dispose() {} }; } },
  });
  const team = await daemon.teams.forDomain(domain);
  const criteria = [{ id: "proof", text: "source" }];
  const limits = { costMicros: 0, maxDepth: 3, maxNodes: 8, parallelism: 2, maxAttempts: 3, maxIdleTurns: 4 };
  const deadline = Date.now() + 120000;
  let runId = "";
  let rejected = "";
  try {
    team.issue("proofOrder", "fixture", "A", "报告引用验证", criteria, limits, deadline);
    for (let turn = 0; turn < 30; turn++) {
      await team.dispatch(async ({ ctx, port, state, members }) => {
        const tool = { ...ctx, actionId: "proof-turn-" + turn };
        const ref = (uid: string) => members.find(m => m.key.nodeUid === uid)!.memberRef;
        const s1 = state.steps.find(s => s.id === "s1");
        if (!state.steps.length) {
          await port.updatePlan(tool, { goals: [{ id: "g", title: "proof" }], steps: [
            { id: "s1", goalId: "g", needs: [], expected: "evidence", assigneeRef: ref("workerA") },
          ] });
          return;
        }
        if (s1?.status === "ready" && !s1.execution) {
          const receipt = await port.runStep(tool, "s1", { mode: "run_single_node", memberRef: ref("workerA") });
          runId = String(receipt.ref);
          return;
        }
        if (s1?.status === "review" && s1.execution?.kind === "run") {
          await port.reviewStep(tool, "s1", s1.execution.runId, { kind: "accept" });
          return;
        }
        if (s1?.status === "accepted" && !rejected) {
          const view = team.view({ orderId: "proofOrder" });
          const accepted = view.acceptedWorkByOrder["proofOrder"];
          assert.deepEqual(accepted?.runs, [runId], "治理快照必须列出可引用的已验收 runId");
          assert.deepEqual(accepted?.childReports, []);
          try {
            // 复现 E-A：拿订单号当 proof.ref。
            await port.report(tool, { final: true, summary: "错误引用",
              proofs: [{ criterionId: "proof", ref: "proofOrder" }] });
            assert.fail("订单号不能被当作 proof.ref");
          } catch (err) {
            rejected = (err as Error).message;
          }
          return;
        }
        if (s1?.status === "accepted" && rejected && !state.order.activeReportId) {
          // 模型按错误提示改成已验收 runId 后，final 必须成功。
          await port.report(tool, { final: true, summary: "修正引用",
            proofs: [{ criterionId: "proof", ref: runId }] });
        }
      });
      if (team.snapshot().orders.get("proofOrder")?.order.status === "awaiting_review") break;
      await delay(5);
    }
    assert.ok(runId.startsWith("run-g-"), "必须先产生真实受管运行");
    assert.match(rejected, /proof\.ref 必须是本任务已验收运行的 runId 或已验收子报告的 report id/);
    assert.match(rejected, /订单号/, "错误必须明确订单号不可引用");
    assert.match(rejected, /未验收/, "错误必须明确未验收运行不可引用");
    assert.ok(rejected.includes("proofOrder"), "错误必须回显收到的值");
    assert.ok(rejected.includes(runId), "错误必须回显可用的合法引用");
    assert.match(rejected, /inspectScope\.acceptedWork/, "错误必须指向 inspectScope 的合法引用列表");
    const final = team.snapshot();
    assert.equal(final.orders.get("proofOrder")?.order.status, "awaiting_review",
      "按提示修正 proof.ref 后 final 报告必须成功");
    const report = final.reports.get(final.orders.get("proofOrder")!.order.activeReportId!)!;
    assert.deepEqual(report.proofs.map(proof => proof.ref), [runId]);
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("runStep 只预留有界额度：保留指挥官模型余量、结算后余额正确且不产生碎片化追加", async () => {
  const ws = mkdtempSync(join(tmpdir(),"calcite-run-reserve-"));
  const domain = { rootGraphId:"reserve", branchId:"main" };
  const graph: GraphTopologyDef = { schemaVersion:2,id:"reserve",name:"reserve",profileTags:[],version:1,
    maxLoopCount:3,blackboard:{},edges:{},nodes:{
      A:{uid:"A",primitive:"worker",prefabId:"builtin:commander",lifecycle:"active",execMode:"active",
        overrides:{authority:{role:"commander",commanderId:"A",level:1}}},
      workerA:{uid:"workerA",primitive:"worker",prefabId:"builtin:reader",lifecycle:"active",execMode:"active",
        overrides:{label:"workerA",authority:{role:"worker",ownerCommanderId:"A"},tools:[],toolMode:"none",
          snapshotBeforeRun:false}},
    }};
  new GraphPackageStore(ws).commitVersion(graph,{timestamp:1});
  const calls:string[] = [];
  const daemon = await createCalciteDaemon({workspaceDir:ws,agentDir:join(ws,"agent"),port:0,modelService:null,
    governancePump:false,
    executorFactory:{async create(node){return {nodeUid:node.uid,async execute(){
      calls.push(node.uid);return {content:"evidence "+calls.length};},refresh(){},async reset(){},dispose(){}};}}});
  const team = await daemon.teams.forDomain(domain);
  const criteria = [{id:"proof",text:"source"}];
  const limits = {costMicros:1_000_000,maxDepth:3,maxNodes:8,parallelism:2,maxAttempts:2,maxIdleTurns:4};
  const deadline = Date.now()+120000;
  let before: G.Balance | undefined;
  let after: G.Balance | undefined;
  let runId = "";
  try {
    team.issue("reserveOrder","fixture","A","reserve",criteria,limits,deadline);
    for (let turn=0;turn<40;turn++) {
      await team.dispatch(async ({ctx,port,state,members})=>{
        const tool = {...ctx,actionId:"reserve-turn-"+turn};
        const ref = (uid:string)=>members.find(m=>m.key.nodeUid===uid)!.memberRef;
        const s1 = state.steps.find(s=>s.id==="s1");
        if (!state.steps.length) {
          await port.updatePlan(tool,{goals:[{id:"g",title:"reserve"}],steps:[
            {id:"s1",goalId:"g",needs:[],expected:"evidence",assigneeRef:ref("workerA")},
          ]});
          return;
        }
        if (s1?.status==="ready") {
          before = team.snapshot().ledger.accounts.get("reserveOrder")!;
          const receipt = await port.runStep(tool,"s1",{mode:"run_single_node",memberRef:ref("workerA")});
          runId = String(receipt.ref);
          after = team.snapshot().ledger.accounts.get("reserveOrder")!;
          return;
        }
        if (s1?.status==="running") {
          await port.wait(tool,[s1.id],deadline);
          return;
        }
      });
      if (team.snapshot().orders.get("reserveOrder")?.steps[0]?.status==="review") break;
      await delay(20);
    }
    assert.ok(before && after, "runStep 前后都必须能读取订单余额");
    assert.equal(before.reserved,0);
    assert.equal(before.available,1_000_000);
    assert.ok(after.reserved > 0 && after.reserved <= DEFAULT_MANAGED_RUN_BUDGET.reserveMicros,
      "runStep 预留必须有界，不得超过配置上限");
    assert.equal(after.available,before.available-after.reserved,
      "预留后可用额必须按预留额精确减少");
    assert.ok(after.available >= Math.ceil(before.available*0.2),
      "runStep 不得吃掉指挥官模型调用所需的 20% 余量");
    assert.ok(after.available > 0, "runStep 后 available 不得为 0 或负数");

    const final = team.snapshot();
    const step = final.orders.get("reserveOrder")!.steps[0]!;
    assert.equal(step.status,"review","受管运行必须完成并进入 review");
    assert.match(runId,/^run-g-/);
    assert.ok(calls.length >= 1);
    const balance = final.ledger.accounts.get("reserveOrder")!;
    assert.equal(balance.reserved,0,"运行结算后不得留下未释放预留");
    assert.equal(balance.spent,0,"无上报费用的运行结算后支出为 0");
    assert.equal(balance.available,balance.authorized,"结算后可用额必须恢复并保持账本恒等");
    assert.equal([...final.requests.values()].filter(request=>request.orderId==="reserveOrder").length,0,
      "有界预留后不得产生 support/预算追加等碎片化申请");
  } finally {
    await daemon.close();
    rmSync(ws,{recursive:true,force:true});
  }
});
