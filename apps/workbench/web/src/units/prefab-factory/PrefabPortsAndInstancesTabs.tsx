import { useEffect, useRef } from "react";
import type {
  EdgeKind,
  InputDeliveryMode,
  PortBundleMode,
  PortDataType,
  PortDef,
  PortOverflowMode,
  PortRole,
} from "../../types.ts";
import { localizeNodeClass, pickLocale } from "../../lib/i18n.ts";
import { CalciteMenu, CalciteSelect } from "../../components/CalciteUi.tsx";
import { ElementIcon, UiIcon } from "../../components/icons.tsx";
import { PORT_ROLE_COLORS, PORT_ROLE_LABELS, PORT_TYPE_COLORS } from "../../lib/flow-graph.ts";
import { getNodeClassSpec, resolveNodeClass } from "../../lib/node-kind-registry.ts";
import { defaultDeliveryForType, localizePortLabel } from "../../lib/port-wiring.ts";
import { getCleanPrefabDisplayName } from "../../lib/prefab-factory-logic.ts";
import { createWeldedCartridgeBlueprint, normalizeRailConfig } from "../node/geometry/index.ts";
import type { PrefabFactoryCtx } from "./usePrefabFactoryCanvas.tsx";
import {
  BUNDLE_MODE_OPTIONS,
  DELIVERY_OPTIONS,
  INPUT_ROLES,
  OUTPUT_ROLES,
  PORT_TYPES,
  getLocalizedPrefabName,
} from "./factory-helpers.ts";
import { InspectorScrubField, InspectorSwitch } from "./InspectorScrubField.tsx";
import { renderPrefabControlsTab } from "./PrefabControlsTab.tsx";

function edgeKindShortLabel(kind: EdgeKind, locale: PrefabFactoryCtx["locale"]): string {
  switch (kind) {
    case "optional":
      return pickLocale(locale, "可选", "Optional");
    case "reject":
      return pickLocale(locale, "回流", "Feedback");
    case "conditional":
      return pickLocale(locale, "条件", "Cond");
    case "error":
      return pickLocale(locale, "异常", "Error");
    default:
      return pickLocale(locale, "必需", "Req");
  }
}

function PrefabPortsAccordionSection({ ctx }: { readonly ctx: PrefabFactoryCtx }) {
  const {
    locale,
    selectedPort,
    setSelectedPort,
    assetKind,
    effectivePorts,
    handleAddPort,
    handleUpdatePort,
    handleRemovePort,
    handleReorderPort,
  } = ctx;

  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  useEffect(() => {
    if (!selectedPort) return;
    const el = cardRefs.current.get(`${selectedPort.side}:${selectedPort.id}`);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [selectedPort?.side, selectedPort?.id]);

  const isChamber = assetKind === "chamber";

  const renderPortGroup = (side: "in" | "out", list: PortDef[]) => {
    const roles: Array<{ value: PortRole; label: string; labelEn: string }> =
      side === "in" ? INPUT_ROLES : OUTPUT_ROLES;
    const groupTitle =
      side === "in"
        ? isChamber
          ? pickLocale(locale, "输入引脚", "Input Pins")
          : pickLocale(locale, "输入", "Inputs")
        : isChamber
          ? pickLocale(locale, "输出引脚", "Output Pins")
          : pickLocale(locale, "输出", "Outputs");

    return (
      <div className="pf-port-group">
        <div className="pf-port-group-label">
          <span>{groupTitle}</span>
          <span className="pf-section-sub">{list.length}</span>
        </div>
        {list.length === 0 ? (
          <div className="pf-empty-hint">
            {pickLocale(
              locale,
              `暂无${side === "in" ? "输入" : "输出"}点位`,
              `No ${side === "in" ? "input" : "output"} ports yet`,
            )}
          </div>
        ) : (
          <div className="pf-port-list">
            {list.map((port, idx) => {
              const refKey = `${side}:${port.id}`;
              const isExpanded = selectedPort?.side === side && selectedPort.id === port.id;
              const currentRole: PortRole =
                port.role ?? (side === "in" ? (port.optional ? "optional" : "required") : "normal");
              const dotColor =
                PORT_ROLE_COLORS[currentRole] ?? PORT_TYPE_COLORS[port.dataType] ?? "var(--text-3)";
              const typeMeta = PORT_TYPES.find((t) => t.value === port.dataType);
              const typeLabel = typeMeta ? pickLocale(locale, typeMeta.label, typeMeta.labelEn) : port.dataType;
              const roleMeta = roles.find((r) => r.value === currentRole);
              const roleLabel =
                locale === "en-US"
                  ? (roleMeta?.labelEn ?? currentRole)
                  : (PORT_ROLE_LABELS[currentRole] ?? roleMeta?.label ?? currentRole);
              const displayName = localizePortLabel(port.label, locale);

              return (
                <div
                  key={`${side}-${port.id}-${idx}`}
                  ref={(node) => {
                    if (node) cardRefs.current.set(refKey, node);
                    else cardRefs.current.delete(refKey);
                  }}
                  className={`pf-accordion-card pf-port-card${isExpanded ? " is-selected is-open" : ""}`}
                  data-open={isExpanded ? "true" : "false"}
                  data-testid={`pf-port-card-${side}-${idx}`}
                >
                  <div
                    className="pf-accordion-head"
                    role="button"
                    tabIndex={0}
                    aria-expanded={isExpanded}
                    onClick={() => setSelectedPort(isExpanded ? null : { side, id: port.id })}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setSelectedPort(isExpanded ? null : { side, id: port.id });
                      }
                    }}
                  >
                    <span className="pf-accordion-chevron" aria-hidden="true">
                      <UiIcon name="chevron-right" size={11} />
                    </span>
                    <span className="pf-port-color-dot" style={{ background: dotColor }} />
                    <span className="pf-accordion-title">{displayName || port.id}</span>
                    <span className="pf-accordion-meta">
                      {typeLabel} · {roleLabel}
                    </span>
                    <div
                      className="pf-control-card-ops"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        className="pf-icon-btn"
                        disabled={idx === 0}
                        title={pickLocale(locale, "上移", "Move up")}
                        onClick={() => handleReorderPort(side, idx, -1)}
                      >
                        <UiIcon name="chevron-up" size={11} />
                      </button>
                      <button
                        type="button"
                        className="pf-icon-btn"
                        disabled={idx === list.length - 1}
                        title={pickLocale(locale, "下移", "Move down")}
                        onClick={() => handleReorderPort(side, idx, 1)}
                      >
                        <UiIcon name="chevron-down" size={11} />
                      </button>
                      <button
                        type="button"
                        className="pf-icon-btn danger"
                        title={pickLocale(locale, "删除端口", "Remove port")}
                        onClick={() => handleRemovePort(side, idx)}
                      >
                        <UiIcon name="trash" size={11} />
                      </button>
                    </div>
                  </div>

                  <div className="pf-accordion-body-wrap" data-open={isExpanded ? "true" : "false"}>
                    <div style={{ visibility: isExpanded ? "visible" : "hidden" }}>
                    <div className="pf-accordion-body">
                      <label className="pf-field">
                        <span>{pickLocale(locale, "点位名称", "Port Label")}</span>
                        <input
                          type="text"
                          value={displayName}
                          placeholder={pickLocale(locale, "点位名称", "Port name")}
                          onChange={(e) => handleUpdatePort(side, idx, { label: e.target.value })}
                        />
                      </label>

                      <div className="pf-grid-2">
                        <div className="pf-field">
                          <span>{pickLocale(locale, "数据类型", "Type")}</span>
                          <CalciteSelect
                            compact
                            value={port.dataType}
                            options={PORT_TYPES.map((t) => ({
                              value: t.value,
                              label: pickLocale(locale, t.label, t.labelEn),
                            }))}
                            onValueChange={(v) =>
                              handleUpdatePort(side, idx, { dataType: v as PortDataType })
                            }
                          />
                        </div>
                        <div className="pf-field">
                          <span>{pickLocale(locale, "用途", "Role")}</span>
                          <CalciteSelect
                            compact
                            value={currentRole}
                            options={roles.map((r) => ({
                              value: r.value,
                              label:
                                locale === "en-US" ? r.labelEn : (PORT_ROLE_LABELS[r.value] ?? r.label),
                            }))}
                            onValueChange={(v) =>
                              handleUpdatePort(side, idx, { role: v as PortRole })
                            }
                          />
                        </div>
                      </div>

                      {side === "in" && (
                        <div className="pf-grid-2">
                          <div className="pf-field">
                            <span>{pickLocale(locale, "投递", "Delivery")}</span>
                            <CalciteSelect
                              compact
                              value={port.delivery ?? defaultDeliveryForType(port.dataType)}
                              options={DELIVERY_OPTIONS.map((opt) => ({
                                value: opt.value,
                                label: pickLocale(locale, opt.label, opt.labelEn),
                              }))}
                              onValueChange={(v) =>
                                handleUpdatePort("in", idx, { delivery: v as InputDeliveryMode })
                              }
                            />
                          </div>
                          <div className="pf-field">
                            <span>{pickLocale(locale, "合流", "Bundle")}</span>
                            <CalciteSelect
                              compact
                              value={
                                port.bundleMode ??
                                (port.dataType === "bundle"
                                  ? "packet"
                                  : port.multiple
                                    ? "collection"
                                    : "single")
                              }
                              options={BUNDLE_MODE_OPTIONS.map((opt) => ({
                                value: opt.value,
                                label: pickLocale(locale, opt.label, opt.labelEn),
                              }))}
                              onValueChange={(v) => {
                                const bm = v as PortBundleMode;
                                handleUpdatePort("in", idx, {
                                  bundleMode: bm,
                                  multiple: bm !== "single",
                                  ...(bm === "packet" ? { dataType: "bundle" } : {}),
                                });
                              }}
                            />
                          </div>
                        </div>
                      )}
                    </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  return (
    <section className="pf-section" data-testid="pf-ports-panel">
      <div className="pf-section-title">
        <span>
          {isChamber
            ? pickLocale(
                locale,
                `引脚 (${effectivePorts.inputs.length} 入 / ${effectivePorts.outputs.length} 出)`,
                `Pins (${effectivePorts.inputs.length} in / ${effectivePorts.outputs.length} out)`,
              )
            : pickLocale(
                locale,
                `端口 (${effectivePorts.inputs.length} 入 / ${effectivePorts.outputs.length} 出)`,
                `Ports (${effectivePorts.inputs.length} in / ${effectivePorts.outputs.length} out)`,
              )}
        </span>
        <CalciteMenu
          align="end"
          testId="pf-add-port-menu"
          items={[
            {
              key: "add-in",
              label: isChamber
                ? pickLocale(locale, "添加输入引脚", "Add Input Pin")
                : pickLocale(locale, "添加输入", "Add Input"),
              icon: <UiIcon name="plus" size={11} />,
              testId: "pf-add-input-port-btn",
              onSelect: () => handleAddPort("in"),
            },
            {
              key: "add-out",
              label: isChamber
                ? pickLocale(locale, "添加输出引脚", "Add Output Pin")
                : pickLocale(locale, "添加输出", "Add Output"),
              icon: <UiIcon name="plus" size={11} />,
              testId: "pf-add-output-port-btn",
              onSelect: () => handleAddPort("out"),
            },
          ]}
          trigger={
            <button
              type="button"
              className="pf-mini-btn primary"
              data-testid="pf-add-port-menu-btn"
            >
              <UiIcon name="plus" size={10} />{" "}
              {isChamber
                ? pickLocale(locale, "添加引脚", "Add Pin")
                : pickLocale(locale, "添加端口", "Add Port")}{" "}
              <UiIcon name="chevron-down" size={10} />
            </button>
          }
        />
      </div>

      {renderPortGroup("in", effectivePorts.inputs)}
      {renderPortGroup("out", effectivePorts.outputs)}
    </section>
  );
}

function PrefabInterfacePanel({ ctx }: { readonly ctx: PrefabFactoryCtx }) {
  const {
    locale,
    nodeClass,
    effectivePresentation,
    presentation,
    previewControlValues,
    ensureEditableDraft,
    updatePresentation,
    setLabRailScroll,
    setLabExpandedGroups,
    setLabOverflowOverride,
    handleApplyLabValuesAsDefaults,
  } = ctx;

  const tweakedCount = Object.keys(previewControlValues).length;
  const activeRail = normalizeRailConfig(presentation.geometry?.rail);

  const patchRailSetting = (patch: Partial<typeof activeRail>) => {
    setLabOverflowOverride(undefined);
    setLabRailScroll({ in: 0, out: 0 });
    setLabExpandedGroups(new Set());
    const editable = ensureEditableDraft();
    const baseGeo =
      presentation.geometry?.mode === "welded" || presentation.geometry?.rail?.enabled
        ? presentation.geometry
        : createWeldedCartridgeBlueprint({
            bodyWidth: Math.max(220, effectivePresentation.w),
            bodyHeight: Math.max(168, effectivePresentation.h),
            cornerRadius: presentation.borderRadius ?? 10,
          });
    const nextRail = normalizeRailConfig({ ...baseGeo.rail, ...patch });
    updatePresentation(
      { geometry: { ...baseGeo, mode: "welded", rail: nextRail } },
      editable,
    );
  };

  return (
    <div className="pf-insp-stack" data-testid="pf-interface-panel">
      {/* 1. 输入 / 输出端口（或预制室引脚）手风琴列表 */}
      <PrefabPortsAccordionSection ctx={ctx} />

      {/* 2. 卡面调值控件（同屏管理 + 舞台试调值回写） */}
      <div className="pf-live-controls-host" data-testid="pf-live-controls">
        {tweakedCount > 0 && (
          <div className="pf-lab-apply-bar" data-testid="pf-apply-lab-defaults-bar">
            <span className="pf-section-sub">
              {pickLocale(locale, `已试调 ${tweakedCount} 项参数`, `${tweakedCount} tweaked value(s)`)}
            </span>
            <button
              type="button"
              className="pf-link-btn"
              data-testid="pf-apply-lab-defaults-btn"
              onClick={handleApplyLabValuesAsDefaults}
            >
              <UiIcon name="check" size={11} />{" "}
              {pickLocale(locale, "将舞台试调值设为默认", "Apply Lab Values as Defaults")}
            </button>
          </div>
        )}
        {renderPrefabControlsTab(ctx)}
      </div>

      {/* 3. 折叠区：端口显示行为（所有端口呈现设置收归唯一入口） */}
      <details className="pf-section pf-icon-disclosure" data-testid="pf-port-display-section">
        <summary className="pf-icon-summary">
          <span className="pf-icon-summary-meta">
            <strong>{pickLocale(locale, "端口显示行为", "Port Display Behavior")}</strong>
          </span>
        </summary>

        <div className="pf-icon-popover-body">
          {nodeClass !== "wiring" && (
            <>
              <div className="pf-field">
                <span>{pickLocale(locale, "端口溢出策略", "Port Overflow")}</span>
                <CalciteSelect
                  compact
                  data-testid="pf-overflow-select"
                  value={activeRail.overflowMode}
                  options={[
                    { value: "elongate_then_scroll", label: pickLocale(locale, "延长后滚轮省略", "Elongate → Scroll") },
                    { value: "elongate", label: pickLocale(locale, "居中上下延长", "Centered Elongate") },
                    { value: "scroll", label: pickLocale(locale, "始终滚轮省略", "Always Scroll") },
                    { value: "category_fold", label: pickLocale(locale, "按分类折叠", "Category Fold") },
                  ]}
                  onValueChange={(m) => patchRailSetting({ overflowMode: m as PortOverflowMode })}
                />
              </div>

              <InspectorScrubField
                label={pickLocale(locale, "滚轮上限槽数", "Max Visible Slots")}
                value={activeRail.maxVisibleSlots}
                min={2}
                max={12}
                step={1}
                testId="pf-rail-maxslots-input"
                onChange={(next) =>
                  patchRailSetting({ maxVisibleSlots: Math.max(2, Math.min(12, Math.round(next))) })
                }
              />

              <InspectorSwitch
                checked={activeRail.retractEmptySide}
                testId="pf-rail-retract-checkbox"
                label={pickLocale(locale, "无端口侧翼收平", "Flatten empty side wing")}
                onCheckedChange={(checked) => patchRailSetting({ retractEmptySide: checked })}
              />
            </>
          )}

          <InspectorSwitch
            checked={presentation.showPortLabels !== false}
            testId="pf-show-port-labels-switch"
            label={pickLocale(locale, "画布常显端口名", "Always show port labels")}
            onCheckedChange={(checked) => {
              const editable = ensureEditableDraft();
              updatePresentation({ showPortLabels: checked }, editable);
            }}
          />
        </div>
      </details>
    </div>
  );
}

function PrefabPackMembersPanel({ ctx }: { readonly ctx: PrefabFactoryCtx }) {
  const {
    locale,
    draft,
    selectedSubNodeId,
    setSelectedSubNodeId,
    selectedSubEdgeId,
    setSelectedSubEdgeId,
    setInspectorTab,
    deletePackTarget,
  } = ctx;

  const nodes = draft.pack?.nodes ?? [];
  const edges = draft.pack?.edges ?? [];

  return (
    <div className="pf-insp-stack" data-testid="pf-pack-members-panel">
      <div className="pf-footprint-summary" data-testid="pf-pack-footprint">
        {pickLocale(
          locale,
          `${nodes.length} 节点 · ${edges.length} 连线`,
          `${nodes.length} node(s) · ${edges.length} edge(s)`,
        )}
      </div>

      <section className="pf-section">
        <div className="pf-section-title">
          <span>{pickLocale(locale, `成员节点 (${nodes.length})`, `Member Nodes (${nodes.length})`)}</span>
          <span className="pf-section-sub">{pickLocale(locale, "点击配置", "Click to edit")}</span>
        </div>

        {nodes.length === 0 ? (
          <div className="pf-empty-hint">
            {pickLocale(
              locale,
              "从左侧资产库拖入节点，或点击工具栏「+ 添加节点」",
              'Drag nodes from the left library or click "+ Add Node"',
            )}
          </div>
        ) : (
          <div className="pf-pack-member-list">
            {nodes.map((n) => {
              const active = selectedSubNodeId === n.localId;
              const memberCls = resolveNodeClass(n.primitive, n.overrides);
              return (
                <div
                  key={n.localId}
                  role="button"
                  tabIndex={0}
                  className={`pf-pack-member-row is-clickable${active ? " is-selected" : ""}`}
                  data-testid={`pf-pack-member-${n.localId}`}
                  onClick={() => {
                    setSelectedSubNodeId(n.localId);
                    setSelectedSubEdgeId(null);
                    setInspectorTab("basics");
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setSelectedSubNodeId(n.localId);
                      setSelectedSubEdgeId(null);
                      setInspectorTab("basics");
                    }
                  }}
                >
                  <span className="pf-pack-member-main">
                    <ElementIcon nodeClass={memberCls} size={14} />
                    <strong>{n.overrides.label || n.localId}</strong>
                  </span>
                  <span className="pf-pack-member-ops">
                    <span className="pf-section-sub">
                      {locale === "en-US"
                        ? localizeNodeClass(memberCls, locale)
                        : getNodeClassSpec(memberCls).shortTag}
                    </span>
                    <button
                      type="button"
                      className="pf-icon-btn danger"
                      title={pickLocale(locale, "移除成员", "Remove member")}
                      onClick={(e) => {
                        e.stopPropagation();
                        deletePackTarget({ nodeId: n.localId });
                      }}
                    >
                      <UiIcon name="trash" size={11} />
                    </button>
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="pf-section">
        <div className="pf-section-title">
          <span>{pickLocale(locale, `内部连线 (${edges.length})`, `Internal Edges (${edges.length})`)}</span>
          <span className="pf-section-sub">{pickLocale(locale, "点击编辑", "Click to edit")}</span>
        </div>

        {edges.length === 0 ? (
          <div className="pf-empty-hint">
            {pickLocale(
              locale,
              "在中间画布拖动节点圆点即可连线",
              "Drag between node handles on the canvas to connect",
            )}
          </div>
        ) : (
          <div className="pf-pack-member-list">
            {edges.map((e, idx) => {
              const edgeId = `pe_${idx}_${e.fromLocalId}_${e.toLocalId}`;
              const active = selectedSubEdgeId === edgeId;
              const fromLabel =
                nodes.find((n) => n.localId === e.fromLocalId)?.overrides.label || e.fromLocalId;
              const toLabel =
                nodes.find((n) => n.localId === e.toLocalId)?.overrides.label || e.toLocalId;
              return (
                <div
                  key={edgeId}
                  role="button"
                  tabIndex={0}
                  className={`pf-pack-member-row is-clickable${active ? " is-selected" : ""}`}
                  data-testid={`pf-pack-edge-${idx}`}
                  onClick={() => {
                    setSelectedSubEdgeId(edgeId);
                    setSelectedSubNodeId(null);
                    setInspectorTab("basics");
                  }}
                  onKeyDown={(ev) => {
                    if (ev.key === "Enter" || ev.key === " ") {
                      ev.preventDefault();
                      setSelectedSubEdgeId(edgeId);
                      setSelectedSubNodeId(null);
                      setInspectorTab("basics");
                    }
                  }}
                >
                  <span className="pf-pack-member-main">
                    <span>{fromLabel}</span>
                    <UiIcon name="chevron-right" size={10} />
                    <span>{toLabel}</span>
                  </span>
                  <span className="pf-pack-member-ops">
                    <span className="pf-section-sub">{edgeKindShortLabel(e.kind, locale)}</span>
                    <button
                      type="button"
                      className="pf-icon-btn danger"
                      title={pickLocale(locale, "删除连线", "Delete edge")}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        deletePackTarget({ edgeId });
                      }}
                    >
                      <UiIcon name="trash" size={11} />
                    </button>
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}

export function createPortsAndInstancesRenderers(ctx: PrefabFactoryCtx) {
  const { locale, draft, activeInstances } = ctx;

  const renderInterfaceTab = () => <PrefabInterfacePanel ctx={ctx} />;
  const renderPackMembersTab = () => <PrefabPackMembersPanel ctx={ctx} />;
  const renderPortsTab = () => <PrefabInterfacePanel ctx={ctx} />;
  const renderPackGuideTab = () => <PrefabPackMembersPanel ctx={ctx} />;

  const renderInstancesTab = () => (
    <div className="pf-insp-stack" data-testid="pf-instances-panel">
      <section className="pf-section">
        <div className="pf-section-title">
          <span>
            {pickLocale(
              locale,
              `画布实例 (${activeInstances.length})`,
              `Canvas Instances (${activeInstances.length})`,
            )}
          </span>
          <span className="mono">v{draft.version}</span>
        </div>

        {activeInstances.length === 0 ? (
          <div className="pf-empty-hint">
            {pickLocale(
              locale,
              `当前画布尚未使用「${getCleanPrefabDisplayName(draft.name)}」`,
              `Not yet placed on the active canvas (${getLocalizedPrefabName(draft, locale)})`,
            )}
          </div>
        ) : (
          <div className="pf-instance-list">
            {activeInstances.map((inst) => (
              <div key={inst.uid} className="pf-instance-card" data-testid={`pf-instance-${inst.uid}`}>
                <div className="pf-instance-head">
                  <strong>{inst.label}</strong>
                  <span
                    className={`pf-sync-badge ${
                      inst.isOutdated ? "is-outdated" : inst.hasOverrides ? "is-override" : "is-synced"
                    }`}
                  >
                    {inst.isOutdated
                      ? pickLocale(
                          locale,
                          `待同步 (v${inst.syncedPrefabVersion} → v${draft.version})`,
                          `Outdated (v${inst.syncedPrefabVersion} → v${draft.version})`,
                        )
                      : inst.hasOverrides
                        ? pickLocale(
                            locale,
                            `有 ${inst.overrideKeys.length} 项单独调整`,
                            `${inst.overrideKeys.length} override(s)`,
                          )
                        : pickLocale(
                            locale,
                            `已同步 v${inst.syncedPrefabVersion ?? draft.version}`,
                            `Synced v${inst.syncedPrefabVersion ?? draft.version}`,
                          )}
                  </span>
                </div>
                {inst.hasOverrides && (
                  <div className="pf-override-chips">
                    {inst.overrideKeys.slice(0, 6).map((k) => (
                      <span key={k} className="pf-mini-chip">
                        {k}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );

  return {
    renderInterfaceTab,
    renderPackMembersTab,
    renderPortsTab,
    renderInstancesTab,
    renderPackGuideTab,
  };
}
