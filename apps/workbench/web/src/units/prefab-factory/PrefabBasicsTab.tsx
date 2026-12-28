import { useState } from "react";
import type { EdgeDef, EdgeKind, NodeClassId, NodeConfig, PrefabPackEdgeDef } from "../../types.ts";
import { localizeNodeClass, localizePrefab, pickLocale } from "../../lib/i18n.ts";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import {
  ELEMENT_ICON_CATALOG,
  ELEMENT_ICON_CATEGORIES,
  ElementIcon,
  UiIcon,
  getElementIconLabel,
  resolveElementIconName,
} from "../../components/icons.tsx";
import { getNodeClassSpec, resolveNodeClass } from "../../lib/node-kind-registry.ts";
import {
  FACTORY_CAPABILITY_MODULES,
  SINGLE_NODE_FACTORY_CLASSES,
  applyCapabilityToggle,
  createBlankNodePrefabDraft,
  getRelevantCapabilitiesForClass,
  makeUniqueWorkspacePrefabId,
  resolveAssetKind,
  sanitizeControlKey,
  sanitizeWorkspacePrefabId,
  type ExposedControlDef,
} from "../../lib/prefab-factory-logic.ts";
import type { PrefabFactoryCtx } from "./usePrefabFactoryCanvas.tsx";
import {
  CAPABILITY_EN_META,
  estimatePromptTokens,
  getLocalizedPrefabName,
  localizePresetControl,
} from "./factory-helpers.ts";
import { createCapabilityInlineEditor } from "./PrefabCapabilityEditor.tsx";
import { InspectorSwitch } from "./InspectorScrubField.tsx";

function PrefabBasicsPanel({ ctx }: { readonly ctx: PrefabFactoryCtx }) {
  const {
    locale,
    server,
    allPrefabIds,
    iconPickerCategory,
    setIconPickerCategory,
    draft,
    setDraft,
    setDirty,
    manualIdEdited,
    setManualIdEdited,
    selectedSubNodeId,
    setSelectedSubNodeId,
    selectedSubEdgeId,
    setSelectedSubEdgeId,
    isBuiltin,
    isSavedOnServer,
    assetKind,
    nodeClass,
    activeCapabilities,
    exposedControls,
    mutateEditableDraft,
    updateDefaults,
    updateExposedControls,
    selectedChamberNode,
    selectedPackNode,
    patchSelectedSubNode,
    deleteChamberTarget,
    deletePackTarget,
  } = ctx;

  const [iconPickerOpen, setIconPickerOpen] = useState(false);

  const modelOptions = [
    { value: "", label: pickLocale(locale, "跟随工作区默认模型", "Use Workspace Default Model") },
    ...server.models.slice(0, 60).map((m) => ({
      value: m.id,
      label: m.name || m.id,
      hint: m.providerId,
    })),
  ];

  const onPinFieldToControls = (template: ExposedControlDef) => {
    const matchIdx = exposedControls.findIndex(
      (c) => (template.bindPath && c.bindPath === template.bindPath) || c.key === template.key,
    );
    if (matchIdx >= 0) {
      updateExposedControls((prev) => prev.filter((_, i) => i !== matchIdx));
      return;
    }
    const localized = localizePresetControl(template, locale);
    updateExposedControls((prev) => {
      const existingKeys = new Set(prev.map((c) => c.key));
      const key = existingKeys.has(localized.key)
        ? sanitizeControlKey(localized.key, existingKeys)
        : localized.key;
      return [
        ...prev,
        {
          ...structuredClone(localized),
          key,
          showOnCard: localized.showOnCard ?? true,
          socketable: localized.socketable ?? true,
        },
      ];
    });
  };

  const renderCapabilityInlineEditor = createCapabilityInlineEditor(ctx, { onPinFieldToControls });

  // ── 上下文选中视图：预制室 / 节点包的内部节点或内部连线编辑 ──
  const subNodeConfig = selectedChamberNode?.overrides ?? selectedPackNode?.overrides;
  const subNodeClass = selectedChamberNode
    ? resolveNodeClass(selectedChamberNode.primitive, selectedChamberNode.overrides)
    : selectedPackNode
      ? resolveNodeClass(selectedPackNode.primitive, selectedPackNode.overrides)
      : null;
  const subNodeTitle = selectedChamberNode
    ? selectedChamberNode.overrides.label || selectedChamberNode.uid
    : selectedPackNode
      ? selectedPackNode.overrides.label || selectedPackNode.localId
      : null;

  const selectedChamberEdge: EdgeDef | undefined =
    assetKind === "chamber" && selectedSubEdgeId
      ? draft.defaults.subgraph?.inlineGraph?.edges?.[selectedSubEdgeId]
      : undefined;

  const selectedPackEdgeIdx =
    assetKind === "pack" && selectedSubEdgeId && draft.pack
      ? draft.pack.edges.findIndex(
          (e, idx) => `pe_${idx}_${e.fromLocalId}_${e.toLocalId}` === selectedSubEdgeId,
        )
      : -1;
  const selectedPackEdge: PrefabPackEdgeDef | undefined =
    selectedPackEdgeIdx >= 0 ? draft.pack?.edges[selectedPackEdgeIdx] : undefined;

  const hasContextualSubSelection =
    (assetKind === "chamber" || assetKind === "pack") &&
    (Boolean(subNodeConfig) || Boolean(selectedChamberEdge) || Boolean(selectedPackEdge));

  if (hasContextualSubSelection) {
    const clearSubSelection = () => {
      setSelectedSubNodeId(null);
      setSelectedSubEdgeId(null);
    };

    const edgeKindOptions: Array<{ value: EdgeKind; label: string }> = [
      { value: "required", label: pickLocale(locale, "必需流转", "Required") },
      { value: "optional", label: pickLocale(locale, "可选参考", "Optional") },
      { value: "reject", label: pickLocale(locale, "打回回流", "Feedback / Reject") },
      { value: "conditional", label: pickLocale(locale, "条件分支", "Conditional") },
      { value: "error", label: pickLocale(locale, "异常分支", "Error") },
    ];

    const patchSelectedSubEdge = (patch: Partial<Pick<EdgeDef, "kind" | "label" | "conditionRoute">>) => {
      if (!selectedSubEdgeId) return;
      if (assetKind === "chamber" && selectedChamberEdge) {
        mutateEditableDraft((prev) => {
          const sub = prev.defaults.subgraph;
          const target = sub?.inlineGraph?.edges?.[selectedSubEdgeId];
          if (!sub?.inlineGraph || !target) return prev;
          const inlineGraph = structuredClone(sub.inlineGraph);
          const nextEdge: EdgeDef = { ...target, ...patch };
          if (patch.kind && patch.kind !== "conditional") delete nextEdge.conditionRoute;
          inlineGraph.edges[selectedSubEdgeId] = nextEdge;
          return { ...prev, defaults: { ...prev.defaults, subgraph: { ...sub, inlineGraph } } };
        });
      } else if (assetKind === "pack" && selectedPackEdgeIdx >= 0) {
        mutateEditableDraft((prev) => {
          if (!prev.pack) return prev;
          const edges = prev.pack.edges.map((e, i) => {
            if (i !== selectedPackEdgeIdx) return e;
            const nextEdge: PrefabPackEdgeDef = { ...e, ...patch };
            if (patch.kind && patch.kind !== "conditional") delete nextEdge.conditionRoute;
            return nextEdge;
          });
          return { ...prev, pack: { ...prev.pack, edges } };
        });
      }
    };

    const activeEdge = selectedChamberEdge
      ? {
          fromLabel:
            draft.defaults.subgraph?.inlineGraph?.nodes?.[selectedChamberEdge.from]?.overrides.label ||
            selectedChamberEdge.from,
          toLabel:
            draft.defaults.subgraph?.inlineGraph?.nodes?.[selectedChamberEdge.to]?.overrides.label ||
            selectedChamberEdge.to,
          kind: selectedChamberEdge.kind,
          label: selectedChamberEdge.label ?? "",
          conditionRoute: selectedChamberEdge.conditionRoute ?? "",
        }
      : selectedPackEdge
        ? {
            fromLabel:
              draft.pack?.nodes.find((n) => n.localId === selectedPackEdge.fromLocalId)?.overrides.label ||
              selectedPackEdge.fromLocalId,
            toLabel:
              draft.pack?.nodes.find((n) => n.localId === selectedPackEdge.toLocalId)?.overrides.label ||
              selectedPackEdge.toLocalId,
            kind: selectedPackEdge.kind,
            label: selectedPackEdge.label ?? "",
            conditionRoute: selectedPackEdge.conditionRoute ?? "",
          }
        : null;

    return (
      <div className="pf-insp-stack">
        <div className="pf-context-back-bar" data-testid="pf-context-back-bar">
          <button
            type="button"
            className="pf-context-back-btn"
            data-testid="pf-context-back-btn"
            onClick={clearSubSelection}
          >
            <UiIcon name="chevron-left" size={12} />
            <span>
              {assetKind === "chamber"
                ? pickLocale(locale, "返回外层预制室", "Back to Chamber")
                : pickLocale(locale, "返回外层节点包", "Back to Node Pack")}
            </span>
          </button>
        </div>

        {subNodeConfig && subNodeTitle && (
          <section className="pf-section pf-subnode-card" data-testid="pf-subnode-editor">
            <div className="pf-section-title">
              <span>
                {assetKind === "chamber"
                  ? pickLocale(locale, "内部节点配置", "Inner Node")
                  : pickLocale(locale, "成员节点配置", "Member Node")}
              </span>
              {subNodeClass && (
                <span className="pf-section-sub">
                  {locale === "en-US"
                    ? localizeNodeClass(subNodeClass, locale)
                    : getNodeClassSpec(subNodeClass).shortTag}
                </span>
              )}
            </div>

            <label className="pf-field">
              <span>{pickLocale(locale, "节点名称", "Node Name")}</span>
              <input
                type="text"
                data-testid="pf-subnode-name-input"
                value={subNodeConfig.label ?? ""}
                onChange={(e) => patchSelectedSubNode({ label: e.target.value })}
              />
            </label>

            <div className="pf-grid-2">
              <div className="pf-field">
                <span>{pickLocale(locale, "默认模型", "Model")}</span>
                <CalciteSelect
                  compact
                  data-testid="pf-subnode-model-select"
                  value={subNodeConfig.model ?? ""}
                  options={modelOptions}
                  onValueChange={(v) => patchSelectedSubNode({ model: v || undefined })}
                />
              </div>
              <div className="pf-field">
                <span>{pickLocale(locale, "思考深度", "Thinking")}</span>
                <CalciteSelect
                  compact
                  data-testid="pf-subnode-thinking-select"
                  value={String((subNodeConfig as Record<string, unknown>).thinkingLevel ?? "medium")}
                  options={[
                    { value: "off", label: pickLocale(locale, "关闭", "Off") },
                    { value: "low", label: pickLocale(locale, "轻量", "Low") },
                    { value: "medium", label: pickLocale(locale, "标准", "Medium") },
                    { value: "high", label: pickLocale(locale, "深度", "High") },
                  ]}
                  onValueChange={(lv) =>
                    patchSelectedSubNode({ ...({ thinkingLevel: lv } as Partial<NodeConfig>) })
                  }
                />
              </div>
            </div>

            <label className="pf-field">
              <span>{pickLocale(locale, "核心指令", "System Prompt")}</span>
              <textarea
                rows={4}
                data-testid="pf-subnode-persona-input"
                value={subNodeConfig.persona ?? ""}
                placeholder={pickLocale(
                  locale,
                  "描述此子节点的思考方式与输出要求…",
                  "Describe this sub-node's reasoning and output format…",
                )}
                onChange={(e) => patchSelectedSubNode({ persona: e.target.value })}
              />
            </label>

            <div className="pf-field">
              <span>{pickLocale(locale, "工具权限", "Tool Permissions")}</span>
              <CalciteSelect
                compact
                data-testid="pf-subnode-toolmode-select"
                value={subNodeConfig.toolMode ?? "readonly"}
                options={[
                  { value: "none", label: pickLocale(locale, "无工具", "None") },
                  { value: "readonly", label: pickLocale(locale, "只读", "Read-only") },
                  { value: "readwrite", label: pickLocale(locale, "读写", "Read/Write") },
                  { value: "custom", label: pickLocale(locale, "自定义", "Custom") },
                ]}
                onValueChange={(tm) =>
                  patchSelectedSubNode({
                    toolMode: tm as "none" | "readonly" | "readwrite" | "custom",
                  })
                }
              />
            </div>

            {(subNodeConfig.toolMode ?? "readonly") !== "none" && (
              <label className="pf-field">
                <span>{pickLocale(locale, "工具清单（逗号分隔）", "Allowed Tools (comma-separated)")}</span>
                <input
                  type="text"
                  value={(subNodeConfig.tools ?? []).join(", ")}
                  placeholder="read, grep, edit"
                  onChange={(e) =>
                    patchSelectedSubNode({
                      tools: e.target.value
                        .split(/[,，]/)
                        .map((s) => s.trim())
                        .filter(Boolean),
                    })
                  }
                />
              </label>
            )}

            <div className="pf-context-footer-actions">
              <button
                type="button"
                className="pf-mini-btn danger"
                data-testid="pf-subnode-delete-btn"
                onClick={() => {
                  if (assetKind === "chamber") deleteChamberTarget({ nodeId: selectedSubNodeId });
                  else deletePackTarget({ nodeId: selectedSubNodeId });
                }}
              >
                <UiIcon name="trash" size={11} /> {pickLocale(locale, "移除节点", "Remove Node")}
              </button>
            </div>
          </section>
        )}

        {activeEdge && (
          <section className="pf-section pf-subnode-card" data-testid="pf-subedge-editor">
            <div className="pf-section-title">
              <span>{pickLocale(locale, "内部连线配置", "Internal Edge")}</span>
            </div>
            <div className="pf-edge-endpoints-pill">
              <strong>{activeEdge.fromLabel}</strong>
              <UiIcon name="chevron-right" size={11} />
              <strong>{activeEdge.toLabel}</strong>
            </div>
            <div className="pf-field">
              <span>{pickLocale(locale, "连线类型", "Edge Kind")}</span>
              <CalciteSelect
                compact
                data-testid="pf-subedge-kind-select"
                value={activeEdge.kind}
                options={edgeKindOptions}
                onValueChange={(k) => patchSelectedSubEdge({ kind: k as EdgeKind })}
              />
            </div>
            <label className="pf-field">
              <span>{pickLocale(locale, "连线标签", "Edge Label")}</span>
              <input
                type="text"
                data-testid="pf-subedge-label-input"
                value={activeEdge.label}
                placeholder={pickLocale(locale, "可选简短说明…", "Optional short label…")}
                onChange={(e) => patchSelectedSubEdge({ label: e.target.value || undefined })}
              />
            </label>
            {activeEdge.kind === "conditional" && (
              <label className="pf-field">
                <span>{pickLocale(locale, "条件路由键", "Condition Route")}</span>
                <input
                  type="text"
                  className="mono"
                  data-testid="pf-subedge-route-input"
                  value={activeEdge.conditionRoute}
                  placeholder={pickLocale(locale, "例如：pass / retry / *", "e.g. pass / retry / *")}
                  onChange={(e) =>
                    patchSelectedSubEdge({ conditionRoute: e.target.value || undefined })
                  }
                />
              </label>
            )}
            <div className="pf-context-footer-actions">
              <button
                type="button"
                className="pf-mini-btn danger"
                data-testid="pf-subedge-delete-btn"
                onClick={() => {
                  if (assetKind === "chamber") deleteChamberTarget({ edgeId: selectedSubEdgeId });
                  else deletePackTarget({ edgeId: selectedSubEdgeId });
                }}
              >
                <UiIcon name="trash" size={11} /> {pickLocale(locale, "删除连线", "Delete Edge")}
              </button>
            </div>
          </section>
        )}
      </div>
    );
  }

  // ── 外层预制件「配置」视图 ──
  const relevantModules = (() => {
    const base = getRelevantCapabilitiesForClass(nodeClass);
    const ids = new Set(base.map((m) => m.id));
    const extra = FACTORY_CAPABILITY_MODULES.filter(
      (m) => activeCapabilities.includes(m.id) && !ids.has(m.id),
    );
    return [...base, ...extra];
  })();

  const parentPrefabObj = draft.extendsPrefabId ? server.prefabs[draft.extendsPrefabId] : undefined;
  const parentDisplayName = draft.extendsPrefabId
    ? parentPrefabObj
      ? getLocalizedPrefabName(parentPrefabObj, locale)
      : draft.extendsPrefabId
    : null;

  const currentIconName = resolveElementIconName(draft.icon, nodeClass, assetKind);
  const currentIconLabel = getElementIconLabel(
    currentIconName,
    locale === "en-US" ? "en-US" : "zh-CN",
  );
  const visibleIcons =
    iconPickerCategory === "all"
      ? ELEMENT_ICON_CATALOG
      : ELEMENT_ICON_CATALOG.filter((item) => item.category === iconPickerCategory);

  const displayDescription =
    isBuiltin && locale === "en-US" ? localizePrefab(draft, locale).description : draft.description;
  const promptTokens = estimatePromptTokens(draft.aiPrompt ?? "");
  const metaSummaryText = displayDescription.trim()
    ? displayDescription.trim()
    : (draft.annotation?.notes ?? "").trim()
      ? (draft.annotation?.notes ?? "").trim()
      : promptTokens > 0
        ? `AI ~${promptTokens} tok`
        : "";

  return (
    <div className="pf-insp-stack">
      {/* 1. 紧凑单行身份区：[24×24 图标按钮] + [名称输入框] (+ 新建节点类型下拉) */}
      <section className="pf-section">
        {parentDisplayName && (
          <div className="pf-variant-banner" data-testid="pf-variant-parent-badge">
            <span>
              {pickLocale(locale, `基于「${parentDisplayName}」`, `Based on "${parentDisplayName}"`)}
            </span>
          </div>
        )}

        <div className="pf-identity-row">
          <button
            type="button"
            className={`pf-identity-icon-btn${iconPickerOpen ? " is-active" : ""}`}
            data-testid="pf-icon-picker-trigger"
            aria-expanded={iconPickerOpen}
            title={pickLocale(locale, `图标：${currentIconLabel}（点击更换）`, `Icon: ${currentIconLabel} (click to change)`)}
            onClick={() => setIconPickerOpen((open) => !open)}
          >
            <ElementIcon icon={draft.icon} nodeClass={nodeClass} assetKind={assetKind} size={15} />
          </button>
          <input
            type="text"
            className="pf-identity-name-input"
            data-testid="pf-name-input"
            aria-label={pickLocale(locale, "预制件名称", "Prefab Name")}
            value={isBuiltin && locale === "en-US" ? localizePrefab(draft, locale).name : draft.name}
            placeholder={pickLocale(locale, "给预制件起个清晰的名字…", "Give your prefab a clear name…")}
            onChange={(e) => {
              const name = e.target.value;
              mutateEditableDraft((prev) => {
                const nextId =
                  !isSavedOnServer && !manualIdEdited && name.trim().length > 0
                    ? makeUniqueWorkspacePrefabId(name, allPrefabIds, resolveAssetKind(prev))
                    : prev.id;
                return {
                  ...prev,
                  id: nextId,
                  name,
                  defaults: { ...prev.defaults, label: name },
                };
              });
            }}
          />
        </div>

        {assetKind === "node" && !isSavedOnServer && !draft.extendsPrefabId && (
          <div className="pf-field">
            <span>{pickLocale(locale, "节点类型", "Node Class")}</span>
            <CalciteSelect
              compact
              data-testid="pf-node-class-select"
              value={nodeClass}
              options={SINGLE_NODE_FACTORY_CLASSES.map((cls) => ({
                value: cls,
                label: locale === "en-US" ? localizeNodeClass(cls, locale) : getNodeClassSpec(cls).label,
                hint: locale === "en-US" ? cls : getNodeClassSpec(cls).shortTag,
              }))}
              onValueChange={(nextCls) => {
                const rebuilt = createBlankNodePrefabDraft(nextCls as NodeClassId, {
                  name: draft.name,
                  id: draft.id,
                });
                setDraft(rebuilt);
                setDirty(true);
              }}
            />
          </div>
        )}

        {iconPickerOpen && (
          <div className="pf-icon-disclosure" data-testid="pf-icon-picker">
            <div className="pf-icon-popover-body">
            <div className="pf-icon-toolbar">
              <CalciteSelect
                compact
                data-testid="pf-icon-category-select"
                ariaLabel={pickLocale(locale, "图标分类", "Icon Category")}
                value={iconPickerCategory}
                options={[
                  {
                    value: "all",
                    label: pickLocale(
                      locale,
                      `全部图标 (${ELEMENT_ICON_CATALOG.length})`,
                      `All Icons (${ELEMENT_ICON_CATALOG.length})`,
                    ),
                  },
                  ...ELEMENT_ICON_CATEGORIES.map((cat) => ({
                    value: cat.id,
                    label: locale === "en-US" ? cat.labelEn : cat.label,
                  })),
                ]}
                onValueChange={(v) => setIconPickerCategory(v as typeof iconPickerCategory)}
              />
              <button
                type="button"
                className="pf-link-btn"
                data-testid="pf-icon-auto-btn"
                onClick={() => mutateEditableDraft((prev) => ({ ...prev, icon: "" }))}
              >
                {pickLocale(locale, "自动", "Auto")}
              </button>
            </div>
            <div className="pf-icon-grid" role="listbox" aria-label={pickLocale(locale, "元素图标", "Element Icons")}>
              {visibleIcons.map((item) => {
                const active = currentIconName === item.name;
                const label = locale === "en-US" ? item.labelEn : item.label;
                return (
                  <button
                    key={item.name}
                    type="button"
                    role="option"
                    aria-selected={active}
                    aria-label={label}
                    title={label}
                    className={`pf-icon-cell${active ? " is-active" : ""}`}
                    data-testid={`pf-icon-option-${item.name}`}
                    onClick={() => mutateEditableDraft((prev) => ({ ...prev, icon: item.name }))}
                  >
                    <ElementIcon name={item.name} size={17} />
                  </button>
                );
              })}
            </div>
            </div>
          </div>
        )}

        {assetKind === "pack" && (
          <div className="pf-footprint-summary">
            {pickLocale(
              locale,
              `共 ${draft.pack?.nodes.length ?? 0} 个成员节点 · ${draft.pack?.edges.length ?? 0} 条内部连线`,
              `${draft.pack?.nodes.length ?? 0} member node(s) · ${draft.pack?.edges.length ?? 0} internal edge(s)`,
            )}
          </div>
        )}
      </section>

      {/* 2. 单节点：核心「能力与参数」直接提至首屏，支持就地钉选至卡面调值 */}
      {assetKind === "node" && (
        <section className="pf-section">
          <div className="pf-section-title">
            <span>{pickLocale(locale, "能力与参数", "Capabilities & Defaults")}</span>
            <span className="pf-section-sub">
              {pickLocale(locale, `${activeCapabilities.length} 项已开启`, `${activeCapabilities.length} enabled`)}
            </span>
          </div>
          <div className="pf-cap-grid" data-testid="pf-capability-modules">
            {relevantModules.map((mod) => {
              const enabled = activeCapabilities.includes(mod.id);
              const recommended = mod.recommendedClasses.includes(nodeClass);
              return (
                <div
                  key={mod.id}
                  className={`pf-cap-accordion${enabled ? " is-active" : ""}`}
                  data-testid={`pf-cap-toggle-${mod.id}`}
                >
                  <div className="pf-cap-accordion-head">
                    <div className="pf-cap-card-text">
                      <div className="pf-cap-card-head">
                        <strong>
                          {locale === "en-US" ? (CAPABILITY_EN_META[mod.id]?.label ?? mod.label) : mod.label}
                        </strong>
                        {recommended && (
                          <span className="pf-rec-tag">{pickLocale(locale, "推荐", "Rec")}</span>
                        )}
                      </div>
                      <span>
                        {locale === "en-US"
                          ? (CAPABILITY_EN_META[mod.id]?.description ?? mod.description)
                          : mod.description}
                      </span>
                    </div>
                    <InspectorSwitch
                      checked={enabled}
                      onCheckedChange={(checked) => {
                        const nextDefaults = applyCapabilityToggle(draft.defaults, mod.id, checked);
                        updateDefaults(nextDefaults);
                      }}
                    />
                  </div>
                  {enabled && renderCapabilityInlineEditor(mod.id, modelOptions)}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 3. 低频元信息折叠区：简介、备注、AI 调用提示词、内部标识 */}
      <details
        className="pf-section pf-icon-disclosure"
        data-testid="pf-meta-disclosure"
        open={assetKind !== "node"}
      >
        <summary className="pf-icon-summary">
          <span className="pf-icon-summary-meta">
            <strong>{pickLocale(locale, "元信息与 AI 引导", "Metadata & AI Guidance")}</strong>
            {metaSummaryText && !promptTokens && <span>{metaSummaryText}</span>}
          </span>
          {promptTokens > 0 && (
            <span className="pf-section-sub mono" data-testid="pf-ai-prompt-tokens">
              ~{promptTokens} tok
            </span>
          )}
        </summary>

        <div className="pf-icon-popover-body">
          <div className="pf-note-stack" data-testid="pf-human-annotation-panel">
            <label className="pf-field">
              <span>{pickLocale(locale, "简介", "Summary")}</span>
              <textarea
                rows={2}
                data-testid="pf-desc-input"
                value={displayDescription}
                placeholder={pickLocale(locale, "一句话说明用途…", "One-sentence summary…")}
                onChange={(e) =>
                  mutateEditableDraft((prev) => ({ ...prev, description: e.target.value }))
                }
              />
            </label>
            <label className="pf-field">
              <span>{pickLocale(locale, "备注", "Notes")}</span>
              <textarea
                rows={2}
                data-testid="pf-annotation-notes-input"
                value={draft.annotation?.notes ?? ""}
                placeholder={pickLocale(locale, "可选使用备注（不发给模型）…", "Optional human-only notes…")}
                onChange={(e) => {
                  const notes = e.target.value;
                  mutateEditableDraft((prev) => ({
                    ...prev,
                    annotation: {
                      ...(prev.annotation ?? {}),
                      notes,
                    },
                  }));
                }}
              />
            </label>
          </div>

          <div className="pf-field" data-testid="pf-ai-prompt-panel">
            <div className="pf-section-title">
              <span>{pickLocale(locale, "AI 调用提示词", "AI Invocation Prompt")}</span>
              {promptTokens > 0 && <span className="pf-section-sub mono">~{promptTokens} tok</span>}
            </div>
            <textarea
              rows={2}
              className="mono"
              data-testid="pf-ai-prompt-input"
              value={draft.aiPrompt ?? ""}
              placeholder={pickLocale(
                locale,
                "给 AI 助手的选用与参数约束…",
                "Guidance for AI assistant when picking this prefab…",
              )}
              onChange={(e) =>
                mutateEditableDraft((prev) => ({ ...prev, aiPrompt: e.target.value }))
              }
            />
          </div>

          <label className="pf-field">
            <span>{pickLocale(locale, "高级内部 ID", "Internal ID")}</span>
            <input
              type="text"
              className="mono"
              data-testid="pf-id-input"
              value={draft.id}
              disabled={isSavedOnServer}
              onChange={(e) => {
                setManualIdEdited(true);
                mutateEditableDraft((prev) => ({ ...prev, id: e.target.value }));
              }}
              onBlur={() => {
                if (!isSavedOnServer) {
                  mutateEditableDraft((prev) => ({
                    ...prev,
                    id: sanitizeWorkspacePrefabId(prev.id, assetKind),
                  }));
                }
              }}
            />
          </label>
        </div>
      </details>
    </div>
  );
}

export function renderPrefabBasicsTab(ctx: PrefabFactoryCtx) {
  return <PrefabBasicsPanel ctx={ctx} />;
}
