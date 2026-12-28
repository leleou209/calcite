import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCalciteDaemon } from "@calcite/daemon";
import { GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import { GlobalVaultStore } from "@calcite/node-agent";
import type { Governance as G, GraphTopologyDef } from "@calcite/contract";

test("受限指挥官给直属工作节点挂柜，普通工作流随目录版本刷新，点名运行不启动上游",async t=>{
  const ws = mkdtempSync(join(tmpdir(),"cabinet-mounts-"));
  t.after(()=>rmSync(ws,{recursive:true,force:true}));
  const vaultDir = join(ws,"vault");
  const vault = new GlobalVaultStore(vaultDir);
  const {id} = vault.mkdir("项目",{title:"项目",category:"设计"}).cabinet!;
  const other = vault.mkdir("其他",{title:"其他",category:"测试"}).cabinet!;
  const path = "项目/记录.md";
  vault.write({path,content:"v1"});
  const ref = "cabinetId://"+id;
  const graph:GraphTopologyDef = {schemaVersion:2,id:"team",name:"项目",version:1,profileTags:[],
    maxLoopCount:3,blackboard:{},nodes:{},edges:{e:{id:"e",kind:"required",enabled:true,from:"reader",to:"review"}}};
  for (const uid of ["A","reader","review"]) {
    graph.nodes[uid] = {uid,prefabId:uid==="A"?"builtin:commander":"builtin:reader",primitive:"worker",lifecycle:"active",execMode:"active",
      overrides:{label:uid,toolMode:"none",tools:[],snapshotBeforeRun:false,knowledgeAccess:{vault:"off"},
        ...(uid==="A"?{authority:{role:"commander",commanderId:"A",level:1},cabinetMounts:[id]}:
          {authority:{role:"worker",ownerCommanderId:"A"}})}};
  }
  const prefabs = new PrefabRegistry({workspaceDir:ws});
  prefabs.loadAll();
  for (const n of Object.values(graph.nodes)) n.syncedPrefabVersion = prefabs.get(n.prefabId!)!.version;
  const store = new GraphPackageStore(ws);
  store.commitVersion(graph,{timestamp:1});
  const calls:{uid:string,materials:readonly G.TaskMaterial[]}[] = [];
  const daemon = await createCalciteDaemon({workspaceDir:ws,agentDir:join(ws,"agent"),vaultDir,
    knowledgeLibraryDir:join(ws,"books"),port:0,governancePump:false,modelService:null,
    executorFactory:{async create(node){return {nodeUid:node.uid,async execute(req){
      calls.push({uid:node.uid,materials:req.taskMaterials??[]});
      return {content:"ok"+calls.length};
    },refresh(){},async reset(){},dispose(){}}}}});
  t.after(()=>daemon.close());
  const team = await daemon.teams.forDomain({rootGraphId:"team",branchId:"main"});
  team.issue("root","fixture","A","协作",[{id:"proof",text:"交付"}],
    {costMicros:0,maxNodes:9,maxDepth:3,parallelism:2,maxAttempts:3,maxIdleTurns:8},Date.now()+120000,
    {allowDelegation:true,allowCreation:true,allowedPrefabIds:["builtin:reader"],humanFinalReview:false});
  let outcome = "";
  let denied = "";
  await team.dispatch(async ({ctx,port,members})=>{
    const worker = members.find(m=>m.key.nodeUid==="reader")!.memberRef;
    const mount = (actionId:string,mountCabinet:string) => port.organizeScope({...ctx,actionId},
      [{kind:"configure",ref:worker,inputBindings:{mountCabinet}}]);
    try {await mount("wrong","cabinetId://"+other.id);} catch (e) {denied=String(e);}
    try {outcome=(await mount("correct",ref)).outcome;} catch (e) {outcome=String(e);}
  });
  assert.match(denied,/无权/);
  assert.equal(outcome,"pending");
  await team.recover();
  const updated = store.loadTopology("team")!;
  assert.deepEqual(updated.nodes.reader!.overrides.cabinetMounts,[id]);
  assert.deepEqual(updated.edges,graph.edges);
  const run = async (mode="run_to_node") => {
    const {runId}=await daemon.controller.start({graphId:"team",target:{mode,nodeUid:"review"}});
    for(let i=0;i<400 && daemon.controller.hasActiveRuns();i++) await delay(25);
    const view=await daemon.controller.view(runId);
    assert.equal(view.status,"completed",JSON.stringify(view).slice(0,700));
  };
  await run();
  assert.deepEqual(calls.map(c=>c.uid),["reader","review"]);
  assert.equal(calls[0]!.materials[0]!.ref,ref);
  assert.match(calls[0]!.materials[0]!.content,/"revision":1/);
  assert.deepEqual(calls[1]!.materials,[]);
  await run();
  assert.equal(calls.length,2,"目录未变时仍可复用");
  daemon.vault.write({path,content:"v2"});
  await run("run_single_node");
  assert.deepEqual(calls.slice(2).map(c=>c.uid),["review"]);
  await run();
  assert.deepEqual(calls.slice(3).map(c=>c.uid),["reader","review"]);
  assert.match(calls[3]!.materials[0]!.content,/"revision":2/);

  // Simulate the inspector removing the last cabinet. An old answer must not survive the grant change.
  updated.nodes.reader!.overrides.cabinetMounts = [];
  updated.version++;
  store.commitVersion(updated,{timestamp:Date.now()});
  await run();
  assert.deepEqual(calls.slice(5).map(c=>c.uid),["reader","review"]);
  assert.deepEqual(calls[5]!.materials,[]);
});
