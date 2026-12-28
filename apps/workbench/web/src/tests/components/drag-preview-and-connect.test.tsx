import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import type { Prefab } from "../../types.ts";
import {
  beginPrefabDragCommit,
  endPrefabDrag,
  getPrefabDragSnapshot,
  startPrefabDrag,
  syncPrefabDragOverCanvas,
} from "../../units/canvas/interaction/prefab-drag-store.ts";
import { PrefabDragThumbnailOverlay } from "../../units/canvas/view/PrefabDragPreview.tsx";
import { CANVAS_CSS } from "../../units/canvas/view/canvas-style-css.ts";
import {
  parseRailEmptyHandleId,
  planGrowOutputPort,
  planWireConnection,
  railEmptyHandleId,
} from "../../lib/port-wiring.ts";

const ENGINEER_PREFAB: Prefab = {
  id: "builtin:engineer",
  name: "代码工程师",
  description: "读写代码并执行测试。",
  primitive: "worker",
  category: "agent",
  builtin: true,
  version: 1,
  icon: "wrench",
  defaults: {
    label: "代码工程师",
  },
};

afterEach(() => {
  endPrefabDrag();
  cleanup();
});

describe("prefab drag 3-stage preview & port handle stacking regression", () => {
  it("transitions smoothly: thumbnail outside canvas -> preview inside canvas -> committing on drop -> idle", () => {
    const setData = vi.fn();
    const setDragImage = vi.fn();
    const { queryByTestId } = render(<PrefabDragThumbnailOverlay />);

    expect(queryByTestId("prefab-drag-thumbnail")).toBeNull();

    // Stage 1: started in sidebar (outside canvas) -> compact drag thumbnail visible
    act(() => {
      startPrefabDrag(
        {
          clientX: 120,
          clientY: 240,
          dataTransfer: { setData, setDragImage, effectAllowed: "none" },
        },
        ENGINEER_PREFAB,
      );
    });
    expect(setData).toHaveBeenCalledWith("application/calcite-prefab", "builtin:engineer");
    expect(setDragImage).toHaveBeenCalledTimes(1);
    const thumb = queryByTestId("prefab-drag-thumbnail");
    expect(thumb).not.toBeNull();
    expect(thumb?.getAttribute("data-drag-phase")).toBe("thumbnail");
    expect(thumb?.textContent).toContain("代码工程师");

    // Stage 2: enters studio canvas -> thumbnail hides, store marks overCanvas=true for blurred canvas preview
    act(() => {
      syncPrefabDragOverCanvas(true, 620, 410);
    });
    expect(queryByTestId("prefab-drag-thumbnail")).toBeNull();
    expect(getPrefabDragSnapshot()).toMatchObject({
      active: true,
      overCanvas: true,
      committing: false,
      clientX: 620,
      clientY: 410,
    });

    // Leaves canvas back to sidebar -> thumbnail reappears
    act(() => {
      syncPrefabDragOverCanvas(false, 90, 300);
    });
    expect(queryByTestId("prefab-drag-thumbnail")).not.toBeNull();

    // Re-enters canvas and drops -> Stage 3 committing (unblurred settle) then idle
    act(() => {
      syncPrefabDragOverCanvas(true, 680, 440);
      beginPrefabDragCommit(680, 440);
    });
    expect(queryByTestId("prefab-drag-thumbnail")).toBeNull();
    expect(getPrefabDragSnapshot()).toMatchObject({
      active: true,
      overCanvas: true,
      committing: true,
    });

    act(() => {
      endPrefabDrag();
    });
    expect(getPrefabDragSnapshot().active).toBe(false);
  });

  it("keeps port handles strictly above NodeResizer controls so selected nodes never block drag-to-connect", () => {
    const handleMatch = /\.calcite-flow-canvas \.react-flow__handle \{[^}]*z-index:\s*(\d+)/.exec(CANVAS_CSS);
    const resizerMatch = /\.calcite-flow-canvas \.react-flow__resize-control \{[^}]*z-index:\s*(\d+)/.exec(CANVAS_CSS);
    const resizerHandleMatch = /\.calcite-flow-canvas \.react-flow__resize-control\.handle \{[^}]*z-index:\s*(\d+)/.exec(
      CANVAS_CSS,
    );
    expect(handleMatch).not.toBeNull();
    expect(resizerMatch).not.toBeNull();
    expect(resizerHandleMatch).not.toBeNull();
    expect(Number(handleMatch![1])).toBeGreaterThan(Number(resizerMatch![1]));
    expect(Number(handleMatch![1])).toBeGreaterThan(Number(resizerHandleMatch![1]));
    expect(CANVAS_CSS).toContain(".calcite-flow-canvas.connecting-active .react-flow__resize-control");
    expect(CANVAS_CSS).toContain("pointer-events: none !important;");
  });

  it("grows new typed input/output ports when wiring from or into empty rail slots", () => {
    const emptyInId = railEmptyHandleId("in", 0);
    const emptyOutId = railEmptyHandleId("out", 0);
    expect(parseRailEmptyHandleId(emptyInId)).toBe("in");
    expect(parseRailEmptyHandleId(emptyOutId)).toBe("out");
    expect(parseRailEmptyHandleId("out")).toBeNull();

    const grownOut = planGrowOutputPort(
      [
        { id: "out", label: "输出", dataType: "text", role: "normal" },
        { id: "meta", label: "元数据", dataType: "json", role: "normal" },
      ],
      { dataType: "image" },
    );
    expect(grownOut.createdPort.id).toBe("out_image_1");
    expect(grownOut.createdPort.dataType).toBe("image");
    expect(grownOut.nextOutputs).toHaveLength(3);

    const plan = planWireConnection({
      sourceUid: "n_trigger",
      sourceLabel: "定时触发器",
      sourceType: "json",
      targetNode: {
        uid: "n_eng",
        primitive: "worker",
        overrides: {},
        lifecycle: "active",
        execMode: "active",
      },
      targetConfig: {},
      targetExistingInputs: [{ id: "in", label: "输入", dataType: "text", role: "required" }],
      targetExistingIncomingEdges: [],
      explicitTargetPortId: emptyInId,
    });
    expect(plan.ok).toBe(true);
    expect(plan.action).toBe("create_inferred");
    expect(plan.targetPort?.dataType).toBe("json");
    expect(plan.nextInputs).toHaveLength(2);
  });
});
