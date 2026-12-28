import type { MediaAttachment, MountAccess, MountEntry, NodeMountGrant } from "../../../types.ts";
import { IconPlus, UiIcon } from "../../../components/icons.tsx";
import { isDesktopApp } from "../../../lib/desktop-bridge.ts";
import { resolveMediaUrl } from "../../../lib/media-url.ts";
import { pickLocale } from "../../../lib/i18n.ts";
import { CalciteSelect } from "../../../components/CalciteUi.tsx";
import { clampExposedControlNumber, generateRandomSeed, normalizeExposedControlOptions, type ExposedControlType } from "../../../components/CalciteFlowNode.tsx";
import { isChamberBusUid } from "../../../lib/port-wiring.ts";
import { canonicalDeepEqual } from "../../../lib/prefab-diff.ts";
import type { InspectorCtx } from "../useInspectorNodeState.ts";
import { localizeExposedControlLabel, attachmentKindFromUri, attachmentMimeFromUri } from "../inspector-helpers.tsx";

export function createExposedControlsRenderers(ctx: InspectorCtx) {
  const {
    props, locale, selectedNode, topology, server, transport,
    attachmentUriDraft, setAttachmentUriDraft, previewAttachmentId, setPreviewAttachmentId, setAttachmentError, addControlOpen,
    setAddControlOpen, newCtrlLabel, setNewCtrlLabel, newCtrlType, setNewCtrlType, newCtrlBindPath,
    setNewCtrlBindPath, newCtrlOptions, setNewCtrlOptions, newCtrlShowOnCard, setNewCtrlShowOnCard, sliderLiveValues,
    setSliderLiveValues, numberDraftText, setNumberDraftText, isComposingRef, draft, setDraftPath, sourceAttachments,
    mountGrants, setSourceConfig, overridesWithExposed, exposedControls, resolveControlDefaultValue, resolveControlCurrentValue,
    updateExposedControl, resetExposedControl, addInstanceExposedControl
  } = ctx;

  const renderExposedControlsSection = () => {
    if (isChamberBusUid(selectedNode.uid)) return null;
    const hasFactoryJump = Boolean(selectedNode.prefabId && props.onOpenInFactory);
    const socketizedList = Array.isArray(draft.socketizedParams) ? draft.socketizedParams : [];
    const socketizedSet = new Set(socketizedList);
    const toggleSocketizedParam = (key: string) => {
      const next = socketizedSet.has(key)
        ? socketizedList.filter((item) => item !== key)
        : [...socketizedList, key];
      setDraftPath("socketizedParams", next, { immediate: true });
    };
    const overriddenControls = exposedControls.filter((control) => {
      const defaultVal = resolveControlDefaultValue(control);
      const currentVal = resolveControlCurrentValue(control);
      const hasOverrideParam = Boolean(
        overridesWithExposed.paramValues &&
          Object.prototype.hasOwnProperty.call(overridesWithExposed.paramValues, control.key),
      );
      return (
        !canonicalDeepEqual(currentVal, defaultVal) ||
        (hasOverrideParam && !canonicalDeepEqual(overridesWithExposed.paramValues?.[control.key], defaultVal))
      );
    });
    return (
      <section
        className="insp-section insp-tier-card"
        data-testid="inspector-exposed-controls"
        style={{ display: "grid", gap: 8 }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap" }}>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <span className="field-label" style={{ margin: 0 }}>
              {pickLocale(locale, "调值菜单", "Controls")}
            </span>
            {exposedControls.length > 0 && (
              <span
                style={{
                  fontSize: 10,
                  fontWeight: 700,
                  padding: "1px 6px",
                  borderRadius: 999,
                  background: "var(--surface-2)",
                  border: "1px solid var(--border)",
                  color: "var(--text-2)",
                }}
              >
                {pickLocale(locale, `${exposedControls.length} 项`, `${exposedControls.length}`)}
              </span>
            )}
          </div>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            {overriddenControls.length > 0 && (
              <button
                type="button"
                className="link"
                data-testid="inspector-exposed-reset-all"
                onClick={() => {
                  for (const ctrl of overriddenControls) {
                    resetExposedControl(ctrl);
                  }
                }}
              >
                {pickLocale(locale, `还原全部 (${overriddenControls.length})`, `Reset All (${overriddenControls.length})`)}
              </button>
            )}
            {hasFactoryJump && (
              <button
                type="button"
                className="link"
                data-testid="inspector-add-instance-control-btn"
                onClick={() => setAddControlOpen((v) => !v)}
              >
                {addControlOpen
                  ? pickLocale(locale, "收起新增", "Close")
                  : pickLocale(locale, "+ 实例项", "+ Instance")}
              </button>
            )}
            <button
              type="button"
              className="btn tiny"
              data-testid="inspector-manage-exposed-controls-btn"
              onClick={() => {
                if (selectedNode.prefabId && props.onOpenInFactory) {
                  props.onOpenInFactory(selectedNode.prefabId);
                } else {
                  setAddControlOpen((v) => !v);
                }
              }}
            >
              <IconPlus size={10} /> {pickLocale(locale, "管理调值菜单", "Manage Controls")}
            </button>
          </div>
        </div>

        {addControlOpen && (
          <div
            data-testid="inspector-add-exposed-control-form"
            style={{
              display: "grid",
              gap: 6,
              padding: "8px 9px",
              borderRadius: 8,
              border: "1px solid var(--border)",
              background: "var(--surface-2)",
              color: "var(--text-1)",
            }}
          >
            <input
              type="text"
              data-testid="inspector-new-control-label"
              value={newCtrlLabel}
              placeholder={pickLocale(locale, "参数名称（如 创意度 / 生成张数 / 风格）", "Control label (e.g. Temperature / Count / Style)")}
              onChange={(e) => setNewCtrlLabel(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isComposingRef.current) {
                  e.preventDefault();
                  addInstanceExposedControl();
                }
              }}
            />
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
              <CalciteSelect
                compact
                testId="inspector-new-control-type"
                ariaLabel={pickLocale(locale, "控件类型", "Control Type")}
                value={newCtrlType}
                options={[
                  { value: "slider", label: pickLocale(locale, "滑动条 (slider)", "Slider") },
                  { value: "number", label: pickLocale(locale, "数字步进 (number)", "Number") },
                  { value: "seed", label: pickLocale(locale, "随机种子 (seed)", "Random Seed") },
                  { value: "select", label: pickLocale(locale, "下拉选项 (select)", "Select") },
                  { value: "boolean", label: pickLocale(locale, "开关 (boolean)", "Toggle") },
                  { value: "text", label: pickLocale(locale, "单行文本 (text)", "Text") },
                  { value: "textarea", label: pickLocale(locale, "多行文本 (textarea)", "Textarea") },
                ]}
                onValueChange={(next) => setNewCtrlType(next as ExposedControlType)}
              />
              <input
                type="text"
                data-testid="inspector-new-control-bindpath"
                value={newCtrlBindPath}
                placeholder={pickLocale(locale, "绑定路径（可选，如 mediaGen.count）", "Bind path (optional, e.g. mediaGen.count)")}
                onChange={(e) => setNewCtrlBindPath(e.target.value)}
              />
            </div>
            {newCtrlType === "select" && (
              <input
                type="text"
                data-testid="inspector-new-control-options"
                value={newCtrlOptions}
                placeholder={pickLocale(locale, "选项列表（逗号分隔，如 1:1, 16:9, 9:16）", "Options (comma-separated, e.g. 1:1, 16:9, 9:16)")}
                onChange={(e) => setNewCtrlOptions(e.target.value)}
              />
            )}
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <label className="field-bool-row" style={{ margin: 0, fontSize: 11 }}>
                <input
                  type="checkbox"
                  checked={newCtrlShowOnCard}
                  onChange={(e) => setNewCtrlShowOnCard(e.target.checked)}
                />
                <span>{pickLocale(locale, "同时显示在画布卡片上", "Show on canvas card")}</span>
              </label>
              <button
                type="button"
                className="btn tiny primary"
                data-testid="inspector-confirm-add-control-btn"
                disabled={!newCtrlLabel.trim()}
                onClick={addInstanceExposedControl}
              >
                {pickLocale(locale, "添加", "Add")}
              </button>
            </div>
          </div>
        )}

        {exposedControls.length > 0 && (
          <div style={{ display: "grid", gap: 7 }}>
            {exposedControls.map((control) => {
              const ctrlLocalized = localizeExposedControlLabel(control, locale);
              const defaultVal = resolveControlDefaultValue(control);
              const currentVal = resolveControlCurrentValue(control);
              const hasOverrideParam = Boolean(
                overridesWithExposed.paramValues &&
                  Object.prototype.hasOwnProperty.call(overridesWithExposed.paramValues, control.key),
              );
              const isOverridden =
                !canonicalDeepEqual(currentVal, defaultVal) ||
                (hasOverrideParam && !canonicalDeepEqual(overridesWithExposed.paramValues?.[control.key], defaultVal));

              return (
                <div
                  key={control.key}
                  data-testid={`inspector-exposed-item-${control.key}`}
                  data-overridden={isOverridden ? "true" : "false"}
                  className={`inspector-exposed-item${isOverridden ? " is-overridden" : ""}`}
                  style={{
                    display: "grid",
                    gap: 5,
                    padding: "7px 9px",
                    borderRadius: 8,
                    border: `1px solid ${isOverridden ? "color-mix(in srgb, var(--accent) 42%, var(--border))" : "var(--border)"}`,
                    /* Test-locked Unity override accent (#2563EB) in exposed-controls-ui.test.ts */
                    borderLeft: `3px solid ${isOverridden ? "#2563EB" : "transparent"}`,
                    background: isOverridden ? "color-mix(in srgb, var(--accent) 10%, var(--surface-2))" : "var(--surface-2)",
                    color: "var(--text-1)",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                      <span
                        title={control.description || ctrlLocalized.label}
                        style={{
                          fontSize: 11.5,
                          fontWeight: isOverridden ? 700 : 600,
                          color: isOverridden ? "color-mix(in srgb, var(--accent) 38%, var(--text-1))" : "var(--text-1)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {ctrlLocalized.label}
                      </span>
                      {control.showOnCard === false && (
                        <span
                          style={{
                            fontSize: 9.5,
                            padding: "0.5px 5px",
                            borderRadius: 999,
                            background: "var(--surface-1)",
                            border: "1px solid var(--border)",
                            color: "var(--text-2)",
                            flex: "none",
                          }}
                        >
                          {pickLocale(locale, "仅右侧", "Inspector only")}
                        </span>
                      )}
                      {socketizedSet.has(control.key) && (
                        <span
                          style={{
                            fontSize: 9.5,
                            padding: "0.5px 5px",
                            borderRadius: 999,
                            background: "var(--accent-soft)",
                            border: "1px solid var(--accent-border)",
                            color: "var(--accent-ink)",
                            flex: "none",
                          }}
                        >
                          {pickLocale(locale, "← 已转槽位", "← Socket")}
                        </span>
                      )}
                    </div>
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flex: "none" }}>
                      {control.socketable !== false && (
                        <button
                          type="button"
                          className={`calcite-ctrl-icon-btn${socketizedSet.has(control.key) ? " is-active" : ""}`}
                          data-testid={`inspector-exposed-socketize-${control.key}`}
                          title={
                            socketizedSet.has(control.key)
                              ? pickLocale(locale, "取消输入槽位，恢复直调", "Restore inline parameter")
                              : pickLocale(locale, "转为输入槽位（接入上游连线）", "Convert to input socket")
                          }
                          aria-label={pickLocale(locale, `切换 ${ctrlLocalized.label} 输入槽位`, `Toggle ${ctrlLocalized.label} socket`)}
                          onClick={() => toggleSocketizedParam(control.key)}
                        >
                          <UiIcon name="plug" size={10} />
                        </button>
                      )}
                      {isOverridden && (
                        <button
                          type="button"
                          className="link"
                          data-testid={`inspector-exposed-reset-${control.key}`}
                          onClick={() => resetExposedControl(control)}
                          style={{ fontSize: 10.5, flex: "none" }}
                        >
                          {pickLocale(locale, "重置", "Reset")}
                        </button>
                      )}
                    </div>
                  </div>

                  {control.type === "slider" && (() => {
                    const min = typeof control.min === "number" ? control.min : 0;
                    const max = typeof control.max === "number" ? control.max : 100;
                    const step = typeof control.step === "number" && control.step > 0 ? control.step : 1;
                    const committedNum = typeof currentVal === "number" ? currentVal : Number(currentVal ?? min);
                    const safeNum = Number.isFinite(committedNum) ? committedNum : min;
                    const displayNum = sliderLiveValues[control.key] ?? safeNum;
                    const commitSlider = (rawVal: number) => {
                      const clamped = clampExposedControlNumber(rawVal, min, max, step);
                      setSliderLiveValues((prev) => {
                        if (!(control.key in prev)) return prev;
                        const next = { ...prev };
                        delete next[control.key];
                        return next;
                      });
                      if (clamped !== safeNum) {
                        updateExposedControl(control, clamped, { immediate: true });
                      }
                    };
                    return (
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <input
                          type="range"
                          data-testid={`inspector-exposed-slider-${control.key}`}
                          aria-label={ctrlLocalized.label}
                          min={min}
                          max={max}
                          step={step}
                          value={displayNum}
                          onChange={(e) => {
                            const nextVal = Number(e.target.value);
                            setSliderLiveValues((prev) => ({ ...prev, [control.key]: nextVal }));
                          }}
                          onPointerUp={(e) => commitSlider(Number(e.currentTarget.value))}
                          onMouseUp={(e) => commitSlider(Number(e.currentTarget.value))}
                          onTouchEnd={(e) => commitSlider(Number(e.currentTarget.value))}
                          onKeyUp={(e) => commitSlider(Number(e.currentTarget.value))}
                          onBlur={(e) => commitSlider(Number(e.currentTarget.value))}
                          style={{ flex: 1, margin: 0, accentColor: "var(--accent)" }}
                        />
                        <span
                          className="mono"
                          style={{ fontSize: 11, fontWeight: 700, minWidth: 42, textAlign: "right", color: "var(--text-1)" }}
                        >
                          {displayNum}
                          {control.unit ?? ""}
                        </span>
                      </div>
                    );
                  })()}

                  {control.type === "number" && (() => {
                    const step = typeof control.step === "number" && control.step > 0 ? control.step : 1;
                    const committedNum = typeof currentVal === "number" ? currentVal : Number(currentVal ?? control.min ?? 0);
                    const safeNum = Number.isFinite(committedNum) ? committedNum : 0;
                    const shownText = numberDraftText[control.key] ?? String(safeNum);
                    return (
                      <div
                        className="calcite-inline-stepper"
                        data-testid={`inspector-exposed-number-${control.key}`}
                        style={{ justifyContent: "space-between", padding: "2px 4px", width: "100%", boxSizing: "border-box" }}
                      >
                        <button
                          type="button"
                          aria-label={pickLocale(locale, `减少 ${ctrlLocalized.label}`, `Decrease ${ctrlLocalized.label}`)}
                          disabled={typeof control.min === "number" && safeNum <= control.min}
                          onClick={() => {
                            const next = clampExposedControlNumber(safeNum - step, control.min, control.max, control.step);
                            setNumberDraftText((prev) => {
                              const cp = { ...prev };
                              delete cp[control.key];
                              return cp;
                            });
                            updateExposedControl(control, next, { immediate: true });
                          }}
                          style={{ width: 22, height: 22 }}
                        >
                          −
                        </button>
                        <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flex: 1, justifyContent: "center" }}>
                          <input
                            type="number"
                            aria-label={ctrlLocalized.label}
                            value={shownText}
                            min={control.min}
                            max={control.max}
                            step={step}
                            onChange={(e) => {
                              const raw = e.target.value;
                              setNumberDraftText((prev) => ({ ...prev, [control.key]: raw }));
                              const parsed = Number(raw);
                              if (raw.trim() !== "" && Number.isFinite(parsed)) {
                                updateExposedControl(
                                  control,
                                  clampExposedControlNumber(parsed, control.min, control.max, control.step),
                                  { immediate: false },
                                );
                              }
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && !isComposingRef.current) e.currentTarget.blur();
                            }}
                            onBlur={() => {
                              setNumberDraftText((prev) => {
                                const cp = { ...prev };
                                delete cp[control.key];
                                return cp;
                              });
                            }}
                            style={{
                              width: 72,
                              border: "none",
                              background: "transparent",
                              textAlign: "center",
                              fontFamily: "var(--mono, monospace)",
                              fontWeight: 700,
                              fontSize: 11.5,
                              padding: 0,
                            }}
                          />
                          {control.unit && <span style={{ fontSize: 10, color: "var(--text-2)" }}>{control.unit}</span>}
                        </div>
                        <button
                          type="button"
                          aria-label={pickLocale(locale, `增加 ${ctrlLocalized.label}`, `Increase ${ctrlLocalized.label}`)}
                          disabled={typeof control.max === "number" && safeNum >= control.max}
                          onClick={() => {
                            const next = clampExposedControlNumber(safeNum + step, control.min, control.max, control.step);
                            setNumberDraftText((prev) => {
                              const cp = { ...prev };
                              delete cp[control.key];
                              return cp;
                            });
                            updateExposedControl(control, next, { immediate: true });
                          }}
                          style={{ width: 22, height: 22 }}
                        >
                          +
                        </button>
                      </div>
                    );
                  })()}

                  {control.type === "seed" && (() => {
                    const committedNum = typeof currentVal === "number" ? currentVal : Number(currentVal ?? 42);
                    const safeSeed = Number.isFinite(committedNum) ? committedNum : 42;
                    const shownText = numberDraftText[control.key] ?? String(safeSeed);
                    return (
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <input
                          type="number"
                          className="mono"
                          data-testid={`inspector-exposed-seed-${control.key}`}
                          aria-label={ctrlLocalized.label}
                          value={shownText}
                          onChange={(e) => {
                            const raw = e.target.value;
                            setNumberDraftText((prev) => ({ ...prev, [control.key]: raw }));
                            const parsed = Number(raw);
                            if (raw.trim() !== "" && Number.isFinite(parsed)) {
                              updateExposedControl(control, Math.max(0, Math.round(parsed)), { immediate: false });
                            }
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !isComposingRef.current) e.currentTarget.blur();
                          }}
                          onBlur={() => {
                            setNumberDraftText((prev) => {
                              const cp = { ...prev };
                              delete cp[control.key];
                              return cp;
                            });
                          }}
                          style={{ flex: 1, minWidth: 0 }}
                        />
                        <button
                          type="button"
                          className="btn tiny"
                          data-testid={`inspector-exposed-seed-roll-${control.key}`}
                          title={pickLocale(locale, "随机生成新种子", "Generate random seed")}
                          aria-label={pickLocale(locale, `随机生成 ${ctrlLocalized.label}`, `Randomize ${ctrlLocalized.label}`)}
                          onClick={() => {
                            const fresh = generateRandomSeed();
                            setNumberDraftText((prev) => {
                              const cp = { ...prev };
                              delete cp[control.key];
                              return cp;
                            });
                            updateExposedControl(control, fresh, { immediate: true });
                          }}
                        >
                          <UiIcon name="dice" size={12} />
                        </button>
                      </div>
                    );
                  })()}

                  {control.type === "select" && (
                    <CalciteSelect
                      compact
                      testId={`inspector-exposed-select-${control.key}`}
                      ariaLabel={ctrlLocalized.label}
                      value={String(currentVal ?? "")}
                      placeholder={control.description || pickLocale(locale, "请选择", "Select…")}
                      options={normalizeExposedControlOptions(control.options)}
                      onValueChange={(next) => updateExposedControl(control, next, { immediate: true })}
                      style={{ width: "100%" }}
                    />
                  )}

                  {control.type === "boolean" && (
                    <label className="field-bool-row" style={{ margin: 0 }}>
                      <input
                        type="checkbox"
                        data-testid={`inspector-exposed-boolean-${control.key}`}
                        checked={Boolean(currentVal)}
                        onChange={(e) => updateExposedControl(control, e.target.checked, { immediate: true })}
                      />
                      <span style={{ fontSize: 11.5 }}>
                        {Boolean(currentVal) ? pickLocale(locale, "已开启", "On") : pickLocale(locale, "已关闭", "Off")}
                      </span>
                    </label>
                  )}

                  {control.type === "text" && (
                    <input
                      type="text"
                      data-testid={`inspector-exposed-text-${control.key}`}
                      aria-label={ctrlLocalized.label}
                      value={String(currentVal ?? "")}
                      placeholder={ctrlLocalized.placeholder}
                      onChange={(e) => updateExposedControl(control, e.target.value, { immediate: false })}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !isComposingRef.current) e.currentTarget.blur();
                      }}
                    />
                  )}

                  {control.type === "textarea" && (
                    <textarea
                      rows={2}
                      data-testid={`inspector-exposed-textarea-${control.key}`}
                      aria-label={ctrlLocalized.label}
                      value={String(currentVal ?? "")}
                      placeholder={ctrlLocalized.placeholder}
                      onChange={(e) => updateExposedControl(control, e.target.value, { immediate: false })}
                    />
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    );
  };

  const resolveAttachmentPreviewUrl = (uri: string): string | null => {
    const trimmed = String(uri ?? "").trim();
    if (!trimmed) return null;
    const isDirectUrl = /^(https?:|data:|blob:)/i.test(trimmed);
    const canLoadLocalMedia =
      isDirectUrl || (transport.mode === "live" && (isDesktopApp() || Boolean(props.mediaTicket)));
    if (!canLoadLocalMedia) return null;
    return resolveMediaUrl(trimmed, {
      baseUrl: server.connection.baseUrl,
      graphId: topology.id,
      ticket: isDesktopApp() ? undefined : props.mediaTicket,
      cacheKey: `${topology.version}-${server.mediaRevision}`,
    });
  };

  const addAttachmentFromDraft = (): void => {
    const uri = attachmentUriDraft.trim();
    if (!uri) return;
    if (sourceAttachments.some((attachment) => attachment.uri === uri)) {
      setAttachmentError(pickLocale(locale, "这个素材已经在清单里了", "This attachment is already in the list"));
      return;
    }
    const kind = attachmentKindFromUri(uri);
    const attachment: MediaAttachment = {
      id: `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      kind,
      uri,
      mimeType: attachmentMimeFromUri(uri),
      name: uri.split("/").pop() ?? uri,
    };
    setSourceConfig({ attachments: [...sourceAttachments, attachment] }, { immediate: true });
    setAttachmentUriDraft("");
    setAttachmentError(null);
  };

  const removeAttachment = (id: string): void => {
    setSourceConfig({ attachments: sourceAttachments.filter((attachment) => attachment.id !== id) }, { immediate: true });
    if (previewAttachmentId === id) setPreviewAttachmentId(null);
  };

  const toggleMountGrant = (mount: MountEntry, checked: boolean): void => {
    if (checked) {
      const grant: NodeMountGrant = { alias: mount.alias, access: mount.access };
      setDraftPath("mountGrants", [...mountGrants.filter((item) => item.alias !== mount.alias), grant], { immediate: true });
    } else {
      setDraftPath("mountGrants", mountGrants.filter((item) => item.alias !== mount.alias), { immediate: true });
    }
  };

  const setMountGrantAccess = (alias: string, access: MountAccess): void => {
    setDraftPath(
      "mountGrants",
      mountGrants.map((grant) => (grant.alias === alias ? { ...grant, access } : grant)),
      { immediate: true },
    );
  };

  return { renderExposedControlsSection, resolveAttachmentPreviewUrl, addAttachmentFromDraft, removeAttachment, toggleMountGrant, setMountGrantAccess };
}
