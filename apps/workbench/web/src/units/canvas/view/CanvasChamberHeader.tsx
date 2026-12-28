/**
 * U04 Layer 6 · Chamber breadcrumb bar, bus pin actions & sandbox test-run popover.
 */
import type { FlowCanvasCtx } from "./canvas-ctx-type.ts";
import { SURFACE, INK, MUTED, PAPER, LINE } from "./canvas-types.ts";
import { IconClose } from "../../../components/icons.tsx";
import { localizePortDataTypeLabel } from "../interaction/canvas-selection.ts";
import { MarkdownView } from "../../../components/MarkdownField.tsx";
import { Panel } from "@xyflow/react";
import { pickLocale } from "../../../lib/i18n.ts";
import { formatPortDataType } from "../../../lib/ui-labels.ts";
import { IconPlay, IconStop, UiIcon } from "../../../components/icons.tsx";
import type { PortDef } from "../../../types.ts";
import type { FlowCanvasProps } from "./canvas-types.ts";
import { writeSavedChamberInputs } from "../interaction/canvas-selection.ts";

export interface CanvasChamberHeaderProps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ctx: FlowCanvasCtx;
}

export function CanvasChamberHeader({ ctx }: CanvasChamberHeaderProps) {
  const {
    inChamber,
    chamberBreadcrumbs,
    setChamberPath,
    interactionStore,
    locale,
    addChamberBusPin,
    chamberRunning,
    chamberTestBusy,
    props,
    startChamberTestRun,
    chamberTestPopoverOpen,
    setChamberTestPopoverOpen,
    chamberHasSlots,
    chamberWiredInputPins,
    chamberOutputEntries,
    chamberTestInputs,
    setChamberTestInputs,
    chamberTestAutoFilledPins,
    setChamberTestAutoFilledPins,
    topology,
    chamberPath,
    getOuterUpstreamHintForPin,
    setEditingDesignNodeUid,
    fitCanvasViewRef,
    mode,
    confirmDialog,
    localeRef,
    propsRef,
  } = ctx;
  const trimmedProjectName = props.projectName?.trim() || "";
  return (
    <>
        {/* 阶段 3：子流程任意层下钻面包屑 + 总排接口快捷添加 + 沙箱试运行 */}
        {inChamber && (
          <Panel position="top-left" style={{ margin: "10px 0 0 12px", maxWidth: "calc(100% - 24px)" }}>
            <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 8, maxWidth: "100%" }}>
              <div
                data-testid="chamber-breadcrumb"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: 6,
                  maxWidth: "100%",
                  padding: "6px 10px",
                  background: SURFACE,
                  border: "1px solid var(--border-strong, #DFD4B8)",
                  borderRadius: 11,
                  boxShadow: "var(--node-shadow-hover, 0 10px 24px rgba(58,48,24,.12))",
                  fontSize: 11.5,
                  color: INK,
                }}
              >
                <button
                  type="button"
                  className="btn tiny"
                  data-testid="chamber-back-btn"
                  onClick={() => {
                    setEditingDesignNodeUid(null);
                    setChamberTestPopoverOpen(false);
                    interactionStore.selectNode(null);
                    setChamberPath((prev) => prev.slice(0, -1));
                    setTimeout(() => fitCanvasViewRef.current({ duration: 180 }), 60);
                  }}
                  style={{
                    background: "var(--primary-bg, #17171A)",
                    color: "var(--primary-fg, #FBFAF5)",
                    border: "1px solid var(--primary-bg, #17171A)",
                    borderRadius: 999,
                    padding: "3px 10px",
                    fontWeight: 700,
                    boxShadow: "0 2px 6px rgba(23,23,26,0.16)",
                    flex: "none",
                  }}
                  title={
                    chamberPath.length > 1
                      ? pickLocale(locale, "返回上一层子流程", "Back to parent subflow")
                      : pickLocale(locale, "退出子流程并返回产线", "Exit subflow and return to pipeline")
                  }
                >
                  <UiIcon name="chevron-left" size={11} />{" "}
                  {chamberPath.length > 1
                    ? pickLocale(locale, "返回上一层", "Back")
                    : pickLocale(locale, "返回产线", "Back to Pipeline")}
                </button>
                {trimmedProjectName && (
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                      minWidth: 0,
                    }}
                  >
                    <span
                      data-testid="chamber-breadcrumb-project"
                      title={trimmedProjectName}
                      style={{
                        color: MUTED,
                        maxWidth: 96,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {trimmedProjectName}
                    </span>
                    <span aria-hidden="true" style={{ color: MUTED }}>/</span>
                  </span>
                )}
                {chamberBreadcrumbs.map((crumb: { label: string; depth: number }, idx: number) => (
                  <span
                    key={`${crumb.depth}-${crumb.label}`}
                    style={{ display: "inline-flex", alignItems: "center", gap: 4, minWidth: 0 }}
                  >
                    {idx > 0 && <span aria-hidden="true" style={{ color: MUTED }}>/</span>}
                    {idx < chamberBreadcrumbs.length - 1 ? (
                      <button
                        type="button"
                        className="btn tiny ghost"
                        title={crumb.label}
                        style={{
                          padding: "1px 7px",
                          fontWeight: 600,
                          background: PAPER,
                          color: INK,
                          border: `1px solid ${LINE}`,
                          borderRadius: 6,
                          maxWidth: 128,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                        onClick={() => {
                          setEditingDesignNodeUid(null);
                          setChamberTestPopoverOpen(false);
                          interactionStore.selectNode(null);
                          setChamberPath((prev) => prev.slice(0, crumb.depth));
                          setTimeout(() => fitCanvasViewRef.current({ duration: 180 }), 60);
                        }}
                      >
                        {crumb.label}
                      </button>
                    ) : (
                      <strong
                        title={crumb.label}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 4,
                          padding: "1px 4px",
                          color: INK,
                          minWidth: 0,
                        }}
                      >
                        <UiIcon name="cpu" size={11} style={{ flex: "none", color: "var(--accent, var(--primary-bg))" }} />
                        <span
                          style={{
                            maxWidth: 128,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {crumb.label}
                        </span>
                      </strong>
                    )}
                  </span>
                ))}
                {mode === "studio" && (
                  <span style={{ display: "inline-flex", gap: 4, marginLeft: 4, borderLeft: `1px solid ${LINE}`, paddingLeft: 8 }}>
                    <button
                      type="button"
                      className="btn tiny"
                      data-testid="chamber-add-in-pin"
                      onClick={() => void addChamberBusPin("in")}
                      style={{ background: PAPER, color: INK, borderColor: LINE }}
                      title={pickLocale(locale, "新增子流程输入接口", "Add subflow input pin")}
                    >
                      {pickLocale(locale, "+ 输入接口", "+ Input Pin")}
                    </button>
                    <button
                      type="button"
                      className="btn tiny"
                      data-testid="chamber-add-out-pin"
                      onClick={() => void addChamberBusPin("out")}
                      style={{ background: PAPER, color: INK, borderColor: LINE }}
                      title={pickLocale(locale, "新增子流程输出接口", "Add subflow output pin")}
                    >
                      {pickLocale(locale, "+ 输出接口", "+ Output Pin")}
                    </button>
                  </span>
                )}
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4, marginLeft: 4, borderLeft: `1px solid ${LINE}`, paddingLeft: 8 }}>
                  {chamberRunning ? (
                    <button
                      type="button"
                      className="btn tiny"
                      data-testid="chamber-test-run-btn"
                      onClick={() => void props.onStopChamberTestRun?.()}
                      style={{
                        background: "color-mix(in srgb, var(--coral) 16%, var(--surface-1))",
                        borderColor: "color-mix(in srgb, var(--coral) 46%, var(--border))",
                        color: "color-mix(in srgb, var(--red) 36%, var(--text-1))",
                        fontWeight: 700,
                      }}
                      title={pickLocale(locale, "停止当前试运行", "Stop current test run")}
                    >
                      <UiIcon name="stop" size={10} /> {pickLocale(locale, "停止试运行", "Stop Test")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn tiny primary"
                      data-testid="chamber-test-run-btn"
                      disabled={chamberTestBusy || !props.onStartChamberTestRun}
                      onClick={() => {
                        if (chamberWiredInputPins.length === 0) {
                          void startChamberTestRun();
                        } else {
                          setChamberTestPopoverOpen((v) => !v);
                        }
                      }}
                      style={{
                        background: "var(--primary-bg, #17171A)",
                        borderColor: "var(--primary-bg, #17171A)",
                        color: "var(--primary-fg, #FBFAF5)",
                        fontWeight: 700,
                      }}
                      title={
                        chamberWiredInputPins.length === 0
                          ? pickLocale(locale, "一键试运行当前子流程", "Run test of current subflow")
                          : pickLocale(locale, "填写测试输入并试运行当前子流程", "Configure test inputs and run subflow")
                      }
                    >
                      {chamberTestBusy
                        ? pickLocale(locale, "启动中…", "Starting…")
                        : <><UiIcon name="play" size={10} /> {pickLocale(locale, "试运行", "Test Run")}</>}
                    </button>
                  )}
                  {!chamberRunning && chamberOutputEntries.length > 0 && (
                    <button
                      type="button"
                      className="btn tiny"
                      data-testid="chamber-test-results-btn"
                      onClick={() => setChamberTestPopoverOpen((v) => !v)}
                      style={{
                        background: "color-mix(in srgb, var(--green) 16%, var(--surface-1))",
                        borderColor: "color-mix(in srgb, var(--green) 44%, var(--border))",
                        color: "color-mix(in srgb, var(--green) 36%, var(--text-1))",
                        fontWeight: 600,
                      }}
                      title={pickLocale(locale, "展开查看输出结果", "Inspect test outputs")}
                    >
                      <UiIcon name="check" size={11} /> {pickLocale(locale, "测试结果", "Results")} ({chamberOutputEntries.length})
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn tiny ghost"
                    data-testid="chamber-test-clear-btn"
                    disabled={chamberRunning || !chamberHasSlots || !props.onClearChamberTestArchive}
                    style={{
                      background: PAPER,
                      color: INK,
                      border: `1px solid ${LINE}`,
                      fontWeight: 600,
                    }}
                    onClick={() => {
                      confirmDialog.ask({
                        title: pickLocale(localeRef.current, "清空测试记录？", "Clear test history?"),
                        message: pickLocale(
                          localeRef.current,
                          "将清除此子流程的历史测试输出，不影响主产线结果。",
                          "Clears saved test outputs for this subflow without affecting main pipeline runs.",
                        ),
                        confirmLabel: pickLocale(localeRef.current, "清空测试记录", "Clear History"),
                        tone: "warn",
                        onConfirm: async () => {
                          await propsRef.current.onClearChamberTestArchive?.();
                          interactionStore.notify(
                            pickLocale(localeRef.current, "已清空测试记录", "Cleared test history"),
                            "info",
                          );
                        },
                      });
                    }}
                    title={pickLocale(locale, "清空子流程测试记录", "Clear subflow test history")}
                  >
                    {pickLocale(locale, "清空测试记录", "Clear Tests")}
                  </button>
                </span>
              </div>

              {chamberTestPopoverOpen && (
                <div
                  className="chamber-test-popover nodrag nopan nowheel"
                  data-testid="chamber-test-popover"
                  onMouseDown={(event) => event.stopPropagation()}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.stopPropagation();
                      setChamberTestPopoverOpen(false);
                    }
                  }}
                >
                  <header>
                    <h4>{pickLocale(locale, "子流程试运行 · 测试输入", "Subflow Test Run · Inputs")}</h4>
                    <button
                      type="button"
                      className="btn tiny ghost"
                      aria-label={pickLocale(locale, "关闭子流程试运行面板", "Close subflow test panel")}
                      onClick={() => setChamberTestPopoverOpen(false)}
                    >
                      <IconClose size={12} />
                    </button>
                  </header>

                  {chamberWiredInputPins.length > 0 ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 280, overflow: "auto" }}>
                      {chamberWiredInputPins.map((pin) => {
                        const autoSource = chamberTestAutoFilledPins[pin.id];
                        const typeLabel = localizePortDataTypeLabel(pin.dataType, locale);
                        return (
                          <label key={pin.id} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                            <span style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 11, fontWeight: 600, color: INK }}>
                              <span>{pin.label || pin.id}</span>
                              <span
                                style={{
                                  fontSize: 9,
                                  padding: "1px 6px",
                                  borderRadius: 999,
                                  background: PAPER,
                                  border: `1px solid ${LINE}`,
                                  color: MUTED,
                                }}
                              >
                                {typeLabel}
                              </span>
                              {autoSource && (
                                <span
                                  data-testid={`chamber-test-autofill-${pin.id}`}
                                  title={pickLocale(
                                    locale,
                                    `已自动带出外层上游「${autoSource}」的最新输出`,
                                    `Auto-filled from latest output of outer upstream "${autoSource}"`,
                                  )}
                                  style={{
                                    fontSize: 9,
                                    padding: "1px 6px",
                                    borderRadius: 999,
                                    background: "color-mix(in srgb, var(--yellow) 16%, var(--surface-1))",
                                    border: "1px solid color-mix(in srgb, var(--yellow) 46%, var(--border))",
                                    color: "color-mix(in srgb, var(--warn-ink) 36%, var(--text-1))",
                                    fontWeight: 700,
                                  }}
                                >
                                  {pickLocale(locale, "自动带出外层上游输出", "Auto-filled from upstream")}
                                </span>
                              )}
                            </span>
                            <textarea
                              rows={3}
                              data-testid={`chamber-test-input-${pin.id}`}
                              value={chamberTestInputs[pin.id] ?? ""}
                              placeholder={pickLocale(locale, "输入临时测试内容…", "Enter test input…")}
                              onChange={(event) => {
                                const val = event.target.value;
                                setChamberTestInputs((prev) => ({ ...prev, [pin.id]: val }));
                                setChamberTestAutoFilledPins((prev) => {
                                  if (!prev[pin.id]) return prev;
                                  const next = { ...prev };
                                  delete next[pin.id];
                                  return next;
                                });
                              }}
                            />
                          </label>
                        );
                      })}
                    </div>
                  ) : (
                    <div style={{ fontSize: 11, color: MUTED }}>
                      {pickLocale(
                        locale,
                        "当前子流程暂无已连线的输入接口，可直接开始试运行。",
                        "No wired input pins yet. You can start the test run directly.",
                      )}
                    </div>
                  )}

                  {props.chamberRunView?.status === "failed" && props.chamberRunView.lastError && (
                    <div
                      style={{
                        padding: "6px 8px",
                        borderRadius: 8,
                        background: "color-mix(in srgb, var(--coral) 15%, var(--surface-1))",
                        border: "1px solid color-mix(in srgb, var(--coral) 46%, var(--border))",
                        color: "color-mix(in srgb, var(--red) 36%, var(--text-1))",
                        fontSize: 11,
                        lineHeight: 1.45,
                      }}
                    >
                      <UiIcon name="alert-circle" size={11} /> {pickLocale(locale, "上次试运行失败：", "Last test run failed: ")}
                      {props.chamberRunView.lastError}
                    </div>
                  )}

                  {chamberOutputEntries.length > 0 && (
                    <div
                      data-testid="chamber-test-outputs-preview"
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 6,
                        paddingTop: 8,
                        borderTop: `1px solid ${LINE}`,
                      }}
                    >
                      <span style={{ fontSize: 11, fontWeight: 700, color: "color-mix(in srgb, var(--green) 38%, var(--text-1))" }}>
                        {pickLocale(locale, "输出结果预览", "Output Preview")}
                      </span>
                      <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 170, overflow: "auto" }}>
                        {chamberOutputEntries.map((entry: { pinId: string; pinLabel: string; content: string }) => (
                          <div
                            key={entry.pinId}
                            data-testid={`chamber-test-output-${entry.pinId}`}
                            style={{
                              padding: "6px 8px",
                              borderRadius: 8,
                              background: PAPER,
                              border: "1px solid color-mix(in srgb, var(--green) 36%, var(--border))",
                              display: "flex",
                              flexDirection: "column",
                              gap: 3,
                            }}
                          >
                            <span style={{ fontSize: 10, fontWeight: 700, color: "color-mix(in srgb, var(--green) 38%, var(--text-1))" }}>
                              {entry.pinLabel}
                            </span>
                            <div
                              style={{
                                fontSize: 11,
                                color: INK,
                                lineHeight: 1.45,
                                overflowWrap: "anywhere",
                                maxHeight: 96,
                                overflow: "auto",
                              }}
                            >
                              <MarkdownView compact content={entry.content} emptyText={pickLocale(locale, "（无输出内容）", "(No output)")} />
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                    <button
                      type="button"
                      className="btn small ghost"
                      onClick={() => setChamberTestPopoverOpen(false)}
                    >
                      {pickLocale(locale, "关闭", "Close")}
                    </button>
                    <button
                      type="button"
                      className="btn small primary"
                      data-testid="chamber-test-confirm-run"
                      disabled={chamberTestBusy || chamberRunning || !props.onStartChamberTestRun}
                      onClick={() => {
                        writeSavedChamberInputs(topology.id, chamberPath, chamberTestInputs);
                        setChamberTestPopoverOpen(false);
                        void startChamberTestRun({ inputs: chamberTestInputs });
                      }}
                    >
                      {chamberTestBusy
                        ? pickLocale(locale, "启动中…", "Starting…")
                        : <><UiIcon name="play" size={10} /> {pickLocale(locale, "开始试运行", "Start Test Run")}</>}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </Panel>
        )}
    </>
  );
}
