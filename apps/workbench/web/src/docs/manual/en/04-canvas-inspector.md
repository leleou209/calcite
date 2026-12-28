## Overview & When to Use

The Pipeline Canvas and the right-side Node Inspector form Calcite's core visual studio. You compose resource inputs, AI agents, verifiers, custom scripts, approval gates, subflows, and delivery sinks on the canvas, while fine-tuning models, system prompts, `{{nodeUid.portId}}` references, port contracts, tool guardrails, and prefab synchronization in the Inspector.

Use this chapter whenever you need to:

- **Author and tidy graphs rapidly**: Combine the Command Palette, type-aware wire-drop suggestions, port rotation, and routing nodes to keep large graphs readable.
- **Customize one node without mutating global templates**: Keep edits as local per-node overrides by default, then selectively push proven improvements back to a Project Prefab.
- **Modularize and debug incrementally**: Encapsulate steps into drill-in Subflows with sandbox test runs, bypass nodes on the fly, and execute single nodes or downstream slices.

## Entry Points & Interface Map

| Region | Trigger / Location | Core Controls & Menu Items | Shortcuts |
| --- | --- | --- | --- |
| Three node creation entries | (1) Double-click canvas / hotkey; (2) Left `Nodes` bookmark; (3) Wire-drop onto empty canvas | Command Palette, prefab drag/arm-to-place, type-matched Wire-Drop Quick Menu; also right-click empty canvas | `Ctrl+K` / Double-click canvas |
| Canvas bottom-left dock | Fixed floating bar at bottom-left | Add Node (`+`), Zoom (`-` / `%` reset / `+`), Fit View, Select/Pan mode toggle, Auto Layout, Save Version, Run/Stop, Custom Run | `F` / `Ctrl+0` / `Ctrl+S` |
| Context menus | Right-click canvas, node, or edge | Canvas: quick-add nodes & routing primitives, Auto Layout, Fit View; Node: Properties, Enter/Wrap Subflow, Run This Node, Rotate Ports, Bypass/Mute, Pin, Duplicate, Delete; Edge: Edge Kind, Insert Reroute, Convert to Relay Pair, Delete | `R` / `Ctrl+B` / `Delete` |
| Right Node Inspector | Click or double-click any node; reopen via top-right `Properties` pill when collapsed | Header (node badge, editable title, draft sync dot, Reset Session, Full Editor, prefab link subtitle) + tabs (`Config`, `Inputs & Outputs`, `Outputs`) | `Ctrl+E` (Full Editor) |
| Subflow breadcrumb bar | Top-left of canvas after double-clicking a `Subflow` node | `Back to Pipeline` / `Back`, path breadcrumbs, `+ Input Pin` / `+ Output Pin`, `Test Run`, `Results`, `Clear Tests` | None |

## Step-by-Step Workflows

### Workflow 1: Add Nodes via Three Entries, Wire Smartly, and Control Execution Modes

1. **Choose the fastest node creation entry**
   - **Entry 1 (Command Palette)**: Double-click empty canvas or press `Ctrl+K` -> type any Chinese or English prefab name, class, or tag -> press `Enter` to place. The same palette jumps to existing canvas nodes and runs quick commands (`Auto Layout Canvas`, `Fit Canvas View`, `Quick Run Pipeline`, `Save Pipeline Version`, `Toggle Live Browser`, `Toggle Light / Dark Theme`).
   - **Entry 2 (Left `Nodes` bookmark)**: Open `Nodes` on the left rail (or click `+` on the canvas dock) -> drag any prefab into place, or click to arm it and click the canvas to drop.
   - **Entry 3 (Wire-Drop Quick Menu)**: Drag a wire from an output handle (or backward from an input handle) and release on empty space -> Calcite ranks direction- and type-compatible nodes (e.g., `Image` outputs prioritize image generation, compare pickers, verifiers, and preview/artifact sinks) -> pick one to create and connect in a single gesture.

2. **Rotate ports, assign edge semantics, and route cleanly**
   - Select one or more nodes and press `R` (or right-click -> `Rotate Ports 90° CW`) to cycle handle orientation (`0° / 90° / 180° / 270°`).
   - Right-click any edge to switch among `Required Flow`, `Optional Context`, `Reject / Rework`, and `On Error`, or select `Insert Reroute Node` / `Convert to Relay Pair` to clean up long crossings.

3. **Bypass or mute nodes while iterating**
   - Select nodes and press `Ctrl+B` (or right-click -> `Bypass (Pass Through)`) to skip computation while forwarding upstream data straight downstream.
   - Right-click -> `Mute (Disable)` to halt execution along that branch completely.

### Workflow 2: Configure Inspector Fields, Port References, and Prefab Sync

1. **Tune parameters and bind upstream slots**
   - Click a node to open `Config`. Set `Model`, `System Prompt` (with `AI Polish` and `Full Editor` actions), `Acceptance Criteria` (for verifiers), and `Tool Permissions` (`Chat Only`, `Read-only`, `Read/Write`), plus `Advanced Tools, Guardrails & Mounts` for browser policies, desktop guardrails, MCP servers, CLI tool kits, and per-node tool prompt overrides.
   - Reference exact upstream outputs inside prompts using `{{nodeUid.portId}}` (enable `Show Port IDs` under `Inputs & Outputs` to view or customize port IDs).
   - On blur or `Ctrl+S`, the header status indicator confirms `Synced`.

2. **Manage per-node overrides vs. Push to Prefab**
   - Any modified field displays an override dot beside its label and appears under `Prefab Link · Node Overrides`:
   - **Keep local (default)**: Leave as-is to affect only this node on this pipeline.
   - **Push to Prefab**: Check the fields you want shared -> click `Push to Prefab` to write changes back to the linked Project Prefab (for read-only Built-in Prefabs, Calcite directs you to `Save as New Prefab` first).
   - **Reset, sync, or unlink**: Click `Reset` per field (or `Reset to Prefab` for all), `Sync Version` when the prefab advances in the Factory, or `Unlink` to detach into a standalone node.

3. **Manage ports and input delivery policies**
   - Open `Inputs & Outputs` to add inputs, references, outputs, rejection outputs, or conditional routes.
   - Under `Config -> Input Delivery`, toggle each input port between `Inline Content` and `On-Demand Manifest` (token-saving) and choose `Single`, `Collection`, or `Packet` bundling.

### Workflow 3: Drill Into Subflows and Run Single-Step or Downstream Replays

1. **Wrap and drill into a Subflow**
   - Box-select related nodes -> right-click -> `Wrap into Subflow` (or drop a blank `Subflow` node).
   - Double-click the Subflow node (or right-click -> `Enter Subflow`) to open its internal canvas and top-left breadcrumb bar.

2. **Edit bus pins and sandbox-test**
   - `Subflow Input Bus` and `Subflow Output Bus` mirror the outer node's ports in real time; click `+ Input Pin` / `+ Output Pin` in the breadcrumb bar to expand interfaces.
   - Click `Test Run` -> wired inputs automatically prefill from outer upstream outputs when available -> click `Start Test Run` to validate inside a sandbox and inspect `Results` without altering main pipeline runs. Click `Back to Pipeline` to return.

3. **Right-click single-step and partial downstream reruns**
   - Right-click any executable node (at root or inside a Subflow) and choose `Run This Node` (if required upstream steps lack outputs yet, Calcite automatically upgrades the scope to run unready prerequisites first).
   - To edit an output and replay only downstream steps, open Inspector `Outputs` -> `Edit & Pin` or `Replay Downstream`, or edit inline in the bottom console's `Step Outputs` tab and click `Pin & Replay Downstream`.

## Key Concepts, Options & Reference

### Port Reference Syntax (`{{nodeUid.portId}}`)

```text
Draft the final implementation brief from these upstream slots:
- Requirements: {{task_in.out}}
- Reviewer rejection notes: {{reviewer_1.reject}}
- Architecture reference: {{spec_doc.text}}
```

- `nodeUid`: Unique ID of the upstream node on the canvas (visible in Command Palette `Jump to Node`).
- `portId`: Output port identifier on that upstream node (toggle `Show Port IDs` in `Inputs & Outputs` to inspect or edit).
- Explicit references remove ambiguity whenever a node receives multiple edges or reads from multi-output ports.

### Per-Node Override vs. Push to Prefab vs. Unlink

| Strategy | Scope of Effect | Prefab Link State | Best Used When |
| --- | --- | --- | --- |
| Local node override (default) | Only the selected node instance | Linked; unmodified fields stay inherited | Pipeline-specific prompt, model, or guardrail tuning |
| Push to Prefab | Updates linked Project Prefab and all inheriting nodes | Linked; synced fields clear override markers | Promoting a verified improvement project-wide |
| Reset / Reset to Prefab | Clears one or all local overrides on this node | Linked and fully synchronized | Undoing experimental tweaks quickly |
| Save as New Prefab | Creates a brand-new Project Prefab from current config | Reusable across all pipelines | Customizing a read-only Built-in Prefab or creating a variant |
| Unlink | Bakes effective config directly into the node | Standalone; ignores future Factory updates | Isolating a bespoke node from future prefab edits |

### Essential Canvas Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `Ctrl+K` / Double-click canvas | Open Canvas Command Palette (add node, jump to node, run command) |
| `Space + Drag` / Middle-mouse drag | Pan viewport temporarily (or toggle Pan mode on bottom-left dock) |
| `F` / `Ctrl+0` | Fit entire pipeline into view |
| `Ctrl+=` / `Ctrl+-` | Zoom in / zoom out (click zoom percentage pill to reset to 100%) |
| `Ctrl+A` / Arrow keys / `Shift+Arrow` | Select all nodes / nudge `8px` / nudge `32px` |
| `R` | Rotate ports 90 degrees clockwise on selected nodes |
| `Ctrl+B` | Toggle `Bypass (Pass Through)` on selected nodes (toggles left sidebar when none selected) |
| `Ctrl+C` / `Ctrl+V` / `Ctrl+D` | Copy / paste / duplicate selected nodes in place |
| `Ctrl+Z` / `Ctrl+Y` or `Ctrl+Shift+Z` | Undo / redo last topology or layout change |
| `Delete` / `Backspace` | Delete selected nodes or disconnect selected edge |
| `?` | Toggle canvas shortcuts overlay |

## Guardrails & Caveats

> **Built-in Prefabs are read-only**: You cannot push overrides directly into a `Built-in Prefab`. Clicking `Push to Prefab` on a built-in-linked node opens `Save as New Prefab` so you can safely evolve it as a `Project Prefab`.

> **Bypass vs. Mute execution behavior**: `Bypass` skips node execution and passes upstream inputs straight through—ideal for temporarily skipping a polish or verification step. `Mute` halts execution on that path without emitting output, stopping downstream steps whose required input depends solely on it.

> **Subflow bus nodes cannot be deleted via keyboard**: `Subflow Input Bus` and `Subflow Output Bus` anchor inner wiring to outer ports. Right-click a bus node and pick `Prune Unwired Pins`, or remove pins individually in `Inputs & Outputs`.

## Troubleshooting

| Symptom | Cause | Resolution |
| --- | --- | --- |
| Clicking `Run This Node` on a middle step also runs earlier nodes | Required upstream steps have no cached outputs yet, so the target cannot execute empty | Expected safety upgrade (`run_to_node`); subsequent single runs reuse those outputs, or Pin synthetic outputs first |
| Editing a prompt in the Inspector did not update another pipeline sharing the same prefab | Canvas edits default to local per-node overrides to protect other pipelines | Scroll to `Prefab Link · Node Overrides`, check the edited fields, and click `Push to Prefab` |
| A desired input source prefab is missing from the Wire-Drop Quick Menu | Dropping from an output port hides direction-incompatible pure sources by default (and vice versa) | Type the node name in the menu's search input—explicit search queries the entire catalog |
| Selecting a node on the canvas does not reveal the right Inspector | The Inspector was previously collapsed via its header close button | Double-click the node, or click the `Properties` pill button in the top-right corner of the canvas |
