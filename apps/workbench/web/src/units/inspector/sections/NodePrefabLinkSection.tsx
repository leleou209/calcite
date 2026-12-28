import { UiIcon } from "../../../components/icons.tsx";
import { localizePrefab, pickLocale } from "../../../lib/i18n.ts";
import { isChamberBusUid, isChamberNode } from "../../../lib/port-wiring.ts";
import { formatConfigFieldName } from "../../../lib/ui-labels.ts";
import { NODE_CONFIG_SCHEMA, type NodeConfigFieldSchema } from "../../../lib/prefab-diff.ts";
import type { InspectorCtx } from "../useInspectorNodeState.ts";
import { localizeFieldLabel, KIND_CORE_PATHS } from "../inspector-helpers.tsx";

export function NodePrefabLinkSection({ ctx, shouldShowField, renderField }: { ctx: InspectorCtx; shouldShowField: (field: NodeConfigFieldSchema) => boolean; renderField: (field: NodeConfigFieldSchema) => React.ReactNode; }) {
  const {
    props, locale, selectedNode, draft, busy, confirmDialog,
    applyFields, setApplyFields, advancedOpen, setAdvancedOpen, prefab, apply,
    overrideFields, revertField, classSpec, selectedApply
  } = ctx;

  return (
    <>
                {!isChamberBusUid(selectedNode.uid) && (() => {
                  const hasPrefabLink = Boolean(selectedNode.prefabId);
                  const syncedVer = selectedNode.syncedPrefabVersion ?? prefab?.version ?? 1;
                  const hasPrefabUpdate = Boolean(
                    prefab &&
                      selectedNode.syncedPrefabVersion !== undefined &&
                      selectedNode.syncedPrefabVersion < prefab.version,
                  );
                  const isChamberInstance =
                    prefab?.assetKind === "chamber" || isChamberNode(selectedNode, draft);
                  const isVariantInstance = Boolean(prefab?.extendsPrefabId);
                  const prefabName = (prefab ? localizePrefab(prefab, locale).name : undefined) ?? selectedNode.prefabId ?? "";
                  const versionText = hasPrefabUpdate && prefab
                    ? `v${syncedVer} → v${prefab.version}`
                    : `v${syncedVer}`;
                  return (
                    <section
                      className="insp-section prefab-link-section"
                      data-testid="inspector-unity-prefab-section"
                    >
                      {hasPrefabLink ? (
                        <>
                          <div className="prefab-link-header">
                            <span className="field-label" style={{ margin: 0 }}>
                              {pickLocale(locale, "预制件关联 · 仅覆写当前节点", "Prefab Link · Node Overrides")}
                            </span>
                            <div className="prefab-link-badges">
                              {isChamberInstance && (
                                <span className="prefab-link-badge is-subflow">
                                  {pickLocale(locale, "子流程", "Subflow")}
                                </span>
                              )}
                              {isVariantInstance && (
                                <span className="prefab-link-badge is-variant">
                                  {pickLocale(locale, "变体", "Variant")}
                                </span>
                              )}
                              {hasPrefabUpdate && prefab ? (
                                <span
                                  data-testid="inspector-prefab-status-pill"
                                  className="prefab-link-badge is-updated"
                                >
                                  {pickLocale(locale, `预制件已更新至 v${prefab.version}`, `Updated to v${prefab.version}`)}
                                </span>
                              ) : (
                                <span
                                  data-testid="inspector-prefab-status-pill"
                                  className="prefab-link-badge is-synced"
                                >
                                  {pickLocale(locale, `已同步${prefab ? ` v${prefab.version}` : ""}`, `Synced${prefab ? ` v${prefab.version}` : ""}`)}
                                </span>
                              )}
                              {overrideFields.length > 0 && (
                                <span
                                  data-testid="inspector-prefab-overrides-pill"
                                  className="prefab-link-badge is-override"
                                >
                                  {pickLocale(locale, `已覆写 ${overrideFields.length} 项`, `${overrideFields.length} override(s)`)}
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="prefab-link-tree" data-testid="inspector-prefab-tree">
                            <div className="prefab-link-tree-parent">
                              <span className="prefab-link-tree-parent-label" title={`${prefabName} (${versionText})`}>
                                {pickLocale(
                                  locale,
                                  `项目预制件：${prefabName} (${versionText})`,
                                  `Project Prefab: ${prefabName} (${versionText})`,
                                )}
                              </span>
                              <button
                                type="button"
                                className="prefab-link-tree-action"
                                data-testid="inspector-open-in-factory-btn"
                                disabled={busy}
                                onClick={() => {
                                  if (!selectedNode.prefabId) return;
                                  if (props.onOpenInFactory) {
                                    props.onOpenInFactory(selectedNode.prefabId);
                                  } else {
                                    props.interactionStore.setSection("studio", "prefabs");
                                  }
                                }}
                              >
                                <span>{pickLocale(locale, "在工厂中编辑", "Edit in Factory")}</span>
                                <UiIcon name="external-link" size={10} />
                              </button>
                            </div>

                            <div className="prefab-link-tree-child">
                              <span
                                className={`prefab-link-tree-child-summary ${overrideFields.length > 0 ? "has-overrides" : ""}`}
                                data-testid="inspector-prefab-tree-child-summary"
                              >
                                {overrideFields.length === 0
                                  ? pickLocale(locale, "当前与预制件完全同步", "Fully synced with prefab defaults")
                                  : pickLocale(locale, `本节点个性覆写（${overrideFields.length} 项）`, `Node overrides (${overrideFields.length})`)}
                              </span>
                              {overrideFields.length > 0 && (
                                <ul className="override-list prefab-link-override-list">
                                  {overrideFields.map((field) => (
                                    <li key={field}>
                                      <i className="blue-bar" />
                                      <label className="override-check-row">
                                        <input
                                          type="checkbox"
                                          checked={applyFields.has(field)}
                                          onChange={(e) => {
                                            const next = new Set(applyFields);
                                            if (e.target.checked) next.add(field);
                                            else next.delete(field);
                                            setApplyFields(next);
                                          }}
                                        />
                                        <b>{localizeFieldLabel(field, formatConfigFieldName(field), locale)}</b>
                                      </label>
                                      <button type="button" className="link" onClick={() => void revertField(field)}>
                                        {pickLocale(locale, "恢复默认", "Reset")}
                                      </button>
                                    </li>
                                  ))}
                                </ul>
                              )}
                            </div>
                          </div>

                          <div className="row-actions" style={{ flexWrap: "wrap", gap: 6 }}>
                            {hasPrefabUpdate && prefab && (
                              <button
                                type="button"
                                className="btn small primary"
                                data-testid="inspector-sync-prefab-version-btn"
                                disabled={busy}
                                onClick={() => {
                                  void apply(
                                    [
                                      {
                                        op: "rebind_node_prefab",
                                        uid: selectedNode.uid,
                                        prefabId: selectedNode.prefabId,
                                        clearMatchingOverrides: true,
                                      },
                                    ],
                                    pickLocale(locale, `已同步版本标记至 v${prefab.version}`, `Synced to v${prefab.version}`),
                                  );
                                }}
                              >
                                {pickLocale(locale, "同步版本标记", "Sync Version")}
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn small"
                              data-testid="inspector-apply-prefab-btn"
                              title={pickLocale(locale, "将本节点的修改同步回项目预制件", "Push this node's changes back to the project prefab")}
                              disabled={selectedApply.length === 0 || busy}
                              onClick={() => {
                                if (!selectedNode.prefabId) {
                                  props.interactionStore.notify(
                                    pickLocale(locale, "这个节点是独立节点，没有关联预制件。可以先「另存为新预制件」。", 'This is a standalone node without a prefab link. Use "Save as New Prefab" first.'),
                                    "warn",
                                  );
                                  return;
                                }
                                if (prefab?.builtin) {
                                  props.interactionStore.notify(
                                    pickLocale(locale, "内置预制件只读：请先另存为新预制件再推回字段", "Built-in prefabs are read-only. Save as a new prefab first."),
                                    "warn",
                                  );
                                  props.interactionStore.openModal("save-variant", { uid: selectedNode.uid });
                                  return;
                                }
                                props.interactionStore.openModal("prefab-apply", {
                                  uid: selectedNode.uid,
                                  fields: selectedApply,
                                });
                              }}
                            >
                              {pickLocale(locale, "推回预制件", "Push to Prefab")}
                            </button>
                            <button
                              type="button"
                              className="btn small"
                              data-testid="inspector-revert-prefab-btn"
                              title={pickLocale(locale, "清除本节点覆写，恢复为预制件默认值", "Clear overrides and restore prefab defaults")}
                              disabled={overrideFields.length === 0 || busy}
                              onClick={() => {
                                confirmDialog.ask({
                                  title: pickLocale(locale, "恢复为预制件默认值？", "Reset to Prefab Defaults?"),
                                  message: pickLocale(locale, "将清除本节点的全部个性覆写并恢复为关联预制件的默认值。", "Clears all overrides on this node and restores prefab defaults."),
                                  confirmLabel: pickLocale(locale, "恢复默认", "Reset"),
                                  tone: "warn",
                                  onConfirm: async () => {
                                    await apply(
                                      [{ op: "patch_node_overrides", uid: selectedNode.uid, patch: {}, unsetFields: overrideFields }],
                                      pickLocale(locale, "已恢复为预制件默认值", "Reset to prefab defaults"),
                                    );
                                  },
                                });
                              }}
                            >
                              {pickLocale(locale, "恢复默认", "Reset to Prefab")}
                            </button>
                            <button
                              type="button"
                              className="btn small"
                              data-testid="inspector-unpack-prefab-btn"
                              title={pickLocale(locale, "断开与预制件的关联，转为本产线独立节点", "Unlink from prefab and convert to a standalone node")}
                              disabled={busy}
                              onClick={() => {
                                confirmDialog.ask({
                                  title: pickLocale(locale, "断开预制件关联？", "Unlink from Prefab?"),
                                  message: pickLocale(locale, "将把当前预制件的有效配置写入本节点并断开关联，转为本产线独立节点，后续预制件修改不再影响此节点。", "Copies effective prefab config into this node and unlinks it into a standalone node; future prefab edits will not affect it."),
                                  confirmLabel: pickLocale(locale, "断开关联", "Unlink"),
                                  tone: "warn",
                                  onConfirm: async () => {
                                    await apply(
                                      [{ op: "rebind_node_prefab", uid: selectedNode.uid }],
                                      pickLocale(locale, "已断开关联并转为独立节点", "Unlinked into standalone node"),
                                    );
                                  },
                                });
                              }}
                            >
                              {pickLocale(locale, "断开关联", "Unlink")}
                            </button>
                            <button
                              type="button"
                              className="btn small ghost"
                              data-testid="inspector-save-variant-btn"
                              disabled={busy}
                              onClick={() => props.interactionStore.openModal("save-variant", { uid: selectedNode.uid })}
                            >
                              {pickLocale(locale, "另存为新预制件", "Save as New Prefab")}
                            </button>
                          </div>
                        </>
                      ) : (
                        <div className="prefab-link-standalone">
                          <div className="prefab-link-standalone-copy">
                            <span className="field-label" style={{ margin: 0 }}>{pickLocale(locale, "预制件关联", "Prefab Link")}</span>
                            <span className="hint" style={{ margin: 0 }}>{pickLocale(locale, "本产线独立节点 · 未关联预制件", "Standalone pipeline node · Unlinked")}</span>
                          </div>
                          <button
                            type="button"
                            className="btn small"
                            data-testid="inspector-save-as-prefab-btn"
                            disabled={busy}
                            onClick={() => props.interactionStore.openModal("save-variant", { uid: selectedNode.uid })}
                          >
                            {pickLocale(locale, "另存为新预制件", "Save as New Prefab")}
                          </button>
                        </div>
                      )}
                    </section>
                  );
                })()}

                {classSpec.showAdvancedDrawer && (
                  <>
                <button
                  type="button"
                  className="advanced-toggle"
                  aria-expanded={advancedOpen}
                  onClick={() => setAdvancedOpen((open) => !open)}
                >
                  <span>{pickLocale(locale, "运行与重试 / 高级设置", "Execution & Retry / Advanced")}</span>
                  <span className="mono" style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                    {advancedOpen
                      ? pickLocale(locale, "收起", "Collapse")
                      : pickLocale(locale, "展开", "Expand")}
                    <UiIcon name={advancedOpen ? "chevron-up" : "chevron-down"} size={10} />
                  </span>
                </button>

                {advancedOpen && (
                  <section className="insp-section clean-advanced">
                    {([1, 2, 3, 4] as const).map((group) => {
                      const fields = NODE_CONFIG_SCHEMA.filter(
                        (field) =>
                          field.group === group &&
                          shouldShowField(field) &&
                          !KIND_CORE_PATHS.has(field.path) &&
                          !["label", "persona", "model", "tools", "outputContract.acceptance"].includes(field.path),
                      );
                      if (fields.length === 0) return null;
                      const labels: Record<number, string> = {
                        1: pickLocale(locale, "基础信息", "Basics"),
                        2: pickLocale(locale, "工具与隔离", "Tools & Isolation"),
                        3: pickLocale(locale, "运行与重试", "Execution & Retry"),
                        4: pickLocale(locale, "特殊节点", "Specialized"),
                      };
                      return (
                        <div className="advanced-group" key={group}>
                          <h4>{labels[group]}</h4>
                          {fields.map(renderField)}
                        </div>
                      );
                    })}
                  </section>
                )}
                  </>
                )}
    </>
  );
}
