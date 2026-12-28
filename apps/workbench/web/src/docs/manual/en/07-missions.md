## Overview & When to Use

Mission Room is Calcite's full-width, three-pane multi-agent delivery center for cross-file and multi-module engineering work. It brings together one-line mission launching, concurrent agent execution inside isolated Git worktrees, a real-time shared collaboration board with `@mention` steering, and a structured evidence inspector for verified 3-way merge landing.

Reach for Mission Room instead of single-turn chat or a strictly sequential pipeline when:

- **Work spans multiple modules in parallel**: A feature requires simultaneous changes across UI components, backend handlers, migrations, and automated tests orchestrated by a commander.
- **Your main working tree must stay protected**: Writable workers edit code inside detached Git worktrees without colliding on file locks, while read-only verifiers run real tests before any code touches your workspace.
- **You need live supervision and auditable sign-off**: You want streaming visibility into active tool calls, instant mid-flight steering via `@member`, and per-criterion proof inspection prior to landing changes.

## Entry Points & Interface Map

Open **Mission Room** from the empty-tab hub or the left sidebar. You can also jump straight into Mission Room from a live commander node on the pipeline canvas or from the right-side **Governance** drawer. Mission Room binds automatically to the active `Project / Pipeline / Branch` governance domain.

| Interface Zone | Key Controls & Subsections | Purpose |
| --- | --- | --- |
| Top Mission Launcher | Domain pill (`Project / Pipeline / Branch`), single-line goal input, `Auto Team` / `Canvas Team` switch, `Final Review` toggle, `Launch Mission`, `Refresh`, collapsible `Advanced Authorization` | Launch a mission in one sentence, choose ephemeral auto-assembly or your canvas team, and optionally configure acceptance criteria, hard deadline (minutes), and allowed prefab IDs. |
| Left Pane (`Orders & Team`) | `Order Tree` (hierarchical orders, cost/status readout, inline `Pause` / `Resume` and `Locate on canvas` icons) and `Live Roster` (canvas commanders/members plus `Ephemeral` workers with active tool badges and quick `@` buttons) | Switch the inspected order, monitor live tool activity per agent, pause or resume running orders, and jump back to the owning commander node on the canvas. |
| Center Pane (`Live Board`) | Filter chips (`All` / `Board` / `Stream` / `Reports` / `Selected Only`), unified real-time activity feed, quick `@mention` bar, and steering composer | Follow streaming turns, tool call starts/completions, progress reports, stall warnings, and pending requests; mention `@member` or `@all` to wake idle agents or steer active work. |
| Right Pane (`Evidence & Review`) | Order summary & token/USD usage, `Criteria & Evidence` (clickable proof previews & copy), `Execution Steps`, `Isolated Worktrees` (`Land Worktree` / `Discard`), `Delegation & Model Audit`, `Review Verdict` | Inspect proofs and file diffs per step, land verified worktrees via 3-way merge or discard them cleanly, and submit `Accept`, `Request Evidence`, or `Request Rework`. |
| Canvas & Right Governance Drawer | Live commander pulse rings and busy badges on canvas; Governance drawer exposes `Pause`, `Resume`, `Emergency Stop`, `Take Over`, policy editing, and deadline controls | Coordinate seamlessly between visual topology and active missions, including confirmed emergency stops and human takeover. |

## Step-by-Step Workflows

### Workflow 1: Launch a Parallel Auto-Assembled Mission in One Line

1. Open your target project and pipeline, then open **Mission Room** and verify the top domain pill matches the intended `Project / Pipeline / Branch`.
2. Enter a clear objective in the launcher input, keep team mode set to **Auto Team**, and leave **Final Review** enabled so final acceptance waits for your sign-off.
3. Optionally expand **Advanced Authorization** to list line-by-line **Acceptance criteria**, specify a **Deadline (minutes, optional)**, or adjust **Allowed prefab IDs** (defaults to `builtin:commander, builtin:engineer, builtin:inspector, builtin:reader`).
4. Press `Enter` or click **Launch Mission**. The root order appears immediately in **Order Tree**, and the commander spawns temporary workers on demand from the ephemeral pool (marked **Ephemeral** in **Live Roster**).

Expected result: **Live Board** streams turn starts, live text deltas, and tool calls in real time. When the mission completes, ephemeral workers retire automatically without leaving clutter on your permanent canvas.

### Workflow 2: Steer Mid-Flight with `@mentions` and Pause/Resume Controls

1. Monitor progress in **Live Board** (filter by **Stream** or **All**) and watch active tool badges in **Live Roster**.
2. If direction drifts, a **Stall** warning appears, or you want to add a constraint, click an agent chip (`@<memberId>`) or `@all` above the composer, type your instruction, and press `Enter` (or `Ctrl+Enter`; use `Shift+Enter` for a newline).
3. Posting both records a message on the shared board (waking idle agents) and dispatches a live steering signal into running or issued orders.
4. To halt in-flight model execution immediately while you rethink scope, click the inline **Pause** icon on the order row in **Order Tree** (or trigger **Emergency Stop** from the right-side **Governance** drawer to terminate the order completely). Click **Resume** when ready to continue.

Expected result: Pausing or stopping aborts in-flight model turns immediately; steering notes appear on the board and guide the next tool calls of the mentioned agent.

### Workflow 3: Inspect Proofs, Land Isolated Worktrees, or Request Rework

1. Once an order reaches **Awaiting review**, select it in **Order Tree** to open its full package in **Evidence & Review**.
2. Click proof links under **Criteria & Evidence** to preview the referenced path, digest, run ID, and excerpt inline (click **Copy** to archive the ref, or click the crosshair icon to locate the commander on the canvas).
3. Review every card under **Isolated Worktrees**, checking `+insertions / -deletions`, modified file paths, and diff summaries:
   - To merge verified changes into your workspace, click **Land Worktree** to execute a Git 3-way merge.
   - To abandon an unwanted branch, click **Discard** to remove the worktree cleanly with zero dirty files left in your main directory.
4. In **Review Verdict**, click **Accept** to sign off. If proof is incomplete or code needs fixes, check the relevant acceptance criteria boxes, explain the gap in the reason box, and click **Request Evidence** or **Request Rework**.

Expected result: Accepted and landed work merges cleanly into the main workspace and closes the order as **Accepted**; rework or evidence requests route the exact gap back to the commander for the next attempt.

## Modes, Parameters & Reference

### Order Statuses & Hold Badges

| Status / Hold Badge | Meaning & Typical Next Action |
| --- | --- |
| `Issued` / `Running` | Mission has been dispatched or is actively executing; steer with `@member` on **Live Board** or click **Pause** to abort the active turn. |
| `Awaiting review` | The commander has submitted a report with proofs; inspect **Isolated Worktrees** and submit a decision under **Review Verdict**. |
| `Accepted` / `Cancelled` / `Superseded` | Terminal order states that cannot be paused, resumed, or reviewed again; audit trails and proofs remain readable. |
| `Paused` | Manually held by you; click **Resume** in **Order Tree** to continue execution. |
| `Insufficient budget` / `Blocked` / `Waiting for reports` | Open the right-side **Governance** drawer to resolve pending budget, permission, or support requests, or wait for child orders to report back. |

### Team Assembly Modes

| Dimension | Auto Team (`allowCreation: true`) | Canvas Team (`allowCreation: false`) |
| --- | --- | --- |
| Worker Source | Commander spawns ephemeral workers dynamically from the allowed prefab whitelist | Dispatches only the commander and subordinate nodes authored on the active canvas |
| Canvas Impact | Ephemeral workers are garbage-collected on completion; permanent canvas stays untouched | Reuses your authored prompts, tools, and visual hierarchy as-is |
| Best Use Case | Ad-hoc complex tasks, multi-module exploration, and burst parallel coding | Repeatable engineering, review, or release workflows with fixed roles |

### Worktree Isolation, Landing Actions & Review Verdicts

Inside Git repositories, concurrent writable workers operate in isolated detached Git worktrees so parallel file edits never trigger write lock collisions, while read-only verifiers and bounded test scripts capture real exit codes, changed files, and diff stats.

| Action | Required Precondition | Effect on Workspace & Order State |
| --- | --- | --- |
| `Land Worktree` | An active isolated worktree lease exists for the selected order | Performs a 3-way merge of the worktree changes into your main working tree; aborts safely if merge conflicts arise. |
| `Discard` | An active isolated worktree lease exists for the selected order | Deletes the detached worktree copy and branch, keeping your main working tree spotless. |
| `Accept` | Order is `Awaiting review`, active report is valid, and human review is permitted | Signs off the delivery and transitions the order to terminal `Accepted` state. |
| `Request Evidence` | At least 1 criterion checked and a non-empty reason entered | Keeps the implementation but asks the commander to attach missing verification evidence. |
| `Request Rework` | At least 1 criterion checked and a non-empty reason entered | Records the rework gap in delegation audit and returns the order to the team for revision. |

### Control Semantics, Canvas Linkage & Credential-Scoped Failover

- **Immediate Turn Abort Controls**: Left-pane order rows expose **Pause** and **Resume** for active orders; the right-side **Governance** drawer additionally provides confirmation-gated **Emergency Stop** (transitions the order to terminal **Cancelled**) and **Take Over** (transfers review authority to you). Pausing and stopping abort in-flight model turns immediately to avoid wasted tokens.
- **Bidirectional Canvas Commander Linkage**: Commander nodes on the pipeline canvas show live swarm working status and pulse rings with a quick jump into Mission Room; clicking **Locate on canvas** inside Mission Room focuses the owning commander node on the canvas.
- **Credential-Scoped Rate-Limit Isolation**: If a model provider hits quota or rate limits during a swarm run, Calcite isolates only the affected credential and fails over in order across configured fallback models without degrading other healthy providers or parallel workers.

## Guardrails & Caveats

> **Final Review policy controls who can sign off**: Leaving **Final Review** checked requires your explicit **Accept** click before an order closes. If an order was launched without human final review, use **Take Over** or update the order policy in the right-side **Governance** drawer before submitting a manual verdict.

> **Rework and evidence requests require concrete criteria**: To prevent vague rejections that cause aimless loops, **Request Evidence** and **Request Rework** remain disabled until you check at least one acceptance criterion and enter a reason.

> **Resuming after a hard deadline expires**: When a mission hits the optional hard deadline configured in **Advanced Authorization**, clicking **Resume** directly is blocked. Extend or clear the deadline with resume enabled inside the right-side **Governance** drawer first.

> **Worktree isolation requires a Git repository**: Detached Git worktrees depend on the workspace being a valid Git repository. In plain non-Git folders, worktree leases cannot be created; avoid dispatching multiple writable workers against the same files without version control.

## Troubleshooting

| Symptom | Cause | Resolution |
| --- | --- | --- |
| **Launch Mission** is disabled | No pipeline is currently open (`No pipeline bound`), the goal input is empty, or a previous mutation is still in flight | Open or create a pipeline first, enter a non-empty mission objective, and wait for any pending submission to finish. |
| Posting on **Live Board** does not wake an agent | The message did not `@mention` a member, no active order was selected, or the target order is paused or terminal | Click a `@<memberId>` or `@all` chip above the composer before sending; if the order is paused, click **Resume** in **Order Tree**. |
| **Accept** or **Request Rework** buttons are disabled | The order is not yet `Awaiting review`, the report revision is stale, or criteria/reason fields are incomplete | Click **Refresh** in the launcher bar to load the latest revision; for rework or evidence requests, check at least one criterion and fill in the reason box. |
| One worker repeatedly stalls with rate-limit or quota errors | That worker's provider credential hit rate limits or exhausted credit | Credential-scoped isolation protects other healthy providers; check **Settings -> Models & Keys** to configure fallback models or steer the commander via `@mention`. |
| **Land Worktree** reports a merge failure or conflict | Uncommitted local edits or another landed worktree modified the same lines in the main working tree | Inspect and resolve overlapping changes in the Editor or Terminal, then retry landing or discard the copy and re-run the step. |
