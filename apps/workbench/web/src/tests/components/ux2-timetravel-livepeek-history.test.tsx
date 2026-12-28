import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { DaemonTransport } from "../../api/transport.ts";
import { InteractionStore } from "../../store/interaction-store.ts";
import type { ServerTruthState } from "../../store/server-truth.ts";
import { NodeLivePeekStrip } from "../../units/node/NodeLivePeekStrip.tsx";
import { TimelineScrubber } from "../../components/TimelineScrubber.tsx";
import { ConsoleTimeTravelBanner } from "../../components/ConsoleTimeTravelBanner.tsx";
import { RunHistory } from "../../features/runs/tabs/RunHistoryTab.tsx";
import {
  countRunsByStatus,
  filterRunHistory,
  normalizeRunStatusBucket,
  toggleCompareRunId,
} from "../../features/runs/run-history-filters.ts";
import {
  getPrefabExposedControls,
  makeUniqueWorkspacePrefabId,
} from "../../lib/prefab-runtime-meta.ts";
import type { Prefab, RunSummary, RunView, RuntimeEvent } from "../../types.ts";

function makeMockRunSummaries(): RunSummary[] {
  return [
    {
      runId: "run-alpha-01",
      graphId: "g-copy",
      branchId: "main",
      status: "completed",
      goal: "ALPHA marketing campaign",
      costUsd: 0.042,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_010_000,
    },
    {
      runId: "run-beta-02",
      graphId: "g-video",
      branchId: "main",
      status: "failed",
      goal: "BETA storyboard render",
      costUsd: 0.015,
      createdAt: 1_700_000_020_000,
      updatedAt: 1_700_000_030_000,
    },
    {
      runId: "run-gamma-03",
      graphId: "g-agent",
      branchId: "main",
      status: "paused",
      goal: "GAMMA approval checkpoint",
      costUsd: 0.008,
      createdAt: 1_700_000_040_000,
      updatedAt: 1_700_000_050_000,
    },
  ] as unknown as RunSummary[];
}

function makeServerTruth(runSummaries: RunSummary[]): ServerTruthState {
  return {
    connection: { connected: true, baseUrl: "http://127.0.0.1:19420", mode: "live" },
    connectionHealth: "healthy",
    activeGraphId: "g-copy",
    activeBranchId: "main",
    topology: null,
    workspaceGraphs: [
      { graphId: "g-copy", name: "Copywriting Studio", version: 1, updatedAt: 1 },
      { graphId: "g-video", name: "Video Pipeline", version: 1, updatedAt: 2 },
      { graphId: "g-agent", name: "ReAct Agent", version: 1, updatedAt: 3 },
    ],
    branches: [{ id: "main", name: "main", createdAt: 1 }],
    versions: [],
    prefabs: {},
    activeRunView: null,
    activeRunMetrics: null,
    runSummaries,
    runEvents: [],
    runEventsRunId: null,
    pendingGates: [],
    pausingState: "idle",
    slotMetaMap: {},
    staleness: {},
    blackboard: {},
    providers: [],
    models: [],
    modelDefaults: {},
    mediaRevision: 0,
    governancePendingCount: 0,
    governanceActiveCount: 0,
    liveCommanderStates: {},
  } as unknown as ServerTruthState;
}

describe("Wave B (UX-2): NodeLivePeekStrip isolated live token peek", () => {
  it("stays unmounted when idle and streams tokens + active tool pill without notifying main store listeners", () => {
    const store = new InteractionStore();
    const generalSpy = vi.fn();
    const unsub = store.subscribe(generalSpy);

    const { rerender } = render(
      <NodeLivePeekStrip store={store} nodeUid="n_writer" runState="ready" locale="en-US" />,
    );
    expect(screen.queryByTestId("live-node-ticker-n_writer")).toBeNull();

    rerender(
      <NodeLivePeekStrip store={store} nodeUid="n_writer" runState="running" locale="en-US" />,
    );
    expect(screen.getByTestId("live-node-ticker-n_writer")).toBeInTheDocument();

    act(() => {
      store.appendStreamDelta({
        nodeUid: "n_writer",
        channel: "text",
        delta: "Drafting headline for Wave B launch...",
      });
      store.recordToolStart({
        nodeUid: "n_writer",
        traceId: "t1",
        toolName: "web_search",
      });
    });

    expect(screen.getByTestId("node-live-peek-text-n_writer").textContent).toContain(
      "Drafting headline for Wave B launch...",
    );
    expect(screen.getByTestId("node-live-peek-tool-n_writer")).toBeInTheDocument();
    // Main store channel must have 0 notifications (isolated stream subscription!)
    expect(generalSpy).toHaveBeenCalledTimes(0);

    act(() => {
      store.recordToolFinish({ nodeUid: "n_writer", traceId: "t1", durationMs: 120 });
    });
    expect(screen.queryByTestId("node-live-peek-tool-n_writer")).toBeNull();
    unsub();
  });
});

describe("Wave B (UX-2): TimelineScrubber & ConsoleTimeTravelBanner end-to-end replay", () => {
  it("syncs timeTravelSeq, requests asOfSeq snapshot, and fires Replay From Step #N", async () => {
    const user = userEvent.setup();
    const store = new InteractionStore();
    const events: RuntimeEvent[] = [
      { seq: 1, type: "run_started", timestamp: 1000, data: {} },
      { seq: 2, type: "node_started", nodeId: "n_step_1", timestamp: 1100, data: {} },
      { seq: 3, type: "node_completed", nodeId: "n_step_1", timestamp: 1500, data: { costUsd: 0.01 } },
      { seq: 4, type: "run_ended", timestamp: 1600, data: {} },
    ] as unknown as RuntimeEvent[];
    const snapshotView = {
      runId: "run-tt-1",
      graphId: "g1",
      branchId: "main",
      status: "running",
      asOfSeq: 3,
      goal: { text: "TT Test", source: "user_supplied" },
      nodes: [{ nodeUid: "n_step_1", status: "completed", latestEntry: 1 }],
      artifacts: [],
      costSummary: { totalUsd: 0.01 },
    } as unknown as RunView;
    const transport = {
      mode: "live",
      rpc: vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === "run.view") return { ...snapshotView, asOfSeq: params.asOfSeq };
        return {};
      }),
    } as unknown as DaemonTransport;

    const onTimeTravelView = vi.fn();
    const onTimeTravelSeqChange = vi.fn();
    const onReplayFromStep = vi.fn();

    render(
      <TimelineScrubber
        runId="run-tt-1"
        events={events}
        activeRunView={snapshotView}
        transport={transport}
        interactionStore={store}
        onTimeTravelView={onTimeTravelView}
        onTimeTravelSeqChange={onTimeTravelSeqChange}
        onReplayFromStep={onReplayFromStep}
        resolveNodeName={(uid) => (uid === "n_step_1" ? "Draft Step" : uid)}
      />,
    );

    // Initially live -> no replay button
    expect(screen.queryByTestId("scrubber-replay-from-step-btn")).toBeNull();

    // Step backward from seq 4 -> seq 3 (nodeId: n_step_1)
    await user.click(screen.getByTestId("scrubber-step-back"));

    expect(onTimeTravelSeqChange).toHaveBeenCalledWith(3, "n_step_1");
    const replayBtn = await screen.findByTestId("scrubber-replay-from-step-btn");
    expect(replayBtn).toBeInTheDocument();

    await waitFor(() => {
      expect(onTimeTravelView).toHaveBeenCalledWith(
        expect.objectContaining({ runId: "run-tt-1", asOfSeq: 3 }),
        3,
      );
    });

    await user.click(replayBtn);
    expect(onReplayFromStep).toHaveBeenCalledWith("n_step_1", 3);

    // Return to live clears time-travel
    await user.click(screen.getByTestId("scrubber-live-btn"));
    expect(onTimeTravelView).toHaveBeenLastCalledWith(null, null);
  });

  it("renders ConsoleTimeTravelBanner with Replay and Back to Live actions", async () => {
    const user = userEvent.setup();
    const onReplay = vi.fn();
    const onExit = vi.fn();
    render(
      <ConsoleTimeTravelBanner
        seq={5}
        stepNodeLabel="Script Runner"
        locale="en-US"
        onReplayFromStep={onReplay}
        onExitTimeTravel={onExit}
      />,
    );
    expect(screen.getByTestId("console-timetravel-banner").textContent).toContain("Step #5");
    expect(screen.getByTestId("console-timetravel-banner").textContent).toContain("Script Runner");
    await user.click(screen.getByTestId("console-timetravel-replay-btn"));
    await user.click(screen.getByTestId("console-timetravel-live-btn"));
    expect(onReplay).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledTimes(1);
  });
});

describe("Wave B (UX-2): Searchable & 2-Click Comparable Run History", () => {
  it("buckets statuses, filters by keyword + status, and caps compare selection to 2 runs", () => {
    const runs = makeMockRunSummaries();
    expect(normalizeRunStatusBucket("completed")).toBe("succeeded");
    expect(normalizeRunStatusBucket("waiting_human")).toBe("paused");
    expect(normalizeRunStatusBucket("cancelled")).toBe("failed");
    expect(normalizeRunStatusBucket("running")).toBe("running");

    const counts = countRunsByStatus(runs);
    expect(counts).toEqual({ all: 3, running: 0, paused: 1, failed: 1, succeeded: 1 });

    const graphMap = new Map([["g-video", "Video Pipeline"]]);
    expect(
      filterRunHistory(runs, { kindFilter: "all", statusFilter: "all", query: "video pipeline", graphNameMap: graphMap }).map((r) => r.runId),
    ).toEqual(["run-beta-02"]);
    expect(
      filterRunHistory(runs, { kindFilter: "all", statusFilter: "paused", query: "" }).map((r) => r.runId),
    ).toEqual(["run-gamma-03"]);

    expect(toggleCompareRunId([], "a")).toEqual(["a"]);
    expect(toggleCompareRunId(["a"], "b")).toEqual(["a", "b"]);
    expect(toggleCompareRunId(["a", "b"], "c")).toEqual(["b", "c"]);
    expect(toggleCompareRunId(["b", "c"], "b")).toEqual(["c"]);
  });

  it("supports instant search, status chips, and 2-run compare callback in RunHistory", async () => {
    const user = userEvent.setup();
    const runs = makeMockRunSummaries();
    const store = new InteractionStore();
    const transport = {
      mode: "live",
      rpc: vi.fn(async (method: string) => (method === "run.list" ? runs : {})),
    } as unknown as DaemonTransport;
    const onCompareRuns = vi.fn();

    render(
      <RunHistory
        embedded
        transport={transport}
        server={makeServerTruth(runs)}
        interactionStore={store}
        onRefresh={async () => {}}
        onCompareRuns={onCompareRuns}
      />,
    );

    // Search narrows to BETA run
    const input = screen.getByTestId("history-search-input");
    await user.type(input, "BETA");
    expect(screen.getByText("BETA storyboard render")).toBeInTheDocument();
    expect(screen.queryByText("ALPHA marketing campaign")).toBeNull();

    // Clear restores all rows
    await user.click(screen.getByTestId("history-search-clear-btn"));
    expect(screen.getByText("ALPHA marketing campaign")).toBeInTheDocument();

    // Status filter chip: paused
    await user.click(screen.getByTestId("history-status-paused"));
    expect(screen.getByText("GAMMA approval checkpoint")).toBeInTheDocument();
    expect(screen.queryByText("ALPHA marketing campaign")).toBeNull();

    // Back to all status and select 2 runs to compare
    await user.click(screen.getByTestId("history-status-all"));
    const compareBtn = screen.getByTestId("history-compare-selected-btn");
    expect(compareBtn).toBeDisabled();

    await user.click(screen.getByTestId("history-compare-check-run-alpha-01"));
    await user.click(screen.getByTestId("history-compare-check-run-beta-02"));
    expect(compareBtn).toBeEnabled();

    await user.click(compareBtn);
    expect(onCompareRuns).toHaveBeenCalledWith("run-alpha-01", "run-beta-02");
  });
});

describe("Wave B (UX-4): Lightweight prefab-runtime-meta helpers", () => {
  it("generates unique NTFS-safe workspace prefab IDs and clones exposedControls", () => {
    const id1 = makeUniqueWorkspacePrefabId("Copy Writer", ["ws:copy-writer"]);
    expect(id1).toBe("ws:copy-writer-2");

    const samplePrefab = {
      id: "ws:img",
      name: "Img",
      primitive: "worker",
      defaults: {
        exposedControls: [{ key: "steps", label: "Steps", type: "slider", bindPath: "mediaGen.steps", defaultValue: 20 }],
      },
    } as unknown as Prefab;
    const controls = getPrefabExposedControls(samplePrefab);
    expect(controls).toHaveLength(1);
    expect(controls[0]?.key).toBe("steps");
    controls[0]!.key = "mutated";
    expect(samplePrefab.defaults?.exposedControls?.[0]?.key).toBe("steps");
  });
});
