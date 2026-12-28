/**
 * Embeddable Bottom IDE Panels (`BottomDockTerminalPane` & `BottomDockProblemsPane`).
 *
 * - `BottomDockTerminalPane` embeds Calcite's existing real ConPTY/PTY `TerminalDock` (`open inline`).
 * - `BottomDockProblemsPane` merges Graph Readiness issues, runtime diagnostics, AND Live Open LSP
 *   diagnostics streamed from `workbenchKernel.subscribeActiveContext(...)`!
 */
import { useEffect, useMemo, useState } from "react";
import type { DaemonTransport } from "../../api/transport.ts";
import { TerminalDock } from "../../components/TerminalDock.tsx";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { workbenchKernel, type ActiveContextSnapshot } from "../../shell/workbench-kernel.ts";
import type { Diagnostic } from "../../types.ts";
import { dispatchAssistantPrompt } from "../editor-kernels/editor-ai-events.ts";
import "../../styles/05-features/calcite-dockview.css";

export interface BottomDockTerminalPaneProps {
  transport: DaemonTransport;
  onNotify?: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
  onOpenInPage?: () => void;
  onClose?: () => void;
}

const noopClose = () => {
  /* Parent console controls visibility */
};

export function BottomDockTerminalPane(props: BottomDockTerminalPaneProps) {
  const { transport, onNotify, onOpenInPage, onClose } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  return (
    <div className="ide-bottom-terminal" data-testid="ide-bottom-terminal-pane" aria-label={L("集成终端", "Integrated Terminal")}>
      <TerminalDock open inline transport={transport} onClose={onClose ?? noopClose} onOpenInPage={onOpenInPage} onNotify={onNotify} />
    </div>
  );
}

export interface DockProblemItem {
  id: string;
  severity: "error" | "warning" | "info";
  source: "readiness" | "graph" | "runtime" | "lsp" | "editor";
  code?: string;
  message: string;
  nodeUid?: string;
  nodeLabel?: string;
  filePath?: string;
  line?: number;
}

export interface BottomDockProblemsPaneProps {
  problems?: readonly DockProblemItem[];
  diagnostics?: readonly Diagnostic[];
  onLocateNode?: (nodeUid: string) => void;
  onOpenFileAtLine?: (filePath: string, line: number) => void;
  onRefresh?: () => void;
}

type ProblemFilter = "all" | "error" | "warning";

export function BottomDockProblemsPane(props: BottomDockProblemsPaneProps) {
  const { problems = [], diagnostics = [], onLocateNode, onOpenFileAtLine, onRefresh } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [filter, setFilter] = useState<ProblemFilter>("all");
  const [activeCtx, setActiveCtx] = useState<ActiveContextSnapshot | null>(() => workbenchKernel.getActiveContext());

  useEffect(() => {
    return workbenchKernel.subscribeActiveContext((snap) => {
      setActiveCtx(snap);
    });
  }, []);

  const mergedProblems = useMemo<DockProblemItem[]>(() => {
    const out: DockProblemItem[] = [...problems];
    const seen = new Set(out.map((p) => p.id));

    diagnostics.forEach((diag, idx) => {
      const id = `diag:${diag.code}:${diag.nodeId ?? diag.edgeId ?? idx}`;
      if (seen.has(id)) return;
      seen.add(id);
      out.push({
        id,
        severity: diag.severity === "error" ? "error" : "warning",
        source: "graph",
        code: diag.code,
        message: diag.message,
        ...(diag.nodeId ? { nodeUid: diag.nodeId } : {}),
      });
    });

    const lspDiags = activeCtx?.diagnostics ?? [];
    lspDiags.forEach((d, idx) => {
      const id = `lsp:${d.filePath ?? activeCtx?.filePath ?? "file"}:${d.line ?? 0}:${d.code ?? idx}:${d.message}`;
      if (seen.has(id)) return;
      seen.add(id);
      out.push({
        id,
        severity: d.severity === "error" ? "error" : d.severity === "warn" ? "warning" : "info",
        source: "lsp",
        ...(d.code ? { code: d.code } : {}),
        message: d.message,
        ...(d.filePath || activeCtx?.filePath ? { filePath: d.filePath ?? activeCtx?.filePath } : {}),
        ...(d.line ? { line: d.line } : {}),
        ...(d.nodeUid ? { nodeUid: d.nodeUid } : {}),
      });
    });

    return out;
  }, [problems, diagnostics, activeCtx]);

  const errorCount = useMemo(() => mergedProblems.filter((p) => p.severity === "error").length, [mergedProblems]);
  const warningCount = useMemo(() => mergedProblems.filter((p) => p.severity === "warning").length, [mergedProblems]);
  const visibleProblems = useMemo(
    () => (filter === "all" ? mergedProblems : mergedProblems.filter((p) => p.severity === filter)),
    [mergedProblems, filter],
  );

  const handleClick = (item: DockProblemItem) => {
    if (item.filePath && onOpenFileAtLine) {
      onOpenFileAtLine(item.filePath, item.line && item.line > 0 ? item.line : 1);
      return;
    }
    if (item.nodeUid && onLocateNode) {
      onLocateNode(item.nodeUid);
    }
  };

  return (
    <section className="ide-problems-pane" data-testid="ide-bottom-problems-pane" aria-label={L("问题与 LSP 诊断", "Problems & LSP Diagnostics")}>
      <div className="ide-problems-toolbar">
        <div className="ide-problems-filters">
          <button
            type="button"
            className={`ide-btn-chip${filter === "all" ? " accent" : ""}`}
            data-testid="ide-problems-filter-all"
            onClick={() => setFilter("all")}
          >
            <span>{L(`全部 (${mergedProblems.length})`, `All (${mergedProblems.length})`)}</span>
          </button>
          <button
            type="button"
            className={`ide-btn-chip${filter === "error" ? " accent" : ""}`}
            data-testid="ide-problems-filter-error"
            onClick={() => setFilter("error")}
          >
            <UiIcon name="x-circle" size={11} />
            <span>{L(`错误 (${errorCount})`, `Errors (${errorCount})`)}</span>
          </button>
          <button
            type="button"
            className={`ide-btn-chip${filter === "warning" ? " accent" : ""}`}
            data-testid="ide-problems-filter-warning"
            onClick={() => setFilter("warning")}
          >
            <UiIcon name="alert" size={11} />
            <span>{L(`警告 (${warningCount})`, `Warnings (${warningCount})`)}</span>
          </button>
        </div>

        {onRefresh && (
          <button type="button" className="ide-icon-btn" data-testid="ide-problems-refresh" onClick={onRefresh}>
            <UiIcon name="refresh" size={12} />
          </button>
        )}
      </div>

      <div className="ide-problems-list" data-testid="ide-problems-list">
        {visibleProblems.length === 0 ? (
          <div className="ide-empty-state" data-testid="ide-problems-empty">
            <UiIcon name="check-circle" size={18} />
            <p className="ide-empty-desc">{L("当前画布与代码文件未发现问题。", "No problems detected across graph or active code.")}</p>
          </div>
        ) : (
          visibleProblems.map((item) => {
            const sevIcon = item.severity === "error" ? "x-circle" : item.severity === "warning" ? "alert" : "info";
            const loc = item.filePath ? `${item.filePath}${item.line ? `:${item.line}` : ""}` : item.nodeLabel || item.nodeUid || item.source;
            return (
              <div
                key={item.id}
                role="button"
                tabIndex={0}
                className="ide-problem-row"
                data-testid="ide-problem-row"
                data-severity={item.severity}
                data-source={item.source}
                onClick={() => handleClick(item)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    handleClick(item);
                  }
                }}
              >
                <span className="ide-problem-main">
                  <span className={`ide-problem-sev-${item.severity}`}>
                    <UiIcon name={sevIcon} size={13} />
                  </span>
                  <span className="ide-problem-msg" title={item.message}>{item.message}</span>
                  <span className="ide-count-pill">{item.source.toUpperCase()}</span>
                  {item.code && <span className="ide-count-pill">{item.code}</span>}
                </span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                  <span className="ide-problem-loc" title={loc}>{loc}</span>
                  <button
                    type="button"
                    className="ide-btn-chip"
                    data-testid="ide-problem-ai-btn"
                    title={L("请 AI 助手诊断并修复此问题", "Ask AI Assistant to diagnose this problem")}
                    onClick={(e) => {
                      e.stopPropagation();
                      dispatchAssistantPrompt(
                        L(
                          `请帮我诊断并修复以下 [${item.source.toUpperCase()}${item.code ? ` ${item.code}` : ""}] 问题（位置：${loc}）：\n${item.message}`,
                          `Please diagnose and fix this [${item.source.toUpperCase()}${item.code ? ` ${item.code}` : ""}] issue at ${loc}:\n${item.message}`,
                        ),
                      );
                    }}
                  >
                    <UiIcon name="sparkles" size={11} />
                    <span>{L("AI 诊断", "AI Fix")}</span>
                  </button>
                </span>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
