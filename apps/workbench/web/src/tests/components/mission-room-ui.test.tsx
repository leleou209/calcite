import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Governance } from "@calcite/contract";
import type { DaemonTransport, SubscribeOptions, TransportEvent } from "../../api/transport.ts";
import { GovernancePanel } from "../../components/GovernancePanel.tsx";
import { MissionRoomPage } from "../../features/governance/mission/MissionRoomPage.tsx";
import { saveLocale } from "../../lib/i18n.ts";
import { ServerTruthStore } from "../../store/server-truth.ts";

const DOMAIN: Governance.Domain = { rootGraphId: "g_swarm", branchId: "main" };

function makeRichView(isEn = false): Governance.View & Record<string, unknown> {
  const assistant: Governance.Endpoint = { ...DOMAIN, kind: "assistant", threadId: "t-1" };
  const commander: Governance.Endpoint = {
    ...DOMAIN,
    chamberPath: [],
    nodeUid: "n_commander",
    kind: "commander",
    incarnation: "inc-c1",
  };
  const worker = { ...DOMAIN, chamberPath: [], nodeUid: "n_engineer", kind: "worker" as const, incarnation: "inc-w1" };
  const rootOrder: Governance.Order = {
    id: "ord-root",
    issuer: assistant,
    assignee: commander,
    attempt: 1,
    revision: 3,
    mode: "bounded",
    policyRevision: 1,
    activeReportId: "rep-1",
    objective: isEn ? "Ship parallel swarm validation" : "并发验证多 Agent 作战室链路",
    criteria: [
      { id: "c1", text: isEn ? "All unit tests pass" : "单测全部通过" },
      { id: "c2", text: isEn ? "Worktree diff verified" : "Worktree 差异已核对" },
    ],
    limits: { costMicros: 0, maxNodes: 8, maxDepth: 3, parallelism: 4, maxAttempts: 3, maxIdleTurns: 4 },
    status: "awaiting_review",
  };
  const childOrder: Governance.Order = {
    id: "ord-child",
    parent: { orderId: "ord-root", stepId: "s2" },
    issuer: commander,
    assignee: commander,
    attempt: 1,
    revision: 1,
    mode: "bounded",
    policyRevision: 1,
    objective: isEn ? "Run regression suite" : "运行回归测试集",
    criteria: [{ id: "c1", text: isEn ? "Zero failures" : "零失败" }],
    limits: { costMicros: 0, maxNodes: 4, maxDepth: 2, parallelism: 2, maxAttempts: 2, maxIdleTurns: 3 },
    status: "running",
  };
  return {
    ...DOMAIN,
    seq: 5,
    orders: [rootOrder, childOrder],
    goalsByOrder: {
      "ord-root": [{ id: "g1", title: isEn ? "Verify patch" : "校验补丁", status: "active" }],
    },
    stepsByOrder: {
      "ord-root": [
        {
          id: "s1",
          goalId: "g1",
          needs: [],
          expected: isEn ? "Run test suite" : "执行测试套件",
          assignee: worker,
          status: "accepted",
          execution: { kind: "run", runId: "run-wt-1", actionId: "act-1" },
        },
        {
          id: "s2",
          goalId: "g1",
          needs: ["s1"],
          expected: isEn ? "Delegate regression check" : "委派回归复检",
          assignee: commander,
          status: "running",
          execution: { kind: "child", orderId: "ord-child" },
        },
      ],
    },
    pending: [
      {
        orderId: "ord-root",
        report: {
          id: "rep-1",
          orderId: "ord-root",
          attempt: 1,
          seq: 2,
          basedOnRevision: 3,
          final: true,
          summary: isEn ? "Tests passed with clean diff." : "全部测试通过，差异干净。",
          proofs: [{ criterionId: "c1", ref: "artifacts/test-summary.log", digest: "sha256:abc123", runId: "run-wt-1" }],
        },
      },
    ],
    members: [
      {
        key: { ...DOMAIN, chamberPath: [], nodeUid: "n_commander" },
        memberRef: "commander:n_commander",
        incarnation: "inc-c1",
        owner: { kind: "assistant" },
        commanderId: "C-01",
        active: true,
      },
    ],
    requests: [],
    balances: [],
    policies: {
      "ord-root": {
        revision: 1,
        allowedPrefabIds: ["builtin:commander", "builtin:engineer"],
        allowCreation: true,
        allowDelegation: true,
        humanFinalReview: true,
      },
    },
    previews: {},
    ephemeralWorkers: [
      {
        workerId: "eph_worker_1",
        orderId: "ord-root",
        prefabId: "builtin:engineer",
        label: isEn ? "QA Runner" : "临时测试工",
        status: "working",
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_001_000,
        currentTool: "bash",
        worktreePath: "/tmp/wt-eph-1",
        ephemeral: true,
      },
    ],
    boardMessages: [
      {
        id: "bm-1",
        orderId: "ord-root",
        sender: "n_commander",
        mentions: ["eph_worker_1"],
        body: isEn ? "Please verify API contract." : "请核对接口契约。",
        at: 1_700_000_000_000,
      },
    ],
    worktreeLeases: [
      {
        runId: "run-wt-1",
        orderId: "ord-root",
        stepId: "s1",
        attempt: 1,
        worktreePath: "/tmp/wt-1",
        filesChanged: ["src/mission.ts"],
        insertions: 42,
        deletions: 3,
        summary: "1 file changed, 42 insertions(+), 3 deletions(-)",
      },
    ],
    delegationAuditByOrder: {
      "ord-root": {
        ownerNodeUid: "n_commander",
        effectiveProvider: "anthropic",
        effectiveModel: "claude-sonnet-4",
        modelSource: "commander-default",
        originalBriefText: isEn ? "Verify parallel swarm path." : "验证并发作战室链路。",
      },
    },
    modelCalls: [
      {
        accountId: "ord-root",
        inputTokens: 1200,
        outputTokens: 340,
        actualMicros: 25_000,
      },
    ],
    reviewEvidenceByOrder: {
      "ord-root": {
        items: [{ ref: "artifacts/test-summary.log", excerpt: "PASS 24/24 tests" }],
      },
    },
  };
}

function makeMockTransport(rpcImpl?: (method: string, params?: unknown) => Promise<unknown>) {
  const calls: Array<{ method: string; params: unknown }> = [];
  let ephemeralCb: ((event: TransportEvent) => void) | undefined;
  const rpcSpy = vi.fn(async (method: string, params?: unknown): Promise<unknown> => {
    calls.push({ method, params });
    if (rpcImpl) return await rpcImpl(method, params);
    return {};
  });
  const transport: DaemonTransport = {
    mode: "live",
    rpc: <T = unknown>(method: string, params?: unknown): Promise<T> => rpcSpy(method, params) as Promise<T>,
    subscribeRun: vi.fn(() => ({ close: vi.fn() })),
    subscribeGraph: vi.fn((_graphId: string, _onEvent: (event: TransportEvent) => void, opts?: SubscribeOptions) => {
      ephemeralCb = opts?.onEphemeralEvent;
      return { close: vi.fn() };
    }),
    subscribeAssistant: vi.fn(() => ({ close: vi.fn() })),
  };
  return {
    transport,
    calls,
    emitEphemeral: (event: TransportEvent) => ephemeralCb?.(event),
  };
}

function makeServerSnapshot() {
  const store = new ServerTruthStore();
  store.setActiveGraph(DOMAIN.rootGraphId);
  store.setActiveBranch(DOMAIN.branchId);
  return store.getSnapshot();
}

afterEach(() => {
  saveLocale("zh-CN");
});

describe("MissionRoomPage", () => {
  it("renders 1-line launcher, hierarchical orders, ephemeral workers, live stream, @mention composer, and clickable proof/worktree actions", async () => {
    const user = userEvent.setup();
    const view = makeRichView(false);
    const mock = makeMockTransport(async (method) => {
      if (method === "governance.view") return view;
      if (method === "governance.timeline") return { entries: [] };
      if (method === "assistant.list_threads") return [];
      if (method === "assistant.create_thread") return { threadId: "t-auto-9", graphId: DOMAIN.rootGraphId, title: "Auto" };
      if (method === "governance.start") return { orderId: "ord-new", revision: 1 };
      if (method === "governance.board_post") return { ok: true };
      if (method === "governance.steer") return { delivered: "live", queuedCount: 0, at: Date.now() };
      if (method === "governance.land_worktree") return { ok: true };
      if (method === "governance.review") return { actionId: "a1", orderId: "ord-root", revision: 4, outcome: "applied" };
      return {};
    });

    render(<MissionRoomPage transport={mock.transport} server={makeServerSnapshot()} projectName="Calcite" initialView={view} />);

    // 1. Verify roster & ephemeral workers
    expect(screen.getByTestId("mission-room-page")).toBeInTheDocument();
    expect(screen.getByTestId("mission-order-item-ord-root")).toBeInTheDocument();
    expect(screen.getByTestId("mission-order-item-ord-child")).toBeInTheDocument();
    expect(screen.getByTestId("mission-roster-member-n_commander")).toBeInTheDocument();
    const ephRow = screen.getByTestId("mission-roster-ephemeral-eph_worker_1");
    expect(ephRow).toHaveTextContent("临时测试工");
    expect(ephRow).toHaveTextContent("bash");

    // 2. Live SSE ephemeral stream delta appears in unified board
    act(() => {
      mock.emitEphemeral({
        seq: 0,
        type: "governance_turn_delta",
        ephemeral: true,
        data: { orderId: "ord-root", actor: { nodeUid: "n_commander" }, delta: "正在核查边界用例", at: Date.now() },
      });
    });
    expect(screen.getByText("正在核查边界用例")).toBeInTheDocument();

    // 3. Clickable proof preview + worktree land + verdict accept
    await user.click(screen.getByTestId("mission-proof-btn-c1"));
    const preview = screen.getByTestId("mission-proof-preview");
    expect(preview).toHaveTextContent("artifacts/test-summary.log");
    expect(preview).toHaveTextContent("PASS 24/24 tests");

    await user.click(screen.getByTestId("mission-land-worktree-run-wt-1"));
    await waitFor(() => {
      expect(mock.calls.some((c) => c.method === "governance.land_worktree")).toBe(true);
    });

    await user.click(screen.getByTestId("mission-verdict-accept"));
    await waitFor(() => {
      expect(mock.calls.some((c) => c.method === "governance.review")).toBe(true);
    });

    // 4. @mention chip insertion & board_post submission
    await user.click(screen.getByTestId("mission-mention-chip-n_commander"));
    const boardInput = screen.getByTestId("mission-board-input");
    expect(boardInput).toHaveValue("@n_commander ");
    await user.type(boardInput, "优先检查 Windows 路径");
    await user.click(screen.getByTestId("mission-board-send-btn"));
    await waitFor(() => {
      const postCall = mock.calls.find((c) => c.method === "governance.board_post");
      expect(postCall).toBeDefined();
      const params = postCall?.params as Record<string, unknown>;
      expect(params.body).toBe("@n_commander 优先检查 Windows 路径");
      expect("message" in params).toBe(false);
    });
    expect(document.body.textContent ?? "").not.toContain("08:00:01");

    // 5. Zero-friction 1-line launcher auto-creates thread & calls governance.start
    const goalInput = screen.getByTestId("mission-launcher-goal-input");
    await user.type(goalInput, "并行实现接口单测");
    await user.click(screen.getByTestId("mission-launch-btn"));
    await waitFor(() => {
      expect(mock.calls.some((c) => c.method === "assistant.create_thread")).toBe(true);
      expect(mock.calls.some((c) => c.method === "governance.start")).toBe(true);
    });
  });

  it("renders zero CJK characters in en-US locale", () => {
    saveLocale("en-US");
    const view = makeRichView(true);
    const mock = makeMockTransport(async () => view);
    const { container } = render(
      <MissionRoomPage transport={mock.transport} server={makeServerSnapshot()} projectName="Calcite" initialView={view} />,
    );
    const text = container.textContent ?? "";
    expect(text).toContain("Launch Mission");
    expect(text).toContain("Live Board");
    expect(text).toContain("Evidence & Review");
    expect(/[\u4e00-\u9fff]/.test(text)).toBe(false);
  });
});

describe("GovernancePanel SW-3 upgrades", () => {
  it("exposes Mission Room button, clickable proof ref preview, clickable step links, and live usage readout", async () => {
    const user = userEvent.setup();
    const view = makeRichView(false);
    const onOpenMissionRoom = vi.fn();
    const mock = makeMockTransport(async (method) => {
      if (method === "governance.view") return view;
      return {};
    });

    render(
      <GovernancePanel
        transport={mock.transport}
        domain={DOMAIN}
        initialView={view}
        onOpenMissionRoom={onOpenMissionRoom}
      />,
    );

    const openBtn = screen.getByTestId("gov-open-mission-room-btn");
    await user.click(openBtn);
    expect(onOpenMissionRoom).toHaveBeenCalledTimes(1);

    // Live usage readout even on zero-budget order
    await waitFor(() => {
      expect(screen.getByTestId("gov-live-usage-readout")).toHaveTextContent("1,200");
    });

    // Clickable step runId expands detail card
    await user.click(screen.getByTestId("gov-step-run-run-wt-1"));
    expect(screen.getByTestId("gov-step-run-detail-run-wt-1")).toHaveTextContent("run-wt-1");

    // Switch to Review tab and click proof.ref button
    const reviewTab = screen.getByRole("tab", { name: /验收/ });
    fireEvent.click(reviewTab);
    await user.click(screen.getByTestId("gov-proof-ref-c1"));
    expect(screen.getByTestId("gov-proof-preview-c1")).toHaveTextContent("artifacts/test-summary.log");
  });
});
