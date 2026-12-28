/**
 * 画布顶部紧凑运行态横幅（RunFailureBanner）：
 * - 对齐 docs/standards/01-error-and-diagnostics-standard.md（L3 层级）与 02-ui-visual-and-interaction-standard.md；
 * - 失败态展示「节点名 + 人话原因 + 场景化一键恢复按钮 + 从该节点重试 + 可折叠技术详情（复制 / 让 AI 诊断）」；
 * - 全量语义 CSS Token，暗色模式零刺眼白块，零原生下拉框，保留 `data-testid="run-final-banner"`。
 */
import { useEffect, useMemo, useState } from "react";
import { UiIcon } from "./icons.tsx";
import { dispatchOpenQuickConnect } from "../features/models/quick-connect-helpers.ts";
import type { DiagnosticRecoveryAction, RunView, Topology } from "../types.ts";
import { pickLocale, type LocaleId } from "../lib/i18n.ts";
import { resolveNodeDisplayName } from "../lib/ui-labels.ts";
import {
  buildAiDiagnosePrompt,
  resolveRunFailureDiagnostic,
} from "../lib/error-diagnostics-ui.ts";

export interface RunFailureBannerProps {
  runView: RunView;
  topology: Topology | null;
  locale?: LocaleId;
  onOpenSettingsModel: () => void;
  onOpenSettingsTools: () => void;
  onOpenBrowserDock: () => void;
  onFocusNode: (nodeUid: string, tab?: "config" | "io" | "slots") => void;
  onRetryFromNode?: (nodeUid: string) => void;
  onReloadGraph?: () => void;
  onOpenConsole: () => void;
  onAskAiDiagnose?: (prompt: string) => void;
  onResumeRun?: (runId: string) => void;
  onStopRun?: () => void;
  onDismiss: () => void;
}

function testIdForRecoveryAction(action: DiagnosticRecoveryAction): string {
  switch (action) {
    case "open_settings_model":
      return "run-banner-settings-btn";
    case "open_settings_tools":
      return "run-banner-tools-btn";
    case "open_browser_dock":
      return "run-banner-browser-btn";
    case "retry_from_node":
      return "banner-retry-node-btn";
    case "open_node_inspector":
    case "focus_failed_node":
      return "run-banner-inspect-failed-btn";
    case "reload_graph":
      return "run-banner-reload-btn";
    case "open_console":
    default:
      return "run-banner-open-console-btn";
  }
}

function formatBlockedReason(
  finalReason: RunView["finalReason"],
  locale: LocaleId,
): string {
  if (finalReason === "blocked_no_sink_output") {
    return locale === "en-US"
      ? " (No deliverable output produced)"
      : "（未产出有效交付物）";
  }
  if (finalReason === "blocked_no_ready") {
    return locale === "en-US"
      ? " (No ready downstream steps to continue)"
      : "（当前没有可继续推进的就绪步骤，请检查连线或分支路由）";
  }
  if (finalReason === "budget_exceeded") {
    return locale === "en-US"
      ? " (Run budget limit reached)"
      : "（已触及费用预算上限）";
  }
  return "";
}

export function formatMissingSinkLabels(
  missingSink: readonly string[] | undefined,
  topology: Topology | null | undefined,
): string {
  if (!missingSink || missingSink.length === 0) return "";
  return missingSink.map((uid) => resolveNodeDisplayName(uid, topology)).join(", ");
}

export function RunFailureBanner(props: RunFailureBannerProps) {
  const {
    runView,
    topology,
    locale = "zh-CN",
    onOpenSettingsModel,
    onOpenSettingsTools,
    onOpenBrowserDock,
    onFocusNode,
    onRetryFromNode,
    onReloadGraph,
    onOpenConsole,
    onAskAiDiagnose,
    onResumeRun,
    onStopRun,
    onDismiss,
  } = props;

  const [detailOpen, setDetailOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  // 切换不同 Run 或状态时重置详情展开态与复制提示
  useEffect(() => {
    setDetailOpen(false);
    setCopied(false);
  }, [runView.runId, runView.status]);

  const diagnostic = useMemo(
    () =>
      runView.status === "failed"
        ? resolveRunFailureDiagnostic(runView, topology, locale)
        : null,
    [runView, topology, locale],
  );

  if (
    runView.status !== "failed" &&
    runView.status !== "blocked" &&
    runView.status !== "interrupted" &&
    runView.status !== "paused"
  ) {
    return null;
  }

  const isEn = locale === "en-US";
  const bannerToneColor =
    runView.status === "failed"
      ? "var(--red)"
      : runView.status === "paused"
        ? "var(--blue)"
        : runView.status === "interrupted"
          ? "var(--yellow)"
          : "var(--violet)";

  const targetNodeUid =
    diagnostic?.recovery?.targetNodeUid ?? diagnostic?.source?.nodeUid;
  const primaryAction = diagnostic?.recovery?.action;
  const showSecondaryRetry =
    runView.status === "failed" &&
    Boolean(targetNodeUid) &&
    Boolean(onRetryFromNode) &&
    primaryAction !== "retry_from_node";
  const hasRawDetail = Boolean(diagnostic?.rawDetail);

  const handlePrimaryRecovery = (): void => {
    if (!diagnostic?.recovery) {
      onOpenConsole();
      return;
    }
    const uid = diagnostic.recovery.targetNodeUid ?? diagnostic.source?.nodeUid;
    switch (diagnostic.recovery.action) {
      case "open_settings_model":
        onOpenSettingsModel();
        break;
      case "open_settings_tools":
        onOpenSettingsTools();
        break;
      case "open_browser_dock":
        onOpenBrowserDock();
        break;
      case "open_node_inspector":
        if (uid) onFocusNode(uid, "config");
        else onOpenConsole();
        break;
      case "focus_failed_node":
        if (uid) onFocusNode(uid, "slots");
        else onOpenConsole();
        break;
      case "retry_from_node":
        if (uid && onRetryFromNode) onRetryFromNode(uid);
        else onOpenConsole();
        break;
      case "reload_graph":
        if (onReloadGraph) onReloadGraph();
        else onOpenConsole();
        break;
      case "open_console":
      default:
        onOpenConsole();
        break;
    }
  };

  const handleCopyDetail = async (): Promise<void> => {
    if (!diagnostic) return;
    const payload = [
      `Code: ${diagnostic.code}`,
      ...(diagnostic.source?.nodeUid
        ? [
            `Node: ${
              diagnostic.source.nodeLabel
                ? `${diagnostic.source.nodeLabel} (${diagnostic.source.nodeUid})`
                : diagnostic.source.nodeUid
            }`,
          ]
        : []),
      `Message: ${diagnostic.userMessage}`,
      ...(diagnostic.rawDetail ? [`Detail: ${diagnostic.rawDetail}`] : []),
    ].join("\n");
    try {
      await navigator.clipboard?.writeText(payload);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  const handleAskAi = (): void => {
    if (!diagnostic || !onAskAiDiagnose) return;
    onAskAiDiagnose(buildAiDiagnosePrompt(diagnostic, runView, locale));
  };

  return (
    <div className="run-final-banner-anchor">
      <div className="run-final-banner-stack">
        <div
          className={`run-final-banner ${runView.status}`}
          data-testid="run-final-banner"
          role={runView.status === "failed" ? "alert" : "status"}
          style={{
            background: `color-mix(in srgb, ${bannerToneColor} 14%, var(--surface-1))`,
            border: `1px solid color-mix(in srgb, ${bannerToneColor} 45%, var(--border))`,
            color: "var(--text-1)",
          }}
        >
          {runView.status === "failed" && diagnostic ? (
            <span
              className="banner-text"
              title={diagnostic.rawDetail || diagnostic.userMessage}
            >
              <strong>{isEn ? "Run Failed" : "运行失败"}</strong>
              {" · "}
              {diagnostic.userMessage}
            </span>
          ) : runView.status === "blocked" ? (
            <span className="banner-text">
              <strong>{isEn ? "Run Blocked" : "运行已阻塞"}</strong>
              {formatBlockedReason(runView.finalReason, locale)}
              {runView.acceptance?.missingSink &&
              runView.acceptance.missingSink.length > 0
                ? isEn
                  ? ` · Missing sink: ${formatMissingSinkLabels(runView.acceptance.missingSink, topology)}`
                  : ` · 未完成交付节点：${formatMissingSinkLabels(runView.acceptance.missingSink, topology)}`
                : ""}
            </span>
          ) : runView.status === "interrupted" ? (
            <span className="banner-text">
              <strong>{isEn ? "Run Interrupted" : "运行已中断"}</strong>
              {isEn
                ? " (Process restarted or disconnected; completed checkpoints preserved)"
                : "（进程重启或连接中断，已保留已完成节点的检查点，可从检查点继续）"}
            </span>
          ) : (
            <span className="banner-text">
              <strong>{isEn ? "Run Paused" : "运行已暂停"}</strong>
              {isEn
                ? " (Progress preserved; resume or stop this run)"
                : "（当前进度已保留，可继续运行或停止本次任务）"}
            </span>
          )}

          <div className="row-actions run-final-banner-actions">
            {runView.status === "failed" && diagnostic && (
              <>
                {diagnostic.recovery && (
                  <button
                    type="button"
                    className="btn tiny primary"
                    data-testid={testIdForRecoveryAction(diagnostic.recovery.action)}
                    onClick={handlePrimaryRecovery}
                  >
                    {diagnostic.recovery.label}
                  </button>
                )}
                {primaryAction === "open_settings_model" && (
                  <button
                    type="button"
                    className="btn tiny"
                    data-testid="run-banner-quick-connect-btn"
                    onClick={() => dispatchOpenQuickConnect({ mode: "deepseek" })}
                  >
                    <UiIcon name="zap" size={10} /> {pickLocale(locale, "15秒快配 DeepSeek", "15s Quick Connect")}
                  </button>
                )}
                {onAskAiDiagnose && (
                  <button
                    type="button"
                    className="btn tiny run-banner-ai-diagnose-btn"
                    data-testid="run-banner-ask-ai-main-btn"
                    onClick={handleAskAi}
                    style={{
                      background: "color-mix(in srgb, var(--accent) 18%, var(--surface-1))",
                      borderColor: "color-mix(in srgb, var(--accent) 52%, var(--border))",
                      color: "var(--text-1)",
                      fontWeight: 700,
                    }}
                  >
                    <UiIcon name="sparkles" size={10} /> {pickLocale(locale, "让 AI 诊断", "Diagnose with AI")}
                  </button>
                )}
                {showSecondaryRetry && targetNodeUid && onRetryFromNode && (
                  <button
                    type="button"
                    className="btn tiny"
                    data-testid="banner-retry-node-btn"
                    onClick={() => onRetryFromNode(targetNodeUid)}
                  >
                    {isEn ? "Retry Node" : "从该节点重试"}
                  </button>
                )}
                {hasRawDetail && (
                  <button
                    type="button"
                    className="btn tiny"
                    data-testid="run-banner-detail-toggle"
                    aria-expanded={detailOpen}
                    onClick={() => setDetailOpen((prev) => !prev)}
                  >
                    {detailOpen
                      ? isEn
                        ? "Hide Details"
                        : "收起详情"
                      : isEn
                        ? "Details"
                        : "详情"}
                  </button>
                )}
                {primaryAction !== "open_console" && (
                  <button
                    type="button"
                    className="btn tiny"
                    data-testid="run-banner-open-console-btn"
                    onClick={onOpenConsole}
                  >
                    {isEn ? "Open Console" : "打开控制台"}
                  </button>
                )}
              </>
            )}

            {runView.status === "blocked" && (
              <button
                type="button"
                className="btn tiny"
                data-testid="run-banner-open-console-btn"
                onClick={onOpenConsole}
              >
                {isEn ? "Open Console" : "打开控制台"}
              </button>
            )}

            {runView.status === "interrupted" && onResumeRun && (
              <button
                type="button"
                className="btn tiny primary"
                data-testid="run-banner-resume-btn"
                onClick={() => onResumeRun(runView.runId)}
              >
                <><UiIcon name="play" size={10} /> {isEn ? "Resume Checkpoint" : "从检查点继续"}</>
              </button>
            )}

            {runView.status === "paused" && (
              <>
                {onResumeRun && (
                  <button
                    type="button"
                    className="btn tiny primary"
                    data-testid="run-banner-resume-btn"
                    onClick={() => onResumeRun(runView.runId)}
                  >
                    <><UiIcon name="play" size={10} /> {isEn ? "Resume" : "继续运行"}</>
                  </button>
                )}
                {onStopRun && (
                  <button
                    type="button"
                    className="btn tiny danger"
                    data-testid="run-banner-stop-btn"
                    onClick={onStopRun}
                  >
                    <><UiIcon name="stop" size={9} /> {isEn ? "Stop" : "停止"}</>
                  </button>
                )}
              </>
            )}

            <button
              type="button"
              className="btn tiny run-banner-dismiss-btn"
              data-testid="run-banner-dismiss-btn"
              onClick={onDismiss}
            >
              {isEn ? "Dismiss" : "收起"}
            </button>
          </div>
        </div>

        {runView.status === "failed" && diagnostic && detailOpen && diagnostic.rawDetail && (
          <div
            className="run-failure-detail-popover"
            data-testid="run-failure-detail-popover"
            role="region"
            aria-label={isEn ? "Failure technical details" : "运行失败技术详情"}
          >
            <div className="run-failure-detail-head">
              <div className="run-failure-detail-meta">
                <span className="run-failure-code-pill" data-testid="run-failure-code">
                  {diagnostic.code}
                </span>
                {diagnostic.source?.nodeUid && (
                  <span className="run-failure-node-meta">
                    {diagnostic.source.nodeLabel
                      ? `${diagnostic.source.nodeLabel} (${diagnostic.source.nodeUid})`
                      : diagnostic.source.nodeUid}
                  </span>
                )}
              </div>
              <div className="row-actions run-failure-detail-actions">
                <button
                  type="button"
                  className="btn tiny"
                  data-testid="run-banner-copy-detail-btn"
                  onClick={() => void handleCopyDetail()}
                >
                  {copied
                    ? isEn
                      ? "Copied"
                      : "已复制"
                    : isEn
                      ? "Copy Details"
                      : "复制详情"}
                </button>
                {onAskAiDiagnose && (
                  <button
                    type="button"
                    className="btn tiny primary"
                    data-testid="run-banner-ask-ai-btn"
                    onClick={handleAskAi}
                  >
                    {isEn ? "Ask AI to Diagnose" : "让 AI 诊断"}
                  </button>
                )}
              </div>
            </div>
            <pre className="run-failure-detail-body">{diagnostic.rawDetail}</pre>
          </div>
        )}
      </div>
    </div>
  );
}
