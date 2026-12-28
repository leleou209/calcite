/**
 * U03 Specialist & control card bodies: bundle_ops, knowledge, verifier, gate,
 * model/tools metrics row, browser/desktop guardrails, trigger, and app specialist.
 */
import type { NodeClassId } from "../../../types.ts";
import type { FlowHandleSpec } from "../../../lib/flow-graph.ts";
import { UiIcon } from "../../../components/icons.tsx";
import { MarkdownView } from "../../../components/MarkdownField.tsx";
import { SINGLE_TEXT_MAX_H_COMPARE_COL } from "../../../lib/canvas-constants.ts";
import { formatTriggerRuleShort } from "../../../lib/triggers-tree.ts";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import type { CalciteFlowNodeData } from "../node-card-types.ts";
import { localizeGateOptionText, localizePortNameText } from "../node-card-i18n.tsx";
import { extractUrlHost } from "./web-source-card.tsx";
import {
  CHIP_BG,
  INK,
  LINE,
  MUTED,
  NODE_BG,
  PAPER,
  WEB_ACCENT,
  WEB_INK,
  WEB_LINE,
  WEB_MUTED,
  WEB_SURFACE_2,
  tintBg,
  tintBorder,
  tintFg,
} from "../node-card-tokens.ts";

export interface SpecialistControlSectionsProps {
  readonly data: CalciteFlowNodeData;
  readonly nodeClass: NodeClassId;
  readonly locale: LocaleId;
  readonly handles: { targets: FlowHandleSpec[]; sources: FlowHandleSpec[] };
  readonly fullText: string;
  readonly showSection: (sectionId: string) => boolean;
  readonly badgeSurface: string;
  readonly badgeInk: string;
  readonly badgeBorderBase: string;
  readonly isBrowserOperator: boolean;
  readonly isDesktopOperator: boolean;
  readonly resolveMarkdownImageSrc: (rawSrc: string) => string | null;
  readonly openMarkdownImage: (rawSrc: string, alt: string) => void;
}

export function SpecialistControlSections({
  data,
  nodeClass,
  locale,
  handles,
  fullText,
  showSection,
  badgeSurface,
  badgeInk,
  badgeBorderBase,
  isBrowserOperator,
  isDesktopOperator,
  resolveMarkdownImageSrc,
  openMarkdownImage,
}: SpecialistControlSectionsProps) {
  return (
    <>
        {/* ── 7. 封包 / 拆包 / 分流器 (bundle_ops)：紧凑青色电路路由块 / 胶囊 ── */}
        {nodeClass === "bundle_ops" && (showSection("mode") || showSection("rules")) && (() => {
          const modeLabelZh =
            data.classCard?.bundleMode === "unpack"
              ? "拆分展开"
              : data.classCard?.bundleMode === "switch"
                ? "按条件分流"
                : "合并打包";
          const modeLabel =
            data.classCard?.bundleMode === "unpack"
              ? pickLocale(locale, "拆分展开", "Unpack")
              : data.classCard?.bundleMode === "switch"
                ? pickLocale(locale, "按条件分流", "Switch")
                : pickLocale(locale, "合并打包", "Pack");
          const dedupedChips = (data.classCard?.bundleChips ?? []).filter(
            (chip) => chip !== modeLabel && chip !== modeLabelZh,
          );
          return (
            <div data-testid="bundle-ops-circuit" style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", justifyContent: "center", gap: 5 }}>
              {showSection("mode") && (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 6,
                  padding: "4px 9px",
                  borderRadius: 999,
                  background: tintBg("#0891B2", 14),
                  border: `1px solid ${tintBorder("#0891B2", 38)}`,
                  color: tintFg("#0891B2", 38),
                  fontSize: 10,
                  fontWeight: 700,
                }}
              >
                <span>{modeLabel}</span>
                {showSection("ports") && (
                <span style={{ fontSize: 8.5, opacity: 0.85 }}>
                  {pickLocale(
                    locale,
                    `${handles.targets.length}入 → ${handles.sources.length}出`,
                    `${handles.targets.length} in → ${handles.sources.length} out`,
                  )}
                </span>
                )}
              </div>
              )}
              {showSection("rules") && dedupedChips.length > 0 && (
                <div className="nodrag nowheel" style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                  {dedupedChips.map((chip, i) => (
                    <span
                      key={`${chip}-${i}`}
                      style={{
                        fontSize: 8.5,
                        fontWeight: 600,
                        padding: "1.5px 7px",
                        borderRadius: 999,
                        background: tintBg("#0891B2", 12),
                        border: `1px solid ${tintBorder("#0891B2", 34)}`,
                        color: tintFg("#0891B2", 36),
                        maxWidth: 112,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {chip}
                    </span>
                  ))}
                </div>
              )}
            </div>
          );
        })()}

        {/* ── 8. 知识 / 记忆 / 目录 / 错题本 (knowledge)：物理活页笔记本（完整可滚条目清单） ── */}
        {nodeClass === "knowledge" && showSection("sources") && (() => {
          const richEntries: Array<{ title: string; detail?: string; avoidRule?: string }> =
            data.classCard?.knowledgeEntries && data.classCard.knowledgeEntries.length > 0
              ? data.classCard.knowledgeEntries
              : (data.classCard?.knowledgeItems ?? []).map((t) => ({ title: t }));
          return (
            <div data-testid="knowledge-binder" style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", gap: 5 }}>
              {richEntries.length > 0 ? (
                <ul
                  className="nodrag nowheel calcite-notebook-list"
                  style={{
                    margin: 0,
                    padding: "6px 8px",
                    listStyle: "none",
                    borderRadius: 8,
                    border: `1px solid ${tintBorder("#D97706", 34)}`,
                    display: "flex",
                    flexDirection: "column",
                    gap: 5,
                    flex: "0 0 auto",
                  }}
                >
                  {richEntries.map((entry, idx) => (
                    <li
                      key={`${entry.title}-${idx}`}
                      style={{
                        fontSize: 9.5,
                        color: INK,
                        paddingBottom: 4,
                        borderBottom: idx < richEntries.length - 1 ? `1px dashed ${tintBorder("#D97706", 32)}` : undefined,
                        display: "grid",
                        gap: 2,
                      }}
                    >
                      <strong style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 10, color: tintFg("#B45309", 36) }}>
                        <span style={{ color: tintFg("#D97706", 46), display: "inline-flex" }}><UiIcon name="chevron-right" size={10} /></span>
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{entry.title}</span>
                      </strong>
                      {entry.avoidRule && (
                        <span style={{ fontSize: 8.5, color: tintFg("var(--red)", 40), paddingLeft: 11, whiteSpace: "pre-wrap" }}>
                          <UiIcon name="alert" size={9} /> {pickLocale(locale, "避坑：", "Avoid: ")}
                          {entry.avoidRule}
                        </span>
                      )}
                      {entry.detail && (
                        <span style={{ fontSize: 9, color: MUTED, paddingLeft: 11, whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 68, overflow: "auto" }}>
                          {entry.detail}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <div style={{ flex: 1, borderRadius: 8, background: tintBg("#F59E0B", 10), border: `1px dashed ${tintBorder("#D97706", 42)}`, padding: "10px 10px", fontSize: 10, lineHeight: 1.5, color: MUTED }}>
                  {pickLocale(
                    locale,
                    "尚未添加知识条目、错题记录或绑定目录。双击在右侧「知识 / 记忆库」面板添加。",
                    "No knowledge entries, lessons, or directories bound yet. Double-click to add in the Knowledge panel.",
                  )}
                </div>
              )}
              {data.hasOutput && fullText && (
                <div
                  className="nodrag nowheel"
                  style={{
                    maxHeight: 136,
                    overflow: "auto",
                    fontSize: 9,
                    lineHeight: 1.4,
                    color: INK,
                    background: PAPER,
                    border: `1px solid ${tintBorder("#D97706", 34)}`,
                    borderRadius: 6,
                    padding: "4px 7px",
                    flex: "none",
                  }}
                >
                  <MarkdownView
                    compact
                    content={fullText}
                    resolveImageSrc={resolveMarkdownImageSrc}
                    onImageClick={openMarkdownImage}
                  />
                </div>
              )}
            </div>
          );
        })()}

        {/* ── 4. 验收 / 对比台 / 配额循环 (verifier) 专属视觉组件 ── */}
        {nodeClass === "verifier" && showSection("verdict") && data.classCard?.verifierMode === "compare_picker" && (() => {
          const compareCols = data.classCard.comparePorts ?? [
            { id: "cand_a", label: pickLocale(locale, "方案 A", "Option A") },
            { id: "cand_b", label: pickLocale(locale, "方案 B", "Option B") },
          ];
          return (
            <div
              data-testid="verifier-compare-split"
              style={{
                flex: 1,
                minHeight: 112,
                display: "grid",
                gridTemplateColumns: compareCols.length <= 2 ? "1fr auto 1fr" : "repeat(2, 1fr)",
                alignItems: "stretch",
                gap: 6,
                padding: "7px 8px",
                borderRadius: 9,
                background: tintBg("#E11D48", 10),
                border: `1px solid ${tintBorder("#E11D48", 34)}`,
              }}
            >
              {compareCols.length <= 2 ? (
                <>
                  <div className="nodrag nowheel" style={{ display: "flex", flexDirection: "column", gap: 4, padding: "6px 7px", borderRadius: 7, background: NODE_BG, border: `1px solid ${tintBorder("#E11D48", 38)}`, minHeight: 88, maxHeight: SINGLE_TEXT_MAX_H_COMPARE_COL, overflow: "auto" }}>
                    <span style={{ fontSize: 9.5, fontWeight: 700, color: tintFg("#E11D48", 40), flex: "none" }}>
                      {localizePortNameText(compareCols[0]?.label ?? pickLocale(locale, "方案 A", "Option A"), locale)}
                    </span>
                    <MarkdownView compact content={compareCols[0]?.preview ?? ""} emptyText={pickLocale(locale, "等待候选 A 输入…", "Waiting for Option A…")} style={{ fontSize: 9, color: INK, lineHeight: 1.45 }} />
                  </div>
                  <span style={{ alignSelf: "center", color: tintFg("#E11D48", 48), display: "inline-flex" }}><UiIcon name="split" size={12} /></span>
                  <div className="nodrag nowheel" style={{ display: "flex", flexDirection: "column", gap: 4, padding: "6px 7px", borderRadius: 7, background: NODE_BG, border: `1px solid ${tintBorder("#E11D48", 38)}`, minHeight: 88, maxHeight: SINGLE_TEXT_MAX_H_COMPARE_COL, overflow: "auto" }}>
                    <span style={{ fontSize: 9.5, fontWeight: 700, color: tintFg("#E11D48", 40), flex: "none" }}>
                      {localizePortNameText(compareCols[1]?.label ?? pickLocale(locale, "方案 B", "Option B"), locale)}
                    </span>
                    <MarkdownView compact content={compareCols[1]?.preview ?? ""} emptyText={pickLocale(locale, "等待候选 B 输入…", "Waiting for Option B…")} style={{ fontSize: 9, color: INK, lineHeight: 1.45 }} />
                  </div>
                </>
              ) : (
                compareCols.map((col) => (
                  <div key={col.id} className="nodrag nowheel" style={{ display: "flex", flexDirection: "column", gap: 3, padding: "5px 6px", borderRadius: 6, background: NODE_BG, border: `1px solid ${tintBorder("#E11D48", 38)}`, maxHeight: SINGLE_TEXT_MAX_H_COMPARE_COL, overflow: "auto" }}>
                    <span style={{ fontSize: 9, fontWeight: 700, color: tintFg("#E11D48", 40) }}>{localizePortNameText(col.label, locale)}</span>
                    <MarkdownView compact content={col.preview ?? ""} emptyText={pickLocale(locale, "等待候选…", "Waiting for input…")} style={{ fontSize: 8.5, color: INK }} />
                  </div>
                ))
              )}
            </div>
          );
        })()}
        {nodeClass === "verifier" && showSection("criteria") && data.classCard?.verifierMode !== "compare_picker" && (data.classCard?.acceptanceItems ?? []).length > 0 && (
          <ul
            className="nodrag nowheel"
            style={{
              margin: 0,
              padding: "5px 8px",
              listStyle: "none",
              borderRadius: 7,
              background: tintBg("#E11D48", 9),
              border: `1px solid ${tintBorder("#E11D48", 32)}`,
              display: "grid",
              gap: 3,
              flex: "none",
            }}
          >
            {(data.classCard?.acceptanceItems ?? []).map((item, idx) => (
              <li key={`${item}-${idx}`} style={{ fontSize: 9, color: INK, display: "flex", gap: 5, alignItems: "flex-start" }}>
                <span style={{ color: tintFg("#E11D48", 48), display: "inline-flex", marginTop: 1 }}><UiIcon name="square" size={9} /></span>
                <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{item}</span>
              </li>
            ))}
          </ul>
        )}
        {nodeClass === "verifier" && showSection("quota") && data.classCard?.quotaEnabled && (
          <div
            data-testid="verifier-quota-pill"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 6,
              padding: "3.5px 9px",
              borderRadius: 999,
              background: `linear-gradient(90deg, ${tintBg("#E11D48", 14)} 0%, ${tintBg("#F59E0B", 14)} 100%)`,
              border: `1px solid ${tintBorder("#E11D48", 42)}`,
              color: tintFg("#E11D48", 36),
              fontSize: 9,
              fontWeight: 700,
              flex: "none",
            }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <UiIcon name="repeat" size={10} />
              {pickLocale(
                locale,
                `达标配额 ${Math.min(data.rounds, data.classCard.quotaTarget ?? 3)}/${data.classCard.quotaTarget ?? 3}`,
                `Quota ${Math.min(data.rounds, data.classCard.quotaTarget ?? 3)}/${data.classCard.quotaTarget ?? 3}`,
              )}
            </span>
            <span>
              {pickLocale(
                locale,
                `≤${data.classCard.quotaMaxRounds ?? 5}轮`,
                `≤${data.classCard.quotaMaxRounds ?? 5} rounds`,
              )}
            </span>
          </div>
        )}

        {/* ── 10. 人工闸门 (gate) 审批选项条 ── */}
        {nodeClass === "gate" && showSection("approval") && (data.classCard?.gateOptions ?? []).length > 0 && (
          <div style={{ display: "flex", gap: 4, flexWrap: "wrap", flex: "none" }}>
            {(data.classCard?.gateOptions ?? []).map((opt) => (
              <span
                key={opt}
                style={{
                  fontSize: 8.5,
                  fontWeight: 700,
                  padding: "1px 6px",
                  borderRadius: 999,
                  background: tintBg("#F97316", 14),
                  border: `1px solid ${tintBorder("#F97316", 42)}`,
                  color: tintFg("#EA580C", 36),
                }}
              >
                {localizeGateOptionText(opt, locale)}
              </span>
            ))}
          </div>
        )}

        {data.showModel && (() => {
          const showModelPill = showSection("tools") && Boolean(data.model && data.model !== "跟随默认");
          const showRounds = showSection("metrics") && data.rounds > 0;
          const showOutputBtn = showSection("output") && Boolean(data.hasOutput && data.onOpenOutput);
          const showTools = showSection("tools") && data.tools > 0;
          if (!showModelPill && !showRounds && !showOutputBtn && !showTools) return null;
          return (
            <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap", flex: "none" }}>
              {showModelPill && (
                <span
                  title={pickLocale(locale, `模型：${data.model}`, `Model: ${data.model}`)}
                  style={{
                    maxWidth: 132,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    padding: "1.5px 7px",
                    borderRadius: 999,
                    background: CHIP_BG,
                    border: `1px solid ${LINE}`,
                    color: MUTED,
                    fontFamily: "var(--mono, monospace)",
                    fontSize: 8.5,
                  }}
                >
                  {data.model}
                </span>
              )}
              {showRounds && (
                <span
                  style={{
                    padding: "1.5px 7px",
                    borderRadius: 999,
                    background: tintBg("var(--yellow)", 16, badgeSurface),
                    border: `1px solid ${tintBorder("var(--yellow)", 46, badgeBorderBase)}`,
                    color: tintFg("var(--warn-ink)", 36, badgeInk),
                    fontSize: 8.5,
                    fontWeight: 700,
                  }}
                >
                  {pickLocale(locale, `第 ${data.rounds} 轮`, `Round ${data.rounds}`)}
                </span>
              )}
              {showOutputBtn && (
                <button
                  type="button"
                  className="nodrag nopan"
                  data-testid={`flow-node-view-output-${data.uid}`}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    data.onOpenOutput?.();
                  }}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    minHeight: 22,
                    padding: "4px 9px",
                    borderRadius: 999,
                    background: tintBg("var(--green)", 16, badgeSurface),
                    border: `1px solid ${tintBorder("var(--green)", 44, badgeBorderBase)}`,
                    color: tintFg("var(--green)", 36, badgeInk),
                    fontSize: 10.5,
                    lineHeight: 1.25,
                    fontWeight: 700,
                    boxSizing: "border-box",
                    cursor: "pointer",
                  }}
                  title={pickLocale(locale, "在右侧「运行」页签查看完整产出内容", "View full output in the Run tab")}
                >
                  <UiIcon name="file-text" size={10} /> {pickLocale(locale, "查看产物", "View Output")}
                </button>
              )}
              {showTools && (
                <span style={{ color: MUTED, fontSize: 8.5 }}>
                  {pickLocale(locale, `${data.tools} 个工具`, data.tools === 1 ? "1 tool" : `${data.tools} tools`)}
                </span>
              )}
            </div>
          );
        })()}

        {/* 浏览器操作员紧凑目标/白名单徽章 */}
        {isBrowserOperator && showSection("tools") && (() => {
          const startHost = extractUrlHost(data.browserConfig?.startUrl);
          const whitelistCount = Array.isArray(data.browserConfig?.allowedDomains)
            ? data.browserConfig!.allowedDomains!.filter((d) => String(d).trim().length > 0).length
            : 0;
          if (!startHost && whitelistCount === 0) return null;
          return (
            <div
              data-testid={`browser-operator-badge-${data.uid}`}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 5,
                flexWrap: "wrap",
                padding: "3px 7px",
                borderRadius: 7,
                background: `color-mix(in srgb, ${WEB_ACCENT} 12%, ${WEB_SURFACE_2})`,
                border: `1px solid color-mix(in srgb, ${WEB_ACCENT} 34%, ${WEB_LINE})`,
                color: `color-mix(in srgb, ${WEB_ACCENT} 42%, ${WEB_INK})`,
                fontSize: 8.5,
                fontWeight: 700,
                flex: "none",
                minWidth: 0,
              }}
            >
              <UiIcon name="globe" size={11} style={{ flex: "none" }} />
              {startHost ? (
                <span
                  title={data.browserConfig?.startUrl}
                  style={{
                    fontFamily: "var(--mono, monospace)",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    maxWidth: 160,
                  }}
                >
                  {startHost}
                </span>
              ) : null}
              {whitelistCount > 0 ? (
                <span style={{ opacity: 0.9, whiteSpace: "nowrap" }}>
                  {startHost ? "· " : ""}
                  {pickLocale(
                    locale,
                    `白名单 ${whitelistCount} 域`,
                    whitelistCount === 1 ? "1 allowed domain" : `${whitelistCount} allowed domains`,
                  )}
                </span>
              ) : null}
            </div>
          );
        })()}

        {/* 电脑操控员紧凑安全护栏徽章（窗口锁 + 步数上限） */}
        {isDesktopOperator && showSection("tools") && (() => {
          const scope = String(data.desktopConfig?.windowScope ?? "").trim();
          const maxSteps =
            typeof data.desktopConfig?.maxSteps === "number" && Number.isFinite(data.desktopConfig.maxSteps) && data.desktopConfig.maxSteps > 0
              ? Math.round(data.desktopConfig.maxSteps)
              : 25;
          const toneAccent = scope ? "var(--green)" : "var(--yellow)";
          return (
            <div
              data-testid={`desktop-operator-badge-${data.uid}`}
              title={
                scope
                  ? pickLocale(
                      locale,
                      `仅允许操作标题匹配「${scope}」的窗口，单轮最多 ${maxSteps} 步`,
                      `Restricted to windows matching "${scope}", max ${maxSteps} steps per turn`,
                    )
                  : pickLocale(
                      locale,
                      `尚未设置窗口锁，单轮最多 ${maxSteps} 步`,
                      `No window scope lock set, max ${maxSteps} steps per turn`,
                    )
              }
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
                padding: "3px 7px",
                borderRadius: 7,
                background: `color-mix(in srgb, ${toneAccent} 14%, ${WEB_SURFACE_2})`,
                border: `1px solid color-mix(in srgb, ${toneAccent} 40%, ${WEB_LINE})`,
                color: `color-mix(in srgb, ${toneAccent} 42%, ${WEB_INK})`,
                fontSize: 8.5,
                fontWeight: 700,
                flex: "none",
                minWidth: 0,
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4, minWidth: 0, flex: 1 }}>
                <UiIcon name="monitor" size={11} style={{ flex: "none" }} />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {scope
                    ? pickLocale(locale, `窗口锁: ${scope}`, `Window lock: ${scope}`)
                    : pickLocale(locale, "未设窗口锁", "No window lock")}
                </span>
              </span>
              <span style={{ fontFamily: "var(--mono, monospace)", whiteSpace: "nowrap", flex: "none" }}>
                {locale === "en-US" ? `≤ ${maxSteps} steps` : <>≤ {maxSteps} 步</>}
              </span>
            </div>
          );
        })()}

        {data.triggerConfig && (() => {
          const trig = data.triggerConfig!;
          const isZhLoc = locale === "zh-CN";
          const ruleText = formatTriggerRuleShort(
            {
              kind: trig.kind,
              ...(trig.schedule ? { schedule: trig.schedule } : {}),
              ...(trig.fileWatch ? { fileWatch: trig.fileWatch } : {}),
              ...(trig.webhook ? { webhook: trig.webhook } : {}),
            },
            isZhLoc,
          );
          const kindName =
            trig.kind === "file_watch"
              ? pickLocale(locale, "文件监听", "File Watch")
              : trig.kind === "webhook"
                ? "Webhook"
                : pickLocale(locale, "定时调度", "Schedule");
          return (
            <div className="calcite-trigger-card-meta" data-testid={`trigger-card-badge-${data.uid}`}>
              <div className="calcite-trigger-card-row">
                <span style={{ fontWeight: 600, color: "#DB2777" }}>{kindName}</span>
                <span className={`calcite-trigger-pill ${trig.enabled ? "is-armed" : "is-paused"}`}>
                  {trig.enabled ? pickLocale(locale, "已启用", "Armed") : pickLocale(locale, "已暂停", "Paused")}
                </span>
              </div>
              <div className="calcite-trigger-rule" title={ruleText}>
                {ruleText}
              </div>
            </div>
          );
        })()}

        {data.appSpecialistConfig?.appId && (() => {
          const sp = data.appSpecialistConfig!;
          const isWrite = sp.defaultMode === "write";
          const toneAccent = isWrite ? "var(--violet)" : "var(--blue)";
          return (
            <div
              data-testid={`app-specialist-badge-${data.uid}`}
              title={pickLocale(
                locale,
                `独一应用专员服务卡（appId=${sp.appId}），整条产线独一，与中控台共用优先级队列与自主守门`,
                `Unique App Specialist service card (appId=${sp.appId}), pipeline singleton sharing queue & autonomous safety guard`,
              )}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
                padding: "4px 7px",
                borderRadius: 7,
                background: `color-mix(in srgb, ${toneAccent} 13%, ${WEB_SURFACE_2})`,
                border: `1px solid color-mix(in srgb, ${toneAccent} 40%, ${WEB_LINE})`,
                color: `color-mix(in srgb, ${toneAccent} 44%, ${WEB_INK})`,
                fontSize: 8.5,
                fontWeight: 700,
                flex: "none",
                minWidth: 0,
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4, minWidth: 0, flex: 1 }}>
                <UiIcon name="robot" size={11} style={{ flex: "none" }} />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {pickLocale(locale, `独一专员 · ${sp.appId}`, `Specialist · ${sp.appId}`)}
                  {sp.targetHint ? ` (${sp.targetHint})` : ""}
                </span>
              </span>
              <button
                type="button"
                className="nodrag nopan"
                data-testid={`app-specialist-open-hub-${data.uid}`}
                onClick={(ev) => {
                  ev.stopPropagation();
                  window.dispatchEvent(
                    new CustomEvent("calcite:open-app-specialists", {
                      detail: { appId: sp.appId },
                    }),
                  );
                }}
                style={{
                  border: `1px solid color-mix(in srgb, ${toneAccent} 36%, ${WEB_LINE})`,
                  borderRadius: 5,
                  padding: "1px 5px",
                  fontSize: 8,
                  fontWeight: 700,
                  background: WEB_SURFACE_2,
                  color: "inherit",
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                  flex: "none",
                }}
              >
                {pickLocale(locale, isWrite ? "守门·中控台" : "只读·中控台", isWrite ? "Guarded · Hub" : "Read · Hub")}
              </button>
            </div>
          );
        })()}
    </>
  );
}
