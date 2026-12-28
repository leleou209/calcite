import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Governance } from "@calcite/contract";
import type { DaemonTransport, SubscribeOptions, TransportEvent } from "../../api/transport.ts";
import { MissionRoomPage } from "../../features/governance/mission/MissionRoomPage.tsx";
import type { ExtendedGovernanceView } from "../../features/governance/mission/mission-types.ts";
import { OrderStartForm } from "../../features/governance/panel/OrderStartForm.tsx";
import { saveLocale } from "../../lib/i18n.ts";
import { ServerTruthStore } from "../../store/server-truth.ts";
import type { ModelDefaultsConfig } from "../../types.ts";

const DOMAIN: Governance.Domain = { rootGraphId: "g_swarm", branchId: "main" };

function makeMultiRootView(isEn = false): ExtendedGovernanceView {
  const assistant: Governance.Endpoint = { ...DOMAIN, kind: "assistant", threadId: "t-1" };
  const cmdA: Governance.Endpoint = {
    ...DOMAIN,
    chamberPath: [],
    nodeUid: "n_cmd_a",
    kind: "commander",
    incarnation: "inc-a",
  };
  const rootA: Governance.Order = {
    id: "ord-root-a",
    issuer: assistant,
    assignee: cmdA,
    attempt: 1,
    revision: 2,
    mode: "bounded",
    policyRevision: 1,
    objective: isEn ? "Ship stacked math and strings suite" : "实现数学与字符串模块并发交付",
    criteria: [{ id: "c1", text: isEn ? "All tests pass" : "全部测试通过" }],
    limits: { costMicros: 0, maxNodes: 8, maxDepth: 2, parallelism: 3, maxAttempts: 2, maxIdleTurns: 4 },
    status: "running",
  };
  const rootB: Governance.Order = {
    id: "ord-root-b",
    issuer: assistant,
    assignee: assistant,
    attempt: 1,
    revision: 1,
    mode: "bounded",
    policyRevision: 1,
    objective: isEn ? "Audit auth security surface" : "只读调研鉴权安全边界",
    criteria: [{ id: "c1", text: isEn ? "Report cited" : "报告附源码引用" }],
    limits: { costMicros: 0, maxNodes: 4, maxDepth: 1, parallelism: 3, maxAttempts: 2, maxIdleTurns: 3 },
    status: "running",
  };
  return {
    ...DOMAIN,
    seq: 9,
    orders: [rootA, rootB],
    goalsByOrder: {},
    stepsByOrder: {},
    pending: [],
    members: [
      {
        key: { ...DOMAIN, chamberPath: [], nodeUid: "n_cmd_a" },
        memberRef: "commander:n_cmd_a",
        incarnation: "inc-a",
        owner: { kind: "assistant" },
        commanderId: "C-A",
        active: true,
      },
    ],
    requests: [],
    balances: [],
    policies: {},
    previews: {},
    ephemeralWorkers: [
      {
        workerId: "eph_math",
        orderId: "ord-root-a",
        stepId: "s_math",
        prefabId: "builtin:engineer",
        label: isEn ? "Math Worker" : "数学编码工",
        status: "working",
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_002_000,
        currentTool: "edit",
        worktreePath: "/tmp/wt/run-math",
        ephemeral: true,
      },
      {
        workerId: "eph_audit",
        orderId: "ord-root-b",
        stepId: "s_audit",
        prefabId: "builtin:reader",
        label: isEn ? "Security Reader" : "安全调研工",
        status: "waiting",
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_002_000,
        ephemeral: true,
      },
    ],
    worktreeLeases: [
      {
        runId: "run-math",
        orderId: "ord-root-a",
        stepId: "s_math",
        attempt: 1,
        worktreePath: "/tmp/wt/run-math",
        filesChanged: ["src/math.ts"],
        insertions: 28,
        deletions: 2,
        summary: "1 file changed, 28 insertions(+), 2 deletions(-)",
      },
      {
        runId: "run-strings",
        orderId: "ord-root-a",
        stepId: "s_strings",
        attempt: 1,
        worktreePath: "/tmp/wt/run-strings",
        filesChanged: ["src/strings.ts"],
        insertions: 19,
        deletions: 1,
        summary: "1 file changed, 19 insertions(+), 1 deletion(-)",
      },
      {
        runId: "run-tests",
        orderId: "ord-root-a",
        stepId: "s_tests",
        attempt: 1,
        worktreePath: "/tmp/wt/run-tests",
        upstreamRunIds: ["run-math", "run-strings"],
        filesChanged: ["test/all.test.ts"],
        insertions: 35,
        deletions: 0,
        summary: "1 file changed, 35 insertions(+)",
      },
    ],
    orderWorktreeSummary: {
      orderId: "ord-root-a",
      orderIds: ["ord-root-a"],
      leaseCount: 3,
      filesChanged: ["src/math.ts", "src/strings.ts", "test/all.test.ts"],
      insertions: 82,
      deletions: 3,
      canLandCleanly: true,
      hasConflicts: false,
    },
    missionCabinetsByOrder: {
      "ord-root-a": {
        orderId: "ord-root-a",
        cabinetRef: "vault://missions/ord-root-a",
        folderPath: "missions/ord-root-a",
        writable: true,
        files: [
          { name: "brief.md", path: "missions/ord-root-a/brief.md", content: "# Brief\nBuild math + strings" },
          { name: "contracts.md", path: "missions/ord-root-a/contracts.md", content: "# Contracts\nexport add/slug" },
          { name: "constraints.md", path: "missions/ord-root-a/constraints.md", content: "# Constraints\n- Pure TS only" },
        ],
      },
      "ord-root-b": {
        orderId: "ord-root-b",
        cabinetRef: "vault://missions/ord-root-b",
        folderPath: "missions/ord-root-b",
        writable: true,
        files: [
          { name: "brief.md", path: "missions/ord-root-b/brief.md", content: "# Audit Brief" },
          { name: "contracts.md", path: "missions/ord-root-b/contracts.md", content: "# Audit Scope" },
          { name: "constraints.md", path: "missions/ord-root-b/constraints.md", content: "# Constraints\n- Read-only" },
        ],
      },
    },
  };
}

function makeMockTransport(rpcImpl?: (method: string, params?: unknown) => Promise<unknown>) {
  const calls: Array<{ method: string; params: unknown }> = [];
  const rpcSpy = vi.fn(async (method: string, params?: unknown): Promise<unknown> => {
    calls.push({ method, params });
    if (rpcImpl) return await rpcImpl(method, params);
    return {};
  });
  const transport: DaemonTransport = {
    mode: "live",
    rpc: <T = unknown>(method: string, params?: unknown): Promise<T> => rpcSpy(method, params) as Promise<T>,
    subscribeRun: vi.fn(() => ({ close: vi.fn() })),
    subscribeGraph: vi.fn((_graphId: string, _onEvent: (event: TransportEvent) => void, _opts?: SubscribeOptions) => ({
      close: vi.fn(),
    })),
    subscribeAssistant: vi.fn(() => ({ close: vi.fn() })),
  };
  return { transport, calls };
}

function makeServer(defaults?: ModelDefaultsConfig & { commanderDefault?: { providerId: string; modelId: string } | null }) {
  const store = new ServerTruthStore();
  store.setActiveGraph(DOMAIN.rootGraphId);
  store.setActiveBranch(DOMAIN.branchId);
  store.setModels([
    {
      id: "claude-sonnet-4",
      name: "Claude Sonnet 4",
      providerId: "anthropic",
      configured: true,
      loaded: true,
      reasoning: true,
      contextWindow: 200_000,
      maxTokens: 8192,
    },
    {
      id: "gemini-2.5-flash",
      name: "Gemini 2.5 Flash",
      providerId: "google",
      configured: true,
      loaded: true,
      reasoning: false,
      contextWindow: 1_000_000,
      maxTokens: 8192,
    },
  ]);
  store.setModelDefaults(
    (defaults ?? {
      defaultProviderId: "anthropic",
      defaultModelId: "claude-sonnet-4",
    }) as ModelDefaultsConfig,
  );
  return store.getSnapshot();
}

afterEach(() => {
  saveLocale("zh-CN");
});

describe("Mission Room Unified Hierarchy + Knowledge Rack + Presets Upgrades", () => {
  it("supports One-Click Order Land All, aggregated diff summary, conflict feedback, and individual worktree controls", async () => {
    const user = userEvent.setup();
    const view = makeMultiRootView(false);
    let landAttempts = 0;
    const mock = makeMockTransport(async (method) => {
      if (method === "governance.view") return view;
      if (method === "governance.timeline") return { entries: [] };
      if (method === "governance.worktree_land_order") {
        landAttempts += 1;
        if (landAttempts === 1) {
          return {
            ok: false,
            orderIds: ["ord-root-a"],
            failedRunId: "run-strings",
            failedOrderId: "ord-root-a",
            failedStepId: "s_strings",
            conflicts: ["src/math.ts"],
            reason: "3-way merge conflict on src/math.ts",
            landedRunIds: [],
          };
        }
        return {
          ok: true,
          orderIds: ["ord-root-a"],
          landedRunIds: ["run-math", "run-strings", "run-tests"],
          filesChanged: ["src/math.ts", "src/strings.ts", "test/all.test.ts"],
          insertions: 82,
          deletions: 3,
          summary: "3 files changed",
        };
      }
      return { ok: true };
    });

    render(
      <MissionRoomPage
        transport={mock.transport}
        server={makeServer()}
        projectName="Calcite"
        initialView={view as Governance.View}
      />,
    );

    const summaryCard = screen.getByTestId("mission-order-worktree-summary");
    expect(summaryCard).toHaveTextContent("3 个工作区");
    expect(screen.getByTestId("mission-order-summary-files")).toHaveTextContent("3 个文件");
    expect(screen.getByTestId("mission-order-summary-insertions")).toHaveTextContent("+82");
    expect(screen.getByTestId("mission-order-summary-deletions")).toHaveTextContent("-3");
    expect(screen.getByTestId("mission-worktree-card-run-tests")).toHaveTextContent("run-math, run-strings");

    // 1st click surfaces conflict feedback cleanly
    await user.click(screen.getByTestId("mission-land-order-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("mission-worktree-conflict-box")).toHaveTextContent("src/math.ts");
    });

    // 2nd click lands entire order cleanly
    await user.click(screen.getByTestId("mission-land-order-btn"));
    await waitFor(() => {
      const calls = mock.calls.filter((c) => c.method === "governance.worktree_land_order");
      expect(calls).toHaveLength(2);
      expect(screen.getByTestId("mission-notice")).toHaveTextContent("已一键合入整单");
    });

    // Individual lease controls remain available (Discard gated behind ConfirmDialog)
    await user.click(screen.getByTestId("mission-worktree-toggle-run-math"));
    expect(screen.getByTestId("mission-worktree-card-run-math")).toHaveTextContent("src/math.ts");
    await user.click(screen.getByTestId("mission-discard-worktree-run-math"));
    expect(mock.calls.some((c) => c.method === "governance.discard_worktree")).toBe(false);
    await user.click(screen.getByTestId("confirm-dialog-confirm"));
    await waitFor(() => {
      expect(mock.calls.some((c) => c.method === "governance.discard_worktree")).toBe(true);
    });
  });

  it("inspects and edits Mission Knowledge Rack files and quick-appends constraints", async () => {
    const user = userEvent.setup();
    const view = makeMultiRootView(false);
    let constraintsDoc = "# Constraints\n- Pure TS only";
    const mock = makeMockTransport(async (method, params) => {
      const p = (params ?? {}) as Record<string, unknown>;
      if (method === "governance.view") return view;
      if (method === "governance.timeline") return { entries: [] };
      if (method === "governance.mission_vault_read") {
        if (p.file === "contracts.md") return { content: "# Contracts\nexport add/slug" };
        if (p.file === "constraints.md") return { content: constraintsDoc };
        return { content: "# Brief" };
      }
      if (method === "governance.mission_vault_update") {
        if (p.mode === "append" && typeof p.appendText === "string") {
          constraintsDoc = `${constraintsDoc}\n- ${p.appendText}`;
          return { ok: true, content: constraintsDoc };
        }
        return { ok: true, content: p.content };
      }
      return { ok: true };
    });

    render(
      <MissionRoomPage
        transport={mock.transport}
        server={makeServer()}
        initialView={view as Governance.View}
      />,
    );

    // Quick-strip in Evidence tab shows mission rack files
    expect(screen.getByTestId("mission-rack-quick-strip")).toHaveTextContent("contracts.md");
    await user.click(screen.getByTestId("mission-rack-quick-contracts.md"));

    // Switches to Knowledge Rack tab and loads contracts.md
    await waitFor(() => {
      expect(screen.getByTestId("mission-rack-content")).toHaveTextContent("export add/slug");
    });

    // Inline edit & save contracts.md
    await user.click(screen.getByTestId("mission-rack-edit-btn"));
    const editor = screen.getByTestId("mission-rack-editor");
    await user.type(editor, "\nexport clamp");
    await user.click(screen.getByTestId("mission-rack-save-btn"));
    await waitFor(() => {
      const saveCall = mock.calls.find(
        (c) => c.method === "governance.mission_vault_update" && (c.params as Record<string, unknown>).mode === "replace",
      );
      expect(saveCall).toBeDefined();
      expect((saveCall?.params as Record<string, unknown>).file).toBe("contracts.md");
    });

    // Quick-add constraint appends directly to constraints.md
    await user.type(screen.getByTestId("mission-rack-quick-constraint-input"), "禁止修改数据库迁移");
    await user.click(screen.getByTestId("mission-rack-quick-constraint-btn"));
    await waitFor(() => {
      const appendCall = mock.calls.find(
        (c) => c.method === "governance.mission_vault_update" && (c.params as Record<string, unknown>).mode === "append",
      );
      expect(appendCall).toBeDefined();
      expect((appendCall?.params as Record<string, unknown>).appendText).toBe("禁止修改数据库迁移");
      expect(screen.getByTestId("mission-rack-content")).toHaveTextContent("禁止修改数据库迁移");
    });
  });

  it("applies 3 formation presets without locking edits, shows Role-Model Tier Guidance + Settings link, and switches concurrent root missions", async () => {
    const user = userEvent.setup();
    const view = makeMultiRootView(false);
    const onOpenSettings = vi.fn();
    const mock = makeMockTransport(async (method) => {
      if (method === "governance.view") return view;
      if (method === "governance.timeline") return { entries: [] };
      if (method === "assistant.list_threads") return [{ threadId: "t-1" }];
      if (method === "governance.start") return { orderId: "ord-root-c", revision: 1 };
      return { ok: true };
    });

    render(
      <MissionRoomPage
        transport={mock.transport}
        server={makeServer()}
        initialView={view as Governance.View}
        onOpenSettings={onOpenSettings}
      />,
    );

    // 1. Ephemeral worker displays「临时」pill, live status, active tool, and worktree badge
    const ephRow = screen.getByTestId("mission-roster-ephemeral-eph_math");
    expect(screen.getByTestId("mission-ephemeral-pill-eph_math")).toHaveTextContent("临时");
    expect(ephRow).toHaveTextContent("edit");
    expect(screen.getByTestId("mission-ephemeral-worktree-eph_math")).toHaveTextContent("run-math");

    // 2. Multi-root switching smoothly switches between ord-root-a and ord-root-b
    expect(screen.getByTestId("mission-root-switcher")).toBeInTheDocument();
    await user.click(screen.getByTestId("mission-root-tab-ord-root-b"));
    expect(screen.getByTestId("mission-roster-ephemeral-eph_audit")).toBeInTheDocument();
    expect(screen.queryByTestId("mission-roster-ephemeral-eph_math")).not.toBeInTheDocument();

    // 3. Role-Model Guidance shows unset commanderDefault nudge + Settings link
    await user.click(screen.getByTestId("mission-role-guide-toggle"));
    expect(screen.getByTestId("mission-role-guide-popover")).toHaveTextContent("推理稳健型当指挥官");
    expect(screen.getByTestId("mission-commander-default-hint")).toBeInTheDocument();
    await user.click(screen.getByTestId("mission-open-model-settings-btn"));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    // 4. Formation presets fill defaults & remain editable; parallel launch sends allowConcurrent: true
    await user.click(screen.getByTestId("mission-preset-lightweight_parallel"));
    expect(screen.getByTestId("mission-formation-hint")).toHaveTextContent("轻量并发组");
    expect(screen.getByTestId("mission-launcher-prefabs")).toHaveValue(
      "builtin:engineer, builtin:inspector, builtin:reader",
    );

    // User can still override mode and launch concurrently
    await user.type(screen.getByTestId("mission-launcher-goal-input"), "快速并发修复边界校验");
    await user.click(screen.getByTestId("mission-launch-btn"));
    await waitFor(() => {
      const startCall = mock.calls.find((c) => c.method === "governance.start");
      expect(startCall).toBeDefined();
      const params = startCall?.params as Record<string, unknown>;
      expect(params.allowConcurrent).toBe(true);
      expect((params.limits as Record<string, unknown>).maxDepth).toBe(1);
      expect((params.limits as Record<string, unknown>).parallelism).toBe(3);
    });
  });

  it("renders 3 formation presets and Role-Model guidance inside OrderStartForm and renders zero CJK in en-US", async () => {
    const user = userEvent.setup();
    const onAllowCreation = vi.fn();
    const onAllowDelegation = vi.fn();
    const onHumanFinalReview = vi.fn();
    const onAllowedPrefabs = vi.fn();
    const onCriteriaText = vi.fn();

    render(
      <OrderStartForm
        effectiveDomain={DOMAIN}
        startObjective=""
        startCriteriaText=""
        startThreadId="t-1"
        startDeadlineMinutes=""
        startMode="bounded"
        startAllowedPrefabs="builtin:commander, builtin:engineer, builtin:inspector, builtin:reader"
        startAllowCreation={true}
        startAllowDelegation={true}
        startHumanFinalReview={true}
        startBusy={false}
        modelDefaults={{
          defaultProviderId: "anthropic",
          defaultModelId: "claude-sonnet-4",
          commanderDefault: { providerId: "anthropic", modelId: "claude-sonnet-4" },
        }}
        models={[]}
        onObjective={vi.fn()}
        onCriteriaText={onCriteriaText}
        onThreadId={vi.fn()}
        onDeadlineMinutes={vi.fn()}
        onMode={vi.fn()}
        onAllowedPrefabs={onAllowedPrefabs}
        onAllowCreation={onAllowCreation}
        onAllowDelegation={onAllowDelegation}
        onHumanFinalReview={onHumanFinalReview}
        onSubmit={vi.fn()}
      />,
    );

    expect(screen.queryByTestId("mission-open-model-settings-btn")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("mission-preset-multi_research"));
    expect(onAllowCreation).toHaveBeenCalledWith(false);
    expect(onAllowedPrefabs).toHaveBeenCalledWith("builtin:commander, builtin:reader, builtin:inspector");

    // Verify en-US has zero CJK across upgraded Mission Room UI
    saveLocale("en-US");
    const viewEn = makeMultiRootView(true);
    const mock = makeMockTransport(async () => viewEn);
    const { container } = render(
      <MissionRoomPage
        transport={mock.transport}
        server={makeServer()}
        initialView={viewEn as Governance.View}
      />,
    );
    const toggles = screen.getAllByTestId("mission-role-guide-toggle");
    await user.click(toggles[toggles.length - 1]!);
    expect(/[\u4e00-\u9fff]/.test(container.textContent ?? "")).toBe(false);
  });
});
