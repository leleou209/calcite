## Overview & When to Use

**App Specialists** is Calcite's dedicated control console for third-party desktop applications. For each managed desktop app (such as WeChat, Feishu, Excel, Notion, or Photoshop), Calcite maintains one system-wide singleton specialist that unifies background visual perception, autonomous safety guardrails, virtual display staging, and a shared priority ticket queue.

Every specialist enforces **strict serialization within the same application and true parallelism across different applications**. Use App Specialists when you need:

- **Shared multi-caller coordination**: Pipeline AI nodes, scheduled triggers, and the AI Assistant dispatch tickets through one queue without colliding over window focus or sending duplicate messages.
- **Non-intrusive background operation**: Park target application windows onto a Virtual Display Driver (VDD) screen at a fixed geometry (default `1280x800`) so specialists read screens and act without stealing your primary cursor.
- **Visual annotation and instant takeover**: Drop coordinate pins or region boxes onto the live viewport, or toggle **Takeover** mode to control the app directly from Calcite before handing control back to AI.

## Entry Points & Interface Map

Open App Specialists from either of the following entry points:

- Expand **Tools** at the bottom of the left workspace sidebar and select **App Specialists**.
- Click the **App Specialists** tab in the Workbench Tools top navigation bar.

The full-bleed specialist console is organized into six control areas:

| Interface Area | Location | Key Controls & Behavior |
| --- | --- | --- |
| Specialist Switcher | Top-left floating pill | Displays status dot, display name, staged geometry or window title; click to open **App Specialists Directory** to switch or onboard an app. |
| Summary Button | Beside Specialist Switcher | Opens **Background Observation Summary** to inspect text extracted via L1 UIA or L2 WGC channels. |
| Stage Mode Group | Top-right left pill | Switches between **Watch** (shielded read-only), **Annotate** (with count badge), and **Control / Takeover**. |
| Stream & Management Group | Top-right right pill | Toggles **Stream / Live** capture, single-frame refresh, **Virtual Display & Stage Controls**, **Tickets, Stats & Safety Verdicts**, and **Profile & Safety**. |
| Central Live Stage | Center viewport | Renders the 1:1 native-aspect background WGC stream; when idle, shows **Launch & Load Stage**, **Capture Frame**, and **Live Stream**. |
| Bottom Floating Composer | Bottom-center overlay | Top strip displays running tickets or confirmation bars; input row provides the `+` quick menu, instruction box, read/write mode and priority menu, and `Enter` dispatch. |

## Step-by-Step Workflows

### Workflow 1: Onboard a New Desktop Application (4-Step Wizard)

1. Click the top-left specialist switcher to open **App Specialists Directory**, then click **Onboard New App**.

2. **Step 1 (Discover Host App)**: Search running windows or Start Menu / UWP apps and select the target item (or fill Display Name, unique `appId`, `.exe` / UWP AUMID launch target, and Process Hint manually), then click **Next: Dry-Run Probe**.

3. **Step 2 (Dry-Run Probe)**: Calcite launches or attaches to the app, optionally parks it on the virtual display at fixed dimensions, verifies the real process name, scans URL schemes and matching MCP servers, and suggests a channel preference.

4. **Step 3 (AI Exploration & Control Manual Synthesis)**: Optionally allow safe read-only navigation clicks (max 4, zero side effects) and click **Re-Run AI Exploration** so AI maps normalized `(rx, ry)` muscle-memory anchors and writes a control manual to Data & Knowledge Vault.

5. **Step 4 (Final Profile Review)**: Verify Allowed Targets, Forbidden Actions, L0 Direct Bridge fields, and Specialist Custom Guidance, then save to activate the specialist.

> Expected feedback: The hub switches to the new specialist, loads the captured preview frame, and updates the top-left status dot to ready.

### Workflow 2: Park an App on a Virtual Display (VDD) & Dispatch Annotated Tickets

1. Click the top-right monitor icon to open **Virtual Display & Stage Controls**.

2. If no virtual display driver is installed, click **Install Signed VDD Driver** followed by **Hot-Plug Virtual Display**; once status shows **Virtual Display Ready**, click **Stage & Lock Size**.

3. Click **Stream** in the top-right toolbar to start continuous background WGC capture (polling roughly every 320 ms without stealing foreground focus).

4. Click **Annotate**: click to place a numbered pin or drag to draw a box, enter a short control note, and press `Enter`. Percentage coordinate chips `(rx, ry)` appear above the composer.

5. Choose **Read-Only (`read`)** or **Write / Action (`write`)** and queue priority in the mode chip, type your instruction, and press `Enter` to dispatch; if prompted for confirmation, review the proposed action and click **Approve**.

> Expected feedback: Completed tickets show **Executed** with a summary, and a verification frame refreshes roughly 300 ms later while your primary cursor remains untouched.

### Workflow 3: Take Over the Canvas & Place the Specialist on a Pipeline Canvas

1. When manual intervention (such as scanning a QR login) is needed, click **Control** in the top-right mode group so it highlights as **Takeover** and starts the live stream automatically.

2. Use left/right clicks, double-clicks, drags, scroll wheel, and focused keys directly on the viewport; for Unicode text pasting without overwriting your local clipboard, click **Direct Keyboard** on the takeover strip and press `Enter`.

3. Press `Esc` outside text inputs to exit **Takeover** back to click-shielded **Watch** mode.

4. Click the top-right sliders icon to open **Profile & Safety**, then click **Place on Canvas** in the modal header to insert this specialist as a collaborative node on the active pipeline canvas.

> Expected feedback: Exiting Takeover restores read-only click shielding; the placed canvas node shares the same priority serial queue and safety rules as the console and AI Assistant.

## Guardrails, Parameters & Reference

### Stage Interaction Modes Comparison

Stage mode governs whether pointer and keyboard events pass through to the managed application:

| Mode | Activation | Pointer & Keyboard Behavior | Recommended Use |
| --- | --- | --- | --- |
| Watch | Default mode, or press `Esc` to exit other modes | Strictly read-only; clicks on the stage never reach the target window | Monitoring tickets safely with click shielding |
| Annotate | Click **Annotate** or the composer pen icon | Click to drop pins or drag to draw boxes; sends normalized `(rx, ry)` coordinates with the ticket | Pointing AI to unlabeled or visually similar controls |
| Takeover (Control) | Click **Control** in the mode group | Auto-starts live stream; forwards clicks, right-clicks, drags, scroll, keys, and Direct Keyboard paste | QR login, CAPTCHA/verification dialogs, manual fixes |

### Specialist Profile, Channels & Safety Parameters

Fine-tune runtime channels and governance inside **Profile & Safety**:

| Setting | Options / Range | Default | Description |
| --- | --- | --- | --- |
| Channel Preference | `auto` / `l0_protocol` / `l1_uia` / `l2_vision` | `auto` | Prefers L0 Protocol/MCP -> L1 Background UIA -> L2 WGC Background Vision |
| Execution Backend | `host_cua` plus reserved WSL2 / Docker / Remote slots | `host_cua` | Reads host readiness live from **Settings -> Environment** |
| Safety Mode | `autonomous_guarded` / `readonly` | `autonomous_guarded` | Read-Only refuses all `write` tickets; Autonomous Guarded returns `executed`, `needs_confirmation`, or `refused` |
| Allowed Targets & Forbidden Actions | Delimited lists + Specialist Custom Guidance | Blocks payment, deletion, sign-out | Injected into specialist reasoning to trigger `needs_confirmation` or `refused` on risky actions |
| L0 Compliant Direct Bridge | Bound MCP Server IDs, Allowed URL Schemes, Origin-Locked HTTP Base URL, CLI Command | Disabled | Enables zero-mouse, true-parallel execution via official protocols or CLI |
| Ticket Mode & Priority | Mode: `read` / `write`; Priority: `high` / `normal` / `low` | `write` / `normal` | Higher-priority tickets dequeue first; queued tickets can be cancelled anytime in the Tickets modal |

### Virtual Display Stage & Anti-Steal Parameters

Virtual stage settings stabilize window geometry and yield control cleanly to human input:

| Parameter | Range | Default | Description |
| --- | --- | --- | --- |
| Fixed-Geometry Stage Size | Width `640-3840` px; Height `480-2160` px | `1280x800` | Locks window dimensions so relative `(rx, ry)` anchors stay accurate across sessions |
| Prefer Virtual Display | On / Off | On | Parks windows on a virtual or secondary monitor automatically when available |
| Auto-Launch When Closed | On / Off | On | Launches the target via **Launch Path / AUMID** automatically if not running |
| Idle Yield (`idleYieldMs`) | `0-10000` ms (step 250 ms) | `1500` ms | Waits for active human input to settle before executing writes |
| Restore Focus & Cursor | On / Off | On | Returns cursor coordinates and window focus to the user after write completion |

## Safety & Guardrails

> **Lock down high-impact applications explicitly**: For apps capable of financial transfers, data deletion, mass messaging, or sign-out, populate explicit **Forbidden Actions** and **Allowed Targets**, or keep **Safety Mode** set to **Read-Only Protection** during initial testing.

> **Return staged windows before unplugging VDD**: Inside **Virtual Display & Stage Controls**, click **Return All** before clicking **Unplug Virtual Display** so no app remains stranded off-screen. **Clean Reg** requires the active virtual display to be unplugged first.

> **Use `Esc` for progressive safe exit**: While in **Takeover** mode, focused keys forward directly to the target app. Pressing `Esc` steps back cleanly through inline editors, popovers, modals, and exits **Takeover** back to **Watch** mode.

## Troubleshooting

| Symptom | Cause | Resolution |
| --- | --- | --- |
| Viewport stays on "Live Stage Idle" or renders black | Target app is closed, Process Hint mismatches, or the window is minimized (WGC cannot capture minimized windows) | Fill **Launch Path / AUMID** and click **Launch & Load Stage**, or restore the minimized window and click single-frame refresh. |
| A `write` ticket pauses with "Specialist requested confirmation" | Action hit a forbidden guideline, unlisted target, or unconfirmed external side effect (`needs_confirmation`) | Inspect **Specialist reasoning** and **Proposed action** in the bottom strip or Tickets modal, then click **Approve** (`confirmed=true`). |
| Cannot install or hot-plug Virtual Display Driver (VDD) | Insufficient OS permissions, missing installer, or driver service not running | Check **Settings -> Environment** and retry from an elevated desktop session; single-monitor hosts still support Fixed-Geometry Mode. |
| Staged window disappears from the main monitor | Window coordinates remain parked on the virtual display | Open **Virtual Display & Stage Controls** and click **Return & Clean** or **Return All** to restore it to the primary screen. |
| Annotated clicks or AI actions land off-target | Target window was resized manually after onboarding, breaking saved relative layout | Open **Virtual Display & Stage Controls** and click **Recalibrate Size**, or re-run **Probe & Build Manual** in Profile & Safety. |
