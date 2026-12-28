## Overview & When to Use

This chapter walks first-time Calcite users through a complete 4-step workflow: binding a local project directory, configuring a model provider, creating and wiring a pipeline, and launching execution to inspect outputs and artifacts. Calcite is a local-first AI workflow and multi-agent IDE workbench, meaning your code, documents, artifacts, and model credentials remain stored locally on disk.

Start with this chapter when you are:

- **Launching Calcite for the first time**: Confirm which local directory the workbench targets and verify at least one model provider is reachable.
- **Validating an end-to-end flow quickly**: Use a built-in starter template or a minimal three-node graph to experience visual orchestration and the persistent bottom console in minutes.
- **Transitioning from single-chat tools**: Learn how node-to-node dataflow, live streaming telemetry, file diffs, and human approvals work together.

Once your first pipeline completes, continue to Chapters 02 through 05 to master workspace layout, multi-root resources, canvas overrides, and version/branch management.

## Entry Points & Interface Map

Running your first pipeline requires just six core entry points:

| Stage | Workbench Zone | UI Control | Shortcut | Purpose |
| --- | --- | --- | --- | --- |
| Step 1: Bind folder | Left activity rail -> `Proj` bookmark | Top project directory card | `Ctrl+B` (no node selected) | Opens the `Projects` modal to create or switch local folders and edit `environment.md` |
| Step 2: Configure models | Bottom-left rail / Top-left App Menu | Settings gear -> `Models & Keys` | `Ctrl+,` | Adds provider API keys or subscriptions, enables models, and assigns default routing |
| Step 3: Create pipeline | Empty tab hub / Left `Pipelines` header / Topbar `+` | `New Pipeline` button | None | Creates a blank canvas or loads a starter template in a new canvas tab |
| Step 3: Add nodes | Canvas empty space / Left `Nodes` bookmark | Command Palette / Drag prefab / Wire-drop | `Ctrl+K` / Double-click canvas | Inserts Built-in or Project Prefabs and connects ports |
| Step 4: Launch run | Canvas bottom-left dock / Persistent bottom bar | `Run` button or `Custom run` sliders icon | None | Starts immediately with the default goal, or opens a custom goal and budget dialog |
| Step 4: Inspect outputs | Persistent bottom status bar | Expand chevron -> 7 execution views | `Ctrl+J` | Tracks step outputs, live streams, timing/cost, file artifacts, and approvals |

## Step-by-Step Workflows

### Workflow 1: Run Your First Pipeline Using a Starter Template

For the fastest end-to-end demonstration of planning, coding, automated verification, and rework loops, start from `Multi-Loop Dev Pipeline`.

1. **Bind a local project directory**
   - Click the `Proj` bookmark on the left activity rail -> click the top project card to open the `Projects` modal.
   - Under `Switch Project`, keep `+ New Project` selected (or switch to `Open Folder` for an existing repo).
   - Pick a parent directory, enter a new folder name, keep `Initialize Git repo` checked -> click `Create & Open Project`.
   - Feedback: The left sidebar tree and the bottom status bar immediately display your active project name.

2. **Configure a model provider**
   - Click the bottom-left Settings gear (or press `Ctrl+,`) to open `Settings` -> go to `Models & Keys`.
   - Select your provider and enter an API key (or connect an existing subscription channel).
   - Toggle on the models you want available in the catalog and set one as the default model.
   - If your network requires a proxy for external model endpoints, route those provider domains under `Network Proxy`.

3. **Create a pipeline from a starter template**
   - Click `New Pipeline` in the empty tab launcher (or click `+` beside `Pipelines` in the left sidebar).
   - Select the `Multi-Loop Dev Pipeline` card, enter a name (e.g., `First Dev Pipeline`) -> click `Create`.
   - Feedback: A canvas tab opens with five pre-wired steps: Task, Plan, Code, Verify (auto-retry on reject), and Deliver.

4. **Launch and inspect outputs**
   - Click `Custom run` (sliders icon) on the canvas bottom-left dock -> enter a clear goal and optional USD budget cap -> start execution (or click `Run` for immediate launch).
   - Feedback: A live run control bar appears at the top of the canvas and active nodes highlight in place; press `Ctrl+J` to expand the bottom console.
   - Watch tokens and tool calls under `Live Stream`, then verify generated outputs and file diffs under `Step Outputs` and `Artifacts`.

### Workflow 2: Build a Minimal Three-Node Pipeline from Scratch

To experience wiring from scratch, connect a `Text Input -> Code Engineer -> Preview Card` pipeline:

1. **Create a blank pipeline**
   - Click `New Pipeline` -> keep `Blank Pipeline` selected -> name it and click `Create` to open a blank canvas tab.
2. **Add and wire three nodes via Command Palette and wire-drop**
   - Double-click empty space on the left -> search `Text Input` and press `Enter`.
   - Drag a wire from its output port onto empty space to the right -> pick `Code Engineer` from the wire-drop recommendation menu to create and connect automatically.
   - Drag from `Code Engineer`'s output port onto empty space -> select `Preview Card`.
3. **Enter input and system prompt**
   - Select `Text Input` and enter sample text in the right Inspector; select `Code Engineer`, write clear instructions in `System Prompt`, and confirm the header shows `Synced`.
4. **Save a snapshot and run**
   - Press `Ctrl+S` to freeze `v1` -> click `Run` on the persistent bottom bar -> read the final result directly on `Preview Card` or inside its Inspector `Outputs` tab.

## Key Concepts, Options & Reference

### Built-in Starter Templates Overview

| Starter Template | Built-in Topology | Ideal Use Cases |
| --- | --- | --- |
| Blank Pipeline | Empty canvas with zero preset nodes | Custom business automation, scripts, or quick prototypes |
| Multi-Loop Dev Pipeline | Task -> Plan -> Code -> Verify (auto-retry, 3-round cap) -> Deliver | Feature coding with automated test verification and rework |
| Parallel Dual Review | Two isolated worktree branches -> Merge & Inspect -> Deliver | Parallel evaluation and concurrent speedup testing |
| Headless App Control Pipeline | Read manual & observe via CUA MCP -> Understand & Guard -> Execute & Verify | Safe automated control of desktop software with verification |

### Two Core Runtime Mechanisms to Remember

- **Auto-saved draft vs. `Ctrl+S` snapshots**: Every node edit, wire change, and Inspector update writes automatically to your working draft. Press `Ctrl+S` to create an immutable version checkpoint (`v1`, `v2`, ...) you can restore at any time.
- **Automatic step caching**: On repeat runs, Calcite reuses cached outputs for upstream steps whose inputs and configuration have not changed. To recompute a step forcibly, right-click it and select `Run This Node`.

### First-Run Readiness Checklist

```text
1. Local project directory bound (real path visible at top of left Proj sidebar)
2. At least one model enabled and set as Default (Ctrl+, -> Models & Keys)
3. Start and delivery nodes wired on canvas, with v1 saved via Ctrl+S
4. Bottom console toggled via Ctrl+J to monitor Live Stream, Step Outputs, and Artifacts
```

## Guardrails & Caveats

> **Model check before execution**: Launching a pipeline with AI nodes before configuring a model triggers a clear model-unconfigured notice with a direct link to `Settings -> Models & Keys`. Your unsaved canvas draft is never lost.

> **Local file safety boundary**: Calcite only reads and writes inside your bound project directory and external folders you explicitly mount. Clicking `Remove` in the `Projects` modal never deletes files on disk.

> **Desktop Control stays off by default**: Global mouse and keyboard automation under `Desktop Control` is disabled until explicitly turned on in Settings and granted per node. Text, code, and script pipelines do not need it.

## Troubleshooting

| Symptom | Cause | Resolution |
| --- | --- | --- |
| Clicking `Run` shows model-unconfigured or HTTP 422 | No provider key is entered, or no model was toggled on and assigned as default | Press `Ctrl+,` -> `Models & Keys`, verify credentials, enable a model, and set it as default |
| Execution stalls on model requests or times out | External model endpoints require proxy routing or an incorrect proxy port is set | Open `Settings -> Network Proxy`, add target provider domains to proxy rules, and test connectivity |
| Newly created pipeline vanished after closing tabs | Closing all tabs switched the center stage to the empty tab hub, or another project is active | Click the pipeline chip under `Project Pipelines` in the empty hub, or verify the active folder in `Proj` |
| Earlier nodes finish instantly without executing on a second run | Upstream inputs and config are unchanged (cache hit), or the node output is Pinned | Right-click the node -> `Run This Node`, or press `Ctrl+J` -> `Step Outputs` to unpin locked results |
