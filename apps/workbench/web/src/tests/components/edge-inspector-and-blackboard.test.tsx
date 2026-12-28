import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { DaemonTransport } from "../../api/transport.ts";
import { EdgeInspectorView } from "../../units/inspector/sections/EdgeInspectorView.tsx";
import { BlackboardSchemaDrawer } from "../../units/canvas/view/BlackboardSchemaDrawer.tsx";
import type { EdgeDef, Prefab, Topology } from "../../types.ts";

function makeMockTransport() {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const transport = {
    rpc: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      return { ok: true };
    }),
    subscribe: vi.fn(() => () => {}),
    getBaseUrl: () => "http://127.0.0.1:19420",
  } as unknown as DaemonTransport;
  return { transport, calls };
}

function makeSampleTopology(withMessages = false): Topology {
  return {
    id: "g_ux2_test",
    name: "UX2 Test Graph",
    version: 3,
    branchId: "main",
    blackboard: withMessages
      ? {
          messages: {
            key: "messages",
            title: "Conversation Messages",
            valueType: "messages",
            reducer: "append_by_id",
            initialValue: [],
            persistAcrossRuns: false,
          },
        }
      : {},
    nodes: {
      n_brain: {
        uid: "n_brain",
        lifecycle: "active",
        prefabId: "builtin:agent-llm-step",
        overrides: {
          label: "LLM Step",
          outputContract: { mode: "route", routes: ["tool_calls", "final"] },
          ports: {
            inputs: [{ id: "in", label: "In", dataType: "any" }],
            outputs: [
              { id: "tool_calls", label: "Tool Calls", dataType: "json", role: "route", routeKey: "tool_calls" },
              { id: "final", label: "Final", dataType: "text", role: "route", routeKey: "final" },
            ],
          },
        },
      },
      n_tools: {
        uid: "n_tools",
        lifecycle: "active",
        prefabId: "builtin:tool-node",
        overrides: { label: "ToolNode" },
      },
    },
    edges: {
      e_cond: {
        id: "e_cond",
        from: "n_brain",
        to: "n_tools",
        fromPort: "tool_calls",
        toPort: "in",
        kind: "conditional",
        conditionRoute: "tool_calls",
        enabled: true,
      },
      e_ret: {
        id: "e_ret",
        from: "n_tools",
        to: "n_brain",
        fromPort: "out",
        toPort: "in",
        kind: "return",
        returnPolicy: { resetMode: "warm", maxIterations: 8, cooldownMs: 0, continuous: false },
        enabled: true,
      },
    },
  } as unknown as Topology;
}

describe("UX-P2-1: EdgeInspectorView & BlackboardSchemaDrawer", () => {
  it("edits conditional route chips and saves via graph.apply with commitMode draft", async () => {
    const user = userEvent.setup();
    const { transport, calls } = makeMockTransport();
    const topology = makeSampleTopology();
    const edge: EdgeDef = topology.edges.e_cond!;
    const notify = vi.fn();
    const onDraftDirty = vi.fn();

    render(
      <EdgeInspectorView
        edge={edge}
        topology={topology}
        prefabs={[] as Prefab[]}
        transport={transport}
        locale="zh-CN"
        notify={notify}
        onDraftDirty={onDraftDirty}
      />,
    );

    expect(screen.getByTestId("edge-inspector-panel")).toBeInTheDocument();
    expect(screen.getByTestId("edge-inspector-endpoints")).toHaveTextContent("LLM Step.tool_calls");
    expect(screen.getByTestId("edge-inspector-route-input")).toHaveValue("tool_calls");

    await user.click(screen.getByTestId("edge-route-chip-final"));
    expect(screen.getByTestId("edge-inspector-route-input")).toHaveValue("final");

    await user.click(screen.getByTestId("edge-inspector-save-btn"));
    await waitFor(() => expect(calls.length).toBe(1));
    expect(calls[0]!.method).toBe("graph.apply");
    expect(calls[0]!.params.commitMode).toBe("draft");
    const ops = calls[0]!.params.ops as Array<Record<string, unknown>>;
    expect(ops[0]!.op).toBe("update_edge");
    expect((ops[0]!.patch as Record<string, unknown>).conditionRoute).toBe("final");
    expect(onDraftDirty).toHaveBeenCalledTimes(1);
  });

  it("edits returnPolicy maxIterations/cooldownMs and supports deleting edge", async () => {
    const user = userEvent.setup();
    const { transport, calls } = makeMockTransport();
    const topology = makeSampleTopology();
    const edge: EdgeDef = topology.edges.e_ret!;
    const onClose = vi.fn();

    render(
      <EdgeInspectorView
        edge={edge}
        topology={topology}
        transport={transport}
        locale="en-US"
        notify={vi.fn()}
        onClose={onClose}
      />,
    );

    expect(screen.getByTestId("edge-inspector-return-policy")).toBeInTheDocument();
    const maxInput = screen.getByTestId("edge-inspector-max-iterations");
    await user.clear(maxInput);
    await user.type(maxInput, "12");
    const cdInput = screen.getByTestId("edge-inspector-cooldown");
    await user.clear(cdInput);
    await user.type(cdInput, "250");

    await user.click(screen.getByTestId("edge-inspector-save-btn"));
    await waitFor(() => expect(calls.length).toBe(1));
    const ops = calls[0]!.params.ops as Array<Record<string, unknown>>;
    const rp = (ops[0]!.patch as Record<string, unknown>).returnPolicy as Record<string, unknown>;
    expect(rp.maxIterations).toBe(12);
    expect(rp.cooldownMs).toBe(250);
    expect(rp.resetMode).toBe("warm");

    await user.click(screen.getByTestId("edge-inspector-delete-btn"));
    await waitFor(() => expect(calls.length).toBe(2));
    expect(calls[1]!.params.commitMode).toBe("draft");
    expect(((calls[1]!.params.ops as Array<Record<string, unknown>>)[0]!).op).toBe("remove_edge");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("BlackboardSchemaDrawer supports 1-click messages preset, validation, custom slot creation, and deletion", async () => {
    const user = userEvent.setup();
    const applied: Array<{ ops: Array<Record<string, unknown>>; msg: string }> = [];
    const onApplyOps = vi.fn(async (ops: Array<Record<string, unknown>>, msg: string) => {
      applied.push({ ops, msg });
      return true;
    });

    const { rerender } = render(
      <BlackboardSchemaDrawer
        open={true}
        topology={makeSampleTopology(false)}
        locale="en-US"
        onClose={vi.fn()}
        onApplyOps={onApplyOps}
      />,
    );

    await user.click(screen.getByTestId("bb-preset-messages-btn"));
    await waitFor(() => expect(applied.length).toBe(1));
    const slot = applied[0]!.ops[0]!.slot as Record<string, unknown>;
    expect(slot.key).toBe("messages");
    expect(slot.valueType).toBe("messages");
    expect(slot.reducer).toBe("append_by_id");

    // Validation blocks invalid key
    await user.type(screen.getByTestId("bb-slot-key-input"), "123invalid");
    await user.click(screen.getByTestId("bb-slot-submit-btn"));
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(applied.length).toBe(1);

    // Valid custom slot submits cleanly
    const keyInput = screen.getByTestId("bb-slot-key-input");
    await user.clear(keyInput);
    await user.type(keyInput, "scene_notes");
    await user.type(screen.getByTestId("bb-slot-title-input"), "Scene Notes");
    await user.click(screen.getByTestId("bb-slot-submit-btn"));
    await waitFor(() => expect(applied.length).toBe(2));
    expect((applied[1]!.ops[0]!.slot as Record<string, unknown>).key).toBe("scene_notes");

    // Rerender with messages present and delete it
    rerender(
      <BlackboardSchemaDrawer
        open={true}
        topology={makeSampleTopology(true)}
        locale="en-US"
        onClose={vi.fn()}
        onApplyOps={onApplyOps}
      />,
    );
    expect(screen.getByTestId("bb-slot-item-messages")).toBeInTheDocument();
    await user.click(screen.getByTestId("bb-slot-remove-messages"));
    await waitFor(() => expect(applied.length).toBe(3));
    expect(applied[2]!.ops[0]).toEqual({ op: "remove_blackboard_slot", key: "messages" });
  });
});
