import { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ReactFlowProvider } from "@xyflow/react";
import { describe, expect, it, vi } from "vitest";
import { DiffusionStatusHud } from "../../units/canvas/view/DiffusionStatusHud.tsx";
import { RunReadinessPill } from "../../units/canvas/view/RunReadinessPill.tsx";
import { MediaOutputStrip } from "../../components/MediaOutputStrip.tsx";
import { PrefabTagPicker } from "../../features/governance/mission/PrefabTagPicker.tsx";
import type { LiveCommanderState } from "../../store/server-truth.ts";
import type { Topology } from "../../types.ts";

function makeDiffusionTopology(): Topology {
  return {
    id: "g_diff",
    name: "Diffusion Squad",
    version: 1,
    branchId: "main",
    blackboard: {},
    nodes: {
      n_cmd: {
        uid: "n_cmd",
        lifecycle: "active",
        overrides: { label: "Commander", authority: { role: "commander" } },
      },
      n_w1: {
        uid: "n_w1",
        lifecycle: "active",
        overrides: { label: "Worker 1", workspaceIsolation: "worktree" },
      },
      n_w2: {
        uid: "n_w2",
        lifecycle: "active",
        overrides: { label: "Worker 2", workspaceIsolation: "worktree" },
      },
    },
    edges: {},
  } as unknown as Topology;
}

describe("UX-P2-5 & UX-P2-6: DiffusionStatusHud, MediaOutputStrip, PrefabTagPicker & RunReadinessPill", () => {
  it("DiffusionStatusHud renders live load, worktree pool, review badge, collapse toggle & actions", async () => {
    const user = userEvent.setup();
    const onOpenMissionRoom = vi.fn();
    const onToggleOverlay = vi.fn();
    const liveStates: Record<string, LiveCommanderState> = {
      n_cmd: {
        nodeUid: "n_cmd",
        status: "working",
        pendingReview: true,
        activeTool: "delegate",
        updatedAt: Date.now(),
      } as unknown as LiveCommanderState,
    };

    render(
      <ReactFlowProvider>
        <DiffusionStatusHud
          topology={makeDiffusionTopology()}
          liveCommanderStates={liveStates}
          governanceOverlayOn={false}
          locale="en-US"
          onOpenMissionRoom={onOpenMissionRoom}
          onToggleOverlay={onToggleOverlay}
        />
      </ReactFlowProvider>,
    );

    expect(screen.getByTestId("canvas-diffusion-hud")).toBeInTheDocument();
    expect(screen.getByTestId("diffusion-hud-load")).toHaveTextContent("Active 1/1");
    expect(screen.getByTestId("diffusion-hud-worktrees")).toHaveTextContent("Worktrees 2");
    expect(screen.getByTestId("diffusion-hud-reviews")).toHaveTextContent("1 Review");

    await user.click(screen.getByTestId("diffusion-hud-overlay-btn"));
    expect(onToggleOverlay).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId("diffusion-hud-missions-btn"));
    expect(onOpenMissionRoom).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId("diffusion-hud-collapse-btn"));
    expect(screen.queryByTestId("diffusion-hud-worktrees")).not.toBeInTheDocument();
  });

  it("MediaOutputStrip renders inline video, audio, image thumbnails & 1-click replay button", async () => {
    const user = userEvent.setup();
    const onReplayFromHere = vi.fn();

    render(
      <MediaOutputStrip
        nodeUid="n_video"
        nodeLabel="Video Composer"
        locale="en-US"
        baseUrl="http://127.0.0.1:19420"
        attachments={[
          { id: "v1", kind: "video", uri: "https://example.com/demo.mp4", name: "demo.mp4" },
          { id: "a1", kind: "audio", uri: "https://example.com/voice.mp3", name: "voice.mp3" },
          { id: "i1", kind: "image", uri: "https://example.com/frame.png", name: "frame.png" },
        ]}
        onReplayFromHere={onReplayFromHere}
      />,
    );

    expect(screen.getByTestId("media-output-strip-n_video")).toBeInTheDocument();
    expect(screen.getByTestId("media-strip-video-n_video-0")).toHaveAttribute("src", "https://example.com/demo.mp4");
    expect(screen.getByTestId("media-strip-audio-n_video-0")).toHaveAttribute("src", "https://example.com/voice.mp3");
    expect(screen.getByTestId("media-strip-img-n_video-0")).toBeInTheDocument();

    await user.click(screen.getByTestId("media-strip-replay-n_video"));
    expect(onReplayFromHere).toHaveBeenCalledTimes(1);
  });

  it("PrefabTagPicker toggles chips, mirrors CSV value, and appends custom prefab IDs", async () => {
    const user = userEvent.setup();

    function PickerHarness() {
      const [csv, setCsv] = useState("builtin:commander, builtin:engineer");
      return <PrefabTagPicker value={csv} locale="en-US" onChange={setCsv} />;
    }

    render(<PickerHarness />);
    expect(screen.getByTestId("mission-launcher-prefabs")).toHaveValue("builtin:commander, builtin:engineer");

    await user.click(screen.getByTestId("mission-prefab-chip-builtin:inspector"));
    expect(screen.getByTestId("mission-launcher-prefabs")).toHaveValue(
      "builtin:commander, builtin:engineer, builtin:inspector",
    );

    await user.type(screen.getByTestId("mission-prefab-custom-input"), "ws:custom-auditor{Enter}");
    expect(screen.getByTestId("mission-launcher-prefabs")).toHaveValue(
      "builtin:commander, builtin:engineer, builtin:inspector, ws:custom-auditor",
    );
    expect(screen.getByTestId("mission-prefab-chip-ws:custom-auditor")).toBeInTheDocument();
  });

  it("RunReadinessPill displays warn/error popover with actionable fix buttons", async () => {
    const user = userEvent.setup();
    const onOpenBlackboard = vi.fn();
    const onOpenModelSettings = vi.fn();
    const onFocusNode = vi.fn();

    const topology = {
      id: "g_check",
      name: "Check",
      version: 1,
      branchId: "main",
      blackboard: {},
      nodes: {
        n_llm: {
          uid: "n_llm",
          lifecycle: "active",
          overrides: {
            label: "Brain",
            stepMode: "single_turn",
            stateBinding: { messagesKey: "messages" },
          },
        },
      },
      edges: {},
    } as unknown as Topology;

    render(
      <RunReadinessPill
        topology={topology}
        prefabsById={{}}
        models={[]}
        locale="en-US"
        onOpenBlackboard={onOpenBlackboard}
        onOpenModelSettings={onOpenModelSettings}
        onFocusNode={onFocusNode}
      />,
    );

    const pill = screen.getByTestId("canvas-run-readiness-pill");
    expect(pill).toHaveAttribute("data-readiness-status", "warn");
    await user.click(pill);
    expect(screen.getByTestId("canvas-run-readiness-popover")).toBeInTheDocument();

    const fixBtn = screen.getByRole("button", { name: /Declare Slot/i });
    await user.click(fixBtn);
    expect(onOpenBlackboard).toHaveBeenCalledTimes(1);
  });
});
