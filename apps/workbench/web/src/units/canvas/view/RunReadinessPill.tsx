/**
 * UX-P2-6 · Zero-RPC Pre-Run Readiness Pill beside the bottom-left Run button.
 * Flags missing LLM/media models, unwired required inputs, and missing `messages` blackboard slots before clicking Run.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { UiIcon } from "../../../components/icons.tsx";
import { dispatchOpenQuickConnect } from "../../../features/models/quick-connect-helpers.ts";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import { evaluateGraphReadiness, type ReadinessIssue } from "../../../lib/quick-wire-priorities.ts";
import type { ModelCatalogItem, ModelDefaultsConfig, Prefab, Topology } from "../../../types.ts";

export interface RunReadinessPillProps {
  topology: Topology;
  prefabsById: Readonly<Record<string, Prefab>>;
  models: readonly ModelCatalogItem[];
  modelDefaults?: ModelDefaultsConfig;
  locale: LocaleId;
  onOpenModelSettings: () => void;
  onFocusNode: (nodeUid: string) => void;
  onOpenBlackboard: () => void;
}

export function RunReadinessPill({
  topology,
  prefabsById,
  models,
  modelDefaults,
  locale,
  onOpenModelSettings,
  onFocusNode,
  onOpenBlackboard,
}: RunReadinessPillProps) {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const activeNodeCount = useMemo(
    () => Object.values(topology.nodes).filter((n) => n.lifecycle === "active").length,
    [topology.nodes],
  );

  const issues = useMemo(
    () =>
      evaluateGraphReadiness({
        topology,
        prefabsById,
        models,
        modelDefaults,
        locale,
      }),
    [topology, prefabsById, models, modelDefaults, locale],
  );

  useEffect(() => {
    if (!open) return;
    const onOutside = (event: MouseEvent): void => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", onOutside, true);
    return () => window.removeEventListener("mousedown", onOutside, true);
  }, [open]);

  if (activeNodeCount === 0) return null;

  const errorCount = issues.filter((i) => i.severity === "error").length;
  const warnCount = issues.length - errorCount;
  const toneClass = errorCount > 0 ? "is-error" : warnCount > 0 ? "is-warn" : "is-ready";

  const handleAction = (issue: ReadinessIssue): void => {
    setOpen(false);
    if (issue.actionKind === "open_settings_models") {
      onOpenModelSettings();
    } else if (issue.actionKind === "open_blackboard") {
      onOpenBlackboard();
    } else if (issue.targetNodeUid) {
      onFocusNode(issue.targetNodeUid);
    }
  };

  return (
    <div ref={wrapRef} className="ux2-readiness-wrap nodrag nopan">
      <button
        type="button"
        className={`ux2-readiness-pill ${toneClass}`}
        data-testid="canvas-run-readiness-pill"
        data-readiness-status={errorCount > 0 ? "error" : warnCount > 0 ? "warn" : "ready"}
        aria-expanded={open}
        title={
          issues.length === 0
            ? L("运行前自检通过：拓扑与模型就绪", "Pre-run check passed: topology and models ready")
            : L(`运行前自检发现 ${issues.length} 项提醒，点击查看并一键修复`, `${issues.length} pre-run check item(s); click to review and fix`)
        }
        onClick={() => setOpen((v) => !v)}
      >
        <UiIcon
          name={errorCount > 0 ? "alert-circle" : warnCount > 0 ? "alert" : "check-circle"}
          size={11}
        />
        <span>
          {issues.length === 0
            ? L("就绪", "Ready")
            : errorCount > 0
              ? L(`${errorCount} 阻断`, `${errorCount} Err`)
              : L(`${warnCount} 提醒`, `${warnCount} Warn`)}
        </span>
      </button>

      {open && (
        <div
          className="ux2-readiness-popover"
          data-testid="canvas-run-readiness-popover"
          role="dialog"
          aria-label={L("运行前自检清单", "Pre-Run Readiness Checklist")}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
            <strong style={{ fontSize: 12 }}>
              {L("运行前自检（零开销实时校验）", "Pre-Run Readiness Check")}
            </strong>
            <button
              type="button"
              className="icon-btn lite"
              aria-label={L("关闭自检弹窗", "Close readiness popover")}
              onClick={() => setOpen(false)}
            >
              <UiIcon name="close" size={11} />
            </button>
          </div>
          {issues.length === 0 ? (
            <p className="hint" style={{ margin: 0 }}>
              {L("全部活跃节点均已就绪，可直接点击「运行」启动产线。", "All active nodes look ready. Click Run to launch the pipeline.")}
            </p>
          ) : (
            issues.map((issue) => (
              <div
                key={issue.id}
                className={`ux2-readiness-item is-${issue.severity}`}
                data-testid={`readiness-issue-${issue.id}`}
              >
                <div className="ux2-readiness-item-copy">
                  <strong>{issue.title}</strong>
                  <span>{issue.detail}</span>
                </div>
                <div style={{ display: "flex", gap: 4, flex: "none", alignItems: "center" }}>
                  {issue.actionKind === "open_settings_models" && (
                    <button
                      type="button"
                      className="btn tiny"
                      data-testid="readiness-quick-connect-btn"
                      onClick={() => {
                        setOpen(false);
                        dispatchOpenQuickConnect({ mode: "deepseek" });
                      }}
                    >
                      {L("15秒快配", "15s Setup")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn tiny primary"
                    style={{ flex: "none" }}
                    onClick={() => handleAction(issue)}
                  >
                    {issue.actionLabel}
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
