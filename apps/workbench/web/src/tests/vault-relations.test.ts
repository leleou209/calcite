import {test} from "node:test";
import assert from "node:assert/strict";
import type {Topology,NodeInstance} from "../types.ts";
import {cabinetRelations} from "../components/vault-relations.ts";

test("文件柜归属和图谱实际绑定分开，停用边不作为资料去向",()=>{
  const node=(uid:string,overrides:NodeInstance["overrides"]):NodeInstance=>({
    uid,primitive:"worker",overrides,lifecycle:"active",execMode:"active",
  });
  const graph:Topology={schemaVersion:2,name:"测试",id:"g",version:1,profileTags:[],maxLoopCount:2,blackboard:{},
    nodes:{
      source:node("source",{knowledge:{storeKind:"cabinet",cabinetId:"other"}}),
      removed:node("removed",{knowledge:{storeKind:"cabinet",cabinetId:"unknown"}}),
      lead:node("lead",{label:"研发主管",authority:{role:"commander",commanderId:"C"}}),
      dev:node("dev",{label:"开发员",cabinetMounts:["own","lost"],authority:{role:"worker",ownerCommanderId:"C"}}),
    },
    edges:{
      a:{id:"a",from:"source",to:"dev",enabled:true,kind:"required"},
      b:{id:"b",from:"source",to:"lead",enabled:false,kind:"required"},
    }};
  const view=cabinetRelations(graph,[
    {id:"own",folder:"研发",title:"研发",category:"工作",graphId:"g"},
    {id:"other",folder:"规范",title:"规范",category:"通用"},
  ]);
  assert.deepEqual(view.owned.map(c=>c.id),["own"]);
  assert.equal(view.bindings[0]?.cabinet?.id,"other");
  assert.deepEqual(view.bindings[0]?.targets,[{uid:"dev",name:"开发员",owner:"研发主管"}]);
  assert.equal(view.bindings[1]?.cabinet,undefined);
  assert.deepEqual(view.mounts.map(m => [m.cabinet?.title,m.node,m.owner]),[
    ["研发","开发员","研发主管"],[undefined,"开发员","研发主管"],
  ]);
});
