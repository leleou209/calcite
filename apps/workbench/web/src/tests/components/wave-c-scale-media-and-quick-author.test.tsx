import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonTransport } from "../../api/transport.ts";
import { InteractionStore } from "../../store/interaction-store.ts";
import type { LayoutEntry, Prefab, RunView, Topology } from "../../types.ts";
import {
  applySubgraphPasteToChamber,
  planSubgraphPaste,
  readSubgraphClipboard,
  serializeSubgraphSelection,
  writeSubgraphClipboard,
} from "../../units/canvas/interaction/subgraph-clipboard.ts";
import {
  CanvasFilterLensBar,
  computeCanvasLensCounts,
  matchesCanvasFilterLens,
} from "../../units/canvas/view/CanvasFilterLensBar.tsx";
import {
  collectRunMediaAssets,
  filterRunMediaAssets,
  RunMediaGalleryPane,
  type RunMediaAssetItem,
} from "../../features/resources/RunMediaGalleryPane.tsx";
import {
  detectPrefabScope,
  QuickAuthorView,
  rewritePrefabIdScope,
} from "../../units/prefab-factory/QuickAuthorView.tsx";
import {
  OPEN_ARTIFACT_FROM_UI_EVENT,
  tryHandleDirectOpenUiAction,
} from "../../features/assistant/openui-direct-actions.ts";
import type { PrefabFactoryCtx } from "../../units/prefab-factory/usePrefabFactoryCanvas.tsx";

afterEach(() => {
  cleanup();
});

function makeTopology(id = "g-src"): Topology {
  return {
    schemaVersion: 2,
    id,
    name: "Wave C Test Graph",
    profileTags: [],
    version: 3,
    maxLoopCount: 6,
    blackboard: {
      messages: { key: "messages", title: "Messages", valueType: "array", reducer: "append" },
    },
    nodes: {
      n_agent: {
        uid: "n_agent",
        primitive: "worker",
        prefabId: "builtin:agent-worker",
        overrides: { label: "Copy Agent", stateBinding: { messagesKey: "messages" } },
        lifecycle: "active",
        execMode: "active",
      },
      n_img: {
        uid: "n_img",
        primitive: "worker",
        prefabId: "builtin:media-image-gen",
        overrides: { label: "Scene Image" },
        lifecycle: "active",
        execMode: "bypass",
      },
      n_lone: {
        uid: "n_lone",
        primitive: "script",
        overrides: { label: "Orphan Script" },
        lifecycle: "active",
        execMode: "active",
      },
    },
    edges: {
      e1: { id: "e1", from: "n_agent", to: "n_img", fromPort: "out", toPort: "in", kind: "required", enabled: true },
    },
  };
}

describe("Wave C: UX-3 Subgraph Clipboard, Filter Lens, UX-5 Media Shelf & Quick Author, AI-4 Direct Actions", () => {
  it("serializes, persists, and cross-tab pastes a subgraph preserving internal edges, relative layout & blackboard slots", () => {
    const srcTopo = makeTopology("graph-a");
    const layout: Record<string, LayoutEntry> = {
      n_agent: { x: 100, y: 120, w: 240, h: 160 },
      n_img: { x: 420, y: 160, w: 240, h: 160 },
    };
    const payload = serializeSubgraphSelection(["n_agent", "n_img"], srcTopo, layout);
    expect(payload).not.toBeNull();
    expect(payload!.nodes).toHaveLength(2);
    expect(payload!.internalEdges).toHaveLength(1);
    expect(payload!.blackboardSlots.messages).toBeDefined();

    const mem = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.set(k, v); },
    };
    expect(writeSubgraphClipboard(payload!, fakeStorage)).toBe(true);
    const reloaded = readSubgraphClipboard(fakeStorage);
    expect(reloaded?.nodes).toHaveLength(2);

    const targetTopo: Topology = { ...makeTopology("graph-b"), nodes: {}, edges: {}, blackboard: {} };
    let seq = 0;
    const plan = planSubgraphPaste(reloaded!, targetTopo, { x: 200, y: 200 }, [], (p) => `${p}_${++seq}`);
    expect(plan.createdUids).toHaveLength(2);
    expect(plan.createdEdgeCount).toBe(1);
    expect(plan.addedBlackboardKeys).toEqual(["messages"]);
    const edgeOp = plan.ops.find((op) => op.op === "add_edge") as { edge?: { from?: string; to?: string } } | undefined;
    expect(edgeOp?.edge?.from).toBe(plan.uidMap.n_agent);
    expect(edgeOp?.edge?.to).toBe(plan.uidMap.n_img);
    expect(plan.positions[plan.uidMap.n_img!]?.x).toBe(520);
    expect(plan.positions[plan.uidMap.n_img!]?.y).toBe(240);

    // Also verifies chamber-internal paste
    const chamberResult = applySubgraphPasteToChamber(reloaded!, targetTopo, undefined, { x: 80, y: 80 }, (p) => `c_${p}_${++seq}`);
    expect(chamberResult.createdUids).toHaveLength(2);
    expect(chamberResult.createdEdgeCount).toBe(1);
    expect(Object.keys(chamberResult.graph.edges)).toHaveLength(1);
  });

  it("computes semantic filter lens matches & counts and renders interactive CanvasFilterLensBar", () => {
    const topo = makeTopology();
    const runView = {
      derived: true,
      runId: "r-1",
      asOfSeq: 10,
      graphId: topo.id,
      branchId: "main",
      goal: { text: "g", source: "user_supplied" },
      status: "failed",
      inputs: [],
      nodes: [{ nodeUid: "n_lone", status: "failed" }],
      decisions: [],
      acceptance: { declared: [], checked: [], unverifiable: [] },
      assurance: "ok",
      costSummary: { totalUsd: 0, totalTokens: 0, byNode: {} },
      artifacts: [],
    } as RunView;

    const counts = computeCanvasLensCounts(topo, runView, {});
    expect(counts).toEqual({ all: 3, failed: 1, bypassed: 1, unwired: 1, agent: 2, media: 1 });
    expect(matchesCanvasFilterLens("failed", topo.nodes.n_lone!, topo, runView, {})).toBe(true);
    expect(matchesCanvasFilterLens("bypassed", topo.nodes.n_img!, topo, runView, {})).toBe(true);
    expect(matchesCanvasFilterLens("unwired", topo.nodes.n_lone!, topo, runView, {})).toBe(true);

    const onSelect = vi.fn();
    render(<CanvasFilterLensBar activeLens="all" counts={counts} locale="zh-CN" onSelectLens={onSelect} />);
    fireEvent.click(screen.getByTestId("canvas-lens-chip-bypassed"));
    expect(onSelect).toHaveBeenCalledWith("bypassed");
  });

  it("aggregates, filters, A/B compares, and pins assets in RunMediaGalleryPane", () => {
    const fakeTransport = { mode: "demo", rpc: vi.fn().mockResolvedValue([]) } as unknown as DaemonTransport;
    const sampleItems: RunMediaAssetItem[] = [
      { key: "k1", runId: "run_a", graphId: "g1", nodeUid: "n1", nodeLabel: "Image A", name: "scene-a.png", uri: "media/scene-a.png", kind: "image", createdAt: 200, resolvedUrl: "data:image/png;base64,iVBORw0KGgo=" },
      { key: "k2", runId: "run_b", graphId: "g1", nodeUid: "n2", nodeLabel: "Image B", name: "scene-b.png", uri: "media/scene-b.png", kind: "image", createdAt: 100, resolvedUrl: "data:image/png;base64,iVBORw0KGgo=" },
      { key: "k3", runId: "run_b", graphId: "g1", nodeUid: "n3", nodeLabel: "Reel", name: "final.mp4", uri: "media/final.mp4", kind: "video", createdAt: 150 },
    ];
    expect(filterRunMediaAssets(sampleItems, "video", "")).toHaveLength(1);
    expect(collectRunMediaAssets([], {}, () => undefined)).toEqual([]);

    const onPin = vi.fn();
    render(<RunMediaGalleryPane transport={fakeTransport} initialItems={sampleItems} onPinAsset={onPin} />);
    fireEvent.click(screen.getByTestId("media-shelf-compare-btn-0"));
    fireEvent.click(screen.getByTestId("media-shelf-compare-btn-1"));
    expect(screen.getByTestId("media-shelf-ab-compare")).toBeTruthy();

    fireEvent.click(screen.getByTestId("media-shelf-pin-btn-0"));
    expect(onPin).toHaveBeenCalledWith(sampleItems[0]);

    fireEvent.click(screen.getByTestId("media-shelf-filter-video"));
    expect(screen.getAllByTestId(/^media-shelf-card-/)).toHaveLength(1);
  });

  it("renders QuickAuthorView with ws:*/user:* scope toggle, zero native select controls, and Shape Studio switch", () => {
    expect(detectPrefabScope("user:my-agent")).toBe("user");
    expect(rewritePrefabIdScope("ws:my-agent", "user")).toBe("user:my-agent");
    expect(rewritePrefabIdScope("user:my-agent", "ws")).toBe("ws:my-agent");

    const draft: Prefab = {
      id: "ws:story-writer",
      name: "分镜专家",
      description: "生成镜头脚本",
      category: "agent",
      icon: "sparkles",
      primitive: "worker",
      version: 1,
      builtin: false,
      defaults: { label: "分镜专家", persona: "Write shot list", tools: ["read"] },
    };
    const mutateEditableDraft = vi.fn();
    const onSwitch = vi.fn();
    const mockCtx = {
      locale: "zh-CN",
      draft,
      dirty: true,
      saving: false,
      isBuiltin: false,
      effectivePorts: {
        inputs: [{ id: "in", label: "输入", dataType: "text" }],
        outputs: [{ id: "out", label: "输出", dataType: "text" }],
      },
      exposedControls: [],
      mutateEditableDraft,
      updateDefaults: vi.fn(),
      updateExposedControls: vi.fn(),
      handleAddPort: vi.fn(),
      handleUpdatePort: vi.fn(),
      handleRemovePort: vi.fn(),
      handleCreateVariant: vi.fn(),
      handleSavePrefab: vi.fn(),
      handlePlaceOnCanvas: vi.fn(),
    } as unknown as PrefabFactoryCtx;

    const { container } = render(<QuickAuthorView ctx={mockCtx} onSwitchToShapeStudio={onSwitch} />);
    expect(container.querySelectorAll("select")).toHaveLength(0);
    fireEvent.click(screen.getByTestId("qa-scope-user"));
    expect(mutateEditableDraft).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("qa-switch-shape-studio-btn"));
    expect(onSwitch).toHaveBeenCalledTimes(1);
  });

  it("executes AI-4 direct OpenUI actions (open_blackboard, open_artifact, run_trial, confirmation-gated apply_node_params)", async () => {
    const rpc = vi.fn().mockResolvedValue({ runId: "r_trial_1" });
    const transport = { mode: "live", rpc } as unknown as DaemonTransport;
    const interactionStore = new InteractionStore();
    const ask = vi.fn();
    const confirmDialog = { ask, dialog: null };
    const topo = makeTopology("g-direct");
    const onRefresh = vi.fn().mockResolvedValue(undefined);
    const ctx = { transport, interactionStore, confirmDialog, graphId: "g-direct", topology: topo, L: (zh: string) => zh, onRefresh };

    const bbSpy = vi.fn();
    const artSpy = vi.fn();
    window.addEventListener("calcite:force-open-blackboard", bbSpy);
    window.addEventListener(OPEN_ARTIFACT_FROM_UI_EVENT, artSpy);

    expect(tryHandleDirectOpenUiAction({ action: "open_blackboard", value: "messages", state: {} }, ctx)).toBe(true);
    expect(bbSpy).toHaveBeenCalledTimes(1);

    expect(tryHandleDirectOpenUiAction({ action: "open_artifact", value: "out.md", state: {} }, ctx)).toBe(true);
    expect(artSpy).toHaveBeenCalledTimes(1);

    expect(tryHandleDirectOpenUiAction({ action: "run_trial", value: { goal: "Smoke test" }, state: {} }, ctx)).toBe(true);
    expect(rpc).toHaveBeenCalledWith("run.start", expect.objectContaining({ graphId: "g-direct", runKind: "trial" }));

    expect(
      tryHandleDirectOpenUiAction(
        { action: "apply_node_params", value: { nodeUid: "n_agent", patch: { temperature: 0.2 } }, state: {} },
        ctx,
      ),
    ).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
    const confirmOpts = ask.mock.calls[0]![0] as { onConfirm: () => Promise<void> };
    await confirmOpts.onConfirm();
    expect(rpc).toHaveBeenCalledWith(
      "graph.apply",
      expect.objectContaining({
        graphId: "g-direct",
        ops: [{ op: "patch_node_overrides", uid: "n_agent", patch: { temperature: 0.2 } }],
      }),
    );

    window.removeEventListener("calcite:force-open-blackboard", bbSpy);
    window.removeEventListener(OPEN_ARTIFACT_FROM_UI_EVENT, artSpy);
  });
});
