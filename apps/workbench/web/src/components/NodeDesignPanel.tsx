/**
 * Wave 13 · 右键「编辑节点（外观 / 大小 / 端口）」专属轻浮设计工作台。
 *
 * - 进入此模式后，画布上仅为目标节点激活 `<NodeResizer>` 四角拉伸，避免日常误触；
 * - 支持实时「搓外观」：形态 / 主题强调色 / 卡片底色 / 圆角 / 宽高精调 / 端口朝向 / 端口名常显（落 layout.json）；
 * - 端口编辑委托至 `units/node/NodeDesignPortEditor.tsx`（AG-06 / AG-02 收敛）。
 */
import { useEffect, useMemo, useState } from "react";
import { UiIcon } from "./icons.tsx";
import type {
  LayoutEntry,
  NodeOrientation,
  NodePortsConfig,
  NodeShapeMode,
  PortDef,
  Primitive,
} from "../types.ts";
import { categoryForNode, defaultPortsForNode } from "../lib/flow-graph.ts";
import { defaultDeliveryForType } from "../lib/port-wiring.ts";
import { MEDIA_NODE_MIN_H, MEDIA_NODE_MIN_W, defaultSizeForNode } from "../lib/canvas-constants.ts";
import { NodeDesignPortEditor, nextPortId } from "../units/node/NodeDesignPortEditor.tsx";

export interface NodeDesignPanelProps {
  nodeUid: string;
  label: string;
  primitive: Primitive;
  prefabId?: string;
  layoutEntry?: LayoutEntry;
  currentWidth: number;
  currentHeight: number;
  currentShape: NodeShapeMode;
  currentOrientation: NodeOrientation;
  currentPorts?: NodePortsConfig;
  onUpdatePresentation: (
    patch: Partial<
      Pick<
        LayoutEntry,
        "shape" | "orientation" | "accentColor" | "surfaceColor" | "borderRadius" | "showPortLabels" | "w" | "h"
      >
    >,
  ) => void;
  onSavePorts: (ports: NodePortsConfig | undefined) => Promise<void>;
  onClose: () => void;
}

const SHAPE_OPTIONS: Array<{ value: NodeShapeMode; label: string }> = [
  { value: "card", label: "标准卡片" },
  { value: "media", label: "媒体画框" },
  { value: "compact", label: "紧凑胶囊" },
  { value: "diamond", label: "菱形路由" },
  { value: "circle", label: "圆形辖区" },
  { value: "ellipse", label: "椭圆会话" },
];

const ACCENT_SWATCHES: Array<{ value: string | undefined; label: string; dot: string }> = [
  { value: undefined, label: "默认", dot: "#D4CFC2" },
  { value: "#D9A400", label: "暖金", dot: "#D9A400" },
  { value: "#2563EB", label: "晴空蓝", dot: "#2563EB" },
  { value: "#10B981", label: "翡翠绿", dot: "#10B981" },
  { value: "#E11D48", label: "珊瑚红", dot: "#E11D48" },
  { value: "#7C3AED", label: "紫罗兰", dot: "#7C3AED" },
  { value: "#F97316", label: "琥珀橙", dot: "#F97316" },
  { value: "#0D9488", label: "青碧", dot: "#0D9488" },
  { value: "#1F2937", label: "墨石", dot: "#1F2937" },
];

const SURFACE_SWATCHES: Array<{ value: string | undefined; label: string; fill: string }> = [
  { value: undefined, label: "默认", fill: "var(--surface-1)" },
  { value: "#FAF7EF", label: "暖纸", fill: "#FAF7EF" },
  { value: "#FFFBEB", label: "浅金", fill: "#FFFBEB" },
  { value: "#F0F9FF", label: "冰蓝", fill: "#F0F9FF" },
  { value: "#ECFDF5", label: "薄荷", fill: "#ECFDF5" },
  { value: "#FFF1F2", label: "浅绯", fill: "#FFF1F2" },
  { value: "#F5F3FF", label: "浅紫", fill: "#F5F3FF" },
];

const ORIENTATION_OPTIONS: Array<{ value: NodeOrientation; label: string }> = [
  { value: 0, label: "0° 左→右" },
  { value: 90, label: "90° 上→下" },
  { value: 180, label: "180° 右→左" },
  { value: 270, label: "270° 下→上" },
];

export function NodeDesignPanel(props: NodeDesignPanelProps) {
  const {
    nodeUid,
    label,
    primitive,
    prefabId,
    layoutEntry,
    currentWidth,
    currentHeight,
    currentShape,
    currentOrientation,
    currentPorts,
    onUpdatePresentation,
    onSavePorts,
    onClose,
  } = props;

  const inferredCategory = useMemo(
    () =>
      categoryForNode({
        uid: nodeUid,
        prefabId,
        primitive,
        overrides: { label },
        lifecycle: "active",
        execMode: "active",
      }),
    [nodeUid, prefabId, primitive, label],
  );
  const defaultPorts = useMemo(
    () => defaultPortsForNode(primitive, inferredCategory, { isBoard: prefabId === "builtin:source-board" }),
    [primitive, inferredCategory, prefabId],
  );

  const [tab, setTab] = useState<"appearance" | "ports">("appearance");
  const [inputsCustomized, setInputsCustomized] = useState<boolean>(() => Array.isArray(currentPorts?.inputs));
  const [outputsCustomized, setOutputsCustomized] = useState<boolean>(() => Array.isArray(currentPorts?.outputs));
  const [inputs, setInputs] = useState<PortDef[]>(() =>
    Array.isArray(currentPorts?.inputs) ? [...currentPorts.inputs] : [...defaultPorts.inputs],
  );
  const [outputs, setOutputs] = useState<PortDef[]>(() =>
    Array.isArray(currentPorts?.outputs) ? [...currentPorts.outputs] : [...defaultPorts.outputs],
  );
  const [portsDirty, setPortsDirty] = useState(false);
  const [savingPorts, setSavingPorts] = useState(false);

  // 切换目标节点时重置端口编辑草稿（保留显式空数组，不静默复活默认端口）
  useEffect(() => {
    const hasIn = Array.isArray(currentPorts?.inputs);
    const hasOut = Array.isArray(currentPorts?.outputs);
    setInputsCustomized(hasIn);
    setOutputsCustomized(hasOut);
    setInputs(hasIn ? [...currentPorts!.inputs!] : [...defaultPorts.inputs]);
    setOutputs(hasOut ? [...currentPorts!.outputs!] : [...defaultPorts.outputs]);
    setPortsDirty(false);
  }, [nodeUid, currentPorts, defaultPorts]);

  const defaultSpec = defaultSizeForNode({ primitive, prefabId, shape: currentShape });
  const radiusValue =
    typeof layoutEntry?.borderRadius === "number"
      ? layoutEntry.borderRadius
      : currentShape === "compact"
        ? 32
        : currentShape === "diamond"
          ? 22
          : 14;
  const minW = currentShape === "compact" ? 168 : currentShape === "media" ? MEDIA_NODE_MIN_W : 240;
  const minH = currentShape === "compact" ? 60 : currentShape === "media" ? MEDIA_NODE_MIN_H : 124;

  const addInputPort = (): void => {
    setInputs((prev) => {
      const id = nextPortId("in", prev);
      return [
        ...prev,
        {
          id,
          label: `输入 ${prev.length + 1}`,
          dataType: "text",
          role: "required",
          origin: "declared",
          delivery: defaultDeliveryForType("text"),
          bundleMode: "single",
        },
      ];
    });
    setInputsCustomized(true);
    setPortsDirty(true);
  };

  const addOutputPort = (): void => {
    setOutputs((prev) => {
      const id = nextPortId("out", prev);
      return [...prev, { id, label: `输出 ${prev.length + 1}`, dataType: "text", role: "normal" }];
    });
    setOutputsCustomized(true);
    setPortsDirty(true);
  };

  const updatePort = (
    side: "in" | "out",
    index: number,
    patch: Partial<PortDef>,
  ): void => {
    const setter = side === "in" ? setInputs : setOutputs;
    setter((prev) =>
      prev.map((item, i) => {
        if (i !== index) return item;
        const merged = { ...item, ...patch };
        if (side === "in" && patch.role) {
          merged.optional = patch.role === "optional" || patch.role === "context";
        }
        if (side === "in" && patch.dataType) {
          if (patch.delivery === undefined && item.delivery !== "bus_only") {
            merged.delivery = defaultDeliveryForType(patch.dataType);
          }
          if (patch.dataType === "bundle" && patch.bundleMode === undefined) {
            merged.bundleMode = "packet";
            merged.multiple = true;
          }
        }
        if (side === "out" && patch.role === "route" && !merged.routeKey) {
          merged.routeKey = merged.id;
        }
        return merged;
      }),
    );
    if (side === "in") setInputsCustomized(true);
    else setOutputsCustomized(true);
    setPortsDirty(true);
  };

  const removePort = (side: "in" | "out", index: number): void => {
    const setter = side === "in" ? setInputs : setOutputs;
    setter((prev) => prev.filter((_, i) => i !== index));
    if (side === "in") setInputsCustomized(true);
    else setOutputsCustomized(true);
    setPortsDirty(true);
  };

  const commitPorts = async (resetDefault = false): Promise<void> => {
    if (savingPorts) return;
    setSavingPorts(true);
    try {
      if (resetDefault) {
        await onSavePorts(undefined);
        setInputs([...defaultPorts.inputs]);
        setOutputs([...defaultPorts.outputs]);
        setInputsCustomized(false);
        setOutputsCustomized(false);
        setPortsDirty(false);
        return;
      }
      const cleanInputs = inputs.map((p, idx) => ({
        ...p,
        id: p.id.trim() || `in_${idx + 1}`,
        label: p.label.trim() || p.id.trim() || `输入 ${idx + 1}`,
      }));
      const cleanOutputs = outputs.map((p, idx) => ({
        ...p,
        id: p.id.trim() || `out_${idx + 1}`,
        label: p.label.trim() || p.id.trim() || `输出 ${idx + 1}`,
      }));
      const next: NodePortsConfig | undefined =
        inputsCustomized || outputsCustomized
          ? {
              ...(inputsCustomized ? { inputs: cleanInputs } : {}),
              ...(outputsCustomized ? { outputs: cleanOutputs } : {}),
            }
          : undefined;
      await onSavePorts(next);
      // 新增自定义端口后默认开启端口名称常显，方便连线一眼辨识
      if (next && (cleanInputs.length > 0 || cleanOutputs.length > 0) && !layoutEntry?.showPortLabels) {
        onUpdatePresentation({ showPortLabels: true });
      }
      setPortsDirty(false);
    } finally {
      setSavingPorts(false);
    }
  };

  return (
    <aside
      className="node-design-panel nodrag nopan"
      data-testid="node-design-panel"
      onMouseDown={(e) => e.stopPropagation()}
      style={{
        position: "absolute",
        top: 14,
        right: 14,
        width: 318,
        maxHeight: "calc(100% - 28px)",
        display: "flex",
        flexDirection: "column",
        background: "var(--surface-1, rgba(255, 253, 248, 0.97))",
        backdropFilter: "blur(10px)",
        border: "1px solid var(--border, #E2D9BE)",
        borderRadius: 14,
        boxShadow: "0 18px 40px rgba(58, 48, 24, 0.16)",
        zIndex: 60,
        overflow: "hidden",
        color: "var(--text-1, #17171A)",
      }}
    >
      {/* 头部 */}
      <div
        style={{
          padding: "11px 13px 9px",
          borderBottom: "1px solid var(--border, #EBE5D5)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          background: "var(--surface-2, #FAF7EE)",
        }}
      >
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 10, fontWeight: 700, color: "#9A6700", letterSpacing: ".03em" }}>
            <UiIcon name="sliders" size={11} /> 调整外观与接口
          </div>
          <strong style={{ display: "block", fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {label}
          </strong>
        </div>
        <button
          type="button"
          className="btn tiny primary"
          data-testid="node-design-done-btn"
          onClick={onClose}
        >
          完成 (Esc)
        </button>
      </div>

      {/* 提示条 + 双标签切换 */}
      <div style={{ padding: "8px 12px", borderBottom: "1px solid var(--border, #EFEADF)", display: "grid", gap: 7 }}>
        <div style={{ fontSize: 10.5, color: "var(--text-2, #7C776B)" }}>
          可直接拖拽画布中卡片四角调整大小。
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 4, padding: 3, borderRadius: 9, background: "var(--surface-2, #F1ECE0)" }}>
          <button
            type="button"
            data-testid="node-design-appearance-tab"
            onClick={() => setTab("appearance")}
            style={{
              border: "none",
              borderRadius: 7,
              padding: "5px 8px",
              fontSize: 11.5,
              fontWeight: 600,
              cursor: "pointer",
              background: tab === "appearance" ? "var(--surface-1)" : "transparent",
              color: tab === "appearance" ? "var(--text-1, #17171A)" : "var(--text-2, #6E685C)",
              boxShadow: tab === "appearance" ? "0 1px 4px rgba(0,0,0,.08)" : "none",
            }}
          >
            外观与大小
          </button>
          <button
            type="button"
            data-testid="node-design-ports-tab"
            onClick={() => setTab("ports")}
            style={{
              border: "none",
              borderRadius: 7,
              padding: "5px 8px",
              fontSize: 11.5,
              fontWeight: 600,
              cursor: "pointer",
              background: tab === "ports" ? "var(--surface-1)" : "transparent",
              color: tab === "ports" ? "var(--text-1, #17171A)" : "var(--text-2, #6E685C)",
              boxShadow: tab === "ports" ? "0 1px 4px rgba(0,0,0,.08)" : "none",
            }}
          >
            输入 / 输出接口 ({inputs.length}/{outputs.length})
          </button>
        </div>
      </div>

      {/* 主体滚动区 */}
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "11px 12px", display: "grid", gap: 12, alignContent: "start" }}>
        {tab === "appearance" ? (
          <>
            {/* 1. 形态 */}
            <div style={{ display: "grid", gap: 6 }}>
              <span style={{ fontSize: 11, fontWeight: 700, color: "var(--text-2, #575247)" }}>卡片样式</span>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 5 }}>
                {SHAPE_OPTIONS.map((opt) => {
                  const active = currentShape === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      data-testid={`node-design-shape-${opt.value}`}
                      onClick={() => {
                        if (opt.value === "compact") {
                          onUpdatePresentation({ shape: opt.value, w: 212, h: 72 });
                        } else {
                          onUpdatePresentation({ shape: opt.value });
                        }
                      }}
                      style={{
                        padding: "6px 8px",
                        borderRadius: 8,
                        border: `1px solid ${active ? "#D9A400" : "var(--border, #E4DEC9)"}`,
                        background: active ? "color-mix(in srgb, #D9A400 16%, var(--surface-1))" : "var(--surface-1)",
                        color: active ? "#7A5A04" : "var(--text-1, #3E3A33)",
                        fontSize: 11.5,
                        fontWeight: active ? 700 : 500,
                        cursor: "pointer",
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 2. 主题强调色 */}
            <div style={{ display: "grid", gap: 6 }}>
              <span style={{ fontSize: 11, fontWeight: 700, color: "var(--text-2, #575247)" }}>主题色（边条与图标）</span>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {ACCENT_SWATCHES.map((sw) => {
                  const active = layoutEntry?.accentColor === sw.value;
                  return (
                    <button
                      key={sw.label}
                      type="button"
                      title={sw.label}
                      data-testid={`node-design-accent-${sw.value ?? "default"}`}
                      onClick={() => onUpdatePresentation({ accentColor: sw.value })}
                      style={{
                        width: 24,
                        height: 24,
                        borderRadius: 999,
                        border: active ? "2px solid var(--text-1, #17171A)" : "1px solid var(--border, #D6CEB8)",
                        background: sw.dot,
                        cursor: "pointer",
                        boxShadow: active ? "0 0 0 2px var(--surface-1) inset" : "none",
                      }}
                    />
                  );
                })}
              </div>
            </div>

            {/* 3. 卡片底色 */}
            <div style={{ display: "grid", gap: 6 }}>
              <span style={{ fontSize: 11, fontWeight: 700, color: "var(--text-2, #575247)" }}>卡片底色</span>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {SURFACE_SWATCHES.map((sw) => {
                  const active = layoutEntry?.surfaceColor === sw.value;
                  return (
                    <button
                      key={sw.label}
                      type="button"
                      title={sw.label}
                      onClick={() => onUpdatePresentation({ surfaceColor: sw.value })}
                      style={{
                        padding: "3px 8px",
                        borderRadius: 999,
                        border: `1px solid ${active ? "#D9A400" : "var(--border, #DDD6C2)"}`,
                        background: sw.fill,
                        color: sw.value ? "#3E3A33" : "var(--text-1, #3E3A33)",
                        fontSize: 10.5,
                        fontWeight: active ? 700 : 500,
                        cursor: "pointer",
                      }}
                    >
                      {sw.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 4. 圆角 */}
            <div style={{ display: "grid", gap: 5 }}>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, fontWeight: 700, color: "var(--text-2, #575247)" }}>
                <span>卡片圆角</span>
                <span className="mono" style={{ fontWeight: 500 }}>{radiusValue}px</span>
              </div>
              <input
                type="range"
                min={0}
                max={32}
                step={2}
                value={radiusValue}
                onChange={(e) => onUpdatePresentation({ borderRadius: Number(e.target.value) })}
              />
            </div>

            {/* 5. 尺寸精调 */}
            <div style={{ display: "grid", gap: 6 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <span style={{ fontSize: 11, fontWeight: 700, color: "var(--text-2, #575247)" }}>尺寸</span>
                <button
                  type="button"
                  className="btn tiny ghost"
                  onClick={() => onUpdatePresentation({ w: defaultSpec.width, h: defaultSpec.height })}
                >
                  重置默认
                </button>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
                <label style={{ display: "grid", gap: 3, fontSize: 10.5, color: "var(--text-2, #6E685C)" }}>
                  宽度
                  <input
                    type="number"
                    min={minW}
                    max={960}
                    step={8}
                    value={Math.round(currentWidth)}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (Number.isFinite(v) && v >= minW) onUpdatePresentation({ w: Math.round(v) });
                    }}
                    style={{
                      padding: "4px 7px",
                      borderRadius: 7,
                      border: "1px solid var(--border, #DFD8C4)",
                      background: "var(--surface-1)",
                      color: "var(--text-1, #17171A)",
                      fontSize: 12,
                    }}
                  />
                </label>
                <label style={{ display: "grid", gap: 3, fontSize: 10.5, color: "var(--text-2, #6E685C)" }}>
                  高度
                  <input
                    type="number"
                    min={minH}
                    max={960}
                    step={8}
                    value={Math.round(currentHeight)}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (Number.isFinite(v) && v >= minH) onUpdatePresentation({ h: Math.round(v) });
                    }}
                    style={{
                      padding: "4px 7px",
                      borderRadius: 7,
                      border: "1px solid var(--border, #DFD8C4)",
                      background: "var(--surface-1)",
                      color: "var(--text-1, #17171A)",
                      fontSize: 12,
                    }}
                  />
                </label>
              </div>
            </div>

            {/* 6. 接口朝向 & 常显标签 */}
            <div style={{ display: "grid", gap: 6 }}>
              <span style={{ fontSize: 11, fontWeight: 700, color: "var(--text-2, #575247)" }}>接口朝向</span>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 5 }}>
                {ORIENTATION_OPTIONS.map((opt) => {
                  const active = currentOrientation === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => onUpdatePresentation({ orientation: opt.value })}
                      style={{
                        padding: "5px 6px",
                        borderRadius: 7,
                        border: `1px solid ${active ? "#D9A400" : "var(--border, #E4DEC9)"}`,
                        background: active ? "color-mix(in srgb, #D9A400 16%, var(--surface-1))" : "var(--surface-1)",
                        color: active ? "#7A5A04" : "var(--text-1, #3E3A33)",
                        fontSize: 11,
                        fontWeight: active ? 700 : 500,
                        cursor: "pointer",
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5, color: "var(--text-1, #3E3A33)", cursor: "pointer", marginTop: 2 }}>
                <input
                  type="checkbox"
                  checked={Boolean(layoutEntry?.showPortLabels)}
                  onChange={(e) => onUpdatePresentation({ showPortLabels: e.target.checked })}
                />
                在卡片边缘常显接口名称
              </label>
            </div>
          </>
        ) : (
          <>
            {/* 输入接口列表 */}
            <div style={{ display: "grid", gap: 7 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <span style={{ fontSize: 11.5, fontWeight: 700, color: "var(--text-1, #3E3A33)" }}>输入接口</span>
                <button
                  type="button"
                  className="btn tiny primary"
                  data-testid="node-design-add-input-btn"
                  onClick={addInputPort}
                >
                  + 新增输入接口
                </button>
              </div>
              <NodeDesignPortEditor
                side="in"
                list={inputs}
                isCustomizedSide={inputsCustomized}
                onUpdatePort={updatePort}
                onRemovePort={removePort}
              />
            </div>

            {/* 输出接口列表 */}
            <div style={{ display: "grid", gap: 7 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <span style={{ fontSize: 11.5, fontWeight: 700, color: "var(--text-1, #3E3A33)" }}>输出接口</span>
                <button
                  type="button"
                  className="btn tiny"
                  data-testid="node-design-add-output-btn"
                  onClick={addOutputPort}
                >
                  + 新增输出接口
                </button>
              </div>
              <NodeDesignPortEditor
                side="out"
                list={outputs}
                isCustomizedSide={outputsCustomized}
                onUpdatePort={updatePort}
                onRemovePort={removePort}
              />
            </div>

            {/* 保存 / 恢复 */}
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, paddingTop: 4 }}>
              <button
                type="button"
                className="btn tiny ghost"
                data-testid="node-design-reset-ports-btn"
                disabled={savingPorts}
                onClick={() => void commitPorts(true)}
              >
                恢复默认
              </button>
              <button
                type="button"
                className="btn tiny primary"
                data-testid="node-design-save-ports-btn"
                disabled={savingPorts || !portsDirty}
                onClick={() => void commitPorts(false)}
              >
                {savingPorts ? "保存中…" : "应用接口修改"}
              </button>
            </div>
          </>
        )}
      </div>
    </aside>
  );
}
