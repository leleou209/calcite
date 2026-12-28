/**
 * 纯布线元件专属 ReactFlow 自定义节点组件（4 种轻量化异形外观）：
 * - RerouteFlowNode（线头）：极简圆点/微标签，1 进 N 出
 * - HubFlowNode（集线器）：左右 1:1 排线过桥，底槽拖线自动长出一对同名点
 * - RelayInFlowNode（收线盒）：实心组色顶栏，底槽每多接一条线，同组所有出线盒同步长出同名线头点
 * - RelayOutFlowNode（出线盒）：描边组色顶栏，可切换绑定组，严格镜像收线盒的同名输出线头点
 */
import { memo, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { UiIcon } from "./icons.tsx";
import { Handle, Position, type Node, type NodeProps, useUpdateNodeInternals } from "@xyflow/react";
import { CalciteSelect } from "./CalciteUi.tsx";
import type { NodeWiringConfig, WiringChannelDef } from "../types.ts";
import { PORT_TYPE_COLORS } from "../lib/flow-graph.ts";
import {
  WIRING_ADD_PORT_ID,
  normalizeRelayGroupKey,
  type RelayGroupSummary,
  type WiringFlowVisualState,
} from "../lib/wiring-ui.ts";

export interface WiringFlowNodeData extends Record<string, unknown> {
  uid: string;
  label: string;
  wiring: NodeWiringConfig;
  visualState?: WiringFlowVisualState;
  /** 仅 relay_in / relay_out：当前画布内所有可用传线盒组清单。 */
  relayGroups?: RelayGroupSummary[];
  /** 同组统一特征色（由传线组事实源同步，保证收/出线盒严格同色）。 */
  groupColor?: string;
  /** 1-based 传送门组编号（如 1 -> P1），用于同组肉眼配对识别。 */
  portalIndex?: number;
  /** 当前组配对的另一端节点 uid 列表（用于角标计数与一键定位跳转）。 */
  pairedUids?: string[];
  /** 每个通道 ID 在收线盒侧的接入边数（>0 表示已接源，0 表示未接源）。 */
  fedChannelCounts?: Record<string, number>;
  /** 当前悬停透视高亮的传线组 key。 */
  highlightedRelayGroupKey?: string | null;
  onHoverRelayGroup?: (groupKey: string | null) => void;
  onFocusNodeUid?: (targetUid: string) => void;
  onCreatePairedRelayOut?: (relayInUid: string) => void;
  onBindRelayOutGroup?: (relayOutUid: string, targetGroupId: string) => void;
  onRenameWiringChannel?: (nodeUid: string, channelId: string, nextLabel: string) => void;
  onRemoveWiringChannel?: (nodeUid: string, channelId: string) => void;
  onRenameRelayGroup?: (relayInUid: string, nextGroupName: string) => void;
  onSelectNode?: (uid: string) => void;
}

export type WiringFlowNodeType = Node<WiringFlowNodeData, "wiring">;

function channelDotColor(ch: WiringChannelDef, fallback: string): string {
  return ch.color || PORT_TYPE_COLORS[ch.dataType] || fallback;
}

const RELAY_DEEP_BG = "color-mix(in srgb, var(--wiring-color) 56%, var(--ink))";
const RELAY_IN_PILL_STYLE: CSSProperties = {
  background: "rgba(15, 23, 42, 0.44)",
  color: "var(--white)",
  border: "1px solid rgba(255, 255, 255, 0.30)",
};
const RELAY_IN_CHIP_STYLE: CSSProperties = {
  background: "rgba(15, 23, 42, 0.44)",
  color: "var(--white)",
  borderColor: "rgba(255, 255, 255, 0.38)",
};
const RELAY_OUT_PILL_STYLE: CSSProperties = {
  background: RELAY_DEEP_BG,
  color: "var(--white)",
  border: "none",
};
const RELAY_OUT_CHIP_STYLE: CSSProperties = {
  background: "var(--surface-1)",
  color: "var(--text-1)",
  border: "1px solid var(--border-strong)",
};
const WIRING_INLINE_INPUT_STYLE: CSSProperties = {
  background: "var(--surface-1)",
  color: "var(--text-1)",
  borderColor: "var(--accent)",
};
const WIRING_UNFED_TAG_STYLE: CSSProperties = {
  background: "color-mix(in srgb, var(--yellow) 16%, var(--surface-1))",
  borderColor: "color-mix(in srgb, var(--yellow) 44%, var(--border))",
  color: "color-mix(in srgb, var(--warn-ink) 36%, var(--text-1))",
};

/** 1. 线头（极简圆点 / 过线折点，1 进 N 出） */
export const RerouteFlowNode = memo(function RerouteFlowNode({
  data,
  selected,
}: NodeProps<WiringFlowNodeType>): ReactNode {
  const color = data.wiring.color || PORT_TYPE_COLORS[data.wiring.channels?.[0]?.dataType ?? "any"] || "var(--edge-default)";
  const state = data.visualState ?? "idle";
  const note = data.wiring.note?.trim();

  return (
    <div
      className={`wiring-reroute-node${selected ? " is-selected" : ""}${state !== "idle" ? ` is-${state}` : ""}`}
      data-testid={`wiring-node-reroute-${data.uid}`}
      style={{ "--wiring-color": color } as CSSProperties}
      title={note ? `线头：${note}（1 进 N 出）` : "线头（过线折点 · 1 进 N 出）"}
    >
      <Handle
        type="target"
        position={Position.Left}
        id="in"
        className="wiring-reroute-handle wiring-reroute-handle-in"
      />
      <div className="wiring-reroute-dot" />
      <Handle
        type="source"
        position={Position.Right}
        id="out"
        className="wiring-reroute-handle wiring-reroute-handle-out"
      />
      {note && (
        <div
          className="wiring-reroute-note"
          style={{
            background: "var(--surface-1)",
            borderColor: "var(--border-strong)",
            color: "var(--text-1)",
          }}
        >
          {note}
        </div>
      )}
    </div>
  );
});

/** 同步动态通道端口几何到 ReactFlow 内部 handleBounds，避免增删通道后连线落点错位。 */
function useSyncWiringHandles(nodeId: string, channelKey: string): void {
  const updateNodeInternals = useUpdateNodeInternals();
  const prevKeyRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (prevKeyRef.current === channelKey) return;
    prevKeyRef.current = channelKey;
    updateNodeInternals(nodeId);
    const rafId = requestAnimationFrame(() => updateNodeInternals(nodeId));
    return () => cancelAnimationFrame(rafId);
  }, [channelKey, nodeId, updateNodeInternals]);
}

/** 2. 集线器（多路并行有线排线盒：左进 → 右出 1:1 同名镜像） */
export const HubFlowNode = memo(function HubFlowNode({
  id,
  data,
  selected,
}: NodeProps<WiringFlowNodeType>): ReactNode {
  const channels = data.wiring.channels ?? [];
  useSyncWiringHandles(id || data.uid, channels.map((c) => c.id).join(","));
  const color = data.wiring.color || "var(--blue)";
  const state = data.visualState ?? "idle";
  const [editingChId, setEditingChId] = useState<string | null>(null);
  const [draftLabel, setDraftLabel] = useState("");

  const commitChannelRename = (chId: string): void => {
    const trimmed = draftLabel.trim();
    setEditingChId(null);
    if (trimmed) data.onRenameWiringChannel?.(data.uid, chId, trimmed);
  };

  return (
    <div
      className={`wiring-box-node wiring-hub-node${selected ? " is-selected" : ""}${state !== "idle" ? ` is-${state}` : ""}`}
      data-testid={`wiring-node-hub-${data.uid}`}
      style={{
        "--wiring-color": color,
        background: "var(--surface-1)",
        color: "var(--text-1)",
        borderColor: selected ? color : "color-mix(in srgb, var(--wiring-color) 42%, var(--border-strong))",
      } as CSSProperties}
    >
      <div
        className="wiring-box-head wiring-hub-head"
        style={{
          background: "color-mix(in srgb, var(--wiring-color) 14%, var(--surface-2))",
          color: "var(--text-1)",
          borderBottomColor: "var(--border)",
        }}
      >
        <span className="wiring-box-icon" aria-hidden="true" style={{ display: "inline-flex" }}><UiIcon name="grip" size={12} /></span>
        <span className="wiring-box-title" style={{ color: "var(--text-1)" }}>{data.label || "集线器"}</span>
        <span
          className="wiring-box-badge"
          style={{
            background: "var(--surface-1)",
            borderColor: "var(--border-strong)",
            color: "var(--text-1)",
          }}
        >
          {channels.length} 路
        </span>
      </div>

      <div className="wiring-channel-list">
        {channels.map((ch) => {
          const dotColor = channelDotColor(ch, color);
          const isEditing = editingChId === ch.id;
          return (
            <div key={ch.id} className="wiring-channel-row is-hub-row" data-channel-id={ch.id}>
              <Handle
                type="target"
                position={Position.Left}
                id={ch.id}
                className="wiring-port-handle wiring-port-in"
                style={{ background: dotColor }}
              />
              <span className="wiring-channel-dot" style={{ background: dotColor }} />
              {isEditing ? (
                <input
                  className="wiring-inline-input nodrag nopan"
                  style={WIRING_INLINE_INPUT_STYLE}
                  autoFocus
                  value={draftLabel}
                  onChange={(e) => setDraftLabel(e.target.value)}
                  onBlur={() => commitChannelRename(ch.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) commitChannelRename(ch.id);
                    if (e.key === "Escape") setEditingChId(null);
                  }}
                />
              ) : (
                <span
                  className="wiring-channel-label"
                  style={{ color: "var(--text-1)" }}
                  title="双击重命名线头"
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    setEditingChId(ch.id);
                    setDraftLabel(ch.label);
                  }}
                >
                  {ch.label}
                </span>
              )}
              <button
                type="button"
                className="wiring-channel-del nodrag nopan"
                title="移除该通道"
                onClick={(e) => {
                  e.stopPropagation();
                  data.onRemoveWiringChannel?.(data.uid, ch.id);
                }}
              >
                <UiIcon name="close" size={11} />
              </button>
              <Handle
                type="source"
                position={Position.Right}
                id={ch.id}
                className="wiring-port-handle wiring-port-out"
                style={{ background: dotColor }}
              />
            </div>
          );
        })}

        <div
          className="wiring-add-slot-row"
          data-testid={`wiring-add-slot-${data.uid}`}
          style={{ background: "var(--surface-2)", borderColor: "var(--border-strong)", color: "var(--text-2)" }}
        >
          <Handle
            type="target"
            position={Position.Left}
            id={WIRING_ADD_PORT_ID}
            className="wiring-port-handle wiring-port-add"
          />
          <span className="wiring-add-slot-text">+ 拖线接入新线头</span>
        </div>
      </div>
    </div>
  );
});

/** 3. 收线盒（传线盒·接收端：实心组色顶栏，每多收一根线头，所有同组出线盒同步长出同名线头点） */
export const RelayInFlowNode = memo(function RelayInFlowNode({
  id,
  data,
  selected,
}: NodeProps<WiringFlowNodeType>): ReactNode {
  const channels = data.wiring.channels ?? [];
  useSyncWiringHandles(id || data.uid, channels.map((c) => c.id).join(","));
  const color = data.groupColor || data.wiring.color || "var(--blue)";
  const portalTag = data.portalIndex ? `P${data.portalIndex}` : "";
  const groupKey = normalizeRelayGroupKey(data.wiring);
  const groupName = data.wiring.groupName?.trim() || data.label || "传线组";
  const pairedUids = data.pairedUids ?? [];
  const fedCounts = data.fedChannelCounts ?? {};
  const state = data.visualState ?? "idle";
  const isPeekHighlighted = Boolean(groupKey && data.highlightedRelayGroupKey === groupKey);

  const [editingGroup, setEditingGroup] = useState(false);
  const [draftGroup, setDraftGroup] = useState("");
  const [editingChId, setEditingChId] = useState<string | null>(null);
  const [draftCh, setDraftCh] = useState("");

  const commitGroupRename = (): void => {
    const trimmed = draftGroup.trim();
    setEditingGroup(false);
    if (trimmed) data.onRenameRelayGroup?.(data.uid, trimmed);
  };

  const commitChRename = (chId: string): void => {
    const trimmed = draftCh.trim();
    setEditingChId(null);
    if (trimmed) data.onRenameWiringChannel?.(data.uid, chId, trimmed);
  };

  return (
    <div
      className={`wiring-box-node wiring-relay-in-node${selected ? " is-selected" : ""}${isPeekHighlighted ? " is-peek" : ""}${state !== "idle" ? ` is-${state}` : ""}`}
      data-testid={`wiring-node-relay-in-${data.uid}`}
      data-portal-group={groupKey || undefined}
      data-portal-color={color}
      style={{
        "--wiring-color": color,
        background: "linear-gradient(180deg, color-mix(in srgb, var(--wiring-color) 7%, var(--surface-1)) 0%, var(--surface-1) 46%)",
        color: "var(--text-1)",
        borderColor: selected || isPeekHighlighted ? color : "color-mix(in srgb, var(--wiring-color) 62%, var(--border-strong))",
      } as CSSProperties}
      onMouseEnter={() => groupKey && data.onHoverRelayGroup?.(groupKey)}
      onMouseLeave={() => data.onHoverRelayGroup?.(null)}
    >
      <div
        className="wiring-box-head wiring-relay-in-head"
        style={{ background: RELAY_DEEP_BG, color: "var(--white)" }}
      >
        <span className="wiring-box-pill wiring-portal-pill" style={RELAY_IN_PILL_STYLE}>
          {portalTag ? `${portalTag}·收` : "收"}
        </span>
        {editingGroup ? (
          <input
            className="wiring-inline-input wiring-head-input nodrag nopan"
            style={WIRING_INLINE_INPUT_STYLE}
            autoFocus
            value={draftGroup}
            onChange={(e) => setDraftGroup(e.target.value)}
            onBlur={commitGroupRename}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) commitGroupRename();
              if (e.key === "Escape") setEditingGroup(false);
            }}
          />
        ) : (
          <span
            className="wiring-box-title"
            style={{ color: "var(--white)" }}
            title="双击修改传线盒组名（同组出线盒自动同步）"
            onDoubleClick={(e) => {
              e.stopPropagation();
              setEditingGroup(true);
              setDraftGroup(groupName);
            }}
          >
            {groupName}
          </span>
        )}
        {pairedUids.length > 0 ? (
          <button
            type="button"
            className="wiring-pair-chip nodrag nopan"
            style={RELAY_IN_CHIP_STYLE}
            data-testid={`wiring-jump-paired-${data.uid}`}
            title={`点击定位到配对出线盒（共 ${pairedUids.length} 个）`}
            onClick={(e) => {
              e.stopPropagation();
              data.onFocusNodeUid?.(pairedUids[0]!);
            }}
          >
            → {pairedUids.length}
          </button>
        ) : (
          <button
            type="button"
            className="wiring-pair-chip is-create nodrag nopan"
            style={RELAY_IN_CHIP_STYLE}
            data-testid={`wiring-spawn-out-${data.uid}`}
            title="在旁边快速创建一个配对出线盒"
            onClick={(e) => {
              e.stopPropagation();
              data.onCreatePairedRelayOut?.(data.uid);
            }}
          >
            + 出线盒
          </button>
        )}
      </div>

      <div className="wiring-channel-list">
        {channels.map((ch) => {
          const dotColor = channelDotColor(ch, color);
          const fed = (fedCounts[ch.id] ?? 0) > 0;
          const isEditing = editingChId === ch.id;
          return (
            <div
              key={ch.id}
              className={`wiring-channel-row is-relay-in-row${!fed ? " is-unfed" : ""}`}
              data-channel-id={ch.id}
            >
              <Handle
                type="target"
                position={Position.Left}
                id={ch.id}
                className="wiring-port-handle wiring-port-in"
                style={{ background: dotColor }}
              />
              <span className="wiring-channel-dot" style={{ background: dotColor }} />
              {isEditing ? (
                <input
                  className="wiring-inline-input nodrag nopan"
                  style={WIRING_INLINE_INPUT_STYLE}
                  autoFocus
                  value={draftCh}
                  onChange={(e) => setDraftCh(e.target.value)}
                  onBlur={() => commitChRename(ch.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) commitChRename(ch.id);
                    if (e.key === "Escape") setEditingChId(null);
                  }}
                />
              ) : (
                <span
                  className="wiring-channel-label"
                  style={{ color: fed ? "var(--text-1)" : "var(--text-2)" }}
                  title="双击重命名线头（同组出线盒将同步更新）"
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    setEditingChId(ch.id);
                    setDraftCh(ch.label);
                  }}
                >
                  {ch.label}
                </span>
              )}
              {!fed && <span className="wiring-unfed-tag" style={WIRING_UNFED_TAG_STYLE}>未接源</span>}
              <button
                type="button"
                className="wiring-channel-del nodrag nopan"
                title="移除该线头"
                onClick={(e) => {
                  e.stopPropagation();
                  data.onRemoveWiringChannel?.(data.uid, ch.id);
                }}
              >
                <UiIcon name="close" size={11} />
              </button>
            </div>
          );
        })}

        <div
          className="wiring-add-slot-row"
          data-testid={`wiring-add-slot-${data.uid}`}
          style={{ background: "var(--surface-2)", borderColor: "var(--border-strong)", color: "var(--text-2)" }}
        >
          <Handle
            type="target"
            position={Position.Left}
            id={WIRING_ADD_PORT_ID}
            className="wiring-port-handle wiring-port-add"
          />
          <span className="wiring-add-slot-text">+ 拖线接入新线头</span>
        </div>
      </div>
    </div>
  );
});

/** 4. 出线盒（传线盒·引出端：描边组色顶栏，自动镜像同组收线盒的同名线头点供拖出） */
export const RelayOutFlowNode = memo(function RelayOutFlowNode({
  id,
  data,
  selected,
}: NodeProps<WiringFlowNodeType>): ReactNode {
  const channels = data.wiring.channels ?? [];
  useSyncWiringHandles(id || data.uid, channels.map((c) => c.id).join(","));
  const color = data.groupColor || data.wiring.color || "var(--blue)";
  const portalTag = data.portalIndex ? `P${data.portalIndex}` : "";
  const groupKey = normalizeRelayGroupKey(data.wiring);
  const groupName = data.wiring.groupName?.trim() || data.label || "选择传线组";
  const relayGroups = data.relayGroups ?? [];
  const pairedUids = data.pairedUids ?? [];
  const fedCounts = data.fedChannelCounts ?? {};
  const state = data.visualState ?? "idle";
  const isOrphan = pairedUids.length === 0;
  const isPeekHighlighted = Boolean(groupKey && data.highlightedRelayGroupKey === groupKey);

  return (
    <div
      className={`wiring-box-node wiring-relay-out-node${selected ? " is-selected" : ""}${isOrphan ? " is-orphan" : ""}${isPeekHighlighted ? " is-peek" : ""}${state !== "idle" ? ` is-${state}` : ""}`}
      data-testid={`wiring-node-relay-out-${data.uid}`}
      data-portal-group={groupKey || undefined}
      data-portal-color={color}
      style={{
        "--wiring-color": color,
        background: isOrphan
          ? "var(--surface-1)"
          : "linear-gradient(180deg, color-mix(in srgb, var(--wiring-color) 7%, var(--surface-1)) 0%, var(--surface-1) 46%)",
        color: "var(--text-1)",
        ...(isOrphan
          ? {}
          : {
              borderColor:
                selected || isPeekHighlighted
                  ? color
                  : "color-mix(in srgb, var(--wiring-color) 62%, var(--border-strong))",
            }),
      } as CSSProperties}
      onMouseEnter={() => groupKey && data.onHoverRelayGroup?.(groupKey)}
      onMouseLeave={() => data.onHoverRelayGroup?.(null)}
    >
      <div
        className="wiring-box-head wiring-relay-out-head"
        style={{
          background: "color-mix(in srgb, var(--wiring-color) 13%, var(--surface-2))",
          color: "var(--text-1)",
          borderLeft: "3px solid var(--wiring-color)",
          borderBottom: "1.5px solid color-mix(in srgb, var(--wiring-color) 52%, var(--border))",
        }}
      >
        <span className="wiring-box-pill is-out wiring-portal-pill" style={RELAY_OUT_PILL_STYLE}>
          {portalTag ? `${portalTag}·出` : "出"}
        </span>
        {relayGroups.filter((g) => g.relayInUids.length > 0).length > 0 ? (
          <div className="nodrag nopan" style={{ flex: 1, minWidth: 0 }}>
            <CalciteSelect
              compact
              className="wiring-group-select"
              style={{
                background: "var(--surface-1)",
                color: "var(--text-1)",
                borderColor: "var(--border-strong)",
              }}
              testId={`wiring-group-select-${data.uid}`}
              value={data.wiring.groupId ?? ""}
              placeholder={isOrphan ? `${groupName}（未配对）` : "选择传线组"}
              title="切换该出线盒绑定的收线盒组"
              options={[
                ...(isOrphan && data.wiring.groupId
                  ? [{ value: data.wiring.groupId, label: `${groupName}（未配对）` }]
                  : []),
                ...relayGroups
                  .filter((g) => g.relayInUids.length > 0)
                  .map((g) => ({
                    value: g.groupId,
                    label: `${g.groupName}（${g.channels.length}）`,
                  })),
              ]}
              onValueChange={(val) => {
                if (val) data.onBindRelayOutGroup?.(data.uid, val);
              }}
            />
          </div>
        ) : (
          <span className="wiring-box-title" style={{ color: "var(--text-1)" }}>{groupName}</span>
        )}
        {pairedUids.length > 0 && (
          <button
            type="button"
            className="wiring-pair-chip is-out nodrag nopan"
            style={RELAY_OUT_CHIP_STYLE}
            data-testid={`wiring-jump-source-${data.uid}`}
            title="点击平滑定位到对应收线盒"
            onClick={(e) => {
              e.stopPropagation();
              data.onFocusNodeUid?.(pairedUids[0]!);
            }}
          >
            <UiIcon name="chevron-left" size={9} /> 源
          </button>
        )}
      </div>

      <div className="wiring-channel-list">
        {channels.length === 0 ? (
          <div className="wiring-empty-hint" style={{ color: "var(--text-2)" }}>
            {isOrphan ? "请选择一个收线盒组" : "收线盒接入线头后自动同步至此"}
          </div>
        ) : (
          channels.map((ch) => {
            const dotColor = channelDotColor(ch, color);
            const fed = !isOrphan && (fedCounts[ch.id] ?? 0) > 0;
            return (
              <div
                key={ch.id}
                className={`wiring-channel-row is-relay-out-row${!fed ? " is-unfed" : ""}`}
                data-channel-id={ch.id}
              >
                <span className="wiring-channel-dot" style={{ background: dotColor }} />
                <span
                  className="wiring-channel-label"
                  style={{ color: fed ? "var(--text-1)" : "var(--text-2)" }}
                  title={ch.label}
                >
                  {ch.label}
                </span>
                {!fed && <span className="wiring-unfed-tag" style={WIRING_UNFED_TAG_STYLE}>未接源</span>}
                <Handle
                  type="source"
                  position={Position.Right}
                  id={ch.id}
                  className="wiring-port-handle wiring-port-out"
                  style={{ background: dotColor }}
                />
              </div>
            );
          })
        )}
      </div>
    </div>
  );
});

/** 统一分发组件（单一 nodeType="wiring"，按 data.wiring.kind 自动切换 4 种异形外观）。 */
export const WiringFlowNode = memo(function WiringFlowNode(props: NodeProps<WiringFlowNodeType>): ReactNode {
  const kind = props.data.wiring?.kind ?? "reroute";
  if (kind === "hub") return <HubFlowNode {...props} />;
  if (kind === "relay_in") return <RelayInFlowNode {...props} />;
  if (kind === "relay_out") return <RelayOutFlowNode {...props} />;
  return <RerouteFlowNode {...props} />;
});
