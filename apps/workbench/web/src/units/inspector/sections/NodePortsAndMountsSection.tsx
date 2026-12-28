import type { InputDeliveryMode, MountAccess, PortBundleMode } from "../../../types.ts";
import { UiIcon } from "../../../components/icons.tsx";
import { pickLocale } from "../../../lib/i18n.ts";
import { CalciteSelect } from "../../../components/CalciteUi.tsx";
import { PORT_TYPE_COLORS } from "../../../lib/flow-graph.ts";
import { defaultDeliveryForType, getPortTypeLabel, localizePortLabel } from "../../../lib/port-wiring.ts";
import type { PortDef } from "@calcite/contract";
import type { InspectorCtx } from "../useInspectorNodeState.ts";
import { createExposedControlsRenderers } from "./NodeExposedControlsSection.tsx";

export function createPortsAndMountsRenderers(ctx: InspectorCtx) {
  const {
    props, locale, transport, gatePayload, gateReason, gateBusy,
    setGateBusy, mounts, waitingGate, effectivePortsCount, mountGrants,
    draft, setDraftPath, classSpec
  } = ctx;

  const { toggleMountGrant, setMountGrantAccess } = createExposedControlsRenderers(ctx);

  const updateInputPortPolicy = (portId: string, patch: Partial<PortDef>): void => {
    const baseInputs = effectivePortsCount.inputPorts;
    const nextInputs = baseInputs.map((p) => (p.id === portId ? { ...p, ...patch } : p));
    setDraftPath("ports", {
      ...(draft.ports ?? {}),
      inputs: nextInputs,
    }, { immediate: true });
  };

  const hasTypedInputPolicySection =
    classSpec.allowInputPorts &&
    effectivePortsCount.inputPorts.length > 0 &&
    (Array.isArray(draft.ports?.inputs) ||
      effectivePortsCount.inputPorts.some((p) => p.dataType !== "any" || p.delivery !== undefined || p.bundleMode !== undefined));

  const renderInputPortsPolicySection = () => {
    if (!hasTypedInputPolicySection) return null;
    return (
      <section
        className="insp-section"
        data-testid="inspector-input-delivery-section"
        style={{ display: "grid", gap: 7 }}
      >
        {/* 输入端口与消费策略（对外文案统一为「输入接收方式」） */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
          <span className="field-label" style={{ margin: 0 }}>{pickLocale(locale, "输入接收方式", "Input Delivery")}</span>
          <button
            type="button"
            className="link"
            onClick={() => props.interactionStore.setInspectorTab("io")}
          >
            {pickLocale(locale, "端口详情 →", "Ports →")}
          </button>
        </div>
        <div style={{ display: "grid", gap: 6 }}>
          {effectivePortsCount.inputPorts.map((port) => {
            const typeColor = PORT_TYPE_COLORS[port.dataType] ?? PORT_TYPE_COLORS.any;
            const typeLabel = getPortTypeLabel(port.dataType, locale);
            const delivery: InputDeliveryMode = port.delivery ?? defaultDeliveryForType(port.dataType);
            const bundleMode: PortBundleMode =
              port.bundleMode ?? (port.dataType === "bundle" ? "packet" : port.multiple ? "collection" : "single");
            const nextDelivery: InputDeliveryMode = delivery === "inline" ? "on_demand" : "inline";
            const deliveryLabel =
              delivery === "on_demand"
                ? pickLocale(locale, "按需清单（省额度）", "On-Demand Manifest")
                : delivery === "bus_only"
                  ? pickLocale(locale, "总线透传", "Bus Pass-Through")
                  : pickLocale(locale, "直接传入内容", "Inline Content");
            return (
              <div
                key={port.id}
                data-testid={`inspector-input-port-card-${port.id}`}
                style={{
                  padding: "6px 8px",
                  borderRadius: 8,
                  border: "1px solid var(--border)",
                  background: "var(--surface-2)",
                  color: "var(--text-1)",
                  display: "grid",
                  gap: 5,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                    <span style={{ width: 7, height: 7, borderRadius: 999, background: typeColor, flex: "none" }} />
                    <strong style={{ fontSize: 11, color: "var(--text-1)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {localizePortLabel(port.label || port.id, locale)}
                    </strong>
                    <span
                      style={{
                        fontSize: 9,
                        padding: "0.5px 5px",
                        borderRadius: 999,
                        background: `color-mix(in srgb, ${typeColor} 14%, var(--surface-1))`,
                        color: `color-mix(in srgb, ${typeColor} 38%, var(--text-1))`,
                        fontWeight: 700,
                        flex: "none",
                      }}
                    >
                      {typeLabel}
                    </span>
                    {port.origin === "inferred" && (
                      <span style={{ fontSize: 8.5, color: "var(--text-2)", flex: "none" }}>{pickLocale(locale, "演化", "Inferred")}</span>
                    )}
                  </span>
                  <button
                    type="button"
                    data-testid={`inspector-port-delivery-${port.id}`}
                    title={pickLocale(locale, `当前：${deliveryLabel}（点击切换）`, `Current: ${deliveryLabel} (click to toggle)`)}
                    onClick={() => updateInputPortPolicy(port.id, { delivery: nextDelivery })}
                    style={{
                      padding: "1.5px 7px",
                      borderRadius: 999,
                      border: `1px solid ${delivery === "on_demand" ? "color-mix(in srgb, var(--blue) 45%, var(--border))" : delivery === "bus_only" ? "color-mix(in srgb, var(--violet) 45%, var(--border))" : "var(--border-strong)"}`,
                      background: delivery === "on_demand" ? "color-mix(in srgb, var(--blue) 14%, var(--surface-1))" : delivery === "bus_only" ? "color-mix(in srgb, var(--violet) 14%, var(--surface-1))" : "var(--surface-1)",
                      color: delivery === "on_demand" ? "color-mix(in srgb, var(--blue) 38%, var(--text-1))" : delivery === "bus_only" ? "color-mix(in srgb, var(--violet) 38%, var(--text-1))" : "var(--text-1)",
                      fontSize: 9.5,
                      fontWeight: 700,
                      cursor: "pointer",
                      flex: "none",
                    }}
                  >
                    {deliveryLabel} <UiIcon name="shuffle" size={9} />
                  </button>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                  <span style={{ fontSize: 9, color: "var(--text-2)", marginRight: 2 }}>{pickLocale(locale, "打包", "Bundle")}</span>
                  {([
                    ["single", pickLocale(locale, "单路", "Single")],
                    ["collection", pickLocale(locale, "合并", "Collection")],
                    ["packet", pickLocale(locale, "封包", "Packet")],
                  ] as const).map(([modeKey, modeLabel]) => {
                    const active = bundleMode === modeKey;
                    return (
                      <button
                        key={modeKey}
                        type="button"
                        data-testid={`inspector-port-bundle-${port.id}-${modeKey}`}
                        aria-pressed={active}
                        onClick={() => {
                          if (modeKey === "packet") {
                            updateInputPortPolicy(port.id, { bundleMode: "packet", dataType: "bundle", multiple: true });
                          } else if (modeKey === "collection") {
                            updateInputPortPolicy(port.id, { bundleMode: "collection", multiple: true });
                          } else {
                            updateInputPortPolicy(port.id, { bundleMode: "single", multiple: false });
                          }
                        }}
                        style={{
                          padding: "1px 6px",
                          borderRadius: 999,
                          border: `1px solid ${active ? "color-mix(in srgb, var(--violet) 48%, var(--border))" : "var(--border)"}`,
                          background: active ? "color-mix(in srgb, var(--violet) 15%, var(--surface-1))" : "var(--surface-1)",
                          color: active ? "color-mix(in srgb, var(--violet) 38%, var(--text-1))" : "var(--text-2)",
                          fontSize: 9,
                          fontWeight: active ? 700 : 500,
                          cursor: "pointer",
                        }}
                      >
                        {modeLabel}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </section>
    );
  };

  const renderMountGrants = () => {
    if (mounts.length === 0) return null;
    return (
      <div className="field schema-field" data-testid="inspector-mount-grants">
        <span className="field-label">{pickLocale(locale, "外部目录访问", "External Mounts")}</span>
        <div style={{ display: "grid", gap: 4 }}>
          {mounts.map((mount) => {
            const grant = mountGrants.find((item) => item.alias === mount.alias);
            return (
              <div key={mount.alias} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "nowrap" }}>
                <label className="check-row" style={{ flex: "1 1 auto", minWidth: 0, display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <input
                    type="checkbox"
                    style={{ width: 14, height: 14, flex: "none", margin: 0 }}
                    checked={Boolean(grant)}
                    onChange={(event) => toggleMountGrant(mount, event.target.checked)}
                  />
                  <span className="mono" title={mount.path} style={{ whiteSpace: "nowrap" }}>@{mount.alias}</span>
                  {mount.label && mount.label !== mount.alias && (
                    <span className="subtle" style={{ fontSize: 10, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{mount.label}</span>
                  )}
                </label>
                <CalciteSelect
                  compact
                  value={grant?.access ?? mount.access}
                  disabled={!grant}
                  ariaLabel={pickLocale(locale, `${mount.alias} 权限`, `${mount.alias} access`)}
                  options={[
                    { value: "readonly", label: pickLocale(locale, "仅查看", "Read-only") },
                    { value: "readwrite", label: pickLocale(locale, "可读写", "Read/Write") },
                  ]}
                  onValueChange={(next) => setMountGrantAccess(mount.alias, next as MountAccess)}
                />
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  const answerGate = async (action: "approve" | "edit_and_approve" | "reject" | "route", route?: string): Promise<void> => {
    if (!waitingGate || gateBusy) return;
    setGateBusy(true);
    try {
      await transport.rpc("supervise.answer_gate", {
        gateId: waitingGate.id,
        action,
        ...(action === "reject" ? { reason: gateReason || pickLocale(locale, "人工打回", "Rejected by human") } : {}),
        ...(action === "route" ? { route } : {}),
        ...(action === "edit_and_approve" ? { editedPayload: gatePayload } : {}),
      });
      await props.onRefresh();
      props.interactionStore.notify(pickLocale(locale, "闸门已处理", "Gate decision submitted"), "success");
    } catch (err) {
      props.interactionStore.notify((err as Error).message, "error");
    } finally {
      setGateBusy(false);
    }
  };

  return { renderInputPortsPolicySection, renderMountGrants, answerGate };
}
