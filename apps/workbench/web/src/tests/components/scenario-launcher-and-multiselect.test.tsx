import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ReactFlowProvider } from "@xyflow/react";
import { describe, expect, it, vi } from "vitest";
import { EmptyCanvasLauncher } from "../../units/canvas/view/EmptyCanvasLauncher.tsx";
import { MultiSelectActionBar } from "../../units/canvas/view/MultiSelectActionBar.tsx";
import { buildScenarioMacroOps, SCENARIO_STARTERS } from "../../features/graphs/scenario-templates.ts";
import {
  buildChainWireOps,
  computeAlignDistributePositions,
  evaluateGraphReadiness,
} from "../../lib/quick-wire-priorities.ts";
import type { LayoutEntry, Prefab, Topology } from "../../types.ts";

function makeEmptyTopology(): Topology {
  return {
    id: "g_empty",
    name: "Empty",
    version: 1,
    branchId: "main",
    blackboard: {},
    nodes: {},
    edges: {},
  } as unknown as Topology;
}

describe("UX-P2-2 & UX-P2-3: EmptyCanvasLauncher, MultiSelectActionBar & Pure Planners", () => {
  it("EmptyCanvasLauncher renders 3 DeepSeek scenario cards and triggers callbacks", async () => {
    const user = userEvent.setup();
    const onInsertScenario = vi.fn(async () => {});
    const onOpenNodeLibrary = vi.fn();
    const onOpenCommandPalette = vi.fn();
    const onOpenAssistant = vi.fn();

    render(
      <EmptyCanvasLauncher
        locale="zh-CN"
        inChamber={false}
        onInsertScenario={onInsertScenario}
        onOpenNodeLibrary={onOpenNodeLibrary}
        onOpenCommandPalette={onOpenCommandPalette}
        onOpenAssistant={onOpenAssistant}
      />,
    );

    expect(SCENARIO_STARTERS.length).toBe(3);
    for (const spec of SCENARIO_STARTERS) {
      expect(screen.getByTestId(`empty-launcher-scenario-${spec.id}`)).toBeInTheDocument();
    }

    await user.click(screen.getByTestId("empty-launcher-scenario-langgraph_react_agent"));
    expect(onInsertScenario).toHaveBeenCalledWith("langgraph_react_agent");

    await user.click(screen.getByTestId("empty-launcher-add-node-btn"));
    expect(onOpenNodeLibrary).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId("empty-launcher-cmd-btn"));
    expect(onOpenCommandPalette).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId("empty-launcher-ai-btn"));
    expect(onOpenAssistant).toHaveBeenCalledTimes(1);
  });

  it("MultiSelectActionBar stays hidden for <2 nodes and exposes align/chain-wire/subflow/bypass/delete for >=2", async () => {
    const user = userEvent.setup();
    const onAlign = vi.fn();
    const onChainWire = vi.fn();
    const onWrapChamber = vi.fn();
    const onToggleBypass = vi.fn();
    const onDelete = vi.fn();

    const { rerender } = render(
      <ReactFlowProvider>
        <MultiSelectActionBar
          selectedUids={["n_1"]}
          inChamber={false}
          locale="en-US"
          onAlign={onAlign}
          onChainWire={onChainWire}
          onWrapChamber={onWrapChamber}
          onToggleBypass={onToggleBypass}
          onDelete={onDelete}
        />
      </ReactFlowProvider>,
    );
    expect(screen.queryByTestId("multiselect-action-bar")).not.toBeInTheDocument();

    rerender(
      <ReactFlowProvider>
        <MultiSelectActionBar
          selectedUids={["n_1", "n_2", "n_3"]}
          inChamber={false}
          locale="en-US"
          onAlign={onAlign}
          onChainWire={onChainWire}
          onWrapChamber={onWrapChamber}
          onToggleBypass={onToggleBypass}
          onDelete={onDelete}
        />
      </ReactFlowProvider>,
    );

    expect(screen.getByTestId("multiselect-action-bar")).toBeInTheDocument();
    await user.click(screen.getByTestId("multiselect-align-left-btn"));
    expect(onAlign).toHaveBeenCalledWith("left");
    await user.click(screen.getByTestId("multiselect-distribute-h-btn"));
    expect(onAlign).toHaveBeenCalledWith("distribute-h");
    await user.click(screen.getByTestId("multiselect-chain-wire-btn"));
    expect(onChainWire).toHaveBeenCalledTimes(1);
    await user.click(screen.getByTestId("multiselect-wrap-chamber-btn"));
    expect(onWrapChamber).toHaveBeenCalledTimes(1);
    await user.click(screen.getByTestId("multiselect-bypass-btn"));
    expect(onToggleBypass).toHaveBeenCalledTimes(1);
    await user.click(screen.getByTestId("multiselect-delete-btn"));
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it("buildScenarioMacroOps generates DeepSeek-ready LangGraph, Media Video & Diffusion topologies", () => {
    const empty = makeEmptyTopology();
    const prefabsById: Record<string, Prefab> = {};

    const lg = buildScenarioMacroOps({
      scenarioId: "langgraph_react_agent",
      anchor: { x: 100, y: 100 },
      topology: empty,
      prefabsById,
      locale: "zh-CN",
    });
    expect(lg.createdUids.length).toBeGreaterThanOrEqual(4);
    expect(lg.ops.some((op) => op.op === "upsert_blackboard_slot")).toBe(true);
    expect(
      lg.ops.some((op) => op.op === "add_edge" && (op.edge as Record<string, unknown>).kind === "return"),
    ).toBe(true);

    const media = buildScenarioMacroOps({
      scenarioId: "copy_image_to_video",
      anchor: { x: 100, y: 100 },
      topology: empty,
      prefabsById,
      locale: "en-US",
    });
    expect(media.createdUids.length).toBeGreaterThanOrEqual(4);

    const diff = buildScenarioMacroOps({
      scenarioId: "supervised_diffusion_swarm",
      anchor: { x: 100, y: 100 },
      topology: empty,
      prefabsById,
      locale: "en-US",
    });
    expect(diff.createdUids.length).toBeGreaterThanOrEqual(5);
  });

  it("computeAlignDistributePositions, buildChainWireOps & evaluateGraphReadiness behave deterministically", () => {
    const positions: Record<string, LayoutEntry> = {
      a: { x: 300, y: 80, w: 200, h: 100 },
      b: { x: 100, y: 40, w: 200, h: 100 },
      c: { x: 600, y: 200, w: 200, h: 100 },
    };
    const aligned = computeAlignDistributePositions(["a", "b", "c"], positions, "top");
    expect(aligned.a!.y).toBe(40);
    expect(aligned.c!.y).toBe(40);

    const topo = {
      ...makeEmptyTopology(),
      nodes: {
        b: { uid: "b", lifecycle: "active", overrides: { label: "B", ports: { outputs: [{ id: "out", label: "Out", dataType: "text" }] } } },
        a: { uid: "a", lifecycle: "active", overrides: { label: "A", ports: { inputs: [{ id: "in", label: "In", dataType: "text" }], outputs: [{ id: "out", label: "Out", dataType: "text" }] } } },
        c: { uid: "c", lifecycle: "active", overrides: { label: "C", stepMode: "single_turn", stateBinding: { messagesKey: "messages" }, ports: { inputs: [{ id: "in", label: "In", dataType: "text" }] } } },
      },
      edges: {},
    } as unknown as Topology;

    let edgeCounter = 0;
    const wireOps = buildChainWireOps(["a", "b", "c"], topo, positions, {}, () => `e_chain_${++edgeCounter}`);
    expect(wireOps.length).toBe(2);
    expect((wireOps[0]!.edge as Record<string, unknown>).from).toBe("b");
    expect((wireOps[0]!.edge as Record<string, unknown>).to).toBe("a");
    expect((wireOps[1]!.edge as Record<string, unknown>).from).toBe("a");
    expect((wireOps[1]!.edge as Record<string, unknown>).to).toBe("c");

    const issues = evaluateGraphReadiness({
      topology: topo,
      prefabsById: {},
      models: [],
      locale: "en-US",
    });
    expect(issues.some((i) => i.actionKind === "open_blackboard")).toBe(true);
  });
});
