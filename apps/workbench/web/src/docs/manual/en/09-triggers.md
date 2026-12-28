## Overview & When to Use

The **Scheduled Tasks & Triggers** hub centralizes every automated entry point in your project. It lets pipelines, AI Assistant threads, and Mission Room governance orders start automatically on a clock, on filesystem changes inside your workspace or mounted directories, or via authenticated local HTTP webhooks, complete with debounce, loop-prevention cooldowns, concurrency policies, failure escalation, and full fire history.

Use Schedules & Triggers whenever you need:

- **Recurring audits and reports**: Run a pipeline or wake an AI Assistant thread on a Cron schedule or fixed interval for daily digests, dependency checks, or periodic status reviews.
- **Drop-folder automation**: Watch a workspace subfolder or mounted external directory (`@mount`) so newly added documents, images, or exports automatically kick off processing after writes settle.
- **Integration with local scripts and hooks**: Expose an authenticated loopback HTTP webhook so Git hooks, build scripts, or external local tools can trigger Calcite via `curl`.

## Entry Points & Interface Map

Open **Scheduled Tasks & Triggers** from the empty-tab hub or the left sidebar. You can also place a trigger node directly on a pipeline canvas, edit its parameters in the right-side Inspector, and click **View in Hub** to jump straight to its full configuration and fire history.

| Interface Zone | Key Controls & Subsections | Purpose |
| --- | --- | --- |
| Hub Header & KPI Strip | `Refresh`, `New Trigger / Schedule`, and 5 KPI cards (`Total`, `Armed`, `Active`, `Waiting Approval`, `Errors`) | Monitor workspace-wide automation counts, active or queued executions, pending approvals, and errors at a glance. |
| Left Folder Tree | Search input, type filter chips (`All` / `Schedule` / `Files` / `Webhook`), owner folders (one per Pipeline + `AI Assistant & Governance` + orphan recovery folder if needed), per-row enable switch, and folder `+` button | Group all canvas trigger nodes (`Node`) and standalone tasks (`Task` / `Gov`) cleanly by target Pipeline or Assistant/Governance unit. |
| Right Detail Action Bar | Trigger title and relative next-fire countdown, `Locate Node` (for canvas trigger nodes), `Run Now`, `Create` / `Save`, `Delete` (for standalone triggers) | Test-fire rules immediately, jump directly back to a canvas trigger node, or save and remove standalone definitions. |
| Four Configuration Cards | `1. Identity & Trigger Type`, `2. Source Rule` (Schedule / File Watch / Webhook), `3. Action Target`, `4. Concurrency & Failure Escalation` | Define trigger timing/watching/auth, target pipeline or assistant behavior, template variables, re-entry policy, and failure handling. |
| Bottom History Card | `History` list (status indicator, unit tag, trigger reason, timestamp, duration in ms, payload preview, error text) with `View Run`, `Open Thread`, and `Open Diagnosis` buttons | Audit every past trigger execution and jump in one click to the resulting pipeline run or AI Assistant conversation. |

## Step-by-Step Workflows

### Workflow 1: Configure a Weekday Cron Schedule and Verify with Run Now

1. Open **Scheduled Tasks & Triggers**, locate the target pipeline folder on the left, and click its `+` button (or click **New Trigger / Schedule** at the top right).
2. In **1. Identity & Trigger Type**, enter a descriptive name and leave **Trigger Kind** set to **Schedule (Cron / Interval / Once)**.
3. In **2. Schedule Rule**, keep **Mode** on **Cron Expression**, click the **Weekdays 09:00** preset (`0 9 * * 1-5`), select your **Timezone** (such as `Asia/Shanghai (UTC+8)` or `System Default Timezone (Local)`), choose a **Sleep / Offline Misfire Policy**, and verify the live preview of the next 5 fire timestamps below.
4. In **3. Action Target**, confirm **Target Type** is **Run Project Pipeline**, select the target pipeline, branch (default `main`), and run mode (**Full pipeline** or **Dirty only**).
5. In **4. Concurrency & Failure Escalation**, set **Concurrency Policy** to **Skip if running** and **On Failure** to **Auto-escalate to AI Assistant**.
6. Click **Create**, then click **Run Now** in the top action bar and click **View Run** on the newly logged row in **History** to verify end-to-end execution.

Expected result: The trigger appears armed under its pipeline folder with a live next-fire countdown, and **History** records the test run linked to its `runId`.

### Workflow 2: Watch a Mounted Directory with Debounce and Cooldown

1. Verify that the external folder is already mounted in the left resource panel and note its mount alias (for example `@assets`).
2. Create a new trigger and choose **File System Watch** as the **Trigger Kind**.
3. In **2. File Watch Rule**, set **Watch Root** to **Mounted Directory**, select the alias under **Mount Alias**, and optionally enter a relative **Subpath** (such as `docs/inbox`).
4. Enter comma-separated **Include Globs** (for example `**/*.md, **/*.json`) and **Exclude Globs** (for example `archive/**, **/*.bak`), then check the **Events** to observe (`Create`, `Modify`, `Delete`).
5. Set **Debounce (ms)** to `1500` to coalesce bursts of writes and **Cooldown (ms)** to `5000` so outputs written back by your pipeline do not re-trigger an infinite loop.
6. Configure the action target, click **Create**, and drop a sample file into the watched folder to confirm a single consolidated trigger fires in **History**.

Expected result: Multiple rapid file saves coalesce into one clean execution without recursive self-triggering.

### Workflow 3: Create a Local HTTP Webhook and Call It via `curl`

1. Create a new trigger and choose **Local HTTP Webhook** as the **Trigger Kind**.
2. In **2. Local HTTP Webhook**, pick a mandatory **Auth Mode** (default `Authorization: Bearer <secret>`) and set **Rate Limit (/min)** (`1` to `300`, default `30`).
3. In **3. Action Target**, choose **Wake AI Assistant Thread** or **Run Project Pipeline**. For Assistant threads, use the variable chips below the prompt box (`{{trigger.name}}`, `{{trigger.firedAt}}`, `{{trigger.payload}}`, `{{trigger.files}}`) to inject webhook data.
4. Click **Create**. Calcite generates the loopback URL, reveals the new secret, and provides a ready-to-copy `curl` snippet (later you can click **Reveal** or **Rotate** anytime).
5. Invoke the endpoint from your terminal:

```bash
curl -X POST "http://127.0.0.1:<port>/api/webhooks/<triggerId>" \
  -H "Authorization: Bearer <your_webhook_secret>" \
  -H "Content-Type: application/json" \
  -d '{"event":"release_ready","version":"1.2.0"}'
```

6. Check **History** at the bottom of the page and click **View Run** or **Open Thread** to inspect the received payload.

Expected result: The request succeeds immediately and the target pipeline or AI Assistant receives the JSON payload via `{{trigger.payload}}`.

### Workflow 4: Author and Audit Automations Conversationally via AI Assistant

1. Press `Ctrl+I` to open the AI Assistant drawer (Read-only supports listing, fire history, and Cron previews; Copilot and above can create, toggle, or test-fire rules).
2. State your automation goal in plain language—for example, "Preview `0 9 * * 1-5` and create a weekday 09:00 schedule for this pipeline" or "List all workspace triggers and inspect recent failures."
3. The Assistant uses the domain tool `manage_triggers` to validate Cron schedules, inspect history, or stage mutations (requiring your confirmation in Copilot mode before writing).
4. Review the newly created entry anytime in **Scheduled Tasks & Triggers**; raw webhook secrets are automatically stripped and masked in Assistant outputs.

Expected result: Automations can be created, audited, and troubleshot directly in conversation without sacrificing guardrails or secret isolation.

## Modes, Parameters & Reference

### Trigger Source Reference

| Trigger Source | Mode / Setting | Bounds & Defaults | Details |
| --- | --- | --- | --- |
| Schedule | `Cron Expression` (5-field: min hour dom month dow) | 8 built-in presets; 6 timezone presets (`local`, `Asia/Shanghai`, `UTC`, `Asia/Tokyo`, `America/New_York`, `Europe/London`) | Server-side live preview validates syntax and lists the next 5 fire times. |
| Schedule | `Fixed Interval` | Minimum `10` s, maximum `31536000` s (default `300` s) | Ideal for steady polling or heartbeat pipelines. |
| Schedule | `One-shot` | ISO-8601 timestamp (e.g. `2026-12-18T09:00:00+08:00`) | Fires once at the specified timestamp and stops. |
| Schedule | `Misfire Policy` | `skip` (default) / `run_once` (within 24h grace window) / `catch_up_latest` | Controls behavior after OS sleep or Daemon downtime to avoid wake storms. |
| File System Watch | Watch scope & globs | `Workspace` or `Mounted Directory (@mount)`; `.calcite`, `.git`, and `node_modules` excluded automatically | Supports relative subpath, include/exclude globs, and `Create`/`Modify`/`Delete` events (at least one required). |
| File System Watch | `Debounce` & `Cooldown` | Debounce `200` to `60000` ms (default `1200`); Cooldown `0` to `300000` ms (default `3000`) | Debounce merges burst edits; cooldown prevents output writes from looping back into the watcher. |
| Local HTTP Webhook | Mandatory auth & rate limit | `Bearer Token` / `Header Token (x-calcite-token)` / `HMAC-SHA256 (x-calcite-signature)`; `1` to `300` req/min | Defaults to `POST` with a `256 KiB` body limit; supports on-demand **Reveal** and **Rotate**. |

### Common 5-Field Cron Examples

| Expression | Meaning | Matching Visual Preset |
| --- | --- | --- |
| `*/5 * * * *` | Every 5 minutes | Every 5 min |
| `0 * * * *` | At minute 0 of every hour | Hourly (:00) |
| `0 9 * * *` | Every day at 09:00 | Daily 09:00 |
| `0 9 * * 1-5` | Monday through Friday at 09:00 | Weekdays 09:00 |
| `0 9 1 * *` | On the 1st day of every month at 09:00 | 1st 09:00 |

### Canvas Trigger Nodes vs Standalone Tasks

| Dimension | Canvas Trigger Node (`Node` badge) | Standalone Task (`Task` or `Gov` badge) |
| --- | --- | --- |
| Creation & Deletion | Added by placing a trigger node on a pipeline canvas; must be deleted on that canvas | Created from the hub header or a folder `+` button; deleted directly via **Delete** in the hub action bar |
| Folder Ownership & Target | Locked to its owning pipeline folder and always targets **Run Project Pipeline** | Can target any pipeline (**Run Project Pipeline**) or **AI Assistant & Governance** (wake thread or start governance order) |
| Run Modes & Navigation | Supports **From trigger node** downstream execution plus one-click **Locate Node** back to the canvas | Supports **Full pipeline** or **Dirty only**; history rows link straight to **View Run**, **Open Thread**, or **Open Diagnosis** |

### Action Targets, Concurrency & Failure Policies

- **Three Action Targets & Folder Ownership**: **Run Project Pipeline** groups under the target pipeline folder (canvas trigger nodes also offer **From trigger node** run mode in addition to **Full pipeline** and **Dirty only**). **Wake AI Assistant Thread** (unattended permissions capped at **Read-only**, **Copilot** recommended, or **Autonomous**, with an optional **Create new thread per run** toggle) and **Start Governance Order** (**Proposal** safe default or **Bounded autonomy**, with **Require human final sign-off** recommended) group under the **AI Assistant & Governance** folder.
- **Concurrency Policies**: **Skip if running** ignores overlapping triggers while a prior run is active; **Queue sequentially** lines up pending triggers up to the queue depth limit; **Allow parallel** runs overlapping firings concurrently (useful for independent webhook payloads).
- **Failure Escalation**: Choose **Log & alert** (updates history and error KPIs), **Auto-escalate to AI Assistant** (opens a diagnostic thread accessible via **Open Diagnosis** in history), or **Silent log**.
- **Template Variables**: Inject trigger metadata into goal, prompt, or objective templates with `{{trigger.name}}`, `{{trigger.firedAt}}`, `{{trigger.payload}}`, and `{{trigger.files}}`.

## Guardrails & Caveats

> **Trigger kind is locked after creation**: Once saved, you cannot switch a trigger between Schedule, File System Watch, and Local HTTP Webhook. Canvas trigger nodes (`Node` badge) also lock their target pipeline and must be deleted from the canvas rather than the hub.

> **Local Daemon must be running for triggers to fire**: All schedules, watchers, and loopback webhooks execute inside your local Calcite Daemon. Tasks do not fire while the machine is asleep or the Daemon is stopped; keep **Misfire Policy** on `skip` unless you specifically need `run_once` catch-up within 24 hours.

> **Always guard file watchers against write-back loops**: If the triggered pipeline writes artifacts back into the watched tree, add the output folder to **Exclude Globs** and keep a non-zero **Cooldown (ms)** so runs cannot recursively re-trigger themselves.

> **Rotating a webhook secret invalidates the previous key immediately**: Clicking **Rotate** revokes the old token at once. Update every calling script or CI hook promptly, and never commit webhook secrets to public repositories.

## Troubleshooting

| Symptom | Cause | Resolution |
| --- | --- | --- |
| A `Deleted Pipeline` orphan folder appears in the left tree | A standalone trigger still references a pipeline that was deleted | Select the trigger, rebind **Target Pipeline** under **3. Action Target** and click **Save**, or click **Delete**. |
| A mounted-folder file watcher never fires or shows an error banner | The external directory was unmounted, the alias changed, or **Include Globs** do not match the file extensions | Confirm the mount is active in the left resource panel, verify the alias and globs, and check any watcher error shown in the trigger detail pane. |
| Calling a local webhook returns auth errors or HTTP 429 | The request header does not match the selected **Auth Mode** (`Bearer` / `x-calcite-token` / `x-calcite-signature`), uses a rotated secret, or exceeds **Rate Limit (/min)** | Click **Reveal** and **Copy cURL** to verify headers and the current secret; raise **Rate Limit (/min)** (up to `300`) for burst traffic. |
| A saved Cron task does not fire at the expected local clock time | **Timezone** is set to `UTC` instead of local time, the trigger switch is paused, or an earlier run is still active under **Skip if running** | Check **Timezone** against the 5-run preview, ensure the enable toggle is on, and inspect **History** for skipped or in-flight runs. |
| Hard to locate which canvas node corresponds to a pipeline trigger | Large pipelines contain many nodes and branches | Select the `Node`-tagged trigger in **Scheduled Tasks & Triggers** and click **Locate Node** in the top action bar to jump straight to and highlight it on the canvas. |
