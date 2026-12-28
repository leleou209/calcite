import "../../units/node/node-unit-views.tsx";
import { fireEvent, render, screen } from "@testing-library/react";
import { ReactFlowProvider } from "@xyflow/react";
import { describe, expect, it, vi } from "vitest";
import { NodeCardShell } from "../../units/node/NodeCardShell.tsx";
import { ScrubBarControl } from "../../units/node/ScrubBarControl.tsx";
import { GeometryGridSculptor } from "../../units/prefab-factory/GeometryGridSculptor.tsx";
import { PrefabLiveLabBar } from "../../units/prefab-factory/PrefabLiveLabBar.tsx";
import { StageGeometryEditorOverlay } from "../../units/prefab-factory/StageGeometryEditorOverlay.tsx";
import { buildSinglePrefabPreviewNode } from "../../lib/factory-flow-bridge.ts";
import { compileNodeGeometry, createMoldBlueprint } from "../../units/node/geometry/index.ts";
import type { CalciteFlowNodeData } from "../../units/node/node-card-types.ts";
import type { NodeGeometryBlueprint, Prefab } from "../../types.ts";

function makeV2NodeData(overrides: Partial<CalciteFlowNodeData> = {}): CalciteFlowNodeData {
  return {
    uid: "n_v2_demo",
    primitive: "worker",
    nodeClass: "agent",
    category: "worker",
    label: "凸字双翼专家",
    roleLabel: "执行 · AI 节点",
    model: "gemini-2.5-pro",
    rounds: 0,
    tools: 2,
    summary: "支持自由白模、小方框 Logo 槽位与整行拖拽微参。",
    summaryFull: "支持自由白模、小方框 Logo 槽位与整行拖拽微参。",
    attachments: [],
    runState: "ready",
    statusLabel: "就绪",
    diffState: "none",
    selected: false,
    archived: false,
    pinned: false,
    mode: "studio",
    resizable: true,
    customSized: false,
    showModel: true,
    shape: "card",
    orientation: 0,
    mediaRotation: 0,
    geometry: createMoldBlueprint("convex-wing"),
    exposedControls: [
      { key: "temperature", label: "温度", type: "slider", min: 0, max: 2, step: 0.1, defaultValue: 0.7, socketable: true },
      { key: "maxTokens", label: "上限", type: "number", min: 100, max: 8000, step: 100, defaultValue: 2000, unit: "tok", socketable: true },
    ],
    paramValues: { temperature: 0.7, maxTokens: 2000 },
    ...overrides,
  };
}

describe("Node v2 Dual-Pass Geometry, Square Logo Sockets & ComfyUI ScrubBar", () => {
  it("renders dual-pass NodeGeometrySurface in shaded and clay modes with square logo sockets", () => {
    const { container, rerender } = render(
      <ReactFlowProvider>
        <NodeCardShell id="n_v2_demo" data={makeV2NodeData({ renderPass: "shaded" })} />
      </ReactFlowProvider>,
    );

    const surface = screen.getByTestId("node-geometry-surface");
    expect(surface.getAttribute("data-render-pass")).toBe("shaded");
    expect(container.querySelectorAll(".calcite-socket-box .calcite-socket-logo").length).toBeGreaterThanOrEqual(2);

    rerender(
      <ReactFlowProvider>
        <NodeCardShell
          id="n_v2_demo"
          data={makeV2NodeData({ renderPass: "clay", showGeometryCoordinates: true })}
        />
      </ReactFlowProvider>,
    );
    const claySurface = screen.getByTestId("node-geometry-surface");
    expect(claySurface.getAttribute("data-render-pass")).toBe("clay");
    expect(container.querySelector(".calcite-geo-clay-overlay")).not.toBeNull();
    expect(container.querySelector(".calcite-geo-ruler")).not.toBeNull();
  });

  it("supports ScrubBar horizontal drag, Shift fine scrub, click-to-type with IME guard, and steppers", () => {
    const onCommit = vi.fn();
    render(
      <ScrubBarControl
        control={{ key: "temp", label: "温度", type: "slider", min: 0, max: 2, step: 0.1, defaultValue: 0.7 }}
        value={0.7}
        mode="slider"
        locale="zh-CN"
        onCommit={onCommit}
      />,
    );

    // 1. Stepper › increments by 0.1
    fireEvent.click(screen.getByTestId("exposed-control-inc-temp"));
    expect(onCommit).toHaveBeenLastCalledWith(0.8);

    // 2. Stepper ‹ decrements by 0.1
    fireEvent.click(screen.getByTestId("exposed-control-dec-temp"));
    expect(onCommit).toHaveBeenLastCalledWith(0.7);

    // 3. Horizontal pointer drag scrubs value
    const bar = screen.getByTestId("exposed-control-scrub-temp");
    fireEvent.pointerDown(bar, { button: 0, clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(bar, { clientX: 180, pointerId: 1 });
    fireEvent.pointerUp(bar, { clientX: 180, pointerId: 1 });
    expect(onCommit.mock.calls.at(-1)?.[0]).toBeGreaterThan(0.7);

    // 4. Click enters inline numeric edit; IME composition Enter must NOT commit prematurely
    fireEvent.pointerDown(bar, { button: 0, clientX: 100, pointerId: 2 });
    fireEvent.pointerUp(bar, { clientX: 101, pointerId: 2 });
    const input = screen.getByTestId("exposed-control-input-temp") as HTMLInputElement;
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "1.4" } });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    // Still editing while composing
    expect(screen.queryByTestId("exposed-control-input-temp")).not.toBeNull();
    fireEvent.compositionEnd(input, { target: { value: "1.4" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onCommit).toHaveBeenLastCalledWith(1.4);
  });

  it("toggles Param -> Input Socket and mounts dynamic param:<key> square socket on the node perimeter", () => {
    const onToggleParamSocket = vi.fn();
    const { container, rerender } = render(
      <ReactFlowProvider>
        <NodeCardShell
          id="n_v2_demo"
          data={makeV2NodeData({
            onUpdateExposedControl: vi.fn(),
            onToggleParamSocket,
          })}
        />
      </ReactFlowProvider>,
    );

    // Click Param -> Socket button
    fireEvent.click(screen.getByTestId("exposed-control-socketize-temperature"));
    expect(onToggleParamSocket).toHaveBeenCalledWith("n_v2_demo", "temperature");

    // Re-render with socketizedParams=["temperature"]
    rerender(
      <ReactFlowProvider>
        <NodeCardShell
          id="n_v2_demo"
          data={makeV2NodeData({
            socketizedParams: ["temperature"],
            onUpdateExposedControl: vi.fn(),
            onToggleParamSocket,
          })}
        />
      </ReactFlowProvider>,
    );
    expect(screen.getByTestId("exposed-control-socketized-pill-temperature")).toBeTruthy();
    const paramSocket = container.querySelector('[data-port-param="true"]');
    expect(paramSocket).not.toBeNull();
  });

  it("sculpts custom grid geometry in GeometryGridSculptor via dropdowns with symmetry and island protection", () => {
    const onChange = vi.fn();
    render(
      <GeometryGridSculptor
        locale="zh-CN"
        geometry={createMoldBlueprint("rect")}
        fallbackShape="card"
        fallbackW={252}
        fallbackH={140}
        isBuiltin={false}
        onChangeGeometry={onChange}
      />,
    );

    // 1. Switch to SD Card mold via Base Mold dropdown
    expect(screen.getByTestId("pf-mold-select").getAttribute("data-value")).toBe("rect");
    fireEvent.click(screen.getByTestId("pf-mold-select"));
    const sdOption = document.querySelector('[data-option-value="sd-card"]') as HTMLElement | null;
    expect(sdOption).not.toBeNull();
    fireEvent.click(sdOption!);
    const sdBp = onChange.mock.calls.at(-1)?.[0] as NodeGeometryBlueprint;
    expect(sdBp.moldId).toBe("sd-card");
    expect(sdBp.cells.some((c) => c.chamfer === "tr")).toBe(true);

    // 2. Toggle an elastic column
    fireEvent.click(screen.getByTestId("pf-elastic-col-2"));
    const elasticBp = onChange.mock.calls.at(-1)?.[0] as NodeGeometryBlueprint;
    expect(elasticBp.elasticCols).toContain(2);

    // 3. Switch to 45° chamfer brush via Brush dropdown & click corner cell (0,0)
    fireEvent.click(screen.getByTestId("pf-sculpt-tool-select"));
    const chamferOption = document.querySelector('[data-option-value="chamfer"]') as HTMLElement | null;
    expect(chamferOption).not.toBeNull();
    fireEvent.click(chamferOption!);
    fireEvent.click(screen.getByTestId("pf-sculpt-cell-0-0"));
    const chamferBp = onChange.mock.calls.at(-1)?.[0] as NodeGeometryBlueprint;
    expect(chamferBp.cells.filter((c) => c.chamfer).length).toBeGreaterThanOrEqual(1);
  });

  it("drives 6-state live lab preview and elastic port stress-testing via buildSinglePrefabPreviewNode", () => {
    const draft: Prefab = {
      id: "ws:test-convex",
      name: "测试凸字节点",
      description: "双翼节点",
      category: "agent",
      icon: "wrench",
      primitive: "worker",
      version: 1,
      builtin: false,
      presentation: { geometry: createMoldBlueprint("convex-wing") },
      defaults: {
        label: "测试凸字节点",
        exposedControls: [
          { key: "temp", label: "温度", type: "slider", min: 0, max: 2, step: 0.1, defaultValue: 0.7, socketable: true },
        ],
      },
    };
    const base = buildSinglePrefabPreviewNode(draft, { [draft.id]: draft }, {
      renderPass: "clay",
      showGeometryCoordinates: true,
      runStateOverride: "running",
      selectedOverride: true,
    });
    expect(base.flowData.renderPass).toBe("clay");
    expect(base.flowData.runState).toBe("running");
    expect(base.flowData.selected).toBe(true);

    const stressed = buildSinglePrefabPreviewNode(draft, { [draft.id]: draft }, {
      extraSimInputCount: 5,
      socketizedParams: ["temp"],
    });
    expect(stressed.height).toBeGreaterThan(base.height);

    const setLabViewMode = vi.fn();
    const setLabRunState = vi.fn();
    const setLabExtraInPorts = vi.fn();
    render(
      <PrefabLiveLabBar
        locale="zh-CN"
        labViewMode="shaded"
        setLabViewMode={setLabViewMode}
        labRunState="ready"
        setLabRunState={setLabRunState}
        labSelected={false}
        setLabSelected={vi.fn()}
        labExecMode="active"
        setLabExecMode={vi.fn()}
        labCollapsed={false}
        setLabCollapsed={vi.fn()}
        labShowSimWires={false}
        setLabShowSimWires={vi.fn()}
        labExtraInPorts={0}
        setLabExtraInPorts={setLabExtraInPorts}
      />,
    );
    fireEvent.click(screen.getByTestId("pf-lab-pass-select"));
    const splitOpt = document.querySelector('[data-option-value="split"]') as HTMLElement | null;
    expect(splitOpt).not.toBeNull();
    fireEvent.click(splitOpt!);
    expect(setLabViewMode).toHaveBeenCalledWith("split");

    fireEvent.click(screen.getByTestId("pf-lab-state-select"));
    const runOpt = document.querySelector('[data-option-value="running"]') as HTMLElement | null;
    expect(runOpt).not.toBeNull();
    fireEvent.click(runOpt!);
    expect(setLabRunState).toHaveBeenCalledWith("running");

    expect(screen.getByTestId("pf-lab-sim-menu-btn")).toBeTruthy();
  });

  it("keeps 1:1 Clay vs Shaded pixel geometry and outer-edge socket alignment for legacy prefabs without explicit geometry", () => {
    const httpLikePrefab: Prefab = {
      id: "builtin:sys-http",
      name: "HTTP 请求格",
      description: "确定性发起 HTTP 请求",
      category: "control",
      icon: "globe",
      primitive: "script",
      version: 1,
      builtin: true,
      defaults: {
        label: "HTTP 请求格",
        script: { runtime: "system", systemOp: "http_request", command: "" },
        ports: {
          inputs: [{ id: "in", label: "输入", dataType: "any" }],
          outputs: [
            { id: "json", label: "JSON", dataType: "json" },
            { id: "text", label: "文本", dataType: "text" },
          ],
        },
      },
    };
    const clay = buildSinglePrefabPreviewNode(httpLikePrefab, { [httpLikePrefab.id]: httpLikePrefab }, {
      renderPass: "clay",
      alwaysCompileGeometry: true,
      showGeometryCoordinates: true,
    });
    const shaded = buildSinglePrefabPreviewNode(httpLikePrefab, { [httpLikePrefab.id]: httpLikePrefab }, {
      renderPass: "shaded",
      alwaysCompileGeometry: true,
    });

    expect(clay.compiledGeometry).toBeDefined();
    expect(shaded.compiledGeometry).toBeDefined();
    expect(clay.width).toBe(shaded.width);
    expect(clay.height).toBe(shaded.height);
    expect(clay.compiledGeometry!.outlinePath).toBe(shaded.compiledGeometry!.outlinePath);
    expect(clay.compiledGeometry!.sockets).toEqual(shaded.compiledGeometry!.sockets);
    // 一体焊接轨槽模式下，右侧两个输出端口应严丝合缝嵌在右轨中心，且 Clay ↔ Shaded 1:1 零漂移
    expect(clay.compiledGeometry!.mode).toBe("welded");
    const outSockets = clay.compiledGeometry!.sockets.filter((s) => s.direction === "out");
    expect(outSockets.length).toBe(2);
    const rightRailW = clay.compiledGeometry!.weldedBody?.rightRailWidth ?? 34;
    for (const sock of outSockets) {
      expect(sock.inRailSlot).toBe(true);
      expect(sock.x).toBe(clay.width - rightRailW / 2);
    }
  });

  it("supports on-stage Pen connect-the-dots drawing, vertex dragging, and edge midpoint splitting", () => {
    const baseGeo = createMoldBlueprint("rect");
    const compiled = compileNodeGeometry(baseGeo);
    const editableDraft: Prefab = {
      id: "ws:pen-demo",
      name: "手绘节点",
      description: "",
      category: "agent",
      icon: "wrench",
      primitive: "worker",
      version: 1,
      builtin: false,
      presentation: { geometry: baseGeo },
      defaults: { label: "手绘节点" },
    };
    const onCommitGeometry = vi.fn();
    const onFinishPenTool = vi.fn();

    // 1. Select mode: click edge midpoint '+' to insert a new vertex
    const { rerender } = render(
      <StageGeometryEditorOverlay
        locale="zh-CN"
        tool="select"
        geometry={baseGeo}
        compiledGeometry={compiled}
        stageZoom={1}
        snapStep={0.5}
        onEnsureEditable={() => editableDraft}
        onCommitGeometry={onCommitGeometry}
        onFinishPenTool={onFinishPenTool}
        onCancelPenTool={vi.fn()}
      />,
    );
    fireEvent.pointerDown(screen.getByTestId("pf-stage-edge-mid-0"), { button: 0, clientX: 120, clientY: 0 });
    fireEvent.pointerUp(window);
    const splitGeo = onCommitGeometry.mock.calls.at(-1)?.[0] as NodeGeometryBlueprint;
    expect(splitGeo.mode).toBe("polygon");
    expect(splitGeo.vertices?.length).toBe(5);

    // 2. Pen mode: click 4 grid points on SVG board + click Close Shape
    rerender(
      <StageGeometryEditorOverlay
        locale="zh-CN"
        tool="pen"
        geometry={baseGeo}
        compiledGeometry={compiled}
        stageZoom={1}
        snapStep={1}
        onEnsureEditable={() => editableDraft}
        onCommitGeometry={onCommitGeometry}
        onFinishPenTool={onFinishPenTool}
        onCancelPenTool={vi.fn()}
      />,
    );
    const board = screen.getByTestId("pf-pen-board-svg");
    const boardW = Number(board.getAttribute("width"));
    const boardH = Number(board.getAttribute("height"));
    vi.spyOn(board, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: boardW,
      bottom: boardH,
      width: boardW,
      height: boardH,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const pts: Array<[number, number]> = [
      [56, 56],
      [280, 56],
      [336, 140],
      [280, 224],
      [56, 224],
    ];
    for (const [cx, cy] of pts) {
      fireEvent.pointerMove(board, { clientX: cx, clientY: cy });
      fireEvent.pointerDown(board, { button: 0, clientX: cx, clientY: cy });
    }
    fireEvent.click(screen.getByTestId("pf-pen-finish-btn"));
    const penGeo = onCommitGeometry.mock.calls.at(-1)?.[0] as NodeGeometryBlueprint;
    expect(penGeo.mode).toBe("polygon");
    expect(penGeo.vertices?.length).toBe(5);
    expect(onFinishPenTool).toHaveBeenCalledTimes(1);
  });
});
