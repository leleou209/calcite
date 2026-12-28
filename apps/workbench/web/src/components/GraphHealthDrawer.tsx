/**
 * Wave 4B — Live Canvas Graph Health Inspector Drawer (`图谱体检与一键安全修复`).
 *
 * Lazily loaded by `FlowCanvas.tsx` only when opened (0 bytes cold-boot impact).
 * Zero bare hex, dark `glareWhite=0`, zero native dropdowns, zero emojis, full zh-CN/en-US.
 */
import { useEffect, useMemo } from "react";
import { UiIcon } from "./icons.tsx";
import {
  buildGraphHealthAiSummary,
  collectSafeAutoFixOps,
  inspectGraphHealth,
  type DaemonHealthDiagnostic,
  type GraphHealthItem,
  type GraphOp,
} from "../lib/graph-health-inspector.ts";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import type { Prefab, Topology } from "../types.ts";

export interface GraphHealthDrawerProps {
  topology: Topology | null;
  prefabs: readonly Prefab[];
  graphName: string;
  daemonDiagnostics?: ReadonlyArray<DaemonHealthDiagnostic>;
  deepValidating?: boolean;
  fixing?: boolean;
  onDeepValidate: () => Promise<void> | void;
  onApplyAutoFix: (ops: GraphOp[], label: string) => Promise<void> | void;
  onLocateNode: (nodeUid: string) => void;
  onLocateEdge?: (edgeId: string) => void;
  onAskAi?: (prompt: string) => void;
  onClose: () => void;
}

function severityLabel(sev: GraphHealthItem["severity"], L: (zh: string, en: string) => string): string {
  if (sev === "error") return L("错误", "Error");
  if (sev === "warn") return L("告警", "Warn");
  return L("提示", "Info");
}

export function GraphHealthDrawer(props: GraphHealthDrawerProps) {
  const {
    topology,
    prefabs,
    graphName,
    daemonDiagnostics,
    deepValidating = false,
    fixing = false,
    onDeepValidate,
    onApplyAutoFix,
    onLocateNode,
    onLocateEdge,
    onAskAi,
    onClose,
  } = props;
  const [locale] = useLocale();
  const isZh = locale === "zh-CN";
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  const report = useMemo(
    () => inspectGraphHealth({ topology, prefabs, daemonDiagnostics }),
    [topology, prefabs, daemonDiagnostics],
  );
  const safeOps = useMemo(() => collectSafeAutoFixOps(report.items), [report.items]);

  const statusText =
    report.status === "errors"
      ? L(`${report.score} 分 · 存在错误`, `${report.score} · Errors`)
      : report.status === "warnings"
        ? L(`${report.score} 分 · 需留意`, `${report.score} · Warnings`)
        : L(`${report.score} 分 · 健康`, `${report.score} · Healthy`);

function formatItemTitle(item: { code: string; titleZh: string; titleEn: string }, isZh: boolean): string {
  const raw = isZh ? item.titleZh : item.titleEn;
  if (raw !== item.code) return raw;
  if (item.code === "W_port_unresolved") return isZh ? "连线端口未解析" : "Unresolved Edge Port";
  if (item.code === "E04_xor_deadlock") return isZh ? "XOR 汇合死锁风险" : "XOR Join Deadlock";
  return raw;
}

  return (
    <aside
      role="dialog"
      className="canvas-health-drawer calcite-drawer-slide"
      data-testid="canvas-health-drawer"
      data-health-status={report.status}
      data-health-score={report.score}
      aria-label={L("图谱体检抽屉", "Graph Health Inspector")}
    >
      <header className="canvas-health-head">
        <div className="canvas-health-title-row">
          <UiIcon name="shield" size={14} />
          <span className="canvas-health-title">{L("图谱体检", "Graph Health")}</span>
          <span
            className={`canvas-health-score-pill is-${report.status}`}
            data-testid="canvas-health-score"
          >
            {statusText}
          </span>
        </div>
        <button
          type="button"
          className="ide-icon-btn"
          data-testid="canvas-health-close-btn"
          aria-label={L("关闭图谱体检", "Close Graph Health")}
          onClick={onClose}
        >
          <UiIcon name="close" size={12} />
        </button>
      </header>

      <div className="canvas-health-toolbar">
        <div className="canvas-health-summary-meta">
          <span>
            {L(
              `${report.activeNodeCount} 节点 · ${report.enabledEdgeCount} 连线 · ${report.errorCount} 错 / ${report.warningCount} 警`,
              `${report.activeNodeCount} nodes · ${report.enabledEdgeCount} edges · ${report.errorCount}E / ${report.warningCount}W`,
            )}
          </span>
        </div>
        <div className="canvas-health-actions">
          <button
            type="button"
            className="ide-btn-chip"
            data-testid="canvas-health-deep-validate-btn"
            disabled={deepValidating || !topology}
            onClick={() => { void onDeepValidate(); }}
          >
            <UiIcon name="refresh" size={12} />
            <span>{deepValidating ? L("校验中...", "Validating...") : L("深度校验", "Deep Validate")}</span>
          </button>

          <button
            type="button"
            className={`ide-btn-chip${safeOps.length > 0 ? " solid" : ""}`}
            data-testid="canvas-health-autofix-btn"
            disabled={fixing || safeOps.length === 0 || report.fixableCount === 0}
            onClick={() => {
              void onApplyAutoFix(safeOps, L("图谱体检一键安全修复", "Graph Health Safe Auto-Fix"));
            }}
          >
            <UiIcon name="wrench" size={12} />
            <span>
              {fixing
                ? L("修复中...", "Fixing...")
                : report.fixableCount > 0
                  ? L(`一键安全修复 (${report.fixableCount})`, `Safe Auto-Fix (${report.fixableCount})`)
                  : L("一键安全修复", "Safe Auto-Fix")}
            </span>
          </button>

          {onAskAi && (
            <button
              type="button"
              className="ide-btn-chip accent"
              data-testid="canvas-health-ask-ai-btn"
              onClick={() => onAskAi(buildGraphHealthAiSummary(report, graphName, isZh))}
            >
              <UiIcon name="sparkles" size={12} />
              <span>{L("交给 AI 助手", "Ask AI")}</span>
            </button>
          )}
        </div>
      </div>

      <div className="canvas-health-body">
        {report.items.length === 0 ? (
          <div className="canvas-health-empty" data-testid="canvas-health-empty">
            <span className="canvas-health-empty-icon">
              <UiIcon name="check-circle" size={22} />
            </span>
            <strong>{L("图谱拓扑健康", "Graph Topology Healthy")}</strong>
            <p>
              {L(
                "未发现自环、断边、死循环、未声明黑板槽位或无效正则。可随时点击「深度校验」触发后端跨图与子室全量编译诊断。",
                "No self-loops, dangling edges, required cycles, undeclared blackboard slots, or invalid regexes found. Click Deep Validate for full daemon cross-graph & chamber checks.",
              )}
            </p>
          </div>
        ) : (
          <div className="canvas-health-list">
            {report.items.map((item, idx) => (
              <article
                key={item.id}
                className={`canvas-health-item is-${item.severity}`}
                data-testid={`canvas-health-item-${idx}`}
                data-health-code={item.code}
              >
                <div className="canvas-health-item-head">
                  <span className={`canvas-health-sev-pill is-${item.severity}`}>
                    <UiIcon name={item.severity === "error" ? "alert-circle" : "alert"} size={11} />
                    <span>{severityLabel(item.severity, L)}</span>
                  </span>
                  <code className="canvas-health-code">{item.code}</code>
                </div>
                <div className="canvas-health-item-title">{formatItemTitle(item, isZh)}</div>
                <div className="canvas-health-item-detail">{isZh ? item.detailZh : item.detailEn}</div>
                <div className="canvas-health-item-foot">
                  {item.nodeUid ? (
                    <button
                      type="button"
                      className="ide-btn-chip"
                      data-testid={`canvas-health-locate-${idx}`}
                      onClick={() => onLocateNode(item.nodeUid!)}
                    >
                      <UiIcon name="compass" size={11} />
                      <span>{L("定位节点", "Locate Node")}</span>
                    </button>
                  ) : item.edgeId && onLocateEdge ? (
                    <button
                      type="button"
                      className="ide-btn-chip"
                      data-testid={`canvas-health-locate-${idx}`}
                      onClick={() => onLocateEdge(item.edgeId!)}
                    >
                      <UiIcon name="compass" size={11} />
                      <span>{L("定位连线", "Locate Edge")}</span>
                    </button>
                  ) : null}

                  {item.autoFix && item.autoFix.ops.length > 0 && (
                    <button
                      type="button"
                      className="ide-btn-chip solid"
                      data-testid={`canvas-health-fix-${idx}`}
                      disabled={fixing}
                      onClick={() => {
                        void onApplyAutoFix(item.autoFix!.ops, isZh ? item.autoFix!.labelZh : item.autoFix!.labelEn);
                      }}
                    >
                      <UiIcon name="wrench" size={11} />
                      <span>{L("修复", "Fix")}</span>
                    </button>
                  )}
                </div>
              </article>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
}
