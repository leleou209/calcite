import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex, type CompiledNodePlan } from "@calcite/contract";
import { GlobalVaultStore, PiNodeExecutorV2, type PiSessionCreateArgs } from "@calcite/node-agent";

test("Pi 收到资料索引与只读工具，换单后不能沿用上一单的工具",async t=>{
  const cwd=mkdtempSync(join(tmpdir(),"materials-pi-"));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const plan:CompiledNodePlan={
    uid:"reader",primitive:"worker",execMode:"active",configHash:"reader",
    config:{label:"reader",persona:"review",toolMode:"none",tools:[],references:[],
      outputContract:{mode:"text"},joinPolicy:"AND",retry:{maxAttempts:1,backoffMs:0,retryOn:[]},
      blackboardReads:[],blackboardWrites:[],workspaceIsolation:"shared",snapshotBeforeRun:false},
    incoming:[],outgoing:[],barrierIncoming:[],rejectIncoming:[],rejectOutgoing:[],errorOutgoing:[],conditionalOutgoing:{},
  };
  const sessions:PiSessionCreateArgs[]=[];
  const prompts:string[]=[];
  const vault = new GlobalVaultStore(join(cwd,"vault"));
  const worker=new PiNodeExecutorV2({
    vault,
    node:plan,ctx:{workspaceDir:cwd,graphId:"g",runId:"r",branchId:"main"},agentDir:join(cwd,"agent"),
    sessionFactory:async args=>{
      sessions.push(args);
      return {subscribe:()=>()=>{},prompt:async text=>{prompts.push(text);},
        sendUserMessage:async text=>{prompts.push(text);},abort:async()=>{},dispose(){},
        getLastAssistantText:()=>"ok",getSessionStats:()=>({tokens:{input:1,output:1,cacheRead:0,cacheWrite:0},cost:0})};
    }});
  t.after(()=>worker.dispose());
  const req={node:plan,input:"独立复核",entry:1,blackboardSlice:{},cwd};
  const content="仅在调用工具时可见";
  const result=await worker.execute({...req,taskMaterials:[{source:"work",ref:"run-1",content,digest:sha256Hex(content)}]});
  assert.equal(result.error,undefined);
  assert.match(prompts[0]!,/read_task_reference.*run-1/);
  assert.ok(!prompts[0]!.includes(content));
  assert.ok(sessions[0]!.tools.includes("read_task_reference"));
  const reader=sessions[0]!.customTools.find(tool=>tool.name==="read_task_reference")!;
  const read=await reader.execute("call",{index:1},undefined,undefined,{} as never);
  assert.ok(JSON.stringify(read.content).includes(content));
  assert.equal((await worker.execute({...req,entry:2})).error,undefined);
  assert.equal(sessions.length,2);
  assert.ok(!sessions[1]!.tools.includes("read_task_reference"));
  assert.doesNotMatch(prompts[1]!,/run-1/);

  const cabinet=vault.mkdir("项目",{title:"工程文档",category:"开发"}).cabinet!;
  vault.write({path:"项目/记录.md",content:"上次进度"});
  vault.write({path:"项目外/私密.md",content:"另一项"});
  plan.config.cabinetMounts=[cabinet.id,cabinet.id];
  plan.config.knowledgeAccess={vault:"off"};
  assert.equal((await worker.execute({...req,entry:3,taskMaterials:[{source:"work",ref:"run-2",content,digest:sha256Hex(content)}]})).error,undefined);
  assert.match(prompts[2]!,/run-2.*工程文档/);
  assert.doesNotMatch(prompts[2]!,/记录.md|上次进度/);
  assert.equal(prompts[2]!.split("cabinetId://").length,2);
  assert.ok(!sessions[2]!.tools.some(n=>n.startsWith("vault_")));
  const readMounted=async (i:number,index:number,file?:number)=>{
    const tool=sessions[i]!.customTools.find(t=>t.name==="read_task_reference")!;
    return JSON.stringify((await tool.execute("c",{index,file},undefined,undefined,{} as never)).content);
  };
  assert.doesNotMatch(await readMounted(2,2),/私密/);
  assert.match(await readMounted(2,2,1),/上次进度/);
  vault.write({path:"项目/记录.md",content:"今日进度"});
  assert.equal((await worker.execute({...req,entry:4})).error,undefined);
  assert.match(await readMounted(3,1,1),/今日进度/);
  assert.match(await readMounted(2,2,1),/上次进度/);
  plan.config.cabinetMounts=["missing"];
  assert.match((await worker.execute({...req,entry:5})).error??"",/重新选择或解除/);
});
