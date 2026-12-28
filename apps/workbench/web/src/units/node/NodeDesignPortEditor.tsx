/**
 * U03 NodeDesignPortEditor —— extracted port list editor from NodeDesignPanel.
 * Zero hardcoded light/dark hex colors (`AG-02` compliant) and zero native `<select>`.
 */
import { UiIcon } from "../../components/icons.tsx";
import type {
  InputDeliveryMode,
  InputPortRole,
  OutputPortRole,
  PortBundleMode,
  PortDataType,
  PortDef,
  PortRole,
} from "../../types.ts";
import { PORT_ROLE_COLORS, PORT_ROLE_LABELS, PORT_TYPE_COLORS } from "../../lib/flow-graph.ts";
import { defaultDeliveryForType } from "../../lib/port-wiring.ts";

export const PORT_TYPES: Array<{ value: PortDataType; label: string }> = [
  { value: "text", label: "文本" },
  { value: "image", label: "图片" },
  { value: "document", label: "文档" },
  { value: "video", label: "视频" },
  { value: "audio", label: "音频" },
  { value: "json", label: "结构化数据" },
  { value: "file", label: "文件" },
  { value: "bundle", label: "组合包" },
  { value: "any", label: "任意" },
];

export const DELIVERY_OPTIONS: Array<{ value: InputDeliveryMode; label: string; title: string }> = [
  { value: "inline", label: "直接传入", title: "直接将完整内容传入当前步骤" },
  { value: "on_demand", label: "仅传摘要", title: "仅传递轻量摘要与引用路径，按需读取" },
  { value: "bus_only", label: "仅透传接口", title: "仅作为子流程入口或出口接口透传" },
];

export const BUNDLE_MODE_OPTIONS: Array<{ value: PortBundleMode; label: string; title: string }> = [
  { value: "single", label: "单条连线", title: "仅接收单条上游连线" },
  { value: "collection", label: "合并同类内容", title: "将多条同类型连线合并为一组" },
  { value: "packet", label: "打包多种内容", title: "将多条不同类型的连线打包在一起传入" },
];

export const INPUT_ROLES: Array<{ value: InputPortRole; label: string }> = [
  { value: "required", label: "必需" },
  { value: "optional", label: "可选" },
  { value: "context", label: "参考" },
  { value: "feedback", label: "回流" },
];

export const OUTPUT_ROLES: Array<{ value: OutputPortRole; label: string }> = [
  { value: "normal", label: "正常" },
  { value: "reject", label: "驳回" },
  { value: "route", label: "路由" },
  { value: "artifact", label: "产物" },
  { value: "error", label: "异常" },
];

export function nextPortId(prefix: string, list: PortDef[]): string {
  const used = new Set(list.map((p) => p.id));
  for (let i = 1; i <= 99; i += 1) {
    const candidate = `${prefix}_${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${prefix}_${Date.now().toString(36).slice(-4)}`;
}

export interface NodeDesignPortEditorProps {
  readonly side: "in" | "out";
  readonly list: PortDef[];
  readonly isCustomizedSide: boolean;
  readonly onUpdatePort: (side: "in" | "out", index: number, patch: Partial<PortDef>) => void;
  readonly onRemovePort: (side: "in" | "out", index: number) => void;
}

export function NodeDesignPortEditor({
  side,
  list,
  isCustomizedSide,
  onUpdatePort,
  onRemovePort,
}: NodeDesignPortEditorProps) {
  const roleOptions: Array<{ value: PortRole; label: string }> = side === "in" ? INPUT_ROLES : OUTPUT_ROLES;
  return (
    <div style={{ display: "grid", gap: 6 }}>
      {list.length === 0 ? (
        <div
          style={{
            padding: "8px 10px",
            borderRadius: 8,
            border: "1px dashed var(--border, #DFD8C4)",
            background: "var(--surface-2, #FAF8F2)",
            fontSize: 11,
            color: "var(--text-2, #7C776B)",
          }}
        >
          {isCustomizedSide
            ? `已清空${side === "in" ? "输入" : "输出"}接口；可点击上方新增或点下方「恢复默认」。`
            : `此类型默认无需${side === "in" ? "输入" : "输出"}接口；点击上方按钮可按需新增。`}
        </div>
      ) : (
        list.map((port, idx) => {
          const currentRole: PortRole =
            port.role ??
            (side === "in"
              ? port.optional
                ? "optional"
                : "required"
              : port.id === "reject"
                ? "reject"
                : port.id === "error"
                  ? "error"
                  : "normal");
          const dotColor = PORT_ROLE_COLORS[currentRole] ?? PORT_TYPE_COLORS[port.dataType] ?? PORT_TYPE_COLORS.any;
          return (
            <div
              key={`${side}-${port.id}-${idx}`}
              data-testid={`node-design-port-row-${side}-${idx}`}
              style={{
                padding: "7px 8px",
                borderRadius: 9,
                border: "1px solid var(--border, #E4DEC9)",
                background: "var(--surface-1)",
                display: "grid",
                gap: 6,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <span
                  style={{
                    width: 9,
                    height: 9,
                    borderRadius: 999,
                    flex: "none",
                    background: dotColor,
                  }}
                />
                <input
                  type="text"
                  value={port.label}
                  aria-label="接口名称"
                  placeholder="接口名称"
                  onChange={(e) => onUpdatePort(side, idx, { label: e.target.value })}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    padding: "3px 6px",
                    borderRadius: 6,
                    border: "1px solid var(--border, #E4DEC9)",
                    fontSize: 11.5,
                    background: "var(--surface-2, #FDFCF8)",
                    color: "var(--text-1, #17171A)",
                  }}
                />
                {side === "out" && (
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 3, fontSize: 10, color: "var(--text-2, #6E685C)", cursor: "pointer" }} title="允许同时连出多根连线">
                    <input
                      type="checkbox"
                      checked={Boolean(port.multiple)}
                      onChange={(e) => onUpdatePort(side, idx, { multiple: e.target.checked })}
                    />
                    多路
                  </label>
                )}
                <button
                  type="button"
                  aria-label="删除此接口"
                  onClick={() => onRemovePort(side, idx)}
                  style={{
                    border: "none",
                    background: "transparent",
                    color: "var(--text-3, #9A9386)",
                    cursor: "pointer",
                    fontSize: 13,
                    padding: "0 3px",
                    lineHeight: 1,
                  }}
                >
                  <UiIcon name="trash" size={11} />
                </button>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                {PORT_TYPES.map((t) => {
                  const active = port.dataType === t.value;
                  const typeColor = PORT_TYPE_COLORS[t.value];
                  return (
                    <button
                      key={t.value}
                      type="button"
                      onClick={() => onUpdatePort(side, idx, { dataType: t.value })}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                        padding: "2px 6px",
                        borderRadius: 999,
                        border: `1px solid ${active ? typeColor : "var(--border)"}`,
                        background: active ? `color-mix(in srgb, ${typeColor} 10%, var(--surface-2))` : "var(--surface-2)",
                        color: active ? "var(--text-1)" : "var(--text-2)",
                        fontSize: 10,
                        fontWeight: active ? 700 : 500,
                        cursor: "pointer",
                      }}
                    >
                      <span style={{ width: 6, height: 6, borderRadius: 999, background: typeColor }} />
                      {t.label}
                    </button>
                  );
                })}
              </div>
              <div
                data-testid={`node-design-port-roles-${side}-${idx}`}
                style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 4 }}
              >
                <span style={{ fontSize: 9.5, color: "var(--text-2, #7C776B)", marginRight: 2 }}>角色</span>
                {roleOptions.map((r) => {
                  const active = currentRole === r.value;
                  const roleColor = PORT_ROLE_COLORS[r.value] ?? "var(--warn-ink)";
                  return (
                    <button
                      key={r.value}
                      type="button"
                      data-testid={`node-design-port-role-${side}-${idx}-${r.value}`}
                      aria-pressed={active}
                      onClick={() => onUpdatePort(side, idx, { role: r.value })}
                      style={{
                        padding: "1.5px 6px",
                        borderRadius: 999,
                        border: `1px solid ${active ? roleColor : "var(--border)"}`,
                        background: active ? `color-mix(in srgb, ${roleColor} 10%, var(--surface-1))` : "var(--surface-1)",
                        color: active ? roleColor : "var(--text-2)",
                        fontSize: 9.5,
                        fontWeight: active ? 700 : 500,
                        cursor: "pointer",
                      }}
                    >
                      {PORT_ROLE_LABELS[r.value] ?? r.label}
                    </button>
                  );
                })}
              </div>
              {side === "in" && (() => {
                const activeDelivery: InputDeliveryMode = port.delivery ?? defaultDeliveryForType(port.dataType);
                const activeBundleMode: PortBundleMode =
                  port.bundleMode ?? (port.dataType === "bundle" ? "packet" : port.multiple ? "collection" : "single");
                return (
                  <>
                    <div
                      data-testid={`node-design-port-delivery-${idx}`}
                      style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 4 }}
                    >
                      <span style={{ fontSize: 9.5, color: "var(--text-2, #7C776B)", marginRight: 2 }}>接收方式</span>
                      {DELIVERY_OPTIONS.map((opt) => {
                        const active = activeDelivery === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            title={opt.title}
                            data-testid={`node-design-port-delivery-${idx}-${opt.value}`}
                            aria-pressed={active}
                            onClick={() => onUpdatePort("in", idx, { delivery: opt.value })}
                            style={{
                              padding: "1.5px 6px",
                              borderRadius: 999,
                              border: `1px solid ${active ? "var(--blue)" : "var(--border)"}`,
                              background: active ? "color-mix(in srgb, var(--blue) 14%, var(--surface-1))" : "var(--surface-1)",
                              color: active ? "color-mix(in srgb, var(--blue) 42%, var(--text-1))" : "var(--text-2)",
                              fontSize: 9.5,
                              fontWeight: active ? 700 : 500,
                              cursor: "pointer",
                            }}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                    <div
                      data-testid={`node-design-port-bundle-${idx}`}
                      style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 4 }}
                    >
                      <span style={{ fontSize: 9.5, color: "var(--text-2, #7C776B)", marginRight: 2 }}>多线处理</span>
                      {BUNDLE_MODE_OPTIONS.map((opt) => {
                        const active = activeBundleMode === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            title={opt.title}
                            data-testid={`node-design-port-bundle-${idx}-${opt.value}`}
                            aria-pressed={active}
                            onClick={() => {
                              if (opt.value === "packet") {
                                onUpdatePort("in", idx, { bundleMode: "packet", dataType: "bundle", multiple: true });
                              } else if (opt.value === "collection") {
                                onUpdatePort("in", idx, { bundleMode: "collection", multiple: true });
                              } else {
                                onUpdatePort("in", idx, { bundleMode: "single", multiple: false });
                              }
                            }}
                            style={{
                              padding: "1.5px 6px",
                              borderRadius: 999,
                              border: `1px solid ${active ? "var(--violet)" : "var(--border)"}`,
                              background: active ? "color-mix(in srgb, var(--violet) 14%, var(--surface-1))" : "var(--surface-1)",
                              color: active ? "color-mix(in srgb, var(--violet) 42%, var(--text-1))" : "var(--text-2)",
                              fontSize: 9.5,
                              fontWeight: active ? 700 : 500,
                              cursor: "pointer",
                            }}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </>
                );
              })()}
            </div>
          );
        })
      )}
    </div>
  );
}
