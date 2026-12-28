## Overview & When to Use

Iterating on multi-step AI pipelines brings two persistent challenges: preserving reliable rollback checkpoints before making risky topology edits, and experimenting with bold prompt or model rewrites without disturbing your stable production flow. Calcite addresses pipeline definition evolution in `Versions & Branches`, keeping it strictly separated from live execution logs on the bottom console's Run History axis.

Use `Versions & Branches` whenever you need to:

- **Freeze stable milestones**: Press `Ctrl+S` after validating a prompt or wiring update to create an immutable snapshot (`v1`, `v2`, ...) that can be restored anytime.
- **Isolate parallel experiments**: Fork a branch from a specific step so its artifacts and context remain isolated from `main`, compare runs side by side, and promote the winner.
- **Back up or transfer pipelines**: Export complete pipeline definitions as `.calcite.json` bundles and import them into other projects.

## Entry Points & Interface Map

| Interface Region | How to Reach | Key Controls & Subtabs | Shortcut | Role |
| --- | --- | --- | --- | --- |
| Save Pipeline Version modal | Canvas hotkey / Canvas dock save button / Versions tab `Save Version` | Next version badge (`vN`), optional `Version Title`, optional `Version Notes`, `Save Version` | `Ctrl+S` | Freezes the auto-saved working draft into an immutable version checkpoint |
| Draft unsaved indicators | Topbar canvas tab title / Canvas bottom-left dock save button | Highlighted draft dot | None | Signals that the working draft contains edits ahead of the latest saved version |
| Left `Proj` tree controls | Left `Proj` bookmark -> active pipeline sub-items | `Versions & Branches` row (shows active branch), branch selector dropdown (when >1 branch exists), `Run History` link | None | Opens the active pipeline's Versions & Branches tab or switches active branch inline |
| `Versions & Branches` hub | Left `Proj` tree click, or hover any non-active pipeline -> branch icon | Breadcrumb bar (Project / pipeline switcher) + three subtabs: `All Pipelines`, `Versions`, `Branches` | None | Handles `.calcite.json` import/export, immutable version restore, and branch management |
| Bottom Run Console | Expand persistent bottom status bar | `Run History`, `Step Outputs`, `Artifacts`, `Run Diff`, `Timing & Cost` | `Ctrl+J` | Tracks actual run executions, live logs, generated files, cost waterfalls, and output diffs |

## Step-by-Step Workflows

### Workflow 1: Freeze an Auto-Saved Draft with `Ctrl+S` and Restore Safely

1. **Edit freely with continuous draft auto-save**
   - Every node move, wire edit, and Inspector change writes immediately to your working draft so page reloads or restarts never lose work.
   - Whenever the draft diverges from the latest saved checkpoint, a draft dot appears on both the canvas tab and the bottom-left dock save button.

2. **Freeze an immutable version with `Ctrl+S`**
   - Press `Ctrl+S` (or click the dock save button, or `Save Version` under `Versions`) to open `Save Pipeline Version`.
   - Confirm the incremented version badge (e.g., `v2`), optionally edit `Version Title` and `Version Notes` (both may be left blank), and click `Save Version`.
   - Feedback: The draft dot clears and the immutable record is permanently added to the version table.

3. **Restore any prior version without losing history**
   - Open `Versions & Branches` from the left `Proj` tree -> stay on the `Versions` subtab.
   - Locate the target checkpoint and click `Restore Version` -> confirm in the dialog.
   - Feedback: Calcite creates a **brand-new higher version** populated with the target version's structure and returns you to the canvas; every prior version stays preserved in history.

### Workflow 2: Fork an Experimental Branch, Compare Runs, and Promote to Main

1. **Create a branch from a specific step**
   - Switch to the `Branches` subtab inside `Versions & Branches`.
   - In the top fork panel, enter a branch name (e.g., `experiment-v2`) and select `Fork at: <Step Name>` so the branch copies upstream artifacts and context from that step without touching `main`.
   - Click `Create Branch`; the new branch appears in the table showing its parent and fork step.

2. **Switch and iterate in isolation**
   - Click `Switch` on the branch row (or choose it from the branch dropdown in the left `Proj` sidebar).
   - Feedback: The persistent bottom bar displays `@<branch-name>` beside your `Project / Pipeline` scope pill. Any prompt changes, model swaps, and runs stay strictly isolated from `main`.

3. **Compare outputs and promote to main**
   - Click `Compare` on the branch row (or press `Ctrl+J` -> `Run Diff`) to inspect actual outputs, file diffs, and costs side by side against `main`.
   - Once verified, return to `Branches` and click `Promote` on the winning branch -> confirm to merge its latest artifacts and workspace snapshot onto `main`.

### Workflow 3: Export and Import `.calcite.json` Pipeline Bundles

1. **Export the active pipeline definition**
   - Open `Versions & Branches -> Versions` -> click `Export Pipeline (.calcite.json)` at the top right.
   - Feedback: Downloads a self-contained `.calcite.json` bundle capturing topology, node settings, and port definitions for backup or sharing.

2. **Import into any project for further iteration**
   - Switch to the `All Pipelines` subtab -> click `Import Pipeline (.calcite.json)` -> select the bundle file.
   - Feedback: Registers the imported pipeline in the active project and refreshes the list so you can open and evolve it immediately.

## Key Concepts, Options & Reference

### Auto-Saved Draft vs. `Ctrl+S` Immutable Version Snapshot

| Dimension | Auto-Saved Working Draft | `Ctrl+S` Immutable Version (`v1`, `v2`, ...) |
| --- | --- | --- |
| Trigger | Automatic on every node edit, wire change, or Inspector blur | Explicit user action via `Ctrl+S` or `Save Version` |
| Mutability | Continuously updated in place | Immutable once created; permanently preserved in history |
| Annotations | No separate title or release notes | Supports optional Version Title and multi-line Version Notes |
| Rollback mechanism | In-session `Ctrl+Z` / `Ctrl+Y` undo/redo | Cross-session `Restore Version` (appends a new version without deleting history) |
| Visual indicator | Draft dot visible on canvas tab and dock save icon | Draft dot clears once draft matches latest saved version |

### Clear Boundary: Version & Branch Axis vs. Bottom Run History Axis

Calcite separates **pipeline definition history** from **execution history** into two independent timelines:

| Comparison Axis | Versions & Branches (`Versions & Branches` tab) | Run History (`Ctrl+J` Bottom Console) |
| --- | --- | --- |
| What it governs | **Design-time definition**: topology, edges, prompts, models, ports, overrides, and branch forks | **Execution-time ledger**: individual run instances, step outputs, live streams, files, timing/cost, and approvals |
| Core operations | `Ctrl+S` save version, `Restore Version`, `Create Branch` / `Switch` / `Promote`, export `.calcite.json` | Run/Pause/Stop, inspect `Step Outputs` & `Artifacts`, `Pin & Replay Downstream`, compare runs in `Run Diff` |
| Rollback scope | Restoring a version rolls back canvas nodes and settings; it **never deletes** past run records or artifacts | Clearing or pinning outputs affects runtime cache only; it **never modifies** saved `v1/v2` checkpoints |
| Comparison role | Tracks structural lineage and fork origin; click `Compare Runs` to jump into execution diff | `Run Diff` compares actual text outputs, file diffs, and cost across any two runs (`main` vs. branch) |

### Typical Iteration Lifecycle

```text
v1 (baseline) -> edit canvas draft -> partial test runs -> Ctrl+S save v2
                                                               |
                   Create branch experiment-v2 <---------------+
                              |
                   tune & run -> bottom Run Diff check -> Promote to main
```

## Guardrails & Caveats

> **Restoring replaces unsaved draft edits**: Clicking `Restore Version` replaces any un-snapshotted draft changes on the canvas with the selected version's structure. Press `Ctrl+S` first if your current draft contains work you want to keep.

> **Promoting overwrites `main` with the branch snapshot**: `Promote` merges the selected branch's latest artifacts and workspace snapshot onto `main`. Always inspect outputs in `Artifacts` and `Run Diff` before confirming; `main` itself cannot be promoted.

> **Concurrent version conflict protection (HTTP 409)**: If the AI Assistant or another session advances the pipeline version while you are viewing `Versions`, restoring triggers a conflict dialog asking you to refresh to the latest version before confirming, preventing silent overwrites.

## Troubleshooting

| Symptom | Cause | Resolution |
| --- | --- | --- |
| Many canvas edits were made, yet `Versions` only lists `v1` | Canvas edits auto-save to the working draft rather than creating noisy automatic version rows | Press `Ctrl+S` (or click the dock save button) whenever you want to record a named checkpoint |
| Restoring `v2` created `v5` instead of resetting the counter back to `v2` | Calcite uses append-only immutable versioning so `v3` and `v4` stay recoverable | Expected behavior; your active canvas matches `v2`, and `v3` / `v4` remain available in the table |
| Cannot find generated code or output diffs inside the `Versions` tab | `Versions` tracks pipeline definitions; actual run outputs and file diffs belong to the Run History axis | Click `Compare Runs` at the top right of `Versions`, or press `Ctrl+J` -> `Run Diff` / `Artifacts` |
| Edits or outputs from an experimental branch seem missing on the canvas | The active branch switched back to `main` or another branch | Check for `@<branch>` on the persistent bottom bar; switch back via the left `Proj` branch dropdown or `Versions & Branches -> Branches` |
