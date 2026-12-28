import { useState } from "react";
import { localizeNodeClass, pickLocale } from "../../lib/i18n.ts";
import { CalciteMenu, CalciteSelect, type CalciteMenuItem } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";
import { getNodeClassSpec } from "../../lib/node-kind-registry.ts";
import {
  EXPOSED_CONTROL_TYPE_LABELS,
  getChamberInnerNodeExposableParams,
  getPresetExposedControlsForClass,
  sanitizeControlKey,
  type ExposedControlDef,
  type ExposedControlType,
} from "../../lib/prefab-factory-logic.ts";
import type { PrefabFactoryCtx } from "./usePrefabFactoryCanvas.tsx";
import {
  CONTROL_TYPE_LABELS_EN,
  formatBindPathLabel,
  getControlTypeOptions,
  localizeControlLabel,
  localizePresetControl,
} from "./factory-helpers.ts";
import { InspectorScrubField, InspectorSwitch } from "./InspectorScrubField.tsx";

function formatControlPreviewValue(ctrl: ExposedControlDef, locale: PrefabFactoryCtx["locale"]): string {
  if (ctrl.type === "boolean") {
    return ctrl.defaultValue ? pickLocale(locale, "开", "On") : pickLocale(locale, "关", "Off");
  }
  if (ctrl.defaultValue === undefined || ctrl.defaultValue === "") {
    return pickLocale(locale, "未设", "Empty");
  }
  if (ctrl.type === "select" && ctrl.options) {
    const localized = localizePresetControl(ctrl, locale);
    const hit = localized.options?.find((o) => o.value === String(ctrl.defaultValue));
    if (hit) return hit.label;
  }
  return `${String(ctrl.defaultValue)}${ctrl.unit ? ` ${ctrl.unit}` : ""}`;
}

function PrefabControlsPanel({ ctx }: { readonly ctx: PrefabFactoryCtx }) {
  const {
    locale,
    draft,
    assetKind,
    nodeClass,
    exposedControls,
    updateExposedControls,
  } = ctx;

  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  const presets = getPresetExposedControlsForClass(nodeClass);
  const controlTypeOptions = getControlTypeOptions(locale);
  const innerExposableGroups = assetKind === "chamber" ? getChamberInnerNodeExposableParams(draft) : [];

  const addControlDef = (template: ExposedControlDef) => {
    const localized = localizePresetControl(template, locale);
    let addedKey = localized.key;
    updateExposedControls((prev) => {
      const existingKeys = new Set(prev.map((c) => c.key));
      const key = existingKeys.has(localized.key)
        ? sanitizeControlKey(localized.key, existingKeys)
        : localized.key;
      addedKey = key;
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
    setExpandedKey(addedKey);
  };

  const togglePinPresetControl = (template: ExposedControlDef) => {
    const matchIdx = exposedControls.findIndex(
      (c) => (template.bindPath && c.bindPath === template.bindPath) || c.key === template.key,
    );
    if (matchIdx >= 0) {
      const removed = exposedControls[matchIdx];
      updateExposedControls((prev) => prev.filter((_, i) => i !== matchIdx));
      if (removed && expandedKey === removed.key) setExpandedKey(null);
    } else {
      addControlDef(template);
    }
  };

  const addCustomControl = () => {
    const existingKeys = new Set(exposedControls.map((c) => c.key));
    const key = sanitizeControlKey(`param_${exposedControls.length + 1}`, existingKeys);
    updateExposedControls((prev) => [
      ...prev,
      {
        key,
        label: pickLocale(locale, `自定义参数 ${prev.length + 1}`, `Custom Param ${prev.length + 1}`),
        type: "text",
        defaultValue: "",
        description: pickLocale(locale, "请输入参数值", "Enter parameter value"),
        showOnCard: true,
        socketable: true,
      },
    ]);
    setExpandedKey(key);
  };

  const updateControlAt = (idx: number, patch: Partial<ExposedControlDef>) => {
    updateExposedControls((prev) =>
      prev.map((item, i) => {
        if (i !== idx) return item;
        const next: ExposedControlDef = { ...item, ...patch };
        if (patch.type && patch.type !== item.type) {
          if (patch.type === "slider" || patch.type === "number") {
            next.min = next.min ?? 1;
            next.max = next.max ?? 10;
            next.step = next.step ?? 1;
            next.defaultValue = typeof next.defaultValue === "number" ? next.defaultValue : next.min;
          } else if (patch.type === "select") {
            next.options =
              next.options && next.options.length > 0
                ? next.options
                : [
                    { value: pickLocale(locale, "选项 A", "Option A"), label: pickLocale(locale, "选项 A", "Option A") },
                    { value: pickLocale(locale, "选项 B", "Option B"), label: pickLocale(locale, "选项 B", "Option B") },
                  ];
            next.defaultValue = next.options[0]!.value;
          } else if (patch.type === "boolean") {
            next.defaultValue = Boolean(next.defaultValue);
          } else if (patch.type === "seed") {
            next.defaultValue = -1;
          } else {
            next.defaultValue = typeof next.defaultValue === "string" ? next.defaultValue : "";
          }
        }
        return next;
      }),
    );
  };

  const moveControl = (idx: number, delta: -1 | 1) => {
    updateExposedControls((prev) => {
      const target = idx + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(idx, 1);
      next.splice(target, 0, moved!);
      return next;
    });
  };

  const removeControl = (idx: number) => {
    const target = exposedControls[idx];
    updateExposedControls((prev) => prev.filter((_, i) => i !== idx));
    if (target && expandedKey === target.key) setExpandedKey(null);
  };

  // 合并「推荐钉选属性」与「自定义空白参数」为单一「+ 添加调值」下拉菜单
  const addControlMenuItems: CalciteMenuItem[] = [];
  if (presets.length > 0) {
    addControlMenuItems.push({
      kind: "label",
      key: "lbl-presets",
      label: pickLocale(locale, "推荐属性（点击钉选/取消）", "Recommended Properties"),
    });
    for (const preset of presets) {
      const already = exposedControls.some(
        (c) => (preset.bindPath && c.bindPath === preset.bindPath) || c.key === preset.key,
      );
      addControlMenuItems.push({
        key: `${preset.key}-${preset.bindPath ?? ""}`,
        label: localizeControlLabel(preset.label, locale),
        hint: preset.bindPath ? formatBindPathLabel(preset.bindPath, locale) : undefined,
        icon: already ? <UiIcon name="check" size={11} /> : <UiIcon name="pin" size={11} />,
        testId: `pf-preset-ctrl-${preset.key}`,
        onSelect: () => togglePinPresetControl(preset),
      });
    }
    addControlMenuItems.push({ kind: "separator", key: "sep-custom" });
  }
  addControlMenuItems.push({
    key: "add-custom-blank",
    label: pickLocale(locale, "自定义空白参数", "Custom Blank Parameter"),
    icon: <UiIcon name="plus" size={11} />,
    testId: "pf-add-custom-control-btn",
    onSelect: addCustomControl,
  });

  return (
    <div className="pf-insp-stack" data-testid="pf-controls-panel">
      {/* 预制室专属：从内部节点下拉选择暴露/取消暴露参数（已暴露再点即取消，绝不生成 _2 重复项） */}
      {assetKind === "chamber" && (
        <section className="pf-section" data-testid="pf-chamber-inner-expose">
          <div className="pf-section-title">
            <span>{pickLocale(locale, "暴露内部节点参数", "Expose Inner Parameters")}</span>
            <span className="pf-section-sub">{innerExposableGroups.length}</span>
          </div>
          {innerExposableGroups.length === 0 ? (
            <div className="pf-empty-hint">
              {pickLocale(locale, "拖入内部节点后可在此暴露参数", "Drop inner nodes onto canvas to expose parameters")}
            </div>
          ) : (
            <div className="pf-inner-expose-list">
              {innerExposableGroups.map((grp) => (
                <div key={grp.innerUid} className="pf-inner-expose-row">
                  <div className="pf-inner-expose-title">
                    <strong>{grp.innerLabel}</strong>
                    <span className="pf-section-sub">
                      {locale === "en-US"
                        ? localizeNodeClass(grp.nodeClass, locale)
                        : getNodeClassSpec(grp.nodeClass).shortTag}
                    </span>
                  </div>
                  <CalciteMenu
                    align="end"
                    items={grp.candidates.map((cand) => {
                      const already = exposedControls.some((c) => c.bindPath === cand.bindPath);
                      const rawShort = cand.label.includes("·")
                        ? cand.label.split("·").pop()!.trim()
                        : cand.label;
                      return {
                        key: cand.bindPath || cand.key,
                        label: localizeControlLabel(rawShort, locale),
                        icon: <UiIcon name={already ? "check" : "plus"} size={10} />,
                        onSelect: () => {
                          if (already) {
                            updateExposedControls((prev) =>
                              prev.filter((c) => c.bindPath !== cand.bindPath),
                            );
                          } else {
                            addControlDef(cand);
                          }
                        },
                      };
                    })}
                    trigger={
                      <button type="button" className="pf-mini-btn">
                        {pickLocale(locale, "选择参数", "Pick")} <UiIcon name="chevron-down" size={10} />
                      </button>
                    }
                  />
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* 已配置的卡面调值手风琴列表 */}
      <section className="pf-section" data-testid="pf-control-presets">
        <div className="pf-section-title">
          <span>
            {pickLocale(locale, `卡面调值 (${exposedControls.length})`, `Controls (${exposedControls.length})`)}
          </span>
          <CalciteMenu
            align="end"
            testId="pf-add-control-menu"
            items={addControlMenuItems}
            trigger={
              <button
                type="button"
                className="pf-mini-btn primary"
                data-testid="pf-add-control-menu-btn"
              >
                <UiIcon name="plus" size={10} /> {pickLocale(locale, "添加调值", "Add Control")}{" "}
                <UiIcon name="chevron-down" size={10} />
              </button>
            }
          />
        </div>

        {exposedControls.length === 0 ? (
          <div className="pf-empty-hint">
            {pickLocale(locale, "暂无卡面调值项，点击上方「+ 添加调值」钉选或新建", 'No inline controls yet. Click "+ Add Control" above.')}
          </div>
        ) : (
          <div className="pf-control-list">
            {exposedControls.map((ctrl, idx) => {
              const isExpanded = expandedKey === ctrl.key;
              const typeLabel =
                locale === "en-US"
                  ? CONTROL_TYPE_LABELS_EN[ctrl.type]
                  : EXPOSED_CONTROL_TYPE_LABELS[ctrl.type];
              const displayLabel = localizeControlLabel(ctrl.label, locale);
              const previewVal = formatControlPreviewValue(ctrl, locale);

              return (
                <div
                  key={`${ctrl.key}-${idx}`}
                  className={`pf-accordion-card pf-control-card${isExpanded ? " is-open" : ""}`}
                  data-open={isExpanded ? "true" : "false"}
                  data-testid={`pf-control-card-${idx}`}
                >
                  <div
                    className="pf-accordion-head"
                    role="button"
                    tabIndex={0}
                    aria-expanded={isExpanded}
                    onClick={() => setExpandedKey(isExpanded ? null : ctrl.key)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setExpandedKey(isExpanded ? null : ctrl.key);
                      }
                    }}
                  >
                    <span className="pf-accordion-chevron" aria-hidden="true">
                      <UiIcon name="chevron-right" size={11} />
                    </span>
                    <span className="pf-control-type-tag">{typeLabel}</span>
                    <span className="pf-accordion-title">{displayLabel || ctrl.key}</span>
                    <span className="pf-accordion-meta">{previewVal}</span>
                    <div
                      className="pf-control-card-ops"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        className="pf-icon-btn"
                        disabled={idx === 0}
                        title={pickLocale(locale, "上移", "Move up")}
                        onClick={() => moveControl(idx, -1)}
                      >
                        <UiIcon name="chevron-up" size={11} />
                      </button>
                      <button
                        type="button"
                        className="pf-icon-btn"
                        disabled={idx === exposedControls.length - 1}
                        title={pickLocale(locale, "下移", "Move down")}
                        onClick={() => moveControl(idx, 1)}
                      >
                        <UiIcon name="chevron-down" size={11} />
                      </button>
                      <button
                        type="button"
                        className="pf-icon-btn danger"
                        title={pickLocale(locale, "删除调值项", "Remove control")}
                        onClick={() => removeControl(idx)}
                      >
                        <UiIcon name="trash" size={11} />
                      </button>
                    </div>
                  </div>

                  <div className="pf-accordion-body-wrap" data-open={isExpanded ? "true" : "false"}>
                    <div style={{ visibility: isExpanded ? "visible" : "hidden" }}>
                    <div className="pf-accordion-body">
                      {ctrl.bindPath && (
                        <div className="pf-bind-hint">
                          <span>
                            <UiIcon name="link" size={10} /> {pickLocale(locale, "绑定：", "Bound: ")}
                            {formatBindPathLabel(ctrl.bindPath, locale)}
                          </span>
                          <button
                            type="button"
                            className="pf-link-btn"
                            onClick={() => updateControlAt(idx, { bindPath: undefined })}
                          >
                            {pickLocale(locale, "改为独立变量", "Unbind")}
                          </button>
                        </div>
                      )}

                      <div className="pf-grid-2">
                        <label className="pf-field">
                          <span>{pickLocale(locale, "显示名称", "Label")}</span>
                          <input
                            type="text"
                            value={displayLabel}
                            onChange={(e) => updateControlAt(idx, { label: e.target.value })}
                          />
                        </label>
                        <label className="pf-field">
                          <span>{pickLocale(locale, "变量名", "Variable Key")}</span>
                          <input
                            type="text"
                            className="mono"
                            value={ctrl.key}
                            onChange={(e) => {
                              const cleaned = e.target.value.replace(/[^a-zA-Z0-9_]/g, "");
                              updateControlAt(idx, { key: cleaned });
                              setExpandedKey(cleaned);
                            }}
                          />
                        </label>
                      </div>

                      <div className="pf-grid-2">
                        <div className="pf-field">
                          <span>{pickLocale(locale, "控件形态", "Type")}</span>
                          <CalciteSelect
                            compact
                            value={ctrl.type}
                            options={controlTypeOptions}
                            onValueChange={(v) => updateControlAt(idx, { type: v as ExposedControlType })}
                          />
                        </div>

                        {ctrl.type === "boolean" ? (
                          <div className="pf-field">
                            <span>{pickLocale(locale, "默认状态", "Default")}</span>
                            <InspectorSwitch
                              checked={Boolean(ctrl.defaultValue)}
                              label={
                                ctrl.defaultValue
                                  ? pickLocale(locale, "默认开启", "On")
                                  : pickLocale(locale, "默认关闭", "Off")
                              }
                              onCheckedChange={(checked) => updateControlAt(idx, { defaultValue: checked })}
                            />
                          </div>
                        ) : ctrl.type === "select" ? (
                          <div className="pf-field">
                            <span>{pickLocale(locale, "默认选中", "Default")}</span>
                            <CalciteSelect
                              compact
                              value={String(ctrl.defaultValue ?? ctrl.options?.[0]?.value ?? "")}
                              options={
                                ctrl.options && ctrl.options.length > 0
                                  ? localizePresetControl(ctrl, locale).options!
                                  : [{ value: "opt_a", label: pickLocale(locale, "选项 A", "Option A") }]
                              }
                              onValueChange={(v) => updateControlAt(idx, { defaultValue: v })}
                            />
                          </div>
                        ) : ctrl.type === "slider" || ctrl.type === "number" || ctrl.type === "seed" ? (
                          <InspectorScrubField
                            label={pickLocale(locale, "默认值", "Default")}
                            value={
                              typeof ctrl.defaultValue === "number"
                                ? ctrl.defaultValue
                                : Number(ctrl.defaultValue) || 0
                            }
                            min={ctrl.type === "seed" ? -1 : ctrl.min}
                            max={ctrl.type === "seed" ? 999_999_999 : ctrl.max}
                            step={ctrl.type === "seed" ? 1 : (ctrl.step ?? 1)}
                            unit={ctrl.unit}
                            onChange={(next) => updateControlAt(idx, { defaultValue: next })}
                          />
                        ) : (
                          <label className="pf-field">
                            <span>{pickLocale(locale, "默认值", "Default")}</span>
                            <input
                              type="text"
                              value={String(ctrl.defaultValue ?? "")}
                              placeholder={pickLocale(locale, "留空则默认为空", "Blank = empty")}
                              onChange={(e) => updateControlAt(idx, { defaultValue: e.target.value })}
                            />
                          </label>
                        )}
                      </div>

                      {(ctrl.type === "slider" || ctrl.type === "number") && (
                        <div className="pf-grid-2">
                          <InspectorScrubField
                            label={pickLocale(locale, "最小", "Min")}
                            value={ctrl.min ?? 0}
                            step={ctrl.step ?? 1}
                            onChange={(next) => updateControlAt(idx, { min: next })}
                          />
                          <InspectorScrubField
                            label={pickLocale(locale, "最大", "Max")}
                            value={ctrl.max ?? 10}
                            step={ctrl.step ?? 1}
                            onChange={(next) => updateControlAt(idx, { max: next })}
                          />
                          <InspectorScrubField
                            label={pickLocale(locale, "步进", "Step")}
                            value={ctrl.step ?? 1}
                            min={0.01}
                            step={0.1}
                            onChange={(next) => updateControlAt(idx, { step: next > 0 ? next : 1 })}
                          />
                          <label className="pf-field">
                            <span>{pickLocale(locale, "单位", "Unit")}</span>
                            <input
                              type="text"
                              value={ctrl.unit ?? ""}
                              placeholder={pickLocale(locale, "s / 张", "s / px")}
                              onChange={(e) => updateControlAt(idx, { unit: e.target.value || undefined })}
                            />
                          </label>
                        </div>
                      )}

                      {ctrl.type === "select" && (
                        <label className="pf-field">
                          <span>
                            {pickLocale(locale, "可选项（逗号分隔，支持「值:显示名」）", "Options (comma-separated, value:label)")}
                          </span>
                          <input
                            type="text"
                            value={(ctrl.options ?? [])
                              .map((o) => (o.label && o.label !== o.value ? `${o.value}:${o.label}` : o.value))
                              .join(", ")}
                            placeholder={pickLocale(locale, "例如：1:1, 16:9, 9:16", "e.g. 1:1, 16:9, 9:16")}
                            onChange={(e) => {
                              const opts = e.target.value
                                .split(/[,，]/)
                                .map((s) => s.trim())
                                .filter(Boolean)
                                .map((raw) => {
                                  const m = raw.match(/^([^:]+):([^\d].*)$/);
                                  if (m) return { value: m[1]!.trim(), label: m[2]!.trim() };
                                  return { value: raw, label: raw };
                                });
                              updateControlAt(idx, {
                                options: opts,
                                ...(opts.length > 0 &&
                                !opts.some((o) => o.value === String(ctrl.defaultValue ?? ""))
                                  ? { defaultValue: opts[0]!.value }
                                  : {}),
                              });
                            }}
                          />
                        </label>
                      )}

                      <div className="pf-note-stack">
                        <InspectorSwitch
                          checked={ctrl.showOnCard !== false}
                          label={pickLocale(locale, "显示在画布卡片上（直调）", "Show on canvas card (inline)")}
                          onCheckedChange={(checked) => updateControlAt(idx, { showOnCard: checked })}
                        />
                        <InspectorSwitch
                          checked={ctrl.socketable !== false}
                          testId={`pf-control-socketable-${idx}`}
                          label={pickLocale(locale, "允许转为输入槽位", "Allow converting to input socket")}
                          onCheckedChange={(checked) => updateControlAt(idx, { socketable: checked })}
                        />
                      </div>
                    </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}

export function renderPrefabControlsTab(ctx: PrefabFactoryCtx) {
  return <PrefabControlsPanel ctx={ctx} />;
}
