/**
 * Wave 15 · 节点统一「输入 / 输出端口管理」面板（Port-as-Source-of-Truth）。
 *
 * 彻底消除「普通输出」与 `reject / error / route` 割裂：
 * - 所有流入节点的都是输入端口（数据类型 + 角色：必需 / 可选 / 参考背景 / 修订回流）
 * - 所有流出节点的都是输出端口（数据类型 + 作用标记：正常 / 驳回 reject / 异常 error / 条件路由 route / 产物 artifact）
 * - 实时展示每个端口已接入的上游 / 已连往的下游节点，修改自动落盘同步到画布手柄与 AI 执行器契约。
 */
import { useMemo, useState } from "react";
import { UiIcon } from "./icons.tsx";
import type {
  InputPortRole,
  NodeClassId,
  NodeInstance,
  NodePortsConfig,
  OutputPortRole,
  PortDataType,
  PortDef,
  Prefab,
  Topology,
} from "../types.ts";
import {
  PORT_ROLE_COLORS,
  PORT_TYPE_COLORS,
  categoryForNode,
  defaultPortsForNode,
} from "../lib/flow-graph.ts";
import { getNodeClassSpec, resolveNodeClass } from "../lib/node-kind-registry.ts";
import { localizePrefab, pickLocale, useLocale, type LocaleId } from "../lib/i18n.ts";
import { getPortTypeLabel, localizePortLabel } from "../lib/port-wiring.ts";
import { formatPortDataType } from "../lib/ui-labels.ts";
import { CalciteSelect } from "./CalciteUi.tsx";

export interface NodeIoPaneProps {
  node: NodeInstance;
  prefab?: Prefab;
  prefabs?: Prefab[];
  topology: Topology;
  ports?: NodePortsConfig;
  nodeClass?: NodeClassId;
  isBoard?: boolean;
  sourceMode?: string;
  onChangePorts: (next: NodePortsConfig | undefined) => void;
}

const PORT_DATA_TYPE_KEYS: readonly PortDataType[] = [
  "text",
  "json",
  "image",
  "document",
  "video",
  "audio",
  "file",
  "bundle",
  "any",
];

function getPortDataTypeOptions(locale: LocaleId): Array<{ value: PortDataType; label: string }> {
  return PORT_DATA_TYPE_KEYS.map((value) => ({
    value,
    label: locale === "en-US" ? (value === "any" ? "Any Type" : value === "document" ? "Document / PDF" : getPortTypeLabel(value, locale)) : formatPortDataType(value),
  }));
}

function getInputRoleOptions(locale: LocaleId): Array<{ value: InputPortRole; label: string }> {
  return [
    { value: "required", label: pickLocale(locale, "必需（等它到达再开始）", "Required (wait before running)") },
    { value: "optional", label: pickLocale(locale, "可选（缺省不阻断）", "Optional (non-blocking)") },
    { value: "context", label: pickLocale(locale, "参考素材（背景资料/规范）", "Reference (context / spec)") },
    { value: "feedback", label: pickLocale(locale, "打回修改意见", "Feedback / Rework") },
  ];
}

function getOutputRoleOptions(locale: LocaleId): Array<{ value: OutputPortRole; label: string }> {
  return [
    { value: "normal", label: pickLocale(locale, "正常输出", "Normal Output") },
    { value: "reject", label: pickLocale(locale, "打回重做", "Reject / Rework") },
    { value: "route", label: pickLocale(locale, "条件分支", "Conditional Route") },
    { value: "artifact", label: pickLocale(locale, "生成文件", "Artifact") },
    { value: "error", label: pickLocale(locale, "出错兜底", "Error Fallback") },
  ];
}

function uniquePortId(prefix: string, list: PortDef[]): string {
  const used = new Set(list.map((p) => p.id));
  if (!used.has(prefix)) return prefix;
  for (let i = 2; i < 99; i += 1) {
    const cand = `${prefix}_${i}`;
    if (!used.has(cand)) return cand;
  }
  return `${prefix}_${Date.now().toString(36).slice(-4)}`;
}

export function NodeIoPane({
  node,
  prefab,
  prefabs,
  topology,
  ports,
  nodeClass: explicitNodeClass,
  isBoard,
  sourceMode,
  onChangePorts,
}: NodeIoPaneProps) {
  const [locale] = useLocale();
  const [showAdvancedIds, setShowAdvancedIds] = useState(false);
  const showPortIds = node.primitive === "script" || showAdvancedIds;

  const portDataTypeOptions = useMemo(() => getPortDataTypeOptions(locale), [locale]);
  const inputRoleOptions = useMemo(() => getInputRoleOptions(locale), [locale]);
  const allOutputRoleOptions = useMemo(() => getOutputRoleOptions(locale), [locale]);

  const nodeClass = useMemo(
    () =>
      explicitNodeClass ??
      resolveNodeClass(node.primitive, { ...(prefab?.defaults ?? {}), ...node.overrides }),
    [explicitNodeClass, node.primitive, node.overrides, prefab?.defaults],
  );
  const classSpec = useMemo(() => getNodeClassSpec(nodeClass), [nodeClass]);
  const outputRoleOptions = useMemo(
    () =>
      classSpec.allowBranchOutputRoles
        ? allOutputRoleOptions
        : allOutputRoleOptions.filter((opt) => opt.value !== "reject" && opt.value !== "route" && opt.value !== "error"),
    [classSpec.allowBranchOutputRoles, allOutputRoleOptions],
  );
  const category = useMemo(() => categoryForNode(node, prefab), [node, prefab]);
  const defaults = useMemo(
    () => defaultPortsForNode(node.primitive, category, { isBoard, sourceMode }),
    [node.primitive, category, isBoard, sourceMode],
  );

  const isCustomInputs = Array.isArray(ports?.inputs);
  const isCustomOutputs = Array.isArray(ports?.outputs);
  const isCustom = isCustomInputs || isCustomOutputs;

  const effectiveInputs: PortDef[] = isCustomInputs ? ports!.inputs! : defaults.inputs;
  const effectiveOutputs: PortDef[] = isCustomOutputs ? ports!.outputs! : defaults.outputs;

  const prefabsById = useMemo(
    () => Object.fromEntries((prefabs ?? []).map((p) => [p.id, p])),
    [prefabs],
  );

  const nodeLabelOf = (uid: string): string => {
    const target = topology.nodes[uid];
    if (!target) return uid;
    const explicit = target.overrides.label;
    if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
    const targetPrefab = target.prefabId ? prefabsById[target.prefabId] : undefined;
    if (locale === "en-US" && targetPrefab) {
      const localizedName = localizePrefab(targetPrefab, locale).name.trim();
      if (localizedName) return localizedName;
    }
    const prefabLabel = targetPrefab?.defaults?.label;
    if (typeof prefabLabel === "string" && prefabLabel.trim()) return prefabLabel.trim();
    if (targetPrefab?.name?.trim()) return targetPrefab.name.trim();
    return uid;
  };

  const incomingByPort = useMemo(() => {
    const map = new Map<string, Array<{ edgeId: string; fromUid: string; kind: string }>>();
    const fallbackPort = effectiveInputs[0]?.id ?? "in";
    for (const edge of Object.values(topology.edges)) {
      if (!edge.enabled || edge.to !== node.uid) continue;
      const key = edge.toPort || fallbackPort;
      const arr = map.get(key) ?? [];
      arr.push({ edgeId: edge.id, fromUid: edge.from, kind: edge.kind });
      map.set(key, arr);
    }
    return map;
  }, [topology.edges, node.uid, effectiveInputs]);

  const outgoingByPort = useMemo(() => {
    const map = new Map<string, Array<{ edgeId: string; toUid: string; kind: string }>>();
    for (const edge of Object.values(topology.edges)) {
      if (!edge.enabled || edge.from !== node.uid) continue;
      let key = edge.fromPort;
      if (!key) {
        if (edge.kind === "reject") key = "reject";
        else if (edge.kind === "error") key = "error";
        else key = category === "judge" ? "pass" : "required";
      }
      const arr = map.get(key) ?? [];
      arr.push({ edgeId: edge.id, toUid: edge.to, kind: edge.kind });
      map.set(key, arr);
    }
    return map;
  }, [topology.edges, node.uid, category]);

  const commit = (nextInputs: PortDef[], nextOutputs: PortDef[]): void => {
    onChangePorts({
      inputs: nextInputs,
      outputs: nextOutputs,
    });
  };

  const addInput = (preset: { label: string; dataType: PortDataType; role: InputPortRole; prefix: string }): void => {
    const base = [...effectiveInputs];
    const id = uniquePortId(preset.prefix, base);
    base.push({
      id,
      label: preset.label,
      dataType: preset.dataType,
      role: preset.role,
      ...(preset.role === "optional" || preset.role === "context" ? { optional: true } : {}),
    });
    commit(base, [...effectiveOutputs]);
  };

  const addOutput = (preset: { label: string; dataType: PortDataType; role: OutputPortRole; prefix: string; routeKey?: string }): void => {
    const base = [...effectiveOutputs];
    const id = uniquePortId(preset.prefix, base);
    base.push({
      id,
      label: preset.label,
      dataType: preset.dataType,
      role: preset.role,
      ...(preset.routeKey ? { routeKey: preset.routeKey } : {}),
    });
    commit([...effectiveInputs], base);
  };

  const updateInput = (index: number, patch: Partial<PortDef>): void => {
    const next = effectiveInputs.map((item, idx) => {
      if (idx !== index) return item;
      const merged = { ...item, ...patch };
      if (patch.role) {
        merged.optional = patch.role === "optional" || patch.role === "context";
      }
      return merged;
    });
    commit(next, [...effectiveOutputs]);
  };

  const updateOutput = (index: number, patch: Partial<PortDef>): void => {
    const next = effectiveOutputs.map((item, idx) => (idx === index ? { ...item, ...patch } : item));
    commit([...effectiveInputs], next);
  };

  const removeInput = (index: number): void => {
    const next = effectiveInputs.filter((_, idx) => idx !== index);
    commit(next, [...effectiveOutputs]);
  };

  const removeOutput = (index: number): void => {
    const next = effectiveOutputs.filter((_, idx) => idx !== index);
    commit([...effectiveInputs], next);
  };

  return (
    <div className="insp-pane io-pane" data-testid="inspector-io-pane">
      {/* 顶部概览 */}
      <div className="io-summary-card">
        <div className="io-summary-copy">
          <span className="io-summary-title">
            {!classSpec.allowInputPorts
              ? pickLocale(locale, "输出口管理", "Output Ports")
              : !classSpec.allowOutputPorts
                ? pickLocale(locale, "接收口管理", "Receiver Ports")
                : pickLocale(locale, "输入输出管理", "Inputs & Outputs")}
          </span>
          <span className="io-summary-desc">
            {!classSpec.allowInputPorts
              ? pickLocale(locale, "素材节点作为流程起点，仅提供向下游发出的输出口。", "Resource nodes start the flow and only expose downstream output ports.")
              : !classSpec.allowOutputPorts
                ? pickLocale(locale, "交付节点作为流程终点，仅接收上游输入。", "Delivery nodes terminate the flow and only accept upstream inputs.")
                : classSpec.allowBranchOutputRoles
                  ? pickLocale(locale, "打回、异常与条件分支都作为输出口管理，连线时会自动匹配对应走向。", "Rejection, error fallback, and conditional routes are managed as output ports and auto-match edge kinds.")
                  : pickLocale(locale, "管理输入参考口与主输出口，连线时会自动按数据类型匹配。", "Manage input references and main outputs; edges match automatically by data type.")}
          </span>
        </div>
        <div className="io-summary-actions">
          {node.primitive !== "script" && (
            <button
              type="button"
              className="btn tiny ghost"
              style={{
                color: "var(--text-1)",
                background: "var(--surface-1)",
                borderColor: "var(--border)",
              }}
              onClick={() => setShowAdvancedIds((v) => !v)}
            >
              {showAdvancedIds
                ? pickLocale(locale, "隐藏高级标识", "Hide Port IDs")
                : pickLocale(locale, "显示高级标识", "Show Port IDs")}
            </button>
          )}
          {isCustom && (
            <button
              type="button"
              className="btn tiny"
              data-testid="io-reset-default-btn"
              onClick={() => onChangePorts(undefined)}
            >
              {pickLocale(locale, "恢复默认", "Reset Defaults")}
            </button>
          )}
        </div>
      </div>

      {/* 输入端口管理（仅允许输入的节点大类显示，resource 素材起点隐藏） */}
      {classSpec.allowInputPorts && (
      <section className="io-section" data-testid="io-inputs-section">
        <div className="io-section-head">
          <span className="io-section-title">
            {pickLocale(locale, "输入口", "Inputs")} ({effectiveInputs.length})
          </span>
          <div className="io-section-btns">
            <button
              type="button"
              className="btn tiny primary"
              data-testid="io-add-input-btn"
              onClick={() =>
                addInput({
                  label: pickLocale(locale, `输入 ${effectiveInputs.length + 1}`, `Input ${effectiveInputs.length + 1}`),
                  dataType: "text",
                  role: "required",
                  prefix: "in",
                })
              }
            >
              {pickLocale(locale, "+ 输入", "+ Input")}
            </button>
            <button
              type="button"
              className="btn tiny"
              data-testid="io-add-context-input-btn"
              onClick={() =>
                addInput({
                  label: pickLocale(locale, "参考素材", "Reference"),
                  dataType: "image",
                  role: "context",
                  prefix: "ref",
                })
              }
            >
              {pickLocale(locale, "+ 参考素材", "+ Reference")}
            </button>
          </div>
        </div>

        {effectiveInputs.length === 0 ? (
          <div className="io-empty-box">
            {pickLocale(locale, "暂无输入口，点击上方「+ 输入」添加。", 'No input ports yet. Click "+ Input" above to add one.')}
          </div>
        ) : (
          effectiveInputs.map((port, idx) => {
            const role = (port.role ?? (port.optional ? "optional" : "required")) as InputPortRole;
            const dotColor = PORT_ROLE_COLORS[role] ?? PORT_TYPE_COLORS[port.dataType] ?? PORT_TYPE_COLORS.any;
            const wired = incomingByPort.get(port.id) ?? [];
            return (
              <div
                key={`in-${port.id}-${idx}`}
                data-testid={`io-input-row-${idx}`}
                className="io-port-card"
              >
                <div className="io-port-head">
                  <span className="io-port-dot" style={{ background: "var(--surface-1)", borderColor: dotColor }} />
                  <input
                    aria-label={pickLocale(locale, `输入端口名称 ${idx + 1}`, `Input Port Name ${idx + 1}`)}
                    className="io-port-input"
                    value={localizePortLabel(port.label, locale)}
                    onChange={(e) => updateInput(idx, { label: e.target.value })}
                    placeholder={pickLocale(locale, "输入名称（如 需求正文 / 参考图）", "Input name (e.g. Prompt / Reference Image)")}
                  />
                  {showPortIds && (
                    <input
                      aria-label={pickLocale(locale, `输入端口 ID ${idx + 1}`, `Input Port ID ${idx + 1}`)}
                      className="mono io-port-input-id"
                      value={port.id}
                      onChange={(e) => updateInput(idx, { id: e.target.value.replace(/[^A-Za-z0-9_.-]/g, "") || port.id })}
                      title={pickLocale(locale, "端口标识（脚本中可按此标识读取数据）", "Port ID (referenced in scripts and templates)")}
                    />
                  )}
                  <button
                    type="button"
                    className="icon-btn lite"
                    aria-label={pickLocale(locale, "删除输入端口", "Remove input port")}
                    onClick={() => removeInput(idx)}
                  >
                    <UiIcon name="close" size={11} />
                  </button>
                </div>

                <div className="io-port-grid-2">
                  <CalciteSelect
                    value={port.dataType}
                    ariaLabel={pickLocale(locale, "输入数据类型", "Input Data Type")}
                    options={portDataTypeOptions}
                    onValueChange={(next) => updateInput(idx, { dataType: next as PortDataType })}
                  />
                  <CalciteSelect
                    value={role}
                    ariaLabel={pickLocale(locale, "输入作用角色", "Input Role")}
                    options={inputRoleOptions}
                    onValueChange={(next) => updateInput(idx, { role: next as InputPortRole })}
                  />
                </div>

                <div className="io-port-desc-row">
                  <input
                    className="io-port-input-desc"
                    value={port.description ?? ""}
                    onChange={(e) => updateInput(idx, { description: e.target.value })}
                    placeholder={pickLocale(locale, "给 AI 的端口说明（可选）", "Port hint for AI (optional)")}
                  />
                  <label className="io-check-inline">
                    <input
                      type="checkbox"
                      checked={Boolean(port.multiple)}
                      onChange={(e) => updateInput(idx, { multiple: e.target.checked })}
                    />
                    {pickLocale(locale, "多路接入", "Multi-wire")}
                  </label>
                </div>

                {wired.length > 0 && (
                  <div className="io-wired-list">
                    {wired.map((w) => (
                      <span key={w.edgeId} className="io-wired-pill">
                        ← {nodeLabelOf(w.fromUid)}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </section>
      )}

      {/* 输出端口管理（仅允许输出的节点大类显示，delivery 交付终点隐藏） */}
      {classSpec.allowOutputPorts && (
      <section className="io-section" data-testid="io-outputs-section">
        <div className="io-section-head">
          <span className="io-section-title">
            {pickLocale(locale, "输出口", "Outputs")} ({effectiveOutputs.length})
          </span>
          <div className="io-section-btns">
            <button
              type="button"
              className="btn tiny primary"
              data-testid="io-add-output-btn"
              onClick={() =>
                addOutput({
                  label: pickLocale(locale, `输出 ${effectiveOutputs.length + 1}`, `Output ${effectiveOutputs.length + 1}`),
                  dataType: "text",
                  role: "normal",
                  prefix: "out",
                })
              }
            >
              {pickLocale(locale, "+ 输出", "+ Output")}
            </button>
            {classSpec.allowBranchOutputRoles && (
              <>
                <button
                  type="button"
                  className="btn tiny"
                  data-testid="io-add-reject-output-btn"
                  onClick={() =>
                    addOutput({
                      label: pickLocale(locale, "打回意见", "Rejection Feedback"),
                      dataType: "text",
                      role: "reject",
                      prefix: "reject",
                    })
                  }
                >
                  {pickLocale(locale, "+ 打回口", "+ Reject")}
                </button>
                <button
                  type="button"
                  className="btn tiny"
                  data-testid="io-add-route-output-btn"
                  onClick={() =>
                    addOutput({
                      label: pickLocale(locale, "分支输出", "Branch Output"),
                      dataType: "text",
                      role: "route",
                      prefix: "route",
                      routeKey: `branch_${effectiveOutputs.length + 1}`,
                    })
                  }
                >
                  {pickLocale(locale, "+ 条件分支", "+ Route")}
                </button>
              </>
            )}
          </div>
        </div>

        {effectiveOutputs.length === 0 ? (
          <div className="io-empty-box">
            {pickLocale(locale, "暂无输出口，点击上方「+ 输出」添加。", 'No output ports yet. Click "+ Output" above to add one.')}
          </div>
        ) : (
          effectiveOutputs.map((port, idx) => {
            const role = (port.role ?? (port.id === "reject" ? "reject" : port.id === "error" ? "error" : "normal")) as OutputPortRole;
            const dotColor = PORT_ROLE_COLORS[role] ?? PORT_TYPE_COLORS[port.dataType] ?? PORT_TYPE_COLORS.any;
            const wired = outgoingByPort.get(port.id) ?? [];
            return (
              <div
                key={`out-${port.id}-${idx}`}
                data-testid={`io-output-row-${idx}`}
                className={`io-port-card${role === "reject" ? " is-reject" : role === "error" ? " is-error" : ""}`}
              >
                <div className="io-port-head">
                  <span
                    className="io-port-dot"
                    style={{
                      background: role === "normal" ? "var(--surface-1)" : dotColor,
                      borderColor: dotColor,
                    }}
                  />
                  <input
                    aria-label={pickLocale(locale, `输出端口名称 ${idx + 1}`, `Output Port Name ${idx + 1}`)}
                    className="io-port-input"
                    value={localizePortLabel(port.label, locale)}
                    onChange={(e) => updateOutput(idx, { label: e.target.value })}
                    placeholder={pickLocale(locale, "输出名称（如 通过报告 / 打回意见）", "Output name (e.g. Pass Report / Feedback)")}
                  />
                  {showPortIds && (
                    <input
                      aria-label={pickLocale(locale, `输出端口 ID ${idx + 1}`, `Output Port ID ${idx + 1}`)}
                      className="mono io-port-input-id"
                      value={port.id}
                      onChange={(e) => updateOutput(idx, { id: e.target.value.replace(/[^A-Za-z0-9_.-]/g, "") || port.id })}
                      title={pickLocale(locale, "输出端口标识", "Output Port ID")}
                    />
                  )}
                  <button
                    type="button"
                    className="icon-btn lite"
                    aria-label={pickLocale(locale, "删除输出端口", "Remove output port")}
                    onClick={() => removeOutput(idx)}
                  >
                    <UiIcon name="close" size={11} />
                  </button>
                </div>

                <div className="io-port-grid-2">
                  <CalciteSelect
                    value={port.dataType}
                    ariaLabel={pickLocale(locale, "输出数据类型", "Output Data Type")}
                    options={portDataTypeOptions}
                    onValueChange={(next) => updateOutput(idx, { dataType: next as PortDataType })}
                  />
                  <CalciteSelect
                    value={outputRoleOptions.some((opt) => opt.value === role) ? role : "normal"}
                    ariaLabel={pickLocale(locale, "输出作用标记", "Output Role")}
                    options={outputRoleOptions}
                    onValueChange={(next) =>
                      updateOutput(idx, {
                        role: next as OutputPortRole,
                        ...(next === "route" && !port.routeKey ? { routeKey: port.id } : {}),
                      })
                    }
                  />
                </div>

                {role === "route" && (
                  <input
                    className="mono io-port-input-desc"
                    value={port.routeKey ?? ""}
                    onChange={(e) => updateOutput(idx, { routeKey: e.target.value })}
                    placeholder={pickLocale(locale, "分支代号（如：通过 / 需修改）", "Route key (e.g. approved / needs_revision)")}
                  />
                )}

                <input
                  className="io-port-input-desc"
                  value={port.description ?? ""}
                  onChange={(e) => updateOutput(idx, { description: e.target.value })}
                  placeholder={pickLocale(locale, "说明这个口要输出什么内容（AI 会自动按此拆分输出）", "Describe what this port outputs (AI splits output accordingly)")}
                />

                {wired.length > 0 && (
                  <div className="io-wired-list">
                    {wired.map((w) => (
                      <span key={w.edgeId} className="io-wired-pill">
                        → {nodeLabelOf(w.toUid)}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </section>
      )}
    </div>
  );
}
