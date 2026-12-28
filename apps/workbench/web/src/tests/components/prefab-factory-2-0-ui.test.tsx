import "../../units/node/node-unit-views.tsx";
import { fireEvent, render, screen } from "@testing-library/react";
import { ReactFlowProvider } from "@xyflow/react";
import { describe, expect, it, vi } from "vitest";
import { NodeCardShell } from "../../units/node/NodeCardShell.tsx";
import { InspectorScrubField, InspectorSwitch } from "../../units/prefab-factory/InspectorScrubField.tsx";
import { PrefabLiveLabBar } from "../../units/prefab-factory/PrefabLiveLabBar.tsx";
import { StageGeometryEditorOverlay } from "../../units/prefab-factory/StageGeometryEditorOverlay.tsx";
import { SidebarNodesTree } from "../../components/SidebarNodesTree.tsx";
import { CanvasNodeLibraryDrawer } from "../../units/canvas/view/CanvasNodeLibraryDrawer.tsx";
import type { FlowCanvasCtx } from "../../units/canvas/view/canvas-ctx-type.ts";
import { ResourceMultiTreePane } from "../../features/resources/ResourceTreePane.tsx";
import { compileNodeGeometry, createWeldedCartridgeBlueprint } from "../../units/node/geometry/index.ts";
import type { CalciteFlowNodeData } from "../../units/node/node-card-types.ts";
import type { MountEntry, Prefab } from "../../types.ts";

function makeBridgedNodeData(overrides: Partial<CalciteFlowNodeData> = {}): CalciteFlowNodeData {
  return {
    uid: "n_bridged_demo",
    primitive: "worker",
    nodeClass: "agent",
    category: "worker",
    label: "分体桥接专家",
    roleLabel: "执行 · AI 节点",
    model: "gemini-2.5-pro",
    rounds: 0,
    tools: 2,
    summary: "分体桥接轨翼与清晰连接暗示。",
    summaryFull: "分体桥接轨翼与清晰连接暗示。",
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
    geometry: createWeldedCartridgeBlueprint({ bodyWidth: 236, bodyHeight: 156 }),
    ...overrides,
  };
}

describe("Prefab Factory 2.0 UI: Bridged Wing-Rails, ScrubField, Semantic Handles & LabBar", () => {
  it("renders Bridged Modular Wing-Rails with separated pods, structural braces, and per-port connector pins", () => {
    const { container } = render(
      <ReactFlowProvider>
        <NodeCardShell id="n_bridged_demo" data={makeBridgedNodeData()} />
      </ReactFlowProvider>,
    );
    const surface = screen.getByTestId("node-geometry-surface");
    expect(surface.getAttribute("data-rail-style")).toBe("bridged");
    expect(container.querySelectorAll(".calcite-geo-bridge-brace").length).toBeGreaterThanOrEqual(1);
    expect(container.querySelectorAll(".calcite-geo-bridge-pin").length).toBeGreaterThanOrEqual(2);
    expect(container.querySelectorAll(".calcite-geo-rail-pod").length).toBeGreaterThanOrEqual(1);
  });

  it("supports InspectorScrubField drag, Shift fine mode, steppers, IME-safe inline edit, and stretchy InspectorSwitch", () => {
    const onChange = vi.fn();
    const { container } = render(
      <div>
        <InspectorScrubField
          label="主体宽"
          value={240}
          min={160}
          max={480}
          step={4}
          unit="px"
          testId="pf-test-scrub"
          onChange={onChange}
        />
        <InspectorSwitch checked={false} label="常显端口名" testId="pf-test-switch" onCheckedChange={vi.fn()} />
      </div>,
    );

    const field = screen.getByTestId("pf-test-scrub");
    // Stepper + (fires immediately on pointerDown with long-press acceleration)
    const incBtn = field.querySelector(".pf-scrub-step.is-inc") as HTMLElement;
    expect(incBtn).not.toBeNull();
    fireEvent.pointerDown(incBtn, { button: 0, pointerId: 10 });
    fireEvent.pointerUp(incBtn, { button: 0, pointerId: 10 });
    expect(onChange).toHaveBeenLastCalledWith(244);

    // Drag scrub
    const track = field.querySelector(".pf-scrub-body") as HTMLElement;
    fireEvent.pointerDown(track, { button: 0, clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(track, { clientX: 160, pointerId: 1 });
    fireEvent.pointerUp(track, { clientX: 160, pointerId: 1 });
    expect(onChange.mock.calls.at(-1)?.[0]).toBeGreaterThan(240);

    // Click enters inline edit with IME guard
    fireEvent.pointerDown(track, { button: 0, clientX: 100, pointerId: 2 });
    fireEvent.pointerUp(track, { clientX: 100, pointerId: 2 });
    const input = field.querySelector("input") as HTMLInputElement;
    expect(input).not.toBeNull();
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "312" } });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    // Still open during IME composition
    expect(field.querySelector("input")).not.toBeNull();
    fireEvent.compositionEnd(input, { target: { value: "312" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith(312);

    // Stretchy Switch role & press state
    const sw = screen.getByTestId("pf-test-switch");
    expect(sw.getAttribute("role")).toBe("switch");
    expect(sw.getAttribute("aria-checked")).toBe("false");
  });

  it("hides destructive polygon vertices in welded/bridged mode and exposes shoulder diamonds + Figma corner-radius dot", () => {
    const bp = createWeldedCartridgeBlueprint({ bodyWidth: 236, bodyHeight: 156, shoulderDrop: 0 });
    const compiled = compileNodeGeometry(bp, {
      sockets: [
        { portId: "in_1", direction: "in", dataType: "text" },
        { portId: "out_1", direction: "out", dataType: "text" },
      ],
    });
    const editableDraft: Prefab = {
      id: "ws:bridged-test",
      name: "桥接测试",
      description: "",
      category: "agent",
      icon: "wrench",
      primitive: "worker",
      version: 1,
      builtin: false,
      presentation: { geometry: bp },
      defaults: { label: "桥接测试" },
    };
    const { container } = render(
      <StageGeometryEditorOverlay
        locale="zh-CN"
        tool="select"
        geometry={bp}
        compiledGeometry={compiled}
        stageZoom={1}
        snapStep={0.5}
        cornerRadius={10}
        onCommitCornerRadius={vi.fn()}
        onEnsureEditable={() => editableDraft}
        onCommitGeometry={vi.fn()}
        onFinishPenTool={vi.fn()}
        onCancelPenTool={vi.fn()}
      />,
    );

    expect(container.querySelectorAll('[data-testid^="pf-stage-vertex-"]').length).toBe(0);
    expect(screen.getByTestId("pf-stage-shoulder-left")).toBeTruthy();
    expect(screen.getByTestId("pf-stage-shoulder-right")).toBeTruthy();
    expect(screen.getByTestId("pf-stage-radius-handle")).toBeTruthy();
  });

  it("supports output stress ports and +Port dropdown in PrefabLiveLabBar", () => {
    const setLabExtraOutPorts = vi.fn();
    const onQuickAddPort = vi.fn();
    render(
      <PrefabLiveLabBar
        locale="zh-CN"
        labViewMode="shaded"
        setLabViewMode={vi.fn()}
        labRunState="ready"
        setLabRunState={vi.fn()}
        labSelected={false}
        setLabSelected={vi.fn()}
        labExecMode="active"
        setLabExecMode={vi.fn()}
        labCollapsed={false}
        setLabCollapsed={vi.fn()}
        labShowSimWires={false}
        setLabShowSimWires={vi.fn()}
        labExtraInPorts={0}
        setLabExtraInPorts={vi.fn()}
        labExtraOutPorts={2}
        setLabExtraOutPorts={setLabExtraOutPorts}
        onQuickAddPort={onQuickAddPort}
      />,
    );

    expect(screen.getByTestId("pf-lab-add-port-menu-btn")).toBeTruthy();
    expect(screen.getByTestId("pf-lab-sim-menu-btn").textContent).toContain("(1)");
  });

  it("cleanly separates Interact mode from Edit mode in PrefabLiveLabBar and StageGeometryEditorOverlay", () => {
    const bp = createWeldedCartridgeBlueprint({ bodyWidth: 236, bodyHeight: 156 });
    const compiled = compileNodeGeometry(bp, {
      sockets: [
        { portId: "in_1", direction: "in", dataType: "text" },
        { portId: "out_1", direction: "out", dataType: "text" },
      ],
    });
    const editableDraft: Prefab = {
      id: "ws:mode-test",
      name: "模式测试",
      description: "",
      category: "agent",
      icon: "wrench",
      primitive: "worker",
      version: 1,
      builtin: false,
      presentation: { geometry: bp },
      defaults: { label: "模式测试" },
    };
    const { container } = render(
      <div>
        <PrefabLiveLabBar
          locale="zh-CN"
          stageTool="interact"
          setStageTool={vi.fn()}
          labViewMode="shaded"
          setLabViewMode={vi.fn()}
          labRunState="ready"
          setLabRunState={vi.fn()}
          labSelected={false}
          setLabSelected={vi.fn()}
          labExecMode="active"
          setLabExecMode={vi.fn()}
          labCollapsed={false}
          setLabCollapsed={vi.fn()}
          labShowSimWires={false}
          setLabShowSimWires={vi.fn()}
          labExtraInPorts={0}
          setLabExtraInPorts={vi.fn()}
          onQuickAddPort={vi.fn()}
          onSetSymmetry={vi.fn()}
        />
        <StageGeometryEditorOverlay
          locale="zh-CN"
          tool="interact"
          geometry={bp}
          compiledGeometry={compiled}
          stageZoom={1}
          snapStep={0.5}
          onEnsureEditable={() => editableDraft}
          onCommitGeometry={vi.fn()}
          onFinishPenTool={vi.fn()}
          onCancelPenTool={vi.fn()}
        />
      </div>,
    );

    expect(screen.getByTestId("pf-live-lab-bar").getAttribute("data-stage-mode")).toBe("interact");
    expect(screen.queryByTestId("pf-lab-sculpt-menu-btn")).toBeNull();
    expect(screen.queryByTestId("pf-lab-add-port-menu-btn")).toBeNull();
    expect(container.querySelector('[data-testid="pf-stage-editor-svg"]')).toBeNull();
  });

  it("renders SidebarNodesTree dual-tree mirror (项目预制件 on top, 内置预制件 below, badges & factory edit callback)", () => {
    const onPlacePrefab = vi.fn();
    const onOpenFactoryTab = vi.fn();
    const onOpenInFactory = vi.fn();
    const prefabs: Prefab[] = [
      {
        id: "builtin:agent",
        name: "通用助手",
        description: "内置 AI 角色",
        category: "agent",
        icon: "bot",
        primitive: "worker",
        version: 1,
        builtin: true,
        defaults: { label: "通用助手" },
      },
      {
        id: "ws:my-subflow",
        name: "精修子流程",
        description: "自定义内联子流程",
        category: "custom",
        icon: "chamber",
        primitive: "subgraph",
        assetKind: "chamber",
        version: 1,
        builtin: false,
        defaults: { label: "精修子流程", subgraph: { mode: "chamber", targetGraphId: "", inputMap: {}, outputMap: {} } },
      },
      {
        id: "ws:my-pack",
        name: "写审组合",
        description: "自定义节点包",
        category: "custom",
        icon: "package",
        primitive: "worker",
        assetKind: "pack",
        version: 1,
        builtin: false,
        defaults: { label: "写审组合" },
        pack: { nodes: [], edges: [] },
      },
      {
        id: "ws:my-variant",
        name: "定制助手",
        description: "继承内置助手",
        category: "custom",
        icon: "bot",
        primitive: "worker",
        extendsPrefabId: "builtin:agent",
        version: 1,
        builtin: false,
        defaults: { label: "定制助手" },
      },
    ];

    const { container } = render(
      <SidebarNodesTree
        prefabs={prefabs}
        locale="zh-CN"
        onPlacePrefab={onPlacePrefab}
        onOpenFactoryTab={onOpenFactoryTab}
        onOpenInFactory={onOpenInFactory}
      />,
    );

    expect(screen.getByTestId("sidebar-project-prefabs-toggle").textContent).toContain("项目预制件 (3)");
    expect(screen.getByTestId("sidebar-builtin-prefabs-toggle").textContent).toContain("内置预制件 (1)");
    expect(screen.getByTestId("sidebar-badge-chamber").textContent).toBe("子流程");
    expect(screen.getByTestId("sidebar-badge-pack").textContent).toBe("节点包");
    expect(screen.getByTestId("sidebar-badge-variant").textContent).toBe("变体");
    expect(container.querySelector('[data-testid="sidebar-builtin-category-chips"] [data-group-key="custom"]')).toBeNull();

    fireEvent.click(screen.getByTestId("sidebar-project-factory-link"));
    expect(onOpenFactoryTab).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("sidebar-node-edit-ws:my-subflow"));
    expect(onOpenInFactory).toHaveBeenCalledWith("ws:my-subflow");

    // Empty custom state shows single quiet muted hint
    const emptyRender = render(
      <SidebarNodesTree
        prefabs={prefabs.filter((p) => p.builtin)}
        locale="zh-CN"
        onPlacePrefab={vi.fn()}
        onOpenFactoryTab={vi.fn()}
      />,
    );
    expect(emptyRender.getByTestId("sidebar-project-prefabs-empty").textContent).toBe(
      "暂无 · 在工厂保存后可跨产线复用",
    );
  });

  it("renders ResourceMultiTreePane with real folder name, 项目目录 nature badge, disk location, @workspace pill and 外部挂载 divider", () => {
    const roots: MountEntry[] = [
      { alias: "workspace", label: "当前工作区", path: "/demo/proj", kind: "folder", access: "readwrite", enabled: true, addedAt: 0 },
      { alias: "assets", label: "外部素材", path: "/demo/assets", kind: "media", access: "readonly", enabled: true, addedAt: 0 },
    ];
    render(
      <ResourceMultiTreePane
        L={(zh) => zh}
        allRoots={roots}
        expandedRoots={{ workspace: false, assets: false }}
        expandedDirs={{}}
        selectedAlias="workspace"
        treeCache={{}}
        hasActiveFilter={false}
        filterAndSort={(list) => list}
        childEntries={() => []}
        toggleRoot={vi.fn()}
        mountMenu={() => []}
        resetFilters={vi.fn()}
        onDragStart={vi.fn()}
        openEntry={vi.fn(async () => undefined)}
      />,
    );

    expect(screen.getByTestId("resource-workspace-title").textContent).toBe("proj");
    expect(screen.getByTestId("res-mount-nature-workspace").textContent).toBe("项目目录");
    expect(screen.getByTestId("res-mount-location-workspace").textContent).toBe("/demo/proj");
    expect(screen.getByTestId("resource-workspace-alias-pill").textContent).toBe("@workspace");
    expect(screen.getByTestId("res-mount-name-assets").textContent).toBe("外部素材");
    expect(screen.getByTestId("res-mount-nature-assets").textContent).toBe("外部目录");
    expect(screen.getByTestId("res-mount-location-assets").textContent).toBe("/demo/assets");
    expect(screen.getByTestId("resource-external-mounts-label").textContent).toContain("外部挂载");
  });

  it("renders CanvasNodeLibraryDrawer dual-tree mirror with 工厂 button, 项目预制件 on top, 内置预制件 below, and 子流程 badge", () => {
    const onOpenInFactory = vi.fn();
    const setLibraryOpen = vi.fn();
    const prefabs: Prefab[] = [
      {
        id: "builtin:agent",
        name: "通用助手",
        description: "内置 AI 角色",
        category: "agent",
        icon: "bot",
        primitive: "worker",
        version: 1,
        builtin: true,
        defaults: { label: "通用助手" },
      },
      {
        id: "ws:custom-subflow",
        name: "质检子流程",
        description: "复用质检流程",
        category: "custom",
        icon: "chamber",
        primitive: "subgraph",
        assetKind: "chamber",
        version: 1,
        builtin: false,
        defaults: { label: "质检子流程", subgraph: { mode: "chamber", targetGraphId: "", inputMap: {}, outputMap: {} } },
      },
    ];
    const mockCtx = {
      libraryOpen: true,
      setLibraryOpen,
      libraryQuery: "",
      setLibraryQuery: vi.fn(),
      libraryCategory: "all",
      setLibraryCategory: vi.fn(),
      prefabs,
      addPrefab: vi.fn(async () => undefined),
      locale: "zh-CN",
      props: { onOpenInFactory },
      quickRunOpen: false,
      setQuickRunOpen: vi.fn(),
      quickRunGoal: "",
      setQuickRunGoal: vi.fn(),
      quickRunBudget: "",
      setQuickRunBudget: vi.fn(),
      quickRunBusy: false,
      submitQuickRun: vi.fn(async () => undefined),
      topology: { name: "测试产线" },
    } as unknown as FlowCanvasCtx;

    const { container } = render(<CanvasNodeLibraryDrawer ctx={mockCtx} />);
    expect(screen.getByTestId("flow-node-library-search")).toBeTruthy();
    expect(screen.getByTestId("node-library-project-toggle").textContent).toContain("项目预制件");
    expect(screen.getByTestId("node-library-builtin-toggle").textContent).toContain("内置预制件");
    const chamberBadge = screen.getByTestId("palette-badge-chamber");
    expect(chamberBadge.textContent).toBe("子流程");
    expect(chamberBadge.getAttribute("title")).toBe("内联子流程（同步跟随预制件）");
    expect(container.querySelector('[data-testid="palette-category-chip"][data-group-key="custom"]')).toBeNull();

    fireEvent.click(screen.getByTestId("node-library-open-factory-btn"));
    expect(onOpenInFactory).toHaveBeenCalledWith("");
    expect(setLibraryOpen).toHaveBeenCalledWith(false);

    fireEvent.click(screen.getByTestId("node-library-edit-ws:custom-subflow"));
    expect(onOpenInFactory).toHaveBeenCalledWith("ws:custom-subflow");
  });
});
