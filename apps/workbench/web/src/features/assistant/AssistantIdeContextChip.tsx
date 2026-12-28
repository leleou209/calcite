/**
 * 实时编辑器上下文感知胶囊与双源订阅 Hook：
 * - VS Code / IDE 宿主模式：订阅 `useIdeEditorContext()`；
 * - 独立方解石工作台（桌面端 / 浏览器）：自动回退订阅 `workbenchContextBus`（内置 Monaco / Tiptap / Diff 编辑器实时上报）。
 */
import { useEffect, useState } from "react";
import { ideOpenFile, isIdeHostMode, useIdeEditorContext, type IdeEditorContext } from "../../api/ide-host-bridge.ts";
import { basenameOfPath } from "../../api/transport.ts";
import { IconClose, UiIcon } from "../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { workbenchContextBus } from "../../shell/workbench-context-bus.ts";
import type { ActiveContextSnapshot } from "../../../../../../packages/contract/src/workbench-kernel.ts";

export interface AssistantIdeContextChipProps {
  locale: LocaleId;
  attached: boolean;
  onToggleAttached: (next: boolean) => void;
  onOpenWorkspaceFile?: (relPath: string, line?: number) => void;
}

function busSnapshotToIdeContext(snap: ActiveContextSnapshot | null): IdeEditorContext | null {
  if (!snap?.filePath) return null;
  const startLine = snap.selectionRange?.startLine;
  const endLine = snap.selectionRange?.endLine;
  return {
    filePath: snap.filePath,
    ...(snap.languageId ? { languageId: snap.languageId } : {}),
    ...(snap.selectionText ? { selectionText: snap.selectionText.slice(0, 3000) } : {}),
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(snap.selectionRange ? { selectionRange: snap.selectionRange } : {}),
    ...(Array.isArray(snap.diagnostics) && snap.diagnostics.length > 0
      ? {
          diagnostics: snap.diagnostics.slice(0, 10).map((d) => ({
            severity: d.severity,
            message: d.message,
            line: d.line,
          })),
        }
      : {}),
  };
}

/** 统一订阅当前活跃编辑器上下文（IDE 宿主优先，独立桌面端自动走 workbenchContextBus）。 */
export function useLiveEditorContext(): IdeEditorContext | null {
  const hostCtx = useIdeEditorContext();
  const [busSnap, setBusSnap] = useState<ActiveContextSnapshot | null>(() => workbenchContextBus.get());

  useEffect(() => {
    setBusSnap(workbenchContextBus.get());
    return workbenchContextBus.subscribe((next) => setBusSnap(next));
  }, []);

  if (isIdeHostMode()) return hostCtx;
  return busSnapshotToIdeContext(busSnap);
}

export function toAssistantIdeEditorContext(
  ctx: IdeEditorContext | null,
  attached: boolean,
): IdeEditorContext | undefined {
  if (!attached || !ctx?.filePath) return undefined;
  const startLine = ctx.selectionRange?.startLine ?? ctx.startLine;
  const endLine = ctx.selectionRange?.endLine ?? ctx.endLine;
  return {
    filePath: ctx.filePath,
    ...(ctx.languageId ? { languageId: ctx.languageId } : {}),
    ...(ctx.selectionText ? { selectionText: ctx.selectionText.slice(0, 3000) } : {}),
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(Array.isArray(ctx.diagnostics) && ctx.diagnostics.length > 0
      ? { diagnostics: ctx.diagnostics.slice(0, 10) }
      : {}),
  };
}

export function AssistantIdeContextChip({
  locale,
  attached,
  onToggleAttached,
  onOpenWorkspaceFile,
}: AssistantIdeContextChipProps) {
  const ctx = useLiveEditorContext();
  if (!ctx?.filePath) return null;

  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const startLine = ctx.selectionRange?.startLine ?? ctx.startLine;
  const endLine = ctx.selectionRange?.endLine ?? ctx.endLine;
  const lineRange =
    startLine !== undefined
      ? endLine !== undefined && endLine !== startLine
        ? `L${startLine}-${endLine}`
        : `L${startLine}`
      : null;
  const diagCount = ctx.diagnostics?.length ?? 0;
  const hasSelection = Boolean(ctx.selectionText?.trim());

  const handleOpen = (): void => {
    if (isIdeHostMode()) {
      ideOpenFile({ path: ctx.filePath!, line: startLine });
    } else {
      onOpenWorkspaceFile?.(ctx.filePath!, startLine);
    }
  };

  return (
    <div
      className={`assistant-ide-ctx-bar${attached ? " is-attached" : " is-muted"}`}
      data-testid="assistant-ide-editor-context-chip"
    >
      <button
        type="button"
        className="assistant-ide-ctx-main"
        title={ctx.filePath}
        onClick={handleOpen}
      >
        <UiIcon name="file-text" size={12} />
        <span className="assistant-ide-ctx-file">{basenameOfPath(ctx.filePath) || ctx.filePath}</span>
        {lineRange ? <span className="assistant-ide-ctx-pill mono">{lineRange}</span> : null}
        {hasSelection ? <span className="assistant-ide-ctx-pill">{L("已选代码", "Sel")}</span> : null}
        {diagCount > 0 ? (
          <span className="assistant-ide-ctx-pill is-warn" data-testid="assistant-ide-ctx-diag-count">
            {L(`${diagCount} 诊断`, `${diagCount} diag`)}
          </span>
        ) : null}
      </button>
      <button
        type="button"
        className="assistant-ide-ctx-toggle"
        data-testid="assistant-ide-ctx-toggle-btn"
        aria-pressed={attached}
        title={
          attached
            ? L("点击暂停随消息附带编辑器上下文", "Click to detach editor context from next message")
            : L("点击重新附带当前编辑器上下文", "Click to re-attach active editor context")
        }
        onClick={() => onToggleAttached(!attached)}
      >
        {attached ? (
          <>
            <span>{L("已附带", "Attached")}</span>
            <IconClose size={10} />
          </>
        ) : (
          <span>{L("已静音 · 恢复", "Muted · Attach")}</span>
        )}
      </button>
    </div>
  );
}
