import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCalciteDaemon } from "@calcite/daemon";
import { GraphPackageStore } from "@calcite/graph";
import { parseTaskReferences, type Governance as G, type GraphTopologyDef } from "@calcite/contract";
import { buildMaterialReader } from "../../packages/node-agent/src/task-materials.ts";
import { MountRegistry } from "../../apps/daemon/src/mount-registry.ts";
import { resolveTaskMaterials } from "../../apps/daemon/src/governance/task-references.ts";
import type { Projection } from "../../apps/daemon/src/governance/store.ts";

test("真实治理派单：固定版本、工作区资料与已验收子单的完整成果交给另一子单，独立复核可不继承",async t=>{
  const ws = mkdtempSync(join(tmpdir(),"handoff-"));
  t.after(()=>rmSync(ws,{recursive:true,force:true}));
  const graph:GraphTopologyDef={schemaVersion:2,id:"team",name:"team",version:1,profileTags:[],
    maxLoopCount:3,blackboard:{},edges:{},nodes:{}};
  for(const id of ["A","B","C"]){
    graph.nodes[id]={uid:id,prefabId:"builtin:commander",primitive:"worker",lifecycle:"active",execMode:"active",
      overrides:{authority:{role:"commander",commanderId:id,level:id==="A"?1:2,...(id==="A"?{}:{parentCommanderId:"A"})}}};
    const uid="w"+id;
    graph.nodes[uid]={uid,prefabId:"builtin:reader",primitive:"worker",lifecycle:"active",execMode:"active",
      overrides:{label:uid,authority:{role:"worker",ownerCommanderId:id},tools:[],toolMode:"none",snapshotBeforeRun:false}};
  }
  new GraphPackageStore(ws).commitVersion(graph,{timestamp:1});
  const received=new Map<string,readonly G.TaskMaterial[]>();
  const long="作者实际交付".repeat(2400)+"末尾事实";
  const daemon=await createCalciteDaemon({workspaceDir:ws,agentDir:join(ws,"agent"),vaultDir:join(ws,"vault"),
    knowledgeLibraryDir:join(ws,"books"),port:0,governancePump:false,modelService:null,
    executorFactory:{async create(node){return {nodeUid:node.uid,async execute(req){
      received.set(node.uid,req.taskMaterials??[]);
      return {content:node.uid==="wB"?long:"复核完成"};
    },refresh(){},async reset(){},dispose(){}}}}});
  try{
    const path="计划.md";
    const cabinet=daemon.vault.mkdir("档案",{title:"档案",category:"报告"}).cabinet!;
    daemon.vault.write({path:"档案/实验.md",content:"仅按需显示"});
    const cabinetRef="cabinetId://"+cabinet.id;
    daemon.vault.write({path,content:"第一版"});
    daemon.vault.write({path,content:"修改后"});
    writeFileSync(join(ws,"task.txt"),"指定材料");
    const team=await daemon.teams.forDomain({rootGraphId:"team",branchId:"main"});
    const criteria=[{id:"proof",text:"提交成果"}];
    const limits:G.Limits={costMicros:0,maxNodes:9,maxDepth:3,parallelism:2,maxAttempts:3,maxIdleTurns:8};
    const deadline=Date.now()+120000;
    team.issue("root","fixture","A","协作",criteria,limits,deadline,
      {allowDelegation:true,allowCreation:true,allowedPrefabIds:["builtin:reader"],humanFinalReview:false});
    let n=0;
    const mistakes:string[]=[];
    let forwarded="";
    for(let i=0;i<180&&!received.has("wA");i++){
      const count=await team.dispatch(async({ctx,port,state,members,children,reports,taskMaterials})=>{
        const call={...ctx,actionId:"materials"+(++n)};
        const id=ctx.actor.kind==="commander"?ctx.actor.nodeUid:"";
        if(id==="C")forwarded=taskMaterials?.[0]?.content??"";
        const member=(uid:string)=>members.find(m=>m.key.nodeUid===uid)!.memberRef;
        const step=(uid:string,needs:string[]=[])=>({id:uid,assigneeRef:member(uid),goalId:"g",needs,expected:"提交成果"});
        try{
          if(!state.steps.length){
            await port.updatePlan(call,{goals:[{id:"g",title:"协作"}],steps:id==="A"?
              [step("B"),step("C",["B"]),step("wA",["C"])]:[step("w"+id)]});
            return;
          }
          const child=children.find(c=>c.status==="awaiting_review");
          if(child){
            const report=reports.find(r=>r.id===child.activeReportId)!;
            await port.review(call,{orderId:child.id,attempt:report.attempt,reportId:report.id,
              reportSeq:report.seq,expectedRevision:child.revision},{kind:"accept"});
            return;
          }
          const ready=state.steps.find(s=>s.status==="ready");
          if(ready){
            if(ready.assignee.kind==="commander"){
              await port.issueOrder(call,ready.id,"子任务",criteria,{...limits,maxDepth:2},ready.id==="B"?
                [{source:"vault",ref:path,revision:1},{source:"resource",ref:"task.txt"},{source:"vault",ref:cabinetRef}]:undefined);
            }else{
              await port.runStep(call,ready.id,{mode:"run_single_node",memberRef:member(ready.id),...(id==="A"?{references:[]}:{})});
            }
            return;
          }
          const review=state.steps.find(s=>s.status==="review");
          if(review?.execution?.kind==="run"){
            await port.reviewStep(call,review.id,review.execution.runId,{kind:"accept"});
            return;
          }
          const pending=state.steps.filter(s=>s.status==="running");
          if(pending.length){await port.wait(call,pending.map(s=>s.id),deadline-1000);return;}
          const done=state.steps.at(-1)?.execution;
          if(done?.kind==="run")await port.report(call,{final:true,summary:"摘要",proofs:[{criterionId:"proof",ref:done.runId}]});
        }catch(error){mistakes.push(String(error));throw error;}
      });
      if(mistakes.length)break;
      if(!count)await delay(30);
    }
    assert.deepEqual(mistakes,[]);
    const assigned=received.get("wB")!;
    assert.deepEqual(assigned.slice(0,2).map(m=>m.content),["第一版","指定材料"]);
    assert.match(assigned[2]!.content,/实验.md/);
    assert.doesNotMatch(assigned[2]!.content,/仅按需显示/);
    const cabinetReader=buildMaterialReader(assigned,daemon.vault);
    const readFile=(file:number)=>cabinetReader.execute("r",{index:3,file},undefined,undefined,{} as never);
    daemon.vault.write({path:"档案/实验.md",content:"新版本"});
    assert.match(JSON.stringify((await readFile(1)).content),/仅按需显示/);
    await assert.rejects(readFile(2),/编号/);
    daemon.vault.move("档案/实验.md","其他/实验.md");
    await assert.rejects(readFile(1),/移出/);
    assert.ok(forwarded.endsWith(long),"上级交付跨单正文");
    assert.equal(received.get("wC")?.[0]?.content,forwarded);
    assert.deepEqual(received.get("wA"),[]);
    const reader=buildMaterialReader(received.get("wC")!);
    const first=await reader.execute("r",{index:1},undefined,undefined,{} as never);
    assert.ok(first.details.nextOffset);
    const last=await reader.execute("r",{index:1,offset:first.details.nextOffset},undefined,undefined,{} as never);
    assert.match(JSON.stringify(last.content),/末尾事实/);
    await assert.rejects(reader.execute("bad",{index:2},undefined,undefined,{} as never),/资料清单/);
  }finally{await daemon.close();}
});

test("引用协议拒绝越权字段、伪造内容和无效版本",()=>{
  for(const ref of [{source:"work",ref:"z",content:"fake"},{source:"vault",ref:"x",revision:0},
    {source:"resource",ref:"x",revision:1},{source:"file",ref:"z"}]){
    assert.throws(()=>parseTaskReferences([ref]));
  }
});

test("任务资料只接受授权挂载子路径，拒绝跨单猜测和内部凭据",t=>{
  const workspaceDir=mkdtempSync(join(tmpdir(),"refs-ws-"));
  const path=mkdtempSync(join(tmpdir(),"refs-ext-"));
  t.after(()=>{for(const dir of [workspaceDir,path])rmSync(dir,{recursive:true,force:true});});
  const mounts=new MountRegistry(workspaceDir);
  mounts.add({alias:"docs",path,access:"readonly",kind:"docs"});
  for(const name of ["a.md","b.md"])writeFileSync(join(path,name),name);
  writeFileSync(join(workspaceDir,".env"),"private");
  const current={order:{assignee:{kind:"commander"}},steps:[]} as unknown as G.OrderWrite;
  const get=(ref:string,source:G.TaskReference["source"]="resource")=>resolveTaskMaterials({} as Projection,
    current,[{source,ref}],{workspaceDir,mounts,readOutput:()=>undefined,canUseVault:()=>false,
      grants:()=>[{alias:"docs",access:"readonly",subpaths:["a.md"]}]});
  assert.equal(get("mount://docs/a.md")[0]?.content,"a.md");
  for(const invalid of ["mount://docs/b.md","mount://docs/../a.md",".env",".calcite/mounts.json",join(path,"a.md")]){
    assert.throws(()=>get(invalid),/无法读取资料/);
  }
  assert.throws(()=>get("other-team","work"),/已验收/);
  assert.throws(()=>get("notes.md","vault"),/未启用/);
});
