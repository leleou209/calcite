import { useRef, useState } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useConfirmDialog } from "../../components/ConfirmAction.tsx";
import {
  CanvasContextMenu,
  type CanvasContextMenuProps,
  type CanvasContextTarget,
} from "../../components/CanvasContextMenu.tsx";
import { saveLocale } from "../../lib/i18n.ts";

const CJK_RE = /[\u4e00-\u9fff]/;

afterEach(() => {
  saveLocale("zh-CN");
});

describe("useConfirmDialog harness", () => {
  function ConfirmHarness({ onResult }: { onResult: (confirmed: boolean) => void }) {
    const confirmDialog = useConfirmDialog();
    const pendingResolveRef = useRef<((confirmed: boolean) => void) | null>(null);
    const [lastOutcome, setLastOutcome] = useState<string>("idle");

    const openDialog = () => {
      void new Promise<boolean>((resolve) => {
        pendingResolveRef.current = resolve;
        confirmDialog.ask({
          title: "删除选中节点？",
          message: "此操作将从画布移除该节点及其连线。",
          detail: "n_engineer",
          confirmLabel: "确认删除",
          cancelLabel: "取消",
          tone: "danger",
          onConfirm: () => {
            const done = pendingResolveRef.current;
            pendingResolveRef.current = null;
            done?.(true);
          },
        });
      }).then((confirmed) => {
        setLastOutcome(confirmed ? "confirmed" : "cancelled");
        onResult(confirmed);
      });
    };

    // Detect cancel/close transitions when request clears without onConfirm firing
    const prevReqRef = useRef(confirmDialog.request);
    if (prevReqRef.current && !confirmDialog.request && pendingResolveRef.current) {
      const done = pendingResolveRef.current;
      pendingResolveRef.current = null;
      done(false);
    }
    prevReqRef.current = confirmDialog.request;

    return (
      <div>
        <button type="button" data-testid="trigger-confirm" onClick={openDialog}>
          Ask
        </button>
        <span data-testid="confirm-outcome">{lastOutcome}</span>
        {confirmDialog.dialog}
      </div>
    );
  }

  it("mounts confirm-dialog on ask(), resolves false on Cancel, true on Confirm, and false on Escape", async () => {
    const onResult = vi.fn();
    render(<ConfirmHarness onResult={onResult} />);

    expect(screen.queryByTestId("confirm-dialog")).toBeNull();

    // 1) Open -> Cancel -> resolves false & unmounts
    fireEvent.click(screen.getByTestId("trigger-confirm"));
    expect(screen.getByTestId("confirm-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("confirm-dialog-cancel"));
    await waitFor(() => {
      expect(screen.queryByTestId("confirm-dialog")).toBeNull();
      expect(onResult).toHaveBeenLastCalledWith(false);
    });

    // 2) Open -> Confirm -> resolves true & unmounts
    fireEvent.click(screen.getByTestId("trigger-confirm"));
    expect(screen.getByTestId("confirm-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("confirm-dialog-confirm"));
    await waitFor(() => {
      expect(screen.queryByTestId("confirm-dialog")).toBeNull();
      expect(onResult).toHaveBeenLastCalledWith(true);
    });

    // 3) Open -> Escape -> resolves false & unmounts
    fireEvent.click(screen.getByTestId("trigger-confirm"));
    expect(screen.getByTestId("confirm-dialog")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("confirm-dialog")).toBeNull();
      expect(onResult).toHaveBeenLastCalledWith(false);
    });
    expect(onResult).toHaveBeenCalledTimes(3);
  });
});

describe("CanvasContextMenu i18n and node actions", () => {
  function makeMenuProps(target: CanvasContextTarget): CanvasContextMenuProps {
    return {
      target,
      onClose: vi.fn(),
      onQuickAddNode: vi.fn(),
      onAutoLayout: vi.fn(),
      onFitView: vi.fn(),
      onOpenInspector: vi.fn(),
      onAddChamberPin: vi.fn(),
      onPruneUnwiredChamberPins: vi.fn(),
      onEnterChamber: vi.fn(),
      onWrapSelectionIntoChamber: vi.fn(),
      onSaveSelectionAsPack: vi.fn(),
      onSaveSelectionAsChamberPrefab: vi.fn(),
      onOpenEditor: vi.fn(),
      onAskAssistant: vi.fn(),
      onAnnotateNodeImage: vi.fn(),
      onEditNodeDesign: vi.fn(),
      onFocusNode: vi.fn(),
      onQuickRunNode: vi.fn(),
      onResetSession: vi.fn(),
      onToggleCollapse: vi.fn(),
      onCreateGroup: vi.fn(),
      onRotatePorts: vi.fn(),
      onChangeNodeShape: vi.fn(),
      onTogglePin: vi.fn(),
      onToggleBypass: vi.fn(),
      onToggleMute: vi.fn(),
      onDuplicateNode: vi.fn(),
      onDeleteNode: vi.fn(),
      onUpdateEdgeKind: vi.fn(),
      onDeleteEdge: vi.fn(),
      onQuickAddRelayPair: vi.fn(),
      onInsertRerouteOnEdge: vi.fn(),
      onSplitEdgeToRelayPair: vi.fn(),
    };
  }

  const paneTarget: CanvasContextTarget = {
    kind: "pane",
    x: 120,
    y: 120,
    flowPoint: { x: 200, y: 200 },
  };
  const nodeTarget: CanvasContextTarget = {
    kind: "node",
    x: 160,
    y: 140,
    nodeUid: "n_worker_1",
    label: "Code Engineer",
    shape: "card",
    orientation: 0,
    pinned: false,
    execMode: "active",
    isExecutable: true,
    nodeClass: "agent",
    isChamber: true,
    selectedCount: 2,
  };
  const edgeTarget: CanvasContextTarget = {
    kind: "edge",
    x: 180,
    y: 160,
    edgeId: "e_1",
    edgeKind: "required",
  };

  it("renders Node, Pane, and Edge menus with ZERO CJK characters in en-US and localized Chinese in zh-CN", () => {
    const targets: Array<[string, CanvasContextTarget]> = [
      ["pane", paneTarget],
      ["node", nodeTarget],
      ["edge", edgeTarget],
    ];

    for (const [kind, target] of targets) {
      act(() => {
        saveLocale("en-US");
      });
      const { unmount } = render(<CanvasContextMenu {...makeMenuProps(target)} />);
      const menuEn = screen.getByTestId("canvas-context-menu");
      expect(menuEn).toHaveAttribute("data-context-kind", kind);
      const enText = menuEn.textContent ?? "";
      expect(enText.length).toBeGreaterThan(10);
      expect(enText).not.toMatch(CJK_RE);
      unmount();

      act(() => {
        saveLocale("zh-CN");
      });
      const zhRender = render(<CanvasContextMenu {...makeMenuProps(target)} />);
      const menuZh = screen.getByTestId("canvas-context-menu");
      expect(menuZh.textContent ?? "").toMatch(CJK_RE);
      zhRender.unmount();
    }
  });

  it("exposes Bypass, Mute, and Delete actions on Node menu and invokes callbacks + onClose cleanly", () => {
    act(() => {
      saveLocale("en-US");
    });
    const props = makeMenuProps(nodeTarget);
    render(<CanvasContextMenu {...props} />);

    fireEvent.click(screen.getByTestId("ctx-toggle-bypass"));
    expect(props.onToggleBypass).toHaveBeenCalledWith("n_worker_1");
    expect(props.onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("ctx-toggle-mute"));
    expect(props.onToggleMute).toHaveBeenCalledWith("n_worker_1");
    expect(props.onClose).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByTestId("ctx-delete-node"));
    expect(props.onDeleteNode).toHaveBeenCalledWith("n_worker_1");
    expect(props.onClose).toHaveBeenCalledTimes(3);
  });
});
