## Overview & When to Use

**Local Desktop Control (Host CUA)** is Calcite's built-in operating-system input automation and execution-environment monitor. Authorized AI nodes can enumerate visible windows, inspect Windows UI Automation (UIA) trees, capture screenshots, and perform bounded mouse clicks, typing, hotkeys, scrolling, dragging, and clipboard I/O directly on the host desktop.

Because OS-level input carries high real-world side effects, Calcite enforces a **dual-lock authorization architecture**: the global **Master Switch is disabled by default**, and only AI nodes explicitly granted `desktop_*` tools may invoke desktop actions. Use Local Desktop Control for:

- **General cross-application automation**: Automate system dialogs, multi-window flows, or newly installed desktop apps before onboarding them into App Specialists.
- **Read-only UIA inspection and auditing**: Grant only `desktop_list_windows`, `desktop_ui_tree`, and `desktop_screenshot` with per-step screenshots enabled to audit live desktop state safely.
- **Multi-environment isolated testing**: Monitor host desktop, isolated browsers, app instances, and containers together inside the Execution Environment Monitor.

## Entry Points & Interface Map

Desktop Control combines live monitoring, safety guardrails, and persistent bottom status indicators:

- Open the live monitor: left sidebar **Tools -> Desktop Control**, or click **Desktop Armed / E-Stopped** on the bottom status strip.
- Configure guardrails: press `Ctrl+,` and open **Extensions & MCP -> Built-in Tools** (guardrails card) or **Workbench Tools -> Desktop Control** (visibility and multi-instance options).

| Interface Area | Navigation Path | Key Functions & Controls |
| --- | --- | --- |
| Desktop Control Monitor | Left sidebar **Tools -> Desktop Control** | Multi-card grid displaying every registered environment, isolation kind, input lock, active lease, and frame count; supports **Observe**, **Takeover / Release**, **Pause / Resume**, **Dispose**, and **Emergency Stop / Resume Desktop**. |
| Desktop Control Guardrails Card | **Settings (`Ctrl+,`) -> Extensions & MCP -> Built-in Tools** (bottom-right) | Provides **Local Desktop Control Master Switch (Off by Default)**, **Emergency Stop / Resume Desktop Control**, **Default Window Scope Lock** (`\|` separated), **Max Steps per Run (`1-500`)**, and **Capture screenshot on every step**. |
| Workbench Tools Desktop Settings | **Settings (`Ctrl+,`) -> Workbench Tools -> Desktop Control** | Syncs core guardrails with the daemon and adds **Execution Visibility Mode**, **Auto-pause when user moves the mouse**, and **Multi-Instance Isolated Testing**. |
| Persistent Bottom Dock Status Light | Right side of the `28px` collapsed bottom status strip | Shows green **Desktop Armed** when enabled, or red pulsing **E-Stopped** when emergency-stopped (hidden when disabled and not stopped). |

## Step-by-Step Workflows

### Workflow 1: Configure Guardrails & Explicitly Grant Node-Level `desktop_*` Tools

1. Press `Ctrl+,` to open Settings, navigate to **Extensions & MCP -> Built-in Tools**, and locate the **DESKTOP CONTROL GUARDRAILS** card.

2. Before enabling the master switch, enter a **Default Window Scope Lock** such as `WeChat|Excel|Notepad` so automation only operates inside matching processes or window titles.

3. Confirm **Max Steps per Run** (default `30`; accepts `1-500` in the guardrails card) and keep **Capture screenshot on every step (audit trail)** checked, then click **Save Guardrails**.

4. Click **Enable Master Switch**. Verify the badge changes from **Disabled - Locked** to **Enabled - Elevated** and that **Desktop Armed** illuminates on the persistent bottom strip.

5. Return to the pipeline canvas, select the target AI node, and explicitly enable only the minimal `desktop_*` tools needed in the right inspector. All other AI nodes remain blocked from desktop automation.

> Expected feedback: Authorized nodes act strictly inside the window scope lock, save a screenshot artifact on every step, and keep **Desktop Armed** visible in the bottom bar.

### Workflow 2: Trigger Dual-Channel Emergency Stop & Perform Manual Reset

1. If an AI node moves the pointer unexpectedly, targets the wrong window, or you want immediate host control, trip the global kill switch through any channel:
   - **Global keyboard hotkey**: Press `Ctrl+Shift+Alt+X` from any foreground window.
   - **Top-left corner mouse failsafe**: Slam the mouse cursor to screen coordinates `(0,0)`.
   - **UI circuit breaker**: Click **Emergency Stop** on the guardrails card or in the Desktop Control monitor header.

2. All desktop input calls halt immediately with `DESKTOP_EMERGENCY_STOPPED`. The guardrails card displays the red **Emergency Stopped** badge and the bottom status strip switches to pulsing **E-Stopped**.

3. After verifying host desktop safety and fixing the node configuration, open the guardrails card and click **Resume Desktop Control** (or click **Resume Desktop** in the monitor header) to manually reset the lock.

> Expected feedback: Emergency stop never clears automatically on timeout or rerun; desktop actions stay blocked until a human explicitly clicks **Resume Desktop Control**.

### Workflow 3: Enable Non-Intrusive Visibility & Multi-Instance Isolated Testing

1. Open **Settings (`Ctrl+,`) -> Workbench Tools -> Desktop Control**.

2. Set **Execution Visibility Mode** to **Background Preferred (Recommended)** and keep **Auto-pause when user moves the mouse** checked.

3. For parallel UI test runs, check **Enable parallel isolated test instances**, select **Max Concurrent Instances** (`1-6`) and an **Isolation Mode**, and enable **Auto-cleanup temporary test windows and profiles after runs**.

> Expected feedback: Web tasks execute silently in the hidden webview, native apps prefer background UIA, and any human mouse movement immediately pauses AI input.

## Guardrails, Parameters & Reference

### Guardrails & Anti-Steal Parameters Reference

Core guardrails enforce limits inside the local daemon and stay synchronized across Settings panels:

| Setting | Allowed Values / Range | Default | Behavior & Enforcement |
| --- | --- | --- | --- |
| Master Switch (`enabled`) | On / Off | Off | Global kill gate; when off, every `desktop_*` call fails with `DESKTOP_CONTROL_DISABLED` |
| Default Window Scope Lock | Process/title keywords separated by `\|` (e.g. `WeChat\|Excel\|Notepad`) | Empty (configure first) | Restricts focus, clicks, typing, and hotkeys; out-of-scope targets return `DESKTOP_WINDOW_SCOPE_BLOCKED` |
| Max Steps per Run | `1-500` (`1-200` quick range in Workbench Tools) | `30` | Hard per-run cap on desktop steps to halt runaway click loops |
| Capture Screenshot on Every Step | Checked / Unchecked | Checked | Saves a PNG screenshot after every desktop step for audit trails |
| Execution Visibility Mode | `background_preferred` / `foreground_hud` / `foreground_confirm` | `background_preferred` | Background Preferred / Foreground Visible + HUD / Strict Foreground + Step Confirmation |
| Auto-Pause on User Mouse Move | Checked / Unchecked | Checked | Immediately pauses AI input whenever human pointer movement is detected |
| Multi-Instance Isolated Testing | `1-6` instances; `isolated_windows` / `shared_desktop` / `virtual_desktop` | Off / `2` instances | Coordinates parallel isolated UI tests and cleans up temporary test windows afterward |

### Built-in Node-Level `desktop_*` Tool Catalog

Grant only the minimum subset required by each AI node; the first three tools are read-only:

| Tool Name | Risk Level | Purpose & Guardrail Notes |
| --- | --- | --- |
| `desktop_list_windows` | Read-only (Low) | Lists visible windows with process name, title, and bounds; use first to verify scope |
| `desktop_ui_tree` | Read-only (Low) | Inspects Windows UI Automation tree (names, AutomationIds, bounds); preferred over blind coordinates |
| `desktop_screenshot` | Read-only (Low) | Captures a PNG screenshot of the screen or target window as a workspace artifact |
| `desktop_focus_window` | Controlled (Medium) | Restores and foregrounds a matching window within the allowed window scope lock |
| `desktop_click` / `desktop_scroll` / `desktop_drag` | High-risk Write | Mouse clicks, wheel scrolling, and dragging guarded by master switch, scope lock, step limit, and kill switch |
| `desktop_type` / `desktop_hotkey` | High-risk Write | Types Unicode text or sends shortcut chords after verifying foreground window scope |
| `desktop_clipboard` | Controlled (Medium) | Reads or writes plain text on the OS clipboard under master switch protection |
| `desktop_launch_app` | High-risk System | Launches a local desktop app; disabled by default and requires `allowLaunchApp=true` in node guardrails |

### Local Desktop Control vs. App Specialists Comparison

Choose between Local Desktop Control and App Specialists based on reuse frequency and focus isolation needs:

| Dimension | Local Desktop Control (Host CUA) | App Specialists |
| --- | --- | --- |
| Primary Role | General-purpose OS input automation and multi-environment monitor | Dedicated singleton console per third-party desktop application |
| Anti-Steal Mechanism | Window scope lock, auto-pause on mouse move, and serial input locks | Virtual Display (VDD) staging, fixed `1280x800` geometry, idle yield, and focus restore |
| Long-Term Accuracy | Relies on live UIA trees and per-run screenshots | Stores Vault control manuals plus normalized `(rx, ry)` muscle memory and annotated dispatch |
| Governance & Queuing | Master switch + per-node `desktop_*` grants + physical kill switch | Singleton priority queue + natural-language autonomous safety gate |
| Best Fit | Quick cross-app automation, OS UI audits, isolated multi-instance tests | High-frequency daily apps (WeChat, Feishu, Office) shared across pipelines |

## Safety & Guardrails

> **Never run write actions with an empty Window Scope Lock**: Leaving **Default Window Scope Lock** empty allows authorized nodes to click or type into whichever window is foregrounded, including Calcite or system shells. Always restrict scope with explicit `|` keywords first.

> **Dual locks and manual reset cannot be bypassed**: The master switch defaults to off, and ungranted nodes cannot invoke `desktop_*` tools even when enabled. After `Ctrl+Shift+Alt+X` or the `(0,0)` failsafe trips, desktop control stays locked until a human clicks **Resume Desktop Control**.

> **Respect Windows visible-window security rules**: Web tasks run silently inside the embedded hidden browser, whereas real OS keyboard/mouse injection requires a visible target window under Windows security rules. For recurring non-intrusive desktop work, prefer **App Specialists** parked on a virtual display.

## Troubleshooting

| Symptom | Cause | Resolution |
| --- | --- | --- |
| Node fails with `DESKTOP_CONTROL_DISABLED` | The global Master Switch is in its default disabled state | Press `Ctrl+,`, open the guardrails card, set a window scope lock, and enable the master switch. |
| Node fails with `DESKTOP_EMERGENCY_STOPPED` and bottom strip flashes **E-Stopped** | `Ctrl+Shift+Alt+X`, `(0,0)` corner failsafe, or manual Emergency Stop tripped the breaker | Confirm desktop safety and stop active runs, then click **Resume Desktop Control** or **Resume Desktop**. |
| Node fails with `DESKTOP_WINDOW_SCOPE_BLOCKED` | Target or foreground window title/process is not in the window scope lock | Check the exact window title or executable name, append it with `\|`, click **Save Guardrails**, and retry. |
| Master switch is enabled, but an AI node still has no desktop tools | Node-level `desktop_*` tools were not explicitly granted to that node | Select the node on the canvas, open its tool permissions in the right inspector, and check the needed `desktop_*` tools. |
| `desktop_launch_app` is rejected even when master switch is on | Launching local binaries requires extra node-level opt-in | Enable `allowLaunchApp=true` in that node's desktop guardrails, or onboard the app into **App Specialists**. |
