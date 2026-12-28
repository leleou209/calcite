## Overview & When to Use

The **Bottom Run Console (`Ctrl+J`)** is Calcite's cross-tab operational dock for live debugging, partial downstream replay, cost profiling, artifact auditing, branch comparison, and human approvals. Whether you are working in a pipeline canvas, code editor, App Specialists, Data & Knowledge, or Settings, a persistent `28px` collapsed status strip remains anchored at the bottom of the workbench shell and never unmounts across tabs.

Expanding the drawer exposes **7 specialized sub-tabs** (5 pipeline-scoped tabs plus 2 global tabs), tailored for:

- **Low-cost iterative debugging**: Edit any intermediate step inline under **Step Outputs** and click **Pin & Replay Downstream** to re-run only downstream branches without re-paying for upstream steps.
- **Real-time tracing and profiling**: Stream thinking blocks, output tokens, and tool traces in **Live Stream**, then inspect wall time, critical path, parallel speedup, and cache savings in **Timing & Cost**.
- **Delivery review and approvals**: Inspect file diffs, evidence trails, run/branch comparisons, and clear waiting Human Gates or budget pauses from one unified drawer.

## Entry Points & Interface Map

Open or collapse the Bottom Run Console from anywhere using either control:

- Press the global shortcut `Ctrl+J` from any workbench tab.
- Click the chevron button at the far left of the `28px` status strip, or click the right-hand **Running** / **Pending** pills to jump directly into **Run History** or **Approvals**.

The collapsed strip and expanded header consist of six primary regions:

| Interface Area | State | Key Elements & Interactions |
| --- | --- | --- |
| Scope Pill | Collapsed strip & expanded header | Shows `Project / Pipeline [@branch] [/ Subflow]` with a live status dot; clicking from any non-canvas tab jumps back to that pipeline canvas. |
| Quick Run Controls | Collapsed strip (left) | Context-sensitive action button: **Run** (idle), **Resume** (paused), or **Stop** (running/waiting), alongside status and USD cost summary. |
| Pipeline Scope Selector | Expanded header (left) | Defaults to **Follow Active Pipeline** or pins a specific workspace pipeline (pin icon appears on Scope Pill); auto-resets on project switch. |
| 7 Sub-Tab Navigation Bar | Expanded header (center) | Divided into 5 pipeline tabs (**Step Outputs**, **Live Stream**, **Timing & Cost**, **Artifacts**, **Run Diff**) and 2 global tabs (**Run History**, **Approvals** with pending badge). |
| Global Status Pills | Collapsed strip (right) | Displays **Running N**, **Pending N / No Pending**, **Desktop Armed / E-Stopped**, daemon connection alerts (**Reconnecting... / Disconnected**), and `Ctrl+J`. |
| Top Edge Resize Splitter | Expanded drawer top edge | Drag vertically to resize height (default body `228px`, total `266px`); **double-click** to reset immediately to default height. |

## Step-by-Step Workflows

### Workflow 1: Edit a Step Output Inline, Pin It, and Replay Downstream

1. After running a pipeline, press `Ctrl+J` to expand the console and select **Step Outputs**. Review each node's status, round number, upstream provenance, and any red **Failed** error callout.

2. Locate the intermediate step you want to refine and edit its output directly inside the card's text/Markdown editor.

3. Click **Pin & Replay Downstream**. Calcite locks your edited payload onto the node's latest archive entry (`archive.pin`) and starts a partial run (`replay_from_node`) covering only downstream steps.

4. If the pipeline uses blackboard keys, scroll to **Shared Variables**, check each key's version tag (`v1`, `v2`), edit the value, and click **Save Variable**.

> Expected feedback: A confirmation toast reports that the output was pinned and downstream replay started; upstream steps remain cached while downstream steps re-execute cleanly.

### Workflow 2: Trace Live Streams & Profile Performance in the Waterfall

1. Click **Run** on the bottom status strip, then expand the console onto **Live Stream**. The step dropdown follows the running node automatically and lets you switch to any non-archived step.

2. Track live pulse, phase, elapsed duration, output characters, thinking characters, and tool call count in the header; expand or collapse **Thinking** and toggle **Auto-scroll** to hold your reading position.

3. Expand any card under **Tool Traces** to inspect full **Input** and **Result** payloads (persisted traces reload automatically after page refreshes).

4. When the run completes, switch to **Timing & Cost** (click **Load Timing Details** if not yet populated). Click any Gantt row to center that node on the canvas, or click **Expand Wide** for a full-screen modal showing complete duration, token, and cost columns (`Esc` to close).

> Expected feedback: Failed steps appear in a clickable summary at the top of both **Live Stream** and **Timing & Cost**, while the waterfall clearly highlights done, cached, failed, and skipped spans.

### Workflow 3: Clear Approvals, Inspect Artifacts & Compare Branches

1. Whenever **Pending N** highlights in amber on the bottom strip, click it to jump straight to **Approvals**. Inspect the gate payload, form, or budget pause, then click **Approve**, edit text to trigger **Edit & Approve**, enter a reason to **Reject**, select a **Route**, or click **+$1.00** to extend budget.

2. Switch to **Artifacts**, filter runs by kind in the left pane, pick an artifact file, and toggle the right pane across **Preview** (rendered Markdown, raw source, OpenUI replay, copy/download), **File Diff** (unified colorized diff), and **Evidence** (tool execution traces).

3. Switch to **Run Diff** to use **Compare Two Runs** or **Compare Branches**, examining per-node output changes, verdicts, cost deltas, and workspace file diffs; click **Promote** and confirm the safety dialog when ready to merge a superior branch into `main`.

> Expected feedback: Answering a gate resumes the suspended run immediately; **Run History** also lets you **Resume** interrupted runs or jump straight into any run's **Artifacts**.

## Guardrails, Parameters & Reference

### All 7 Console Sub-Tabs Reference

Listed in left-to-right header order across pipeline and global scopes:

| Sub-Tab | Scope | Capabilities & Primary Actions |
| --- | --- | --- |
| Step Outputs (`vars`) | Pipeline | Per-node output cards, upstream provenance, error callouts, **Pin & Replay Downstream**, and **Shared Variables** editor |
| Live Stream (`live`) | Pipeline | Streaming thinking blocks, Markdown token stream, **Auto-scroll** toggle, expandable **Tool Traces**, and failed-step jump links |
| Timing & Cost (`waterfall`) | Pipeline | 8 efficiency KPIs, color-coded Gantt waterfall, click-to-focus canvas node, and **Expand Wide** overlay (`Esc` to close) |
| Artifacts (`artifacts`) | Pipeline | Two-pane browser with run-kind filters, **Preview** (rich/source/replay), **File Diff**, and **Evidence** trace viewer |
| Run Diff (`diff`) | Pipeline | **Compare Two Runs** and **Compare Branches** (outputs, verdicts, cost deltas, file diffs) plus guarded **Promote** to main |
| Run History (`history`) | Global | Filterable run catalog with detail view, one-click **Resume** for paused/interrupted runs, debug jump, and artifact shortcut |
| Approvals (`approvals`) | Global | Human Gate and budget-pause queue supporting Approve, Edit & Approve, Reject with reason, Route, and `+$1.00` budget grant |

### Timing & Cost 8 Efficiency KPIs

Computed automatically upon run completion via `run.metrics`:

| KPI Pair | Meaning & Optimization Value |
| --- | --- |
| Wall Time / Critical Path | Compares end-to-end duration against the longest dependency chain to spot serial bottlenecks |
| Parallel Speedup / Scheduler Overhead | Measures effective concurrency gains and engine scheduling overhead |
| Cache Hits / Est. Saved USD | Counts nodes skipped via cache reuse and estimates saved model spend |
| Reject Rounds / Cache Read Ratio | Tracks reviewer rejection loops and prompt-cache read efficiency |

### Status Strip Shortcuts & Controls

The bottom strip stays mounted across every workbench view and supports these direct controls:

| Control / Shortcut | Behavior |
| --- | --- |
| `Ctrl+J` | Expands or collapses the Bottom Run Console from any workbench view |
| Drag / Double-click top splitter | Drag vertically to adjust drawer height; double-click to reset to default (`228px` body) |
| Click Scope Pill | Jumps back to the scoped pipeline canvas from non-canvas views |
| Click Run / Resume / Stop | Launches the scoped pipeline when idle, resumes paused runs, or stops active/waiting runs |
| Click Pending Pill | Opens the console straight to **Approvals** to clear Human Gates or budget pauses |
| Click Desktop Status Pill | Shown when Desktop Control is armed or emergency-stopped; jumps straight to Desktop Control monitor |

## Safety & Guardrails

> **Pin & Replay requires an existing non-archived step output**: Steps without recorded output, archived nodes, and internal subflow bus ports keep **Pin & Replay Downstream** disabled to prevent empty payloads from propagating downstream.

> **Branch promotion overwrites local workspace files**: Clicking **Promote** under **Run Diff -> Compare Branches** opens a destructive confirmation dialog because promoting applies the branch snapshot onto your local workspace. Save or commit uncommitted edits first.

> **Stale counts remain muted during reconnection**: While the local daemon is **Reconnecting...** or **Disconnected**, Running and Pending pills display last-known numbers in muted styling and refresh automatically once live sync returns.

## Troubleshooting

| Symptom | Cause | Resolution |
| --- | --- | --- |
| **Step Outputs** shows "No runs yet" or empty step cards | Scoped pipeline has not been executed, or the scope selector is pinned to another pipeline | Reset the scope dropdown to **Follow Active Pipeline** and click **Run** on the bottom strip. |
| Clicking **Pin & Replay Downstream** does not re-run upstream nodes | By design, pinning freezes the edited node and reuses upstream caches to save tokens and time | Clear the node's pin on the canvas and trigger a full pipeline run if you want upstream steps regenerated. |
| **Timing & Cost** displays only a placeholder hint with no chart | Run is still in progress, or metrics have not auto-loaded yet | Wait until the run finishes, then click **Load Timing Details** to fetch `run.metrics`. |
| A pinned pipeline in the console clears after changing projects | Switching projects resets `pinnedGraphId`, `pinnedRunId`, and artifact selection to avoid cross-project leakage | Re-select the pipeline in the expanded console's scope selector after opening the target project. |
| Pipeline pauses while **Pending N** highlights in amber | Execution reached a Human Gate or hit the configured run budget cap | Click **Pending N** on the bottom strip to open **Approvals**, then approve, edit, reject, route, or grant **+$1.00**. |
