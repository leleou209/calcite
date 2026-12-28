import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { DaemonTransport } from "../../api/transport.ts";
import { QuickConnectSetupDrawer } from "../../features/models/QuickConnectSetupDrawer.tsx";
import {
  DEEPSEEK_FAST_MODEL,
  DEEPSEEK_PRIMARY_MODEL,
  evaluateMediaStackReadiness,
} from "../../features/models/quick-connect-helpers.ts";
import { AssistantProposalCard } from "../../features/assistant/AssistantProposalCard.tsx";
import {
  buildCustomizedProposal,
  computeAutoDisabledIndices,
  createInitialSelection,
  toggleProposalOpSelection,
} from "../../features/assistant/proposal-selective-ops.ts";
import type { CopilotProposal, ModelCatalogItem, ProviderSummary, Topology } from "../../types.ts";

function makeMockTransport() {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const transport = {
    rpc: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      if (method === "model.list_models") {
        return [
          { providerId: "deepseek", id: DEEPSEEK_PRIMARY_MODEL, name: "DeepSeek V4 Pro", configured: true, loaded: false },
          { providerId: "deepseek", id: DEEPSEEK_FAST_MODEL, name: "DeepSeek Flash", configured: true, loaded: false },
        ];
      }
      if (method === "model.test_connection") {
        return { ok: true, providerId: String(params.providerId ?? "deepseek"), modelId: String(params.modelId ?? DEEPSEEK_PRIMARY_MODEL), latencyMs: 142 };
      }
      return { ok: true };
    }),
    subscribe: vi.fn(() => () => {}),
    getBaseUrl: () => "http://127.0.0.1:19420",
  } as unknown as DaemonTransport;
  return { transport, calls };
}

function makeSampleTopology(): Topology {
  return {
    id: "g_wave_a",
    name: "Wave A Graph",
    version: 2,
    branchId: "main",
    blackboard: {},
    nodes: {
      n_src: { uid: "n_src", primitive: "source", lifecycle: "active", overrides: { label: "Task Input" } },
    },
    edges: {},
  } as unknown as Topology;
}

function makeSampleProposal(): CopilotProposal {
  return {
    id: "prop_wave_a_1",
    summary: "Add writer, reviewer, and connecting edges",
    ops: [
      {
        op: "instantiate_prefab",
        uid: "n_writer",
        prefabId: "builtin:agent",
        overrides: { label: "Copywriter", model: DEEPSEEK_PRIMARY_MODEL, persona: "Write concise copy." },
      },
      {
        op: "instantiate_prefab",
        uid: "n_qa",
        prefabId: "builtin:inspector",
        overrides: { label: "Verifier", model: DEEPSEEK_PRIMARY_MODEL },
      },
      {
        op: "add_edge",
        edge: { id: "e_1", from: "n_src", to: "n_writer", kind: "required", enabled: true },
      },
      {
        op: "add_edge",
        edge: { id: "e_2", from: "n_writer", to: "n_qa", kind: "required", enabled: true },
      },
    ],
    diagnostics: [],
  };
}

describe("Wave A (UX-1): QuickConnectSetupDrawer & Media Readiness", () => {
  it("validates empty key, atomically saves/tests/loads/binds DeepSeek V4 Pro + Flash, and displays media readiness", async () => {
    const user = userEvent.setup();
    const { transport, calls } = makeMockTransport();
    const onRefreshModels = vi.fn(async () => {});
    const onLaunchScenario = vi.fn();
    const onClose = vi.fn();

    render(
      <QuickConnectSetupDrawer
        open={true}
        locale="en-US"
        transport={transport}
        providers={[{ id: "deepseek", name: "DeepSeek", configured: false, enabledModelIds: [] } as unknown as ProviderSummary]}
        models={[] as ModelCatalogItem[]}
        onClose={onClose}
        onRefreshModels={onRefreshModels}
        onOpenFullSettings={vi.fn()}
        onLaunchScenario={onLaunchScenario}
      />,
    );

    expect(screen.getByTestId("quick-connect-drawer")).toBeInTheDocument();
    expect(screen.getByTestId("quick-connect-media-video")).toHaveTextContent("Built-in Ready");
    expect(screen.getByTestId("quick-connect-media-tts")).toHaveTextContent("Zero-Key Ready");

    // Empty submit triggers inline validation error
    await user.click(screen.getByTestId("quick-connect-submit-btn"));
    expect(screen.getByTestId("quick-connect-result-banner")).toHaveAttribute("role", "alert");
    expect(calls.length).toBe(0);

    // Paste key and provision atomically
    await user.type(screen.getByTestId("quick-connect-apikey-input"), "sk-test-deepseek-key-123456");
    await user.click(screen.getByTestId("quick-connect-submit-btn"));

    await waitFor(() => expect(onRefreshModels).toHaveBeenCalledTimes(1));
    const methods = calls.map((c) => c.method);
    expect(methods).toEqual([
      "model.set_provider_key",
      "model.list_models",
      "model.test_connection",
      "model.set_loaded_models",
      "model.set_defaults",
    ]);
    expect(calls[3]!.params.modelIds).toEqual([DEEPSEEK_PRIMARY_MODEL, DEEPSEEK_FAST_MODEL]);
    expect((calls[4]!.params.commanderDefault as Record<string, unknown>).modelId).toBe(DEEPSEEK_PRIMARY_MODEL);
    expect(screen.getByTestId("quick-connect-result-banner")).toHaveTextContent("142ms");

    // Launch scenario CTA triggers callback & closes drawer
    await user.click(screen.getByTestId("quick-connect-launch-langgraph_react_agent"));
    expect(onLaunchScenario).toHaveBeenCalledWith("langgraph_react_agent");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("evaluateMediaStackReadiness detects loaded image model alongside built-in ffmpeg & local_tts", () => {
    const items = evaluateMediaStackReadiness({
      models: [
        { providerId: "siliconflow", id: "black-forest-labs/FLUX.1-schnell", name: "FLUX", configured: true, loaded: true } as unknown as ModelCatalogItem,
      ],
      providers: [],
      locale: "zh-CN",
    });
    expect(items.find((i) => i.id === "image")?.ready).toBe(true);
    expect(items.find((i) => i.id === "video")?.ready).toBe(true);
    expect(items.find((i) => i.id === "tts")?.ready).toBe(true);
  });
});

describe("Wave A (AI-2 Frontend): Selective-Op Proposal Co-Editing", () => {
  it("cascades dependency uncheck cleanly and preserves unmodified proposal identity when untouched", () => {
    const proposal = makeSampleProposal();
    const initial = createInitialSelection(proposal.ops);
    const untouched = buildCustomizedProposal(proposal, initial, {});
    expect(untouched.customized).toBe(false);
    expect(untouched.effectiveProposal).toBe(proposal);

    // Unchecking n_qa (index 1) must cascade and uncheck edge e_2 (index 3)
    const afterUncheck = toggleProposalOpSelection(proposal.ops, initial, 1);
    expect(afterUncheck.has(1)).toBe(false);
    expect(afterUncheck.has(3)).toBe(false);
    expect(afterUncheck.has(0)).toBe(true);
    expect(afterUncheck.has(2)).toBe(true);

    const autoDisabled = computeAutoDisabledIndices(proposal.ops, afterUncheck);
    expect(autoDisabled.has(3)).toBe(true);

    // Re-checking edge e_2 (index 3) automatically re-checks its dependency n_qa (index 1)
    const afterRecheck = toggleProposalOpSelection(proposal.ops, afterUncheck, 3);
    expect(afterRecheck.has(1)).toBe(true);
    expect(afterRecheck.has(3)).toBe(true);
  });

  it("AssistantProposalCard supports per-op checkboxes, dependency dimming, and inline model/prompt/budget overrides", async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    const proposal = makeSampleProposal();

    render(
      <AssistantProposalCard
        locale="en-US"
        L={(_zh, en) => en}
        proposal={proposal}
        messageId="m_1"
        topology={makeSampleTopology()}
        staleProposalIds={new Set()}
        previewingProposalId={null}
        busy={false}
        onApply={onApply}
        onTogglePreview={vi.fn()}
        onUndo={vi.fn()}
        onFixErrors={vi.fn()}
        onContextMenu={vi.fn()}
      />,
    );

    // Initially all 4 ops selected -> unmodified label
    expect(screen.getByTestId("assistant-apply-btn")).toHaveTextContent("Apply Proposal");

    // Expand ops checklist
    const summary = screen.getByTestId("proposal-ops-details").querySelector("summary");
    expect(summary).toBeTruthy();
    await user.click(summary!);

    // Uncheck n_qa (index 1) -> cascades to e_2 (index 3) -> button shows 2/4 selected
    await user.click(screen.getByTestId("proposal-op-checkbox-1"));
    expect(screen.getByTestId("proposal-op-checkbox-3")).not.toBeChecked();
    expect(screen.getByTestId("proposal-op-dep-badge-3")).toBeInTheDocument();
    expect(screen.getByTestId("assistant-apply-btn")).toHaveTextContent("Apply Selected 2/4");

    // Open inline quick-edit on n_writer (index 0) and override model + budget + persona
    await user.click(screen.getByTestId("proposal-op-edit-btn-0"));
    expect(screen.getByTestId("proposal-op-edit-panel-0")).toBeInTheDocument();
    await user.click(screen.getByTestId(`proposal-op-model-chip-0-${DEEPSEEK_FAST_MODEL}`));
    await user.type(screen.getByTestId("proposal-op-budget-input-0"), "0.75");
    const personaInput = screen.getByTestId("proposal-op-persona-input-0");
    await user.clear(personaInput);
    await user.type(personaInput, "Write ultra-crisp product copy.");

    await user.click(screen.getByTestId("assistant-apply-btn"));
    expect(onApply).toHaveBeenCalledTimes(1);
    const appliedProposal = onApply.mock.calls[0]![0] as CopilotProposal;
    expect(appliedProposal.ops.length).toBe(2);
    const writerOverrides = appliedProposal.ops[0]!.overrides as Record<string, unknown>;
    expect(writerOverrides.model).toBe(DEEPSEEK_FAST_MODEL);
    expect(writerOverrides.persona).toBe("Write ultra-crisp product copy.");
    expect((writerOverrides.budget as Record<string, unknown>).maxUsd).toBe(0.75);
  });
});
