/**
 * UX-P2-3 · Multi-Select Floating Action Bar (appears when >= 2 canvas nodes are selected).
 * Supports Align Left/Top/Center, Distribute Horizontally, Chain-Wire (L->R), Wrap into Subflow, Toggle Bypass, Delete.
 */
import { Panel } from "@xyflow/react";
import { UiIcon } from "../../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import type { MultiAlignMode } from "../../../lib/quick-wire-priorities.ts";

export interface MultiSelectActionBarProps {
  selectedUids: readonly string[];
  locale: LocaleId;
  inChamber: boolean;
  topOffsetPx?: number;
  onAlign: (mode: MultiAlignMode) => void;
  onChainWire: () => void;
  onWrapChamber: () => void;
  onToggleBypass: () => void;
  onDelete: () => void;
}

export function MultiSelectActionBar({
  selectedUids,
  locale,
  inChamber,
  topOffsetPx = 10,
  onAlign,
  onChainWire,
  onWrapChamber,
  onToggleBypass,
  onDelete,
}: MultiSelectActionBarProps) {
  if (selectedUids.length < 2) return null;
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  return (
    <Panel position="top-center" style={{ margin: `${topOffsetPx}px 0 0 0`, zIndex: 28 }}>
      <div
        className="ux2-multiselect-bar nodrag nopan"
        data-testid="multiselect-action-bar"
        role="toolbar"
        aria-label={L("多选节点快捷工具栏", "Multi-select node toolbar")}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <span className="ux2-multiselect-count" data-testid="multiselect-count">
          {L(`已选 ${selectedUids.length} 个`, `${selectedUids.length} selected`)}
        </span>
        <span className="ux2-multiselect-sep" aria-hidden="true" />
        <button
          type="button"
          className="btn tiny ghost"
          data-testid="multiselect-align-left-btn"
          title={L("左对齐", "Align Left")}
          onClick={() => onAlign("left")}
        >
          <UiIcon name="layout" size={11} />
          <span>{L("左对齐", "Align L")}</span>
        </button>
        <button
          type="button"
          className="btn tiny ghost"
          data-testid="multiselect-align-top-btn"
          title={L("顶对齐", "Align Top")}
          onClick={() => onAlign("top")}
        >
          <span>{L("顶对齐", "Align T")}</span>
        </button>
        <button
          type="button"
          className="btn tiny ghost"
          data-testid="multiselect-distribute-h-btn"
          title={L("水平均匀排列", "Distribute Horizontally")}
          onClick={() => onAlign("distribute-h")}
        >
          <span>{L("横排分布", "Spread H")}</span>
        </button>
        <span className="ux2-multiselect-sep" aria-hidden="true" />
        <button
          type="button"
          className="btn tiny primary"
          data-testid="multiselect-chain-wire-btn"
          title={L("按从左到右顺序自动串联连线", "Auto-wire selected nodes left-to-right")}
          onClick={onChainWire}
        >
          <UiIcon name="cable" size={11} />
          <span>{L("串联连线", "Chain Wire")}</span>
        </button>
        {!inChamber && (
          <button
            type="button"
            className="btn tiny"
            data-testid="multiselect-wrap-chamber-btn"
            title={L("封装所选节点为子流程", "Wrap selected nodes into a Subflow")}
            onClick={onWrapChamber}
          >
            <UiIcon name="cpu" size={11} />
            <span>{L("封子流程", "Subflow")}</span>
          </button>
        )}
        <button
          type="button"
          className="btn tiny"
          data-testid="multiselect-bypass-btn"
          title={L("切换旁路跳过 (Ctrl+B)", "Toggle Bypass (Ctrl+B)")}
          onClick={onToggleBypass}
        >
          <UiIcon name="step-forward" size={11} />
          <span>{L("旁路", "Bypass")}</span>
        </button>
        <button
          type="button"
          className="btn tiny danger"
          data-testid="multiselect-delete-btn"
          title={L("删除所选节点", "Delete Selected")}
          onClick={onDelete}
        >
          <UiIcon name="trash" size={11} />
        </button>
      </div>
    </Panel>
  );
}
