import { useEffect, useState } from "react";
import type { DaemonTransport } from "../api/transport.ts";
import type { GraphSummary, Topology } from "../types.ts";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { CalciteSelect } from "./CalciteUi.tsx";
import type { VaultCabinetView } from "./vault-catalog.ts";
import { cabinetRelations } from "./vault-relations.ts";

export function VaultRelations({transport,cabinets,open}:{
  transport: DaemonTransport;
  cabinets: VaultCabinetView[];
  open: (path:string) => void;
}) {
  const [locale] = useLocale();
  const L = (zh:string,en:string) => pickLocale(locale,zh,en);
  const [graphs,setGraphs] = useState<GraphSummary[]>([]);
  const [selected,setSelected] = useState("");
  const [snapshot,setSnapshot] = useState<Topology>();
  const [status,setStatus] = useState<"loading"|"empty"|"error"|"ready">("loading");
  const [refresh,setRefresh] = useState(0);
  useEffect(() => {
    let active = true;
    setStatus("loading");
    setSnapshot(undefined);
    void (async () => {
      try {
        const list = await transport.rpc<GraphSummary[]>("workspace.list_graphs",{});
        if (!active) return;
        if (!Array.isArray(list)) throw new Error();
        setGraphs(list);
        const id = list.find(g=>g.graphId===selected)?.graphId ?? list[0]?.graphId;
        if (!id) {setStatus("empty"); return;}
        const raw = await transport.rpc<Topology | {graph:Topology}>("graph.load",{graphId:id});
        if (!active) return;
        const graph = "graph" in raw ? raw.graph : raw;
        if (graph.id !== id || !graph.nodes || !graph.edges) throw new Error();
        setSnapshot(graph);
        setStatus("ready");
      } catch { if (active) setStatus("error"); }
    })();
    return () => {active=false;};
  },[transport,selected,refresh]);

  const view = snapshot && cabinetRelations(snapshot,cabinets);
  return <div className="vc-groups" data-testid="vault-relations">
    <div className="vc-actions" style={{paddingBlock:12}}>
      {!!graphs.length && <CalciteSelect ariaLabel={L("查看产线","Pipeline")} value={snapshot?.id ?? selected}
        options={graphs.map(g=>({value:g.graphId,label:g.name,hint:g.graphId}))}
        onValueChange={setSelected} />}
      <button type="button" className="btn small" disabled={status==="loading"} onClick={()=>setRefresh(n=>n+1)}>
        {L("刷新","Refresh")}
      </button>
    </div>
    {status==="loading" && <p role="status">{L("读取产线…","Loading pipeline…")}</p>}
    {status==="error" && <p role="alert">{L("无法读取产线。请检查项目连接后刷新。","Pipeline unavailable. Check your project connection and refresh.")}</p>}
    {status==="empty" && <p>{L("当前项目还没有产线。","No pipelines in this project yet.")}</p>}
    {view && <div style={{overflowWrap:"anywhere"}}>
      <h3>{L("归属此产线","Owned by this pipeline")} · {view.owned.length}</h3>
      {view.owned.map(c=><button type="button" className="vault-folder-row vc-cabinet" key={c.id}
        onClick={()=>open(c.folder)}>{c.title} · {c.category}</button>)}
      <h3>{L("长期挂载","Mounted cabinets")} · {view.mounts.length}</h3>
      {view.mounts.map(m=><div key={JSON.stringify([m.uid,m.id])} style={{paddingBlock:6}}>
        {m.cabinet ? <button className="btn small" type="button" onClick={()=>open(m.cabinet!.folder)}>{m.cabinet.title}</button>
          : <strong>{m.id} {L("已失效，请在节点属性中解除","Unavailable. Unmount in node settings.")}</strong>}
        {" → "}{m.node}{m.owner && " · "+L("主管 ","Owner ")+m.owner}
      </div>)}
      <h3>{L("文件柜节点与下游连线","Cabinet nodes and downstream connections")} · {view.bindings.length}</h3>
      <p>{L("依据当前根产线配置。连线表示可传递资料，实际阅读以运行记录为准。","Current root pipeline configuration. Connections show possible delivery. Check runs for actual reads.")}</p>
      {view.bindings.map(b=><section key={b.uid} style={{paddingBlock:10,borderBottom:"1px solid var(--border)"}}>
        {b.cabinet ? <button className="btn small" type="button" onClick={()=>open(b.cabinet!.folder)}>{b.cabinet.title}</button>
          : <strong>{b.title || b.id} {L("请在节点属性中重新选择文件柜","Select a cabinet in node settings")}</strong>}
        {" → "}{b.node}
        {b.targets.map(t=><p key={t.uid}>↳ {t.name} {t.owner && " · "+L("主管 ","Owner ")+t.owner}</p>)}
        {!b.targets.length && <p>{L("未接下游","No downstream connections")}</p>}
      </section>)}
    </div>}
  </div>;
}
