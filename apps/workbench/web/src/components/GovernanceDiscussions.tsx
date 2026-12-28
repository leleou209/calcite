import { useState } from "react";
import type { Governance as G } from "@calcite/contract";
import { useLocale, pickLocale } from "../lib/i18n.ts";
import { deriveActiveDiscussionThreads, reportKindLabel } from "../lib/governance-view.ts";
import { CalciteSelect } from "./CalciteUi.tsx";

type ReportEntry = Extract<G.ThreadEntry,{kind:"report"}>;
type Reply = (report:ReportEntry,decision:G.Decision)=>void;

function ReplyForm({entry,busy,onReply}:{entry:ReportEntry;busy:boolean;onReply:Reply}) {
  const [locale]=useLocale();
  const L=(zh:string,en:string)=>pickLocale(locale,zh,en);
  const [reason,setReason]=useState("");
  const [kind,setKind]=useState<G.NonFinalDecisionKind>(entry.reportKind==="help"?"answer":"approve");
  return <form onSubmit={e=>{
    e.preventDefault();
    if (!busy && reason.trim()) onReply(entry,{kind,reason:reason.trim()});
  }}>
    <CalciteSelect ariaLabel={L("批阅方式","Response")} value={kind} options={[
      {value:"answer",label:L("解答问题","Answer")},
      {value:"approve",label:L("同意继续","Approve")},
      {value:"revise",label:L("请修改","Request changes")},
      {value:"acknowledge",label:L("已阅","Acknowledge")},
    ]} onValueChange={v=>setKind(v as G.NonFinalDecisionKind)} />
    <textarea className="gov-textarea" aria-label={L("批阅意见","Feedback")}
      value={reason} placeholder={L("说明判断依据或下一步安排","Explain the decision or next steps")}
      onChange={e=>setReason(e.target.value)} />
    <button className="btn small primary" type="submit" disabled={busy || !reason.trim()}>
      {L("回复本条","Reply")}
    </button>
  </form>;
}

export function GovernanceDiscussions({view,order,busy,onReply}:{
  view:G.View|null;order:G.Order;busy:boolean;onReply:Reply;
}) {
  const [locale]=useLocale();
  const L=(zh:string,en:string)=>pickLocale(locale,zh,en);
  const threads=deriveActiveDiscussionThreads(view,order.id);
  const labels:Record<G.Decision["kind"],string>={
    accept:L("已验收","Accepted"),supplement:L("补证","More evidence"),rework:L("返工","Rework"),
    answer:L("答复","Answer"),approve:L("同意","Approved"),revise:L("修改意见","Changes requested"),
    acknowledge:L("已阅","Acknowledged"),hold_escalated:L("等待上级确认","Escalated"),
  };
  const canReply=order.status==="running" && (!order.hold || order.hold==="waiting") &&
    (!order.parent || view?.policies[order.id]?.humanFinalReview);
  if (!threads.length) return <p className="gov-hint">{L("这项任务还没有讨论记录。","No discussions for this task yet.")}</p>;
  return <div className="gov-discussions" data-testid="governance-discussions">
    {threads.map(t=>{
      const decisions = new Map<string,G.Decision[]>();
      for (const e of t.entries) {
        if (e.kind !== "ruling") continue;
        const rows=decisions.get(e.reportId) ?? [];
        rows.push(e.decision);
        decisions.set(e.reportId,rows);
      }
      return <details key={JSON.stringify([t.attempt,t.threadId])} className="gov-section"
        open={t.attempt===order.attempt && (t.status==="open" || t.status==="escalated")}>
        <summary className="gov-section-title">
          {reportKindLabel(t.latestKind,locale)} · {t.threadId} · {L("第 "+t.attempt+" 轮","Attempt "+t.attempt)}
        </summary>
        {t.entries.map(e=>{
          if (e.kind!=="report") return null;
          const rows=decisions.get(e.id) ?? [];
          const pending=(!rows.length || rows.at(-1)?.kind==="hold_escalated") &&
            e.reportKind!=="progress" && e.reportKind!=="final" && order.attempt===t.attempt;
          return <article key={e.id} className="gov-list-item">
            <strong>#{e.seq} · {reportKindLabel(e.reportKind,locale)}</strong>
            <div style={{whiteSpace:"pre-wrap"}}>{e.summary}</div>
            {e.references?.map((r,i)=><div key={i} className="gov-hint">{r.purpose} {r.ref}</div>)}
            {rows.map((d,i)=><div key={i} style={{borderInlineStart:"2px solid var(--border)",paddingInlineStart:10}}>
              <strong>{labels[d.kind]}</strong> {d.reason}
              {"nextGuidance" in d && d.nextGuidance && <div>{d.nextGuidance}</div>}
              {d.references?.map((r,j)=><div key={j} className="gov-hint">{r.purpose} {r.ref}</div>)}
            </div>)}
            {pending && canReply && <ReplyForm entry={e} busy={busy} onReply={onReply}/>}
          </article>;
        })}
      </details>;
    })}
  </div>;
}
