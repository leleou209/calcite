import type { BundleOpsNodeConfig, BundleSwitchRule, NodeWiringConfig, Prefab, WiringChannelDef } from "../../../types.ts";
import { RELAY_GROUP_COLORS, listRelayGroups, planBindRelayOutToGroup, planUpdateWiringNode, resolveNodeWiring } from "../../../lib/wiring-ui.ts";
import { IconPlus, UiIcon } from "../../../components/icons.tsx";
import { pickLocale } from "../../../lib/i18n.ts";
import { CalciteSelect } from "../../../components/CalciteUi.tsx";
import type { InspectorCtx } from "../useInspectorNodeState.ts";
import { listText, splitComma } from "../inspector-helpers.tsx";

export type RichBundleSwitchMatchType =
  | BundleSwitchRule["matchType"]
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "length_gte"
  | "json_truthy";

export type BundleSwitchSource = "input" | "blackboard";

export interface RichBundleSwitchRule extends Omit<BundleSwitchRule, "matchType"> {
  source?: BundleSwitchSource;
  blackboardKey?: string;
  matchType: RichBundleSwitchMatchType;
}

export const BUNDLE_SWITCH_MATCH_OPTIONS: ReadonlyArray<{
  value: RichBundleSwitchMatchType;
  zh: string;
  en: string;
}> = [
  { value: "contains", zh: "包含关键字", en: "Contains Keyword" },
  { value: "regex", zh: "正则匹配", en: "Regex Match" },
  { value: "data_type", zh: "按数据类型匹配", en: "Data Type" },
  { value: "json_equals", zh: "JSON 字段等于", en: "JSON Field Equals" },
  { value: "json_truthy", zh: "JSON 字段为真", en: "JSON Field Truthy" },
  { value: "gt", zh: "数值大于 (>)", en: "Number Greater Than (>)" },
  { value: "gte", zh: "数值大于等于 (>=)", en: "Number At Least (>=)" },
  { value: "lt", zh: "数值小于 (<)", en: "Number Less Than (<)" },
  { value: "lte", zh: "数值小于等于 (<=)", en: "Number At Most (<=)" },
  { value: "length_gte", zh: "长度 / 条目数 >=", en: "Length / Count >=" },
  { value: "not_empty", zh: "内容不为空即命中", en: "Non-Empty" },
];

export function switchRuleNeedsJsonField(
  matchType: RichBundleSwitchMatchType,
  source?: BundleSwitchSource,
): boolean {
  if (
    matchType === "json_equals" ||
    matchType === "json_truthy" ||
    matchType === "gt" ||
    matchType === "gte" ||
    matchType === "lt" ||
    matchType === "lte" ||
    matchType === "length_gte"
  ) {
    return true;
  }
  return source === "blackboard" && matchType !== "data_type";
}

export function switchRuleNeedsValue(matchType: RichBundleSwitchMatchType): boolean {
  return matchType !== "not_empty" && matchType !== "json_truthy";
}

export function createBundleAndWiringRenderers(ctx: InspectorCtx) {
  const {
    props, locale, selectedNode, topology, rawListFields, setRawListFields,
    apply, setDraftPath, bundleOpsConfig, setBundleOpsConfig
  } = ctx;

  const renderBundleOpsEditor = () => {
    const mode = bundleOpsConfig.mode ?? "pack";
    const rules: readonly RichBundleSwitchRule[] = Array.isArray(bundleOpsConfig.rules) ? bundleOpsConfig.rules : [];
    const blackboardKeys = Object.keys(topology.blackboard ?? {});

    const commitRules = (next: RichBundleSwitchRule[], immediate = false): void => {
      setDraftPath("bundleOps", { mode: "pack", ...bundleOpsConfig, rules: next }, { immediate });
    };
    const updateRule = (idx: number, patch: Partial<RichBundleSwitchRule>, immediate = false): void => {
      const next = rules.map((r, i) => (i === idx ? { ...r, ...patch } : r));
      commitRules(next, immediate);
    };
    const addRule = (): void => {
      const n = rules.length + 1;
      const nextRule: RichBundleSwitchRule = {
        id: `rule_${Date.now().toString(36).slice(-4)}_${n}`,
        label: pickLocale(locale, `规则 ${n}`, `Rule ${n}`),
        portId: `branch_${n}`,
        source: "input",
        matchType: "contains",
        value: "",
      };
      commitRules([...rules, nextRule], true);
    };
    const removeRule = (idx: number): void => {
      commitRules(rules.filter((_, i) => i !== idx), true);
    };

    return (
      <div className="field schema-field" data-testid="inspector-bundle-ops-editor" style={{ display: "grid", gap: 9 }}>
        <span className="field-label">{pickLocale(locale, "流转模式", "Operation Mode")}</span>
        <CalciteSelect
          value={mode}
          testId="inspector-bundle-mode"
          ariaLabel={pickLocale(locale, "打包与分流模式", "Bundle & Switch Mode")}
          options={[
            { value: "pack", label: pickLocale(locale, "合并打包", "Pack / Merge") },
            { value: "unpack", label: pickLocale(locale, "拆分展开", "Unpack / Split") },
            { value: "switch", label: pickLocale(locale, "按条件分流", "Conditional Switch") },
          ]}
          onValueChange={(next) =>
            setBundleOpsConfig({ mode: next as BundleOpsNodeConfig["mode"] }, { immediate: true })
          }
        />

        {mode === "pack" && (
          <div style={{ display: "grid", gap: 6, padding: "8px 10px", borderRadius: 10, border: "1px solid var(--border)", background: "var(--surface-2)", color: "var(--text-1)" }}>
            <span className="field-label">{pickLocale(locale, "打包方式", "Pack Strategy")}</span>
            <CalciteSelect
              value={String(bundleOpsConfig.packStrategy ?? "packet")}
              ariaLabel={pickLocale(locale, "打包方式", "Pack Strategy")}
              options={[
                { value: "packet", label: pickLocale(locale, "打成组合包（保留各路内容与附件）", "Packet (preserve each input & attachments)") },
                { value: "collection", label: pickLocale(locale, "合并为列表（同类内容汇总）", "Collection (merge homogeneous items)") },
              ]}
              onValueChange={(next) =>
                setBundleOpsConfig({ packStrategy: next as BundleOpsNodeConfig["packStrategy"] }, { immediate: true })
              }
            />
          </div>
        )}

        {mode === "unpack" && (
          <div style={{ display: "grid", gap: 6, padding: "8px 10px", borderRadius: 10, border: "1px solid var(--border)", background: "var(--surface-2)", color: "var(--text-1)" }}>
            <span className="field-label">{pickLocale(locale, "拆分方式", "Unpack Strategy")}</span>
            <CalciteSelect
              value={String(bundleOpsConfig.unpackStrategy ?? "by_type")}
              ariaLabel={pickLocale(locale, "拆分方式", "Unpack Strategy")}
              options={[
                { value: "by_type", label: pickLocale(locale, "按数据类型拆分（文本 / 图片 / 文件）", "By Data Type (text / image / file)") },
                { value: "by_field", label: pickLocale(locale, "按字段名拆分到对应输出口", "By JSON Field Name") },
              ]}
              onValueChange={(next) =>
                setBundleOpsConfig({ unpackStrategy: next as BundleOpsNodeConfig["unpackStrategy"] }, { immediate: true })
              }
            />
            {(bundleOpsConfig.unpackStrategy ?? "by_type") === "by_field" && (
              <>
                <span className="field-label">{pickLocale(locale, "拆分字段（逗号分隔）", "Fields to Split (comma-separated)")}</span>
                <input
                  className="mono"
                  value={rawListFields["bundleOps.unpackFields"] ?? listText(bundleOpsConfig.unpackFields)}
                  placeholder="title, summary, tags"
                  onChange={(event) => {
                    const raw = event.target.value;
                    setRawListFields((prev) => ({ ...prev, "bundleOps.unpackFields": raw }));
                    setBundleOpsConfig({ unpackFields: splitComma(raw) });
                  }}
                  onBlur={() => setRawListFields((prev) => { const next = { ...prev }; delete next["bundleOps.unpackFields"]; return next; })}
                />
              </>
            )}
          </div>
        )}

        {mode === "switch" && (
          <div style={{ display: "grid", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              <span className="field-label" style={{ margin: 0 }}>{pickLocale(locale, `分流规则 · ${rules.length}`, `Switch Rules · ${rules.length}`)}</span>
              <button
                type="button"
                className="btn tiny primary"
                data-testid="inspector-bundle-add-rule"
                onClick={addRule}
              >
                <IconPlus size={10} /> {pickLocale(locale, "添加规则", "Add Rule")}
              </button>
            </div>
            {rules.length === 0 ? (
              <p className="hint">{pickLocale(locale, "暂无分流规则，所有数据将直接走默认兜底端口。", "No routing rules yet; all data falls through to the default port.")}</p>
            ) : (
              rules.map((rule, idx) => {
                const ruleSource: BundleSwitchSource = rule.source === "blackboard" ? "blackboard" : "input";
                const showJsonField = switchRuleNeedsJsonField(rule.matchType, ruleSource);
                const showValue = switchRuleNeedsValue(rule.matchType);
                const isNumericCompare =
                  rule.matchType === "gt" ||
                  rule.matchType === "gte" ||
                  rule.matchType === "lt" ||
                  rule.matchType === "lte";
                const jsonFieldPlaceholder =
                  rule.matchType === "json_equals" || rule.matchType === "json_truthy"
                    ? pickLocale(locale, "JSON 字段路径（如 status 或 meta.ok）", "JSON field path (e.g. status or meta.ok)")
                    : isNumericCompare || rule.matchType === "length_gte"
                      ? pickLocale(locale, "JSON 字段路径（可选，如 score 或 items）", "JSON field path (optional, e.g. score or items)")
                      : pickLocale(locale, "黑板嵌套字段（可选，留空读整个槽位）", "Nested JSON field (optional; empty reads whole slot)");
                const valuePlaceholder =
                  rule.matchType === "data_type"
                    ? "image / video / text / json"
                    : isNumericCompare
                      ? pickLocale(locale, "数值阈值（如 80）", "Numeric threshold (e.g. 80)")
                      : rule.matchType === "length_gte"
                        ? pickLocale(locale, "最小长度 / 条目数（如 3）", "Min length / item count (e.g. 3)")
                        : pickLocale(locale, "匹配值或正则表达式", "Match value or regex");
                return (
                <div
                  key={rule.id || idx}
                  data-testid={`inspector-bundle-rule-${idx}`}
                  style={{
                    display: "grid",
                    gap: 6,
                    padding: "8px 9px",
                    borderRadius: 9,
                    border: "1px solid var(--border)",
                    background: "var(--surface-1)",
                    color: "var(--text-1)",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <input
                      value={rule.label}
                      placeholder={pickLocale(locale, "规则名称", "Rule Name")}
                      onChange={(e) => updateRule(idx, { label: e.target.value })}
                      style={{ flex: 1, minWidth: 0 }}
                    />
                    <input
                      className="mono"
                      value={rule.portId}
                      placeholder={pickLocale(locale, "目标端口 ID", "Target Port ID")}
                      onChange={(e) => updateRule(idx, { portId: e.target.value })}
                      style={{ width: 92 }}
                    />
                    <button type="button" className="icon-btn lite" aria-label={pickLocale(locale, "删除规则", "Remove rule")} onClick={() => removeRule(idx)}>
                      <UiIcon name="trash" size={12} />
                    </button>
                  </div>
                  <div
                    role="group"
                    aria-label={pickLocale(locale, "判定数据来源", "Rule Source")}
                    style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}
                  >
                    <span className="muted" style={{ fontSize: 11 }}>{pickLocale(locale, "来源", "Source")}</span>
                    <button
                      type="button"
                      className={`ux2-chip-btn${ruleSource === "input" ? " is-active" : ""}`}
                      data-testid={`inspector-bundle-rule-source-input-${idx}`}
                      aria-pressed={ruleSource === "input"}
                      onClick={() => updateRule(idx, { source: "input", blackboardKey: undefined }, true)}
                    >
                      {pickLocale(locale, "上游输入", "Input")}
                    </button>
                    <button
                      type="button"
                      className={`ux2-chip-btn${ruleSource === "blackboard" ? " is-active" : ""}`}
                      data-testid={`inspector-bundle-rule-source-blackboard-${idx}`}
                      aria-pressed={ruleSource === "blackboard"}
                      onClick={() => updateRule(idx, { source: "blackboard", blackboardKey: rule.blackboardKey || blackboardKeys[0] || "" }, true)}
                    >
                      <UiIcon name="database" size={10} />
                      <span>{pickLocale(locale, "黑板变量", "Blackboard")}</span>
                    </button>
                  </div>
                  {ruleSource === "blackboard" && (
                    <div style={{ display: "grid", gap: 5 }}>
                      <input
                        className="mono"
                        data-testid={`inspector-bundle-rule-bb-key-${idx}`}
                        value={rule.blackboardKey ?? ""}
                        placeholder={pickLocale(locale, "黑板槽位键名（如 incident_triage）", "Blackboard key (e.g. incident_triage)")}
                        onChange={(e) => updateRule(idx, { blackboardKey: e.target.value })}
                      />
                      {blackboardKeys.length > 0 && (
                        <div className="ux2-edge-chips">
                          {blackboardKeys.map((bbKey) => (
                            <button
                              key={bbKey}
                              type="button"
                              className={`ux2-chip-btn mono${rule.blackboardKey === bbKey ? " is-active" : ""}`}
                              data-testid={`inspector-bundle-rule-bb-chip-${idx}-${bbKey}`}
                              onClick={() => updateRule(idx, { blackboardKey: bbKey }, true)}
                            >
                              {bbKey}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                  <CalciteSelect
                    value={rule.matchType}
                    testId={`inspector-bundle-rule-match-${idx}`}
                    ariaLabel={pickLocale(locale, "匹配方式", "Match Type")}
                    options={BUNDLE_SWITCH_MATCH_OPTIONS.map((opt) => ({
                      value: opt.value,
                      label: pickLocale(locale, opt.zh, opt.en),
                    }))}
                    onValueChange={(next) => updateRule(idx, { matchType: next as RichBundleSwitchMatchType }, true)}
                  />
                  {showJsonField && (
                    <input
                      className="mono"
                      data-testid={`inspector-bundle-rule-json-field-${idx}`}
                      value={rule.jsonField ?? ""}
                      placeholder={jsonFieldPlaceholder}
                      onChange={(e) => updateRule(idx, { jsonField: e.target.value })}
                    />
                  )}
                  {showValue && (
                    <input
                      data-testid={`inspector-bundle-rule-value-${idx}`}
                      value={rule.value ?? ""}
                      placeholder={valuePlaceholder}
                      onChange={(e) => updateRule(idx, { value: e.target.value })}
                    />
                  )}
                </div>
                );
              })
            )}
            <div style={{ display: "grid", gap: 4 }}>
              <span className="field-label">{pickLocale(locale, "默认兜底端口 ID", "Default Fallback Port ID")}</span>
              <input
                className="mono"
                value={String(bundleOpsConfig.defaultPortId ?? "default")}
                placeholder="default"
                onChange={(event) => setBundleOpsConfig({ defaultPortId: event.target.value })}
              />
            </div>
          </div>
        )}
        <p className="hint">{pickLocale(locale, "按规则直接整理或分流数据，不消耗 AI 额度。", "Deterministically organizes or routes data with zero AI token cost.")}</p>
      </div>
    );
  };

  const renderWiringEditor = () => {
    const prefabsMap = new Map<string, Prefab>(props.prefabs.map((p) => [p.id, p]));
    const wiring: NodeWiringConfig = resolveNodeWiring(selectedNode, prefabsMap) ?? {
      kind: "reroute",
    };
    const channels: WiringChannelDef[] = wiring.channels ?? [];
    const relayGroups = listRelayGroups(topology, prefabsMap);

    const commitWiring = (nextWiring: NodeWiringConfig, summary: string, nextLabel?: string): void => {
      const ops = planUpdateWiringNode(topology, selectedNode.uid, nextWiring, prefabsMap, nextLabel);
      void apply(ops, summary);
    };

    const moveChannel = (index: number, delta: -1 | 1): void => {
      const targetIdx = index + delta;
      if (targetIdx < 0 || targetIdx >= channels.length) return;
      const next = [...channels];
      const [item] = next.splice(index, 1);
      next.splice(targetIdx, 0, item!);
      commitWiring({ ...wiring, channels: next }, pickLocale(locale, "调整线头顺序", "Reordered channels"));
    };

    const removeChannel = (chId: string): void => {
      const next = channels.filter((c) => c.id !== chId);
      commitWiring({ ...wiring, channels: next }, pickLocale(locale, "移除线头", "Removed channel"));
    };

    if (wiring.kind === "reroute") {
      return (
        <div className="field schema-field" data-testid="inspector-wiring-reroute">
          <p className="muted" style={{ fontSize: 11.5, margin: "0 0 8px" }}>
            {pickLocale(locale, "线头是纯布线过线折点（1 进 N 出），编译期透明直连，零运行开销。", "Pure wiring bend and fan-out dot (1-in N-out); transparently compiled with zero runtime cost.")}
          </p>
          <label className="field">
            <span>{pickLocale(locale, "圆点短备注（可选）", "Dot Note (optional)")}</span>
            <input
              key={`${selectedNode.uid}-note-${wiring.note ?? ""}`}
              className="input"
              placeholder={pickLocale(locale, "例如：主参考图 / 风格分支", "e.g. Base Ref / Style Branch")}
              defaultValue={wiring.note ?? ""}
              onBlur={(e) => {
                const v = e.target.value.trim();
                if (v !== (wiring.note ?? "")) commitWiring({ ...wiring, note: v }, pickLocale(locale, "更新线头备注", "Updated reroute note"));
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) (e.target as HTMLInputElement).blur();
              }}
            />
          </label>
          <div style={{ marginTop: 8 }}>
            <div style={{ fontSize: 11, color: "var(--muted)", marginBottom: 6 }}>{pickLocale(locale, "色标", "Color")}</div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {RELAY_GROUP_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  style={{
                    width: 22,
                    height: 22,
                    borderRadius: 999,
                    background: c,
                    border: wiring.color === c ? "2.5px solid var(--text-1)" : "1.5px solid var(--border-strong)",
                    cursor: "pointer",
                  }}
                  onClick={() => commitWiring({ ...wiring, color: c }, pickLocale(locale, "修改线头颜色", "Updated reroute color"))}
                />
              ))}
            </div>
          </div>
        </div>
      );
    }

    if (wiring.kind === "relay_out") {
      return (
        <div className="field schema-field" data-testid="inspector-wiring-relay-out">
          <p className="muted" style={{ fontSize: 11.5, margin: "0 0 8px" }}>
            {pickLocale(locale, "出线盒严格镜像所绑定收线盒的线头清单：收线盒每多接入一根线头，这里会自动多出一个同名线头点。", "Mirrors every channel wired into its bound Relay Receiver group automatically.")}
          </p>
          <div className="field">
            <span>{pickLocale(locale, "绑定收线盒组", "Bound Receiver Group")}</span>
            <CalciteSelect
              value={wiring.groupId ?? ""}
              placeholder={pickLocale(locale, "选择收线盒组", "Select receiver group")}
              options={relayGroups
                .filter((g) => g.relayInUids.length > 0)
                .map((g) => ({
                  value: g.groupId,
                  label: pickLocale(locale, `${g.groupName}（${g.channels.length} 个线头）`, `${g.groupName} (${g.channels.length} channels)`),
                }))}
              onValueChange={(val) => {
                if (!val) return;
                const ops = planBindRelayOutToGroup(topology, selectedNode.uid, val, prefabsMap);
                if (ops.length > 0) void apply(ops, pickLocale(locale, "切换出线盒绑定传线组", "Updated relay group binding"));
              }}
            />
          </div>
          <div style={{ marginTop: 10 }}>
            <div style={{ fontSize: 11, fontWeight: 700, marginBottom: 6 }}>
              {pickLocale(locale, `当前镜像线头（${channels.length}）`, `Mirrored Channels (${channels.length})`)}
            </div>
            {channels.length === 0 ? (
              <div className="muted" style={{ fontSize: 11.5 }}>
                {pickLocale(locale, "对应收线盒尚未接入线头；拖线进入收线盒后将立即同步显示。", "No channels wired into the receiver yet; drag edges into the receiver to sync.")}
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                {channels.map((ch) => (
                  <div
                    key={ch.id}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      padding: "5px 8px",
                      borderRadius: 7,
                      background: "var(--surface-2)",
                      border: "1px solid var(--border)",
                      fontSize: 12,
                    }}
                  >
                    <span
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: 999,
                        background: ch.color || wiring.color || "var(--blue)",
                      }}
                    />
                    <span style={{ flex: 1 }}>{ch.label}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      );
    }

    const isRelayIn = wiring.kind === "relay_in";
    return (
      <div className="field schema-field" data-testid={`inspector-wiring-${wiring.kind}`}>
        <p className="muted" style={{ fontSize: 11.5, margin: "0 0 8px" }}>
          {isRelayIn
            ? pickLocale(locale, "往画布收线盒底部的「拖线接入新线头」连线，同组所有出线盒会自动同步长出同名线头点。", 'Connect wires to "Drop wire for new channel" at the bottom; paired Relay Senders auto-sync.')
            : pickLocale(locale, "往集线器底部「拖线接入新线头」连线，右侧会自动对称长出同名输出线头点。", 'Connect wires to "Drop wire for new channel" at the bottom; matching outputs mirror on the right.')}
        </p>
        {isRelayIn && (
          <label className="field">
            <span>{pickLocale(locale, "传线盒组名称", "Relay Group Name")}</span>
            <input
              key={`${selectedNode.uid}-grp-${wiring.groupName ?? ""}`}
              className="input"
              defaultValue={wiring.groupName ?? ""}
              onBlur={(e) => {
                const v = e.target.value.trim();
                if (v && v !== (wiring.groupName ?? "")) {
                  commitWiring({ ...wiring, groupName: v }, pickLocale(locale, "修改传线盒组名", "Renamed relay group"), v);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) (e.target as HTMLInputElement).blur();
              }}
            />
          </label>
        )}
        <div style={{ marginTop: 8 }}>
          <div style={{ fontSize: 11, color: "var(--muted)", marginBottom: 6 }}>{pickLocale(locale, "组色标", "Group Color")}</div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {RELAY_GROUP_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                style={{
                  width: 22,
                  height: 22,
                  borderRadius: 999,
                  background: c,
                  border: wiring.color === c ? "2.5px solid var(--text-1)" : "1.5px solid var(--border-strong)",
                  cursor: "pointer",
                }}
                onClick={() => commitWiring({ ...wiring, color: c }, pickLocale(locale, "修改布线组色标", "Updated group color"))}
              />
            ))}
          </div>
        </div>

        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 11, fontWeight: 700, marginBottom: 6 }}>
            {pickLocale(locale, `线头通道清单（${channels.length}）`, `Channels (${channels.length})`)}
          </div>
          {channels.length === 0 ? (
            <div className="muted" style={{ fontSize: 11.5 }}>
              {pickLocale(locale, "暂无线头。直接从任意节点拖线接入底部「拖线接入新线头」即可自动创建。", 'No channels yet. Drag an edge into "Drop wire for new channel" to add one.')}
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {channels.map((ch, idx) => (
                <div
                  key={ch.id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 4,
                  }}
                >
                  <span
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: 999,
                      background: ch.color || wiring.color || "var(--blue)",
                      flexShrink: 0,
                    }}
                  />
                  <input
                    key={`${selectedNode.uid}-${ch.id}-${ch.label}`}
                    className="input"
                    style={{ flex: 1, padding: "4px 6px", fontSize: 12 }}
                    defaultValue={ch.label}
                    onBlur={(e) => {
                      const v = e.target.value.trim();
                      if (!v || v === ch.label) return;
                      const next = channels.map((item) =>
                        item.id === ch.id ? { ...item, label: v } : item,
                      );
                      commitWiring({ ...wiring, channels: next }, pickLocale(locale, "重命名线头", "Renamed channel"));
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) (e.target as HTMLInputElement).blur();
                    }}
                  />
                  <button
                    type="button"
                    className="btn tiny"
                    disabled={idx === 0}
                    title={pickLocale(locale, "上移", "Move up")}
                    onClick={() => moveChannel(idx, -1)}
                  >
                    <UiIcon name="chevron-up" size={12} />
                  </button>
                  <button
                    type="button"
                    className="btn tiny"
                    disabled={idx === channels.length - 1}
                    title={pickLocale(locale, "下移", "Move down")}
                    onClick={() => moveChannel(idx, 1)}
                  >
                    <UiIcon name="chevron-down" size={12} />
                  </button>
                  <button
                    type="button"
                    className="btn tiny"
                    title={pickLocale(locale, "移除该线头", "Remove channel")}
                    onClick={() => removeChannel(ch.id)}
                  >
                    <UiIcon name="trash" size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  };

  return { renderBundleOpsEditor, renderWiringEditor };
}
