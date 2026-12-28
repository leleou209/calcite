import { useState } from "react";
import type { DaemonTransport } from "../../api/transport.ts";
import type { ServerTruthState } from "../../store/server-truth.ts";
import type { Topology } from "../../types.ts";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { Modal, nodeLabelOf } from "./ModalFrame.tsx";

export interface GroupToSubgraphModalProps {
  transport: DaemonTransport;
  server?: ServerTruthState;
  nodeUids: string[];
  suggestedGraphId?: string;
  onConfirm: (newGraphId: string, title: string) => void | Promise<void>;
  onClose: () => void;
}

/** W3-6：多选节点一键封装为引用产线。只做校验 + 端口映射预览，真正 graph.apply 由 onConfirm 决定。 */
export function GroupToSubgraphModal(props: GroupToSubgraphModalProps) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [newGraphId, setNewGraphId] = useState(props.suggestedGraphId ?? `sub-${Date.now().toString(36)}`);
  const [title, setTitle] = useState(() =>
    pickLocale(locale, `引用产线 ${props.nodeUids.length} 个步骤`, `Pipeline Ref (${props.nodeUids.length} steps)`),
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const topology: Topology | null = props.server?.topology ?? null;
  const selected = new Set(props.nodeUids);

  const inbound = topology
    ? Object.values(topology.edges).filter((edge) => !selected.has(edge.from) && selected.has(edge.to))
    : [];
  const outbound = topology
    ? Object.values(topology.edges).filter((edge) => selected.has(edge.from) && !selected.has(edge.to))
    : [];

  const confirm = async (): Promise<void> => {
    if (busy) return;
    const id = newGraphId.trim();
    if (!id) {
      setError(L("引用产线标识不能为空", "Pipeline reference ID cannot be empty"));
      return;
    }
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id)) {
      setError(L("引用产线标识仅允许字母数字与 . _ -，且不得以符号开头", "Pipeline reference ID may only contain letters, digits, ., _, -, starting with a letter or digit"));
      return;
    }
    if (topology && id === topology.id) {
      setError(L("引用产线标识不能与当前产线相同", "Pipeline reference ID cannot match the active pipeline ID"));
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await props.onConfirm(id, title.trim() || id);
      props.onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={L("封装为引用产线", "Extract as Pipeline Ref")}
      subtitle={L(`将选中的 ${props.nodeUids.length} 个步骤提取为独立产线并作为引用产线接入当前画布，原有配置与记录均保留`, `Extract ${props.nodeUids.length} selected steps into a referenced pipeline while preserving configs and history`)}
      onClose={props.onClose}
      footer={<><button className="btn ghost" disabled={busy} onClick={props.onClose}>{L("取消", "Cancel")}</button><button className="btn primary" disabled={busy} onClick={() => void confirm()}>{busy ? L("封装中…", "Extracting…") : L("封装并保存", "Extract & Save")}</button></>}
    >
      <label className="field"><span>{L("引用产线标识", "Pipeline Ref ID")}</span><input value={newGraphId} onChange={(e) => setNewGraphId(e.target.value)} placeholder="sub-auth-flow" /></label>
      <label className="field"><span>{L("引用产线名称", "Pipeline Ref Name")}</span><input value={title} onChange={(e) => setTitle(e.target.value)} /></label>
      <div className="paper-panel muted-panel" style={{ marginTop: 10 }}>
        <span className="eyebrow">{L("端口映射预览", "Port Mapping Preview")}</span>
        <p className="hint">{L("外部连入的线转为引用产线输入口，连出的线转为输出口；外层画布仅保留一个引用产线卡片。", "Incoming edges become pipeline reference inputs and outgoing edges become outputs; outer canvas keeps a single pipeline reference node.")}</p>
        <div style={{ display: "grid", gap: 6, gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))" }}>
          <div>
            <span className="eyebrow">{L(`输入 · ${inbound.length}`, `Inputs · ${inbound.length}`)}</span>
            <p className="mono" style={{ fontSize: 10 }}>{inbound.length ? inbound.map((edge) => `${nodeLabelOf(topology, edge.from)} → ${nodeLabelOf(topology, edge.to)}`).join("\n") : L("无外部输入", "No external inputs")}</p>
          </div>
          <div>
            <span className="eyebrow">{L(`输出 · ${outbound.length}`, `Outputs · ${outbound.length}`)}</span>
            <p className="mono" style={{ fontSize: 10 }}>{outbound.length ? outbound.map((edge) => `${nodeLabelOf(topology, edge.from)} → ${nodeLabelOf(topology, edge.to)}`).join("\n") : L("无外部输出", "No external outputs")}</p>
          </div>
        </div>
        <p className="subtle" style={{ fontSize: 10 }}>{L("包含步骤 · ", "Included steps · ")}{props.nodeUids.map((uid) => nodeLabelOf(topology, uid)).join(" · ") || L("（未选择步骤）", "(None selected)")}</p>
      </div>
      {error && <p className="hint" style={{ color: "var(--red, #b3403a)" }}>{error}</p>}
    </Modal>
  );
}
