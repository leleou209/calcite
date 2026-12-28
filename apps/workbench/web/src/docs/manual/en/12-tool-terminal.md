## Overview & When to Use

The **Terminal Grid** (``Ctrl+` ``) is Calcite's multi-tab, multi-cell native terminal studio backed by real local PTY / ConPTY shells and `xterm.js`. All cells share one multiplexed event stream (`terminalSessionId=*`), allowing `3x3` or `4x4` grids to launch concurrently without hitting browser HTTP/1.1 connection caps.

Open it as a resizable bottom drawer (with fullscreen toggle) or full-page under **Workbench Tools**. It excels at:

- **Parallel full-stack development**: Run backend services, frontend bundlers, test watchers, and Git commands simultaneously inside one tab.
- **Multi-CLI Agent coordination**: Assign named cells to local CLI agents (such as `claude` and `pi`), monitor concurrent output live, and step in immediately when needed.
- **One-shot command broadcasting**: Use the topbar **Broadcast** bar to send shared commands or emergency `Ctrl+C` interrupts to every cell in the active tab at once.
- **Asymmetric custom layouts**: Merge adjacent tiles inside the interactive `4x4` blueprint designer to build layouts such as a full-height main pane beside two stacked side panes (`1+2`).

## Entry Points & Interface Map

Press ``Ctrl+` `` from any view to toggle the bottom terminal drawer. Click **Open Page** in the topbar to move the Terminal Grid into a full-page **Workbench Tools** tab.

| Interface Area | Location | Core Capabilities |
| --- | --- | --- |
| Top Tab & Action Bar | Top edge | Left: **Grid** sidebar toggle, grid tab strip (with layout badge like `2x2` / `1+2`), and `+` new tab. Right: quick presets, **Broadcast**, **Clear**, **Open Page**, **Full / Dock**, and close |
| Broadcast Bar | Below topbar (when **Broadcast** is enabled) | Displays target cell count, command input, **Send All**, and **All ^C** emergency interrupt |
| Grid Designer & Settings Sidebar | Left sidebar (when **Grid** is enabled) | `4x4` matrix picker, visual tile blueprint (**Merge**, **Split**, **Reset**), **Apply Grid** / **New Tab**, **Quick Launch** CLI buttons, and Zoom, Shell, Theme, and Font controls |
| Multi-Cell Terminal Stage | Main body | Arranges independent PTY cells by blueprint spans; each cell header shows index, live status dot, double-click renameable title, shell tag (`PS`/`CMD`/`BASH`), and action icons |
| Cell Header Actions | Top-right of each cell | Maximize / Restore (`Ctrl+Shift+M`), send `Ctrl+C` interrupt, Clear screen, Restart shell process, and Close cell (shown when more than one cell exists) |
| Bottom Status Bar | Bottom edge | Left: click-to-copy workspace path, active `PID`, and character dimensions (`cols x rows`). Right: keyboard shortcut summary |

## Step-by-Step Workflows

### Build a Multi-Cell Workspace with Presets or Merged Blueprints

1. Press ``Ctrl+` `` to open the Terminal Grid. Drag the top edge to resize the drawer, or click **Full** / **Open Page** for maximum vertical space.
2. **Apply a quick preset**: Click `1x1`, `1x2`, `2x1`, `2x2`, or `1+2` in the topbar to reshape the active tab and launch native PTY shells for any new cells.
3. **Design a custom merged blueprint**: Click **Grid** at the top-left to open the sidebar, then hover and click inside the `4x4` **Grid Matrix & Merge** picker (for example `3x2`).
4. Click two or more adjacent tiles in the blueprint preview that form a solid rectangle, then click **Merge**. Select a merged tile and click **Split** to undo, or **Reset** to restore a uniform grid.
5. Click **Apply Grid** to update the current tab, or **New Tab** to launch a separate tab. Each cell starts in the active project workspace with a live status indicator.

### Coordinate Multiple Local CLI Agents with Broadcast and Zoom Focus

1. Apply a `2x2` or `1+2` layout. Double-click each cell title to name roles clearly (`Agent-Claude`, `Agent-Pi`, `Dev-Server`, `Test-Watch`), pressing `Enter` to commit.
2. Open **Grid -> Quick Launch** and click `claude`, `pi`, `git status`, or `clear` to send the command to the active cell (or every cell in the active tab whenever **Broadcast** is open).
3. Click **Broadcast** in the topbar to send a synchronized command across all cells in the active tab and press `Enter` or click **Send All**:

```bash
git status --short
```

4. Switch cells quickly with `Ctrl+1` through `Ctrl+9` or `Alt+Arrow`. Press `Ctrl+Shift+M` (or click the cell maximize icon) to fill the stage with one focused cell; press `Esc` or `Ctrl+Shift+M` again to restore the grid.

### Interrupt Stalled Commands, Clear Buffers, and Restart Single Cells

1. When a foreground process stalls, click the red stop button in that cell's header (or focus the cell and press `Ctrl+C`) to send `SIGINT`. To halt every cell in the active tab at once, open **Broadcast** and click **All ^C**.
2. Click **Clear** in the topbar (active cell) or any cell header to wipe noisy scrollback from view.
3. If a shell exits (status dot turns exited; hover for exit code) or needs refreshed environment variables, click **Restart shell process** in that cell header to respawn only that PTY without disturbing sibling cells.

## Formats, Modes & Reference

### Layout Presets and Keyboard Shortcuts

| Category | Preset or Shortcut | Action |
| --- | --- | --- |
| Quick Topbar Presets | `1x1`, `1x2`, `2x1`, `2x2`, `1+2` | Reshapes active tab immediately; `1+2` creates a full-height left cell beside two stacked right cells |
| Custom Matrix Range | `4x4` picker in **Grid** sidebar | Supports `1x1` through `4x4` (up to `16` cells) with rectangular merge and split |
| Toggle Terminal Drawer | ``Ctrl+` `` | Opens or hides the bottom Terminal Grid dock from anywhere |
| Switch Active Cell | `Ctrl+1` to `Ctrl+9`, `Alt+Arrow` | Moves focus by 1-based cell number or spatial neighbor |
| Single-Cell Zoom Focus | `Ctrl+Shift+M` / `Esc` to restore | Maximizes the active cell while sibling cells keep running in the background |
| Copy & Paste in Terminal | `Ctrl+Shift+C` / `Ctrl+Shift+V` | Copies selected output or pastes text without colliding with `Ctrl+C` interrupt |

### Example Multi-CLI Agent Grid Layout (`1+2`)

```text
+-------------------+-------------------+
| 1. Agent-Claude   | 2. Dev-Server     |
|    Lead & Edits   |    pnpm dev       |
|                   +-------------------+
|    (rowSpan = 2)  | 3. Test-Watch     |
|                   |    pnpm test      |
+-------------------+-------------------+
```

### Shell, Theme, and Workbench Tool Settings

Configure appearance in **Grid -> Terminal Settings**, or set global defaults under **Settings -> Workbench Tools -> Terminal**:

| Setting | Options & Range | Details |
| --- | --- | --- |
| Default Shell | `PowerShell`, `CMD`, `Bash` | Interpreter spawned for new or restarted cells (`PowerShell` by default on Windows) |
| Zoom & Font Size | Zoom `75%`-`160%`; base font `10px`-`18px` | Effective font size equals base font times zoom percentage (clamped `10px`-`24px`) |
| Canvas Theme | `Follow App Theme`, `Warm Paper Canvas`, `Charcoal Dark Canvas`, `Obsidian Canvas`, `Tokyo Night` | Styles the `xterm.js` canvas while keeping toolbars and headers aligned with the workbench theme |
| Font Family | `Cascadia / JetBrains`, `JetBrains Mono`, `Consolas`, `System Mono` | Monospace stack for aligned tables, diffs, and CLI streams |
| Max Output Lines | `200` to `10000` lines (default `2000`) | Scrollback buffer depth retained per cell |
| Confirm Dangerous Commands | Enabled / Disabled (default enabled) | Global workbench tool guardrail before high-risk terminal commands |

## Guardrails & Caveats

> **Rectangular Merge Constraint**: **Merge** activates only when selected tiles form a solid, gap-free rectangle without overlapping unselected cells. L-shaped or disjoint selections keep **Merge** disabled.

> **IME Composition Safety**: During active IME character composition, grid shortcuts (`Esc`, `Ctrl+1`-`Ctrl+9`, `Alt+Arrow`) yield to the IME so candidate confirmation never jumps focus or exits zoom mode.

> **Closing Tabs vs. Hiding the Drawer**: Closing a cell or grid tab calls `terminal.close` and terminates its local PTY process. To keep long-running servers or CLI agents alive, hide the drawer with ``Ctrl+` `` instead of closing tabs.

> **Broadcast Scope**: The **Broadcast** bar and **All ^C** apply only to cells in the **currently active tab**. Because opening **Broadcast** also switches sidebar **Quick Launch** buttons to target `All` cells in the active tab, check the `Active` / `All` badge before clicking.

## Troubleshooting

| Symptom | Cause | Resolution |
| --- | --- | --- |
| Terminal shows a disabled notice or fails to start PTYs | Built-in Terminal is off in settings, or the local daemon PTY service is down | Re-enable under **Settings -> Workbench Tools -> Terminal** and check backend connectivity |
| **Merge** stays disabled after selecting tiles | Selected tiles do not form a contiguous rectangle, or only one tile is picked | Select a solid rectangular block (such as two adjacent tiles or `2x2`), then click **Merge** |
| Pressing `Ctrl+C` interrupts commands instead of copying | `Ctrl+C` sends `SIGINT` to the foreground PTY process | Use `Ctrl+Shift+C` to copy and `Ctrl+Shift+V` to paste inside terminal cells |
| Cell status dot turns exited and stops accepting input | The shell or command terminated (hover the dot to view exit code) | Click **Restart shell process** in that cell's header to respawn a clean PTY |
| Clicking a **Quick Launch** button runs in every cell | The topbar **Broadcast** bar is expanded, switching scope to **All** | Toggle **Broadcast** off so the Quick Launch label reads **Active** before clicking |
| Choosing `Bash` on Windows fails to launch a shell | Git Bash or WSL is missing, or `bash` is not on system `PATH` | Install Git for Windows and add `bash` to `PATH`, or switch **Shell** back to `PowerShell` / `CMD` |
