## Overview & When to Use

Calcite organizes the workbench into five IDE-style zones: a multi-tab topbar hosting all pipelines and native tools, a narrow left activity rail with three workspace bookmarks, a central multi-tab stage (with a quick-launch empty hub), a dockable right drawer for Node Inspector and AI Assistant/Governance, and a persistent global bottom status bar that stays anchored across every tab.

Understanding how these five regions interact helps you work fluidly when:

- **Juggling multiple canvases and native tools**: Keep several pipelines, the built-in Editor, Terminal Grid, and Browser open simultaneously in topbar tabs.
- **Balancing navigation and canvas space**: Let the left overlay drawer auto-collapse after navigation by default, or pin it open while dragging multiple assets and prefabs.
- **Tracking runs from non-canvas views**: Monitor execution progress, pending approvals, and Desktop Control status from the persistent bottom bar even while coding or researching.

## Entry Points & Interface Map

| Workbench Zone | Position | Core Controls & Contents | Shortcuts | Interaction Behavior |
| --- | --- | --- | --- | --- |
| Topbar Left | Upper-left corner | Calcite Mark (`Calcite Menu`) | None | Switch/Manage Project, New Pipeline, Command Palette, Settings, User Manual, Keyboard Shortcuts, Toggle Left Sidebar |
| Topbar Center | Upper-center strip | Multi-tab strip + trailing `+` launcher menu | `Ctrl+1~9` / `Ctrl+Tab` / `Ctrl+W` | Multi-canvas and tool tabs coexist; middle-click close, right-click batch close, unsaved draft dot badges |
| Topbar Right | Upper-right corner | `Guide`, `Tools` dropdown, connection status (Web), session cost, `AI Assistant` button | `Ctrl+I` | `Tools` launches all 6 tools and includes Desktop Control emergency-stop dot; `AI Assistant` shows governance pending dot |
| Left Activity Rail | Far-left vertical rail | Three bookmarks: `Proj`, `Files`, `Nodes`; footer: Account menu + Settings gear | `Ctrl+B` (no node selected) / `Ctrl+,` | Opens as an overlay drawer without squeezing tabs; auto-collapses on click unless pinned; drag right edge to resize |
| Center Stage | Main workspace area | 12 canonical tab page types, or `No Open Tabs` hub when all tabs close | Tab-specific | Restores open tabs on reload; empty state lists `Project Pipelines` and `Workbench Tools` cards |
| Right Drawer | Right edge dock | Node Inspector (from canvas) / AI Assistant & Governance slider drawer | `Ctrl+I` | Drag left splitter to resize (double-click to reset); switch between `AI` and `Governance` via top slider |
| Persistent Bottom Bar | Window bottom edge | 28px collapsed telemetry strip / resizable 7-tab Run Console | `Ctrl+J` | Always visible across tabs; displays `Project / Pipeline` scope, quick Run/Stop, running & pending counts |

## Step-by-Step Workflows

### Workflow 1: Manage Topbar Multi-Tabs and the Empty Tab Hub

1. **Open pipelines and tools without clutter**
   - Click the `+` button at the end of the topbar tab strip.
   - The upper section lists `+ New Pipeline...` and pipelines in the active project; the lower section lists `Prefab Factory`, `Missions`, `Data & Knowledge`, `Schedules & Triggers`, `Editor`, `Browser`, `Terminal`, `App Specialists`, `Desktop Control`, and `Settings`.
   - Feedback: Clicking any entry opens a new tab—or focuses the existing tab if a singleton tool is already open.

2. **Switch rapidly and batch-close tabs**
   - Press `Ctrl+Tab` / `Ctrl+Shift+Tab` to cycle tabs, or press `Ctrl+W` (or middle-click) to close the active tab.
   - Right-click any tab to open the context menu with `Close`, `Close Others`, `Close to the Right`, and `Close All`.

3. **Restart quickly from the Empty Tab Hub**
   - Selecting `Close All` reveals `No Open Tabs` in the center stage.
   - Use the top buttons (`New Pipeline` or reopen your first pipeline), click any chip under `Project Pipelines`, or click any card under `Workbench Tools` (with shortcut badges) to reopen tabs immediately.

### Workflow 2: Work with the Left Rail Bookmarks and Pin Mode

1. **Switch across the three left rail bookmarks**
   - **`Proj`**: Displays the project directory card followed by a 1px spine tree covering `Pipelines` (the active pipeline expands to show `Versions & Branches`, branch selector when >1 branch exists, and `Run History`), `Project Prefabs`, `Missions`, `Schedules & Triggers`, and global `Tools` (`Editor`, `Terminal`, `Data & Knowledge`, `App Specialists`, `Browser`, `Desktop Control`, `Extensions & MCP`, `Network Proxy`).
   - **`Files`**: Embeds the multi-root Resource Explorer (`@workspace` plus external folders) with `Tree` and `Media Grid` views.
   - **`Nodes`**: Provides a quick `Prefab Factory` button plus the categorized palette of Built-in and Project Prefabs.

2. **Control auto-collapse, pinning, and drawer width**
   - Unpinned (default): Clicking a navigation item opens the tab and collapses the drawer so the workspace remains unobstructed.
   - Click the pin icon (`Pin Sidebar`) in the drawer header to keep the sidebar open while opening multiple files or dragging nodes.
   - Drag the right splitter to resize width (double-click splitter to reset), or collapse anytime via the header chevron or `Ctrl+B` (when no node is selected).

3. **Open account and settings controls from the rail footer**
   - Click the user icon at bottom-left for `Model Accounts & Subscriptions` or `Switch / Manage Project...`.
   - Click the bottom-left gear icon (or press `Ctrl+,`) to open `Settings`.

### Workflow 3: Coordinate the Right Drawer and Persistent Bottom Console

1. **Switch between Node Inspector, AI Assistant, and Governance**
   - Click or double-click any canvas node to open the right `Inspector`. If closed while a node remains selected, a compact `Properties` pill stays at the top-right of the canvas for reopening.
   - Press `Ctrl+I` or click topbar `AI Assistant` to toggle the right drawer, then use the top slider to flip between `AI` and `Governance` (complete with pending count badge).

2. **Monitor and jump back from the 28px bottom bar**
   - When working inside `Editor` or `Terminal`, the 28px bottom strip remains visible.
   - Its left scope pill shows `Project / Pipeline` (adding `@branch` when off `main` and `/ Subflow` when drilled in); clicking the pill jumps straight back to that canvas. Next to it sits a context-aware `Run`, `Resume`, or `Stop` button.
   - The right side tracks running counts, pending approvals, `Desktop Armed` / `E-Stopped` status, and daemon connection state.

3. **Expand the full 7-tab Run Console**
   - Press `Ctrl+J` or click the far-left chevron on the bottom bar.
   - Use the top-left scope selector (`Follow Active Pipeline` or pin a specific pipeline) and switch across pipeline tabs (`Step Outputs`, `Live Stream`, `Timing & Cost`, `Artifacts`, `Run Diff`) and global tabs (`Run History`, `Approvals`). Drag the top edge to resize height, or double-click it to reset.

## Key Concepts, Options & Reference

### Lifecycle of All 12 Canonical Workbench Tab Types

| Tab Group | Included Tabs | Instance Mode | Keep-Alive Policy | On Project Switch |
| --- | --- | --- | --- | --- |
| Pipeline-bound | `Canvas`, `Versions & Branches` | Per pipeline (`per-graph`) | Releases view on blur; draft preserved | Closes previous project tabs |
| Keep-alive workspace tools | `Editor`, `Terminal` | Singleton | Stays alive while tab is open (preserves cursor & shell) | Resets to new project root |
| Global persistent tools | `Browser`, `Desktop Control` | Singleton | Browser stays mounted while open | Stays open |
| Workspace hubs | `Prefab Factory`, `Missions`, `Data & Knowledge`, `Schedules & Triggers`, `App Specialists` | Singleton | Refreshes latest project state on focus | Resets to new project data |
| Global configuration | `Settings` | Global singleton | Hides right assistant drawer for focus | Stays open |

### Global Navigation Keyboard Shortcuts

| Shortcut | Scope | Action |
| --- | --- | --- |
| `Ctrl+B` | Global / Canvas | Toggles left sidebar when no node is selected; toggles Bypass on selected canvas nodes |
| `Ctrl+I` | Global | Opens or closes the right `AI Assistant` / `Governance` drawer |
| `Ctrl+J` | Global | Expands or collapses the persistent bottom Run Console |
| `Ctrl+E` | Global | Opens or focuses the `Editor` tab |
| ``Ctrl+` `` | Global | Opens or focuses the `Terminal` tab |
| `Ctrl+,` | Global | Opens the `Settings` tab |
| `Ctrl+W` | Global (outside inputs) | Closes the active workbench tab |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Global (outside inputs) | Cycles forward / backward through open tabs |
| `Ctrl+Shift+Alt+X` | Global | Triggers immediate global emergency stop for Desktop Control |

## Guardrails & Caveats

> **`Ctrl+B` context precedence**: Whenever one or more nodes are selected on a canvas in Studio mode, `Ctrl+B` toggles `Bypass (Pass Through)` on those nodes rather than collapsing or expanding the left sidebar. Press `Esc` or click empty canvas first before using `Ctrl+B` for the sidebar.

> **Editable inputs and IME safety**: Global tab shortcuts (`Ctrl+W`, `Ctrl+J`, `Ctrl+Tab`) automatically stand down when focus is inside a text field, CodeMirror editor, terminal pane, or active IME composition so typing is never interrupted.

> **Right drawer deference in Settings**: Opening the `Settings` tab automatically hides the right AI Assistant drawer so configuration forms have full horizontal breathing room; switch back to any pipeline or tool tab to resume `Ctrl+I`.

## Troubleshooting

| Symptom | Cause | Resolution |
| --- | --- | --- |
| Clicking a pipeline or tool in the left sidebar closes the sidebar immediately | The left sidebar is in its default unpinned overlay mode to keep your canvas unobstructed | Click the pin icon (`Pin Sidebar`) in the top-right header of the left drawer to keep it open |
| Pressing `Ctrl+B` grays out a canvas node instead of opening the left sidebar | A node is currently selected on the canvas, so `Ctrl+B` toggles node Bypass | Press `Ctrl+B` again to restore the node, press `Esc` to deselect, then press `Ctrl+B` |
| `Editor` or `Browser` is missing from the topbar `Tools` menu | That built-in tool was disabled in Workbench Settings | Click `Manage Workbench Tools...` at the bottom of the `Tools` menu (or `Ctrl+,` -> `Built-in Components`) and re-enable it |
| The bottom bar shows a different pipeline than the canvas currently in view | The bottom console scope dropdown is manually pinned to another pipeline | Press `Ctrl+J` to expand the console and switch the top-left selector back to `Follow Active Pipeline` |
