## Overview & When to Use

**Workbench Settings (`Ctrl+,`)** is Calcite's centralized configuration and host diagnostics hub spanning **6 settings sections**: Models & Routing, Extensions & MCP, Workbench Tools, Network Proxy, Environment, and Appearance & Habits.

Calcite follows a **local-first persistence model**: all provider API keys, subscription OAuth tokens, MCP registries, specialist profiles, and UI preferences stay strictly on your local disk and are never uploaded. Open Settings when you need to:

- **Initialize models and default routing**: Add API keys or connect ChatGPT / Gemini / Claude subscriptions, curate the loaded model pool, and assign Default Execution, AI Assistant, Commander Default models, and thinking level.
- **Manage proxies, tools, and host readiness**: Configure smart per-provider proxy routing, install external MCP servers and CLI kits, tune the 6 built-in workbench tools, and verify desktop guardrails and host runtimes.
- **Customize appearance and diagnose errors**: Adjust themes, backdrops, soft FX, UI language, and wheel habits, or resolve cache skips, `422 MODEL_NOT_CONFIGURED`, rate limits, `Ctrl+B` behavior, and desktop emergency stops.

## Entry Points & Interface Map

Open Workbench Settings from anywhere using either method:

- Press the global shortcut `Ctrl+,` on any screen.
- Click the gear icon at the bottom of the left workspace rail (Web builds also show a **Connection** button in the top-right header to edit the local daemon URL and access token).

The settings hub exposes six primary section tabs:

| Settings Tab | Sub-Pages / Panels | Primary Responsibility |
| --- | --- | --- |
| Models & Routing | General Models / Providers & Accounts / Special Models | Manage API keys, OAuth subscriptions, and loaded model pools; configure Default Execution, AI Assistant, Commander Default models, and thinking level; set custom headers, tiers, and image/music/3D/speech models. |
| Extensions & MCP | Built-in Tools / MCP / CLI | Inspect and customize built-in tools (including Desktop Control Guardrails); add, import, and test external MCP servers; discover and manage local app CLI kits. |
| Workbench Tools | Browser / Desktop Control / Terminal / Data & Knowledge / EL Canvas / Editor / Future Extensions | Enable/disable and configure the 6 core built-in workbench tools (browser cookies and search engines, desktop visibility and multi-instance testing, terminal, data boards, Excalidraw libraries, editor). |
| Network Proxy | Built-in Proxy / Model Proxy / Built-in Modules / Custom Components | Manage the 3-tier proxy mode (Off / System / Built-in mihomo), subscriptions, dual-path provider speed probes, per-model and per-host rules, loopback gateway, TUN guard, and bypass list. |
| Environment | Probe Categories + Feature Readiness Matrix + Host Profile & App Gateway | Displays startup-probed `system.capabilities` status (CUA Driver, Docker, WSL2, Node.js, Git, Python), active app lock stats, one-click CUA MCP registration, and **Re-check Now**. |
| Appearance & Habits | Live Preview / Theme Palette / Canvas Backdrop / Soft FX / Language & Canvas Habits | Configure 8 Color x Backdrop personality packs, 7 light/dark base themes, 10 canvas backdrops, Soft FX performance profiles, UI language (`zh-CN` / `en-US`), and mouse wheel behavior. |

## Step-by-Step Workflows

### Workflow 1: Connect Providers, Curate Loaded Models & Set Default Routing

1. Press `Ctrl+,` to open **Models & Routing**, then click **Providers & Accounts** in the right sub-navigation menu.

2. Connect at least one provider via either authentication path:
   - **API Key Providers**: Select a provider on the left, enter your API key (and optional custom base URL), check the models you want in the **Loaded Pool**, and run a connectivity test.
   - **Account Subscriptions**: In the right **Account Channels** panel (ChatGPT, Gemini, or Claude), sign in via browser OAuth, device code, authorization code, one-click local CLI import, or pasted token; eligible subscription models load automatically.

3. Switch back to **General Models** and configure the top routing bar: **Default Execution (Provider + Model)**, **AI Assistant** (Follow Default or dedicated model), **Default Thinking Level** (`Off`, `Low`, `Medium`, `High`), and **Commander Default**.

4. For image, music, 3D, or speech generation, open **Special Models** to verify category assignments and default parameters.

> Expected feedback: Saving notifies **Model routing saved**, the sidebar footer updates the count of ready providers above **Data Dir**, and every loaded model becomes selectable in canvas node pickers.

### Workflow 2: Configure Smart Network Proxy & Add External MCP Servers

1. Open **Network Proxy -> Built-in Proxy** and pick **System Proxy** or **Built-in `mihomo` core** (detect/import a local binary, install the official release, or subscribe to proxy nodes).

2. Switch to **Model Proxy** and run the **Dual-Path Speed Probe** so smart routing automatically selects the fastest direct or proxied route per provider; add per-model `direct` / `proxy` overrides when needed.

3. Under **Built-in Modules** and **Custom Components**, toggle proxy scope independently for Models, Browser, Terminal, and Scripts/MCP child processes, and add intranet hosts to the **Bypass List**.

4. Open **Extensions & MCP -> MCP**, install presets (Filesystem, Playwright, Fetch, GitHub, Context7) in one click or add/import custom `stdio` / remote URL servers, then click **Test** to verify tool discovery.

> Expected feedback: Optimal network paths persist automatically per provider, and verified MCP entries write to `~/.calcite/agent/tools-mcp.json` for immediate canvas node authorization.

### Workflow 3: Verify Host Environment & Customize Appearance and Habits

1. Open **Environment** to check that Desktop Control, Containers/VMs, and Core Runtimes report **Ready** in the feature readiness matrix, clicking **Re-check Now** after installing dependencies.

2. Open **Appearance & Habits**, toggle **Light**, **Dark**, or **System**, apply one of the 8 **Color x Backdrop Personality Packs** or 7 core themes, and fine-tune the 10 canvas backdrops and Soft FX performance profiles.

3. At the bottom, switch **Interface Language** between **Simplified Chinese** and **English**, and choose **Mouse Wheel Behavior**: **Desktop Mouse (Scroll to Zoom)** or **Trackpad Mode (Scroll to Pan)**.

> Expected feedback: Visual, language, and wheel changes apply immediately with zero restart; underlying canonical node specifications stay in concise English to keep AI token overhead minimal.

## Guardrails, Parameters & Reference

### 6 Settings Sections Reference Table

| Settings Section | Key Options & Ranges | Persistence & Runtime Notes |
| --- | --- | --- |
| Models & Routing | API keys, OAuth tokens, loaded pool, Default/Assistant/Commander routing, Thinking Level (`off`/`low`/`medium`/`high`), custom headers, tiers | Stored locally under `~/.calcite/agent` (shown as **Data Dir** in sidebar footer); never uploaded |
| Extensions & MCP | Built-in tool descriptions, Desktop Control Guardrails (master switch, window lock, `1-500` steps, per-step screenshots), MCP servers, CLI kits | Persisted in `~/.calcite/agent/tools-mcp.json` and daemon security config; live-synced to canvas |
| Workbench Tools | Browser cookies (`persistent`/`session`/`incognito`) and search engines (`%s`), Desktop visibility and multi-instance (`1-6`), Terminal, Data & Knowledge, EL Canvas (`.excalidrawlib`), Editor | Persisted locally with Desktop App preferences; disabling a tool releases its dock resources immediately |
| Network Proxy | 3-tier mode (Off / System / Built-in mihomo), dual-path probe, per-model/per-host rules, loopback gateway, TUN guard, bypass hosts | Imported mihomo cores stay isolated inside Calcite's private folder without changing OS global VPN |
| Environment | Startup-probed `system.capabilities` report (CUA Driver, Docker/WSL2/VM, Node.js/Git/Python/pnpm) and App Gateway lease stats | Auto-probed at daemon startup for instant display; refreshable anytime via **Re-check Now** |
| Appearance & Habits | 8 personality packs, 7 base themes, 10 canvas backdrops, Soft FX profiles, density, UI language (`zh-CN`/`en-US`), wheel mode (`zoom`/`pan`) | Saved in local workbench prefs and mirrored to Desktop App; custom node/pipeline names stay untouched |

### Model Routing & Default Thinking Levels

At the top of **Models & Routing -> General Models**, assign global defaults from your checked **Loaded Pool**:

| Routing Slot | Options | Applies To |
| --- | --- | --- |
| Default Execution | Any loaded provider + model | All canvas AI nodes configured to follow global defaults |
| AI Assistant | Follow Default, or any dedicated loaded model | Workbench AI Assistant chat and workflow assistance |
| Commander Default | Any loaded reasoning/flagship model | Multi-agent planning and orchestration commander |
| Default Thinking Level | `off` / `low` / `medium` / `high` | Reasoning-capable nodes without a per-node thinking override |

### Local Storage & Isolation Boundaries

Global credentials and project assets are physically separated on disk for security and portability:

| Data Category | Local Storage Path | Isolation & Safety Rule |
| --- | --- | --- |
| Global Credentials & Tool Config | `~/.calcite/agent` (model credentials, `tools-mcp.json`, proxy rules) | Shared across projects locally; strictly private and never committed to public Git repos |
| Project Pipelines & Run Assets | User-chosen local project folder | Contains pipelines, branches, project prefabs, Data & Knowledge docs, and run artifacts per project |

## Safety & Guardrails

> **Never copy `~/.calcite/agent` into a shared repository**: API keys, OAuth tokens, and custom endpoints live strictly in `~/.calcite/agent`, separate from your project folder. Error banners and AI diagnostic exports automatically redact API keys and Bearer tokens.

> **Per-node overrides override global default routing**: Changing **Default Execution** in Settings only updates nodes configured to follow global defaults. Nodes with an explicit model or thinking override in the canvas inspector keep their local setting until switched back.

> **Desktop vs. Web daemon connection**: The Desktop App manages and persists the local engine automatically. When using the browser-based Web build, verify the local daemon is running and use **Connection** in the Settings header to configure its URL and token.

## Troubleshooting

| Symptom | Cause | Resolution |
| --- | --- | --- |
| Re-running a pipeline skips a node as **Cached** without fresh output | Inputs and config did not change (cache hit), or the node was pinned earlier via **Step Outputs** | Clear the pin on the canvas node and re-run, or edit the output in **Step Outputs** and click **Pin & Replay Downstream**. |
| Run fails with `422 MODEL_NOT_CONFIGURED` | No default execution model is set, the model is unchecked in the loaded pool, or a node references an unloaded model | Press `Ctrl+,`, enter API key and check the model in **Providers & Accounts**, then assign **Default Execution** in **General Models**; or select the node and press `Ctrl+B` to bypass it temporarily. |
| Requests time out, fail with `401`/`403`, or hit `429` rate/quota limits | Overseas endpoint needs proxying, API key expired, or credential hit provider rate/quota isolation | Run **Dual-Path Speed Probe** under **Network Proxy -> Model Proxy**; update keys or re-authenticate OAuth for `401`/`403`; wait and click **Retry Node** or switch provider credentials for `429`. |
| Changing global Default Execution model did not affect one canvas node | That node holds an explicit per-node model override in its inspector | Select the node on the canvas, switch its model dropdown back to **Follow Global Default** (or pick the new model), and save the snapshot. |
| Pressing `Ctrl+B` collapses the sidebar sometimes and grays out a node other times | `Ctrl+B` is context-aware: with a canvas node selected, it toggles **Bypass** mode (dashed card); with nothing selected, it toggles the left sidebar | Click empty canvas space before pressing `Ctrl+B` to toggle the left sidebar; select a bypassed node and press `Ctrl+B` again to re-enable it. |
| Desktop node errors with `DESKTOP_EMERGENCY_STOPPED`, `DESKTOP_CONTROL_DISABLED`, or `DESKTOP_WINDOW_SCOPE_BLOCKED` | Kill switch is latched, master switch is off by default, or target window falls outside scope lock | Verify desktop safety and click **Resume Desktop Control**; enable master switch after setting a scope lock; or append the process/title keyword with `\|` to **Default Window Scope Lock**. |
| Partial run reports an unexecuted prerequisite (`missing_upstream_slot`) or `BROWSER_BRIDGE_UNATTACHED` | A downstream node ran before its required upstream step had an archive entry, or the embedded browser panel is closed/disabled | Run from upstream steps first to populate required slots; for browser nodes, enable **Settings -> Workbench Tools -> Browser** and open the embedded Browser panel. |
