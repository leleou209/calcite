## Overview & When to Use

The AI Assistant drawer is Calcite's right-side, context-aware copilot. It continuously reads your active project, pipeline topology, selected node, latest run telemetry, and validation diagnostics, while sharing the right dock smoothly with the **Governance** view. It combines five graduated permission tiers, visual canvas **Change Proposal** cards, cross-surface **Selection Annotations**, and one-click **Diagnose with AI** recovery whenever a run fails.

Open the AI Assistant whenever you want to:

- **Author or refactor pipelines safely**: Describe desired workflow changes and review visual **Change Proposal** cards with live canvas diff overlays before committing a single edit.
- **Request surgical code, prompt, or text edits**: Highlight exact spans inside the built-in Editor or previous Assistant replies to attach numbered **Selection Annotations** with explicit compare/preserve rules instead of copy-pasting whole files.
- **Diagnose run failures in one click**: Send the failing node's configuration, error code, and logs directly from the run failure banner into the Assistant to receive a minimal fix proposal.

## Entry Points & Interface Map

Press `Ctrl+I` or click **AI Assistant** in the top-right workbench bar to toggle the right drawer. Highlighting text in the built-in Editor or inside any Assistant message opens the selection capture popover automatically. When a pipeline run fails, the top run failure banner displays **Diagnose with AI**.

| Interface Zone | Key Controls & Subsections | Purpose |
| --- | --- | --- |
| Drawer Header & Scope Bar | `AI` / `Governance` dual-mode slider (with pending governance badge), `Pending N` proposal badge, `Manage Threads`, `New Thread`, `Close`, and scope bar (`Project / Pipeline - Branch` + active thread button) | Switch seamlessly between Chat and Governance views and organize multiple threads per pipeline (pin, rename, switch, or delete). |
| Status Banners & Session HUD | Pending human approval banner (`Ask AI to Review`) and top-right `HUD` drawer (`Session Metrics`, `Goals & Plan History`, `Requests & Changes`) | Track message counts, estimated context tokens, cache hit rate, cumulative plan items, and every proposal or graph mutation in the thread. |
| Message Stream & Proposal Cards | Streaming replies, collapsible tool call waves, `Change Proposal` cards (`Post-Change Effect Preview`, raw operations disclosure, `Apply Proposal`, `Preview Diff`, `Undo`, `Ask AI to Fix Errors`) | Review reasoning, tool traces, and structured graph edits before deciding whether to apply or revert them. |
| Selection Annotations Draft Bar | Numbered cards (`#1`, `#2`...), inline edit, `cropOnly` vs overview isolation, `Relations` menu, side-by-side compare, image delivery toggle, conversation mode pills, and `Allow Actions` switch | Collect and relate multiple highlighted excerpts from the Editor or chat history and send them together with exact snapshots. |
| Composer & Controls | Auto-growing borderless composer (`60–240px`), `+` attachment/context button, compact `Model` selector, right-side compact `Permission` switcher, and circular `Send` / `Stop` button | Attach files, images, or manual `@context` on demand (zero idle clutter), switch models and permission tiers cleanly, Enter to send / Shift+Enter for newline. |

## Step-by-Step Workflows

### Workflow 1: Preview and Apply a Canvas Change Proposal in Copilot Mode

1. Open a pipeline and press `Ctrl+I` to expand the AI Assistant drawer. Confirm the permission button at the bottom left is set to **Copilot (`byhelp`)** and a valid model is selected in the model picker.
2. Optionally select a node on the canvas, or click the `+` button at the bottom left of the composer to attach `@file`, `@folder`, `@node`, `@run`, `@error`, or images.
3. Describe the topology change you want and press `Enter` (`Shift+Enter` inserts a newline; pressing `Enter` during IME composition will not accidentally submit).
4. Inspect the returned **Change Proposal** card: check the `+nodes`, `~edits`, `-nodes`, and edge summaries under **Post-Change Effect Preview**, then click **Preview Diff** to overlay the proposed changes directly on the canvas.
5. Click **Apply Proposal** to commit the new version. If validation reports blocking errors, click **Ask AI to Fix Errors** to request a clean revision; right after applying, click **Undo** on the card to roll back to the previous version if needed.

Expected result: The proposal badge updates to **Applied vN**, the canvas reflects the approved edits, and version history records the change.

### Workflow 2: Capture Multi-Span Selection Annotations for Surgical Edits

1. Open a file in the built-in Editor, or locate an earlier reply inside the AI Assistant message stream, and drag to highlight a specific text span.
2. In the floating capture popover, optionally write a focused local instruction (or leave it blank) and press `Enter` or click confirm (`Esc` cancels without ever modifying the source file).
3. Repeat to capture additional spans; each appears as a numbered card (`#1`, `#2`, ...) in the draft bar above the composer. Click a card's relation menu to mark **preserve**, add an **assumption**, **reference `#N`**, or **compare `#N`**, or open side-by-side comparison when two or more cards are staged.
4. Select the desired conversation mode (`ask`, `explain`, `compare`, or `reason`). In non-`ask` modes (or in `ask` mode with actions disabled), the bar stays read-only for discussion only. For image regions, toggle local-crop-only isolation or text-only delivery as needed.
5. Write your overarching question referencing `#1` and `#2`, then send.

Expected result: The Assistant answers strictly against the captured snapshots and declared relationships, preserving clickable snapshots in thread history.

### Workflow 3: Diagnose a Failed Run in One Click

1. When a pipeline run fails, review the top failure banner showing the failing node name and plain-language summary.
2. Click **Diagnose with AI** directly on the banner (or expand **Details** first to inspect the raw error code and stack trace, then click **Ask AI to Diagnose**).
3. The AI Assistant drawer opens with a structured diagnostic prompt already populated with run metadata and failure details, then invokes read-only inspection tools to trace tool logs and slot outputs before proposing a minimal fix.
4. Apply the proposed fix and click **Retry Node** on the failure banner (or replay from that node on the canvas) to confirm recovery.

Expected result: Root-cause inspection, fix authoring, and node-level retry complete in one continuous loop without manual log copying.

## Modes, Parameters & Reference

### The 5 Permission Tiers

Click the permission badge in the composer toolbar to switch across all five safety tiers:

| Tier Name | Code (`id`) | Behavior & Guardrails | Recommended Use |
| --- | --- | --- | --- |
| Read-only | `read` (`readonly`) | Inspects topology, diagnoses runs, and drafts proposals for review; never modifies the graph or starts runs. | Auditing unfamiliar pipelines, safe troubleshooting, architecture review |
| Copilot (Recommended) | `byhelp` (`copilot`) | Drafts edits, layouts, and trial runs while gating key structural changes behind **Change Proposal** cards requiring explicit confirmation. | Everyday pipeline authoring, prompt tuning, and guided refactoring |
| Autonomous | `auto` (`autonomous`) | Runs iterative trial executions and fixes automatically within a default `5 USD` budget cap; trial runs stay isolated from production artifacts. | Experimental tuning loops where multiple automated test runs are needed |
| Bypass | `bypass` (`bypass`) | Auto-executes graph edits, runs, workbench asset management, and approvals without confirmation prompts (still constrained by the server's domain tool whitelist). | Explicitly trusted end-to-end automation inside sandboxed or experimental branches |
| Supervision | `autorder` (`autorder`) | Mounts the root governance toolset so the Assistant acts as root coordinator, issuing governance orders, delegating commanders, and signing acceptance reports. | Multi-agent organization-level delivery linked with **Mission Room** and **Governance** |

### Change Proposal Card States

| Badge State | Meaning | Available Actions |
| --- | --- | --- |
| `N changes - Pending` | Base version matches the current canvas and validation passed with no blocking errors | Click **Preview Diff** to inspect on canvas or **Apply Proposal** to commit. |
| `Applied - Minor` | Lightweight edit was applied in-place to the active draft without minting a version snapshot | Included automatically on your next explicit `Ctrl+S` save or snapshot. |
| `Applied vN` | Proposal committed as pipeline version `vN` | Click **Undo** to revert to the prior version while the canvas remains on `vN`. |
| `Blocking Errors` | Validation found errors (such as broken wiring or invalid parameters) | **Apply Proposal** is locked; click **Ask AI to Fix Errors** for an automated correction round. |
| `Outdated - Stale Base` | Another edit changed the pipeline after this proposal was generated | Ask the Assistant to regenerate a fresh proposal against the latest version. |

### Expanded Toolset & Automation Integration

| Capability Area | Core Tools / Entry | What It Does |
| --- | --- | --- |
| Automation & Triggers | `manage_triggers` (read-only `list` / `get` / `history` / `preview_cron`; confirmation-gated `create` / `update` / `toggle` / `fire_now` / `delete`) | Ask the Assistant in plain language to inspect, validate Cron schedules, create, toggle, or test-fire automations (webhook secrets are always masked). |
| 15 Node Classes & Node v2 | `list_prefabs` / `inspect_node` / `validate_ops` | Understands all 15 node classes including `trigger` & `collection`, `param:<key>` socketized controls, `knowledgeAccess`, and `cliToolKits`. |
| Versions & Branches | `manage_workbench_assets` (`list_versions` / `list_branches` / `diff_branch` / `fork_branch` / `restore_version`) | Inspect version/branch history and diffs, or fork experimental branches and restore snapshots with confirmation. |
| System & Read-Only Terminals | `inspect_environment` / `inspect_terminals` (strictly read-only) | Check host capabilities, managed environments, and workbench terminal output tails for debugging without ever allowing arbitrary shell execution. |
| Swarm Board & Steering | `governance_board_post` / `governance_steer` / `governance_dispatch_batch` | Post `@mention` updates to the shared Mission Board, steer active commanders mid-flight, or dispatch batched governance actions. |
| Vault, Playbooks, Tables & Specialists | `vault_*` / `kb_*` / `collab_table_*` (including `collab_table_create`) / `app_specialist_*` | Search and update global memory & playbooks, create/edit project Collab Tables, and dispatch desktop App Specialists. |
| Session `HUD` & Gate Banner | Top-right `HUD` toggle / Pending approval banner | Expand session metrics, goal/plan progress, and change logs; click **Ask AI to Review** whenever gates wait for approval. |

### Selection Annotation Modes & Privacy/Budget Guards

- **Four Conversation Modes**: `ask` (supports optional action toggle bound to your active permission tier), `explain` (discussion only, deep walkthrough of selected spans), `compare` (discussion only, focused diff across cards), and `reason` (discussion only, evaluates explicit assumptions attached to cards).
- **Crop Isolation & Payload Budget**: Image annotations can toggle between **cropOnly** (sends only the cropped region without full-image overview or source path) and full overview context. Attaching the same image simultaneously as both a `cropOnly` annotation and a regular full-image attachment triggers an explicit conflict warning. If staged annotations exceed the transport payload budget, Calcite warns clearly and recommends switching to crop-only, text-only, or splitting across turns, and never silently truncates text or drops images.

## Guardrails & Caveats

> **An open pipeline is required to chat and edit**: Assistant threads and graph tools bind to the active pipeline. When no pipeline is open, the drawer displays a callout prompting you to **New Pipeline** or **Open Pipeline** and disables sending.

> **Use Bypass mode carefully on production pipelines**: In **Bypass (`bypass`)** tier, the Assistant writes directly to the canvas and advances approvals without pausing for confirmation. Switch back to **Copilot (`byhelp`)** or fork a branch in **Versions & Branches** before experimenting on critical workflows.

> **Selection Annotations never mutate source files**: Capturing text or visual regions stores read-only snapshots alongside the conversation draft. Removing a card (along with any dependent relations) pushes onto an undo stack so you can restore it immediately.

> **Threads are scoped per pipeline**: **Manage Threads** lists conversations belonging to the currently active pipeline and supports pinning and inline renaming. Deleting a thread is disabled while a response is streaming; click **Stop** first.

## Troubleshooting

| Symptom | Cause | Resolution |
| --- | --- | --- |
| Header shows `Legacy - copilot.propose` with no permission switcher or thread history | The connected local Daemon does not expose multi-turn assistant APIs (`-32601`), triggering automatic fallback | Upgrade and restart the local Daemon, then refresh the workbench to enable persistent threads, streaming, and all 5 permission tiers. |
| Send button is disabled with a callout about opening a pipeline | No pipeline canvas is currently loaded in the workbench | Click **New Pipeline** or **Open Pipeline** inside the drawer callout to bind an active pipeline. |
| Proposal card shows `Outdated - Stale Base` | Manual canvas edits or another applied proposal advanced the graph version after this proposal was drafted | Prompt the Assistant to generate a fresh proposal based on the latest canvas state. |
| Annotation bar warns about an image isolation conflict or broken `#N` reference | The same image file was added as both a `cropOnly` annotation and a full attachment, or your prompt still cites a removed card ordinal | Remove the duplicate full-image attachment (or disable `cropOnly`) and clean up stale `#N` markers in your message text before sending. |
| **Diagnose with AI** runs but cannot edit the canvas automatically | No configured assistant model is selected, or permission is currently set to **Read-only (`read`)** | Pick an active model via the bottom model switcher (or **Settings -> Models & Keys**) and switch permission to **Copilot (`byhelp`)** to receive applicable fix proposals. |
