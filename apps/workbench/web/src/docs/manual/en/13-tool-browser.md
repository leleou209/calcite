## Overview & When to Use

The **Built-in Browser** is Calcite's multi-tab live web studio, running either as a right-hand dock drawer (drag the left splitter to resize, double-click to reset default width) or full-page under **Workbench Tools**. In the Electron desktop app it renders live `<webview>` tabs; in standard web browsers it falls back to daemon-backed Markdown snapshots and screenshots.

Use the Built-in Browser when you want to:

- **Preview local apps and docs side by side**: Inspect `localhost` dev servers, API references, or dashboards right beside your canvas or editor.
- **Turn webpages into pipeline inputs**: Save the current page or any bookmark directly onto the canvas as a **Web Source Node** in one click.
- **Share global bookmarks and history across projects**: Search, pin, and launch URLs from a persistent bookmarks bar and omnibox suggestion menu.
- **Manage login persistence and isolation**: Choose persistent cookies, session-only cookies, or incognito isolation, and monitor tabs visually whenever AI agents operate the browser.

## Entry Points & Interface Map

Click **Browser** in the top workbench bar to toggle the side dock, or open **Built-in Browser** full-page under **Workbench Tools**. Up to `10` tabs can stay open simultaneously.

| Interface Area | Location | Core Capabilities |
| --- | --- | --- |
| Multi-Tab Strip | Top edge | Shows tabs, loading spinners, and AI-active badges; middle-click closes tabs; `+` opens a tab. Right icons host AI activity status, **Global Bookmarks**, **Recently Visited**, **Browser Settings**, and close |
| Navigation & Omnibox Bar | Below tab strip | Left: Back, Forward, Reload/Stop. Center: Search engine / private mode toggle button, smart URL/search input, Bookmark Star, and up to `8` suggestions. Right: **Web Node** (`+`) and **Screenshot** |
| Pinned Bookmarks Bar | Below toolbar (non-blank tabs when bookmarks exist) | Shows pinned bookmarks (up to `6` in dock, `14` full-page); click to open, or `Ctrl+Click` / middle-click for a new tab |
| Built-in New Tab Page | Blank tabs (`about:blank` / `calcite://newtab`) | Centered search bar, search engine switcher, bookmark grid (add, pin, delete), and recent visits |
| Viewport & Error Banner | Main body | Hosts desktop `<webview>` panes and an inline error banner with **Retry**; renders `web.fetch_preview` Markdown cards in web fallback mode |
| Dock Width Splitter | Far-left edge (dock mode) | Drag horizontally to resize drawer width; double-click to reset default width |

## Step-by-Step Workflows

### Navigate Local Services, Domains, and Web Searches via the Omnibox

1. Open the Built-in Browser, press `Ctrl+T` for a new tab, or press `Ctrl+L` to focus and select the omnibox.
2. Type a target address or query and press `Enter`:

```text
localhost:5173          -> Resolves automatically to http://localhost:5173
127.0.0.1:8080/api      -> Resolves automatically to http://127.0.0.1:8080/api
docs.github.com         -> Resolves automatically to https://docs.github.com
Playwright locator tips -> Routes to your active default search engine
```

3. Use `ArrowUp` / `ArrowDown` to select from up to `8` live suggestions blending bookmarks, history, direct navigation, and search; press `Esc` to close the menu.
4. Links using `target="_blank"` or `window.open` are intercepted automatically on desktop and opened inside a new Built-in Browser tab rather than spawning external OS browser windows.

### Manage Global Bookmarks, the Pinned Bar, and Recent History

1. Open a frequent reference page and click the **Star** icon on the right side of the omnibox to add it to **Global Bookmarks** (pinned by default) and open **Edit Bookmark**.
2. Adjust **Title** and **Folder** and click **Done**, or click **Remove** to unbookmark it.
3. Click **Global Bookmarks** in the top-right bar to filter by title, URL, or folder. Each row lets you open in the current tab, open in a new tab, save directly as a canvas **Web Node**, or delete; click **Show bar / Hide bar** to toggle the pinned bookmarks strip.
4. Click **Recently Visited** to filter history by title or URL, reopen in a new tab, delete individual entries, or click **Clear all**.

### Configure Session Partitions and Save Any Webpage as a Web Source Node

1. Click the **Browser Settings** gear icon (or open **Settings -> Workbench Tools -> Built-in Browser**).
2. Select a **Cookie Policy**: **Persistent cookies** retains logins across restarts, **Session-only cookies** clears logins on exit, and **Incognito mode** runs isolated without storing cookies or visit history. Use the clear cookies and site data action anytime to rebuild a fresh partition immediately.
3. Load a target webpage and click **Web Node** (`+`) next to the omnibox (or `+` on any bookmark row).
4. Once validated as `http://` or `https://`, Calcite creates a **Web Source Node** bound to that URL on the active pipeline canvas. Click the **Camera** icon next to **Web Node** to capture a screenshot.

## Formats, Modes & Reference

### Smart Omnibox Parsing Rules and Keyboard Shortcuts

| Input Kind | Matching Rule | Resolved Target |
| --- | --- | --- |
| Localhost / IPv4 | `localhost`, `127.0.0.1`, `[::1]`, or IPv4 (with optional port/path) | Auto-completes with `http://` |
| Domain Name | Valid top-level domain with no whitespace and not a plain decimal | Auto-completes with `https://` |
| New Tab Page | Empty string, `about:blank`, or `calcite://newtab` | Loads Built-in New Tab Page |
| Search Query | Multi-word phrase, keyword, or decimal (`3.14`) | Queries active search engine (`Bing`, `Google`, `Baidu`, `DuckDuckGo`, or custom `%s` template) |

Keyboard shortcuts (active in full-page mode or while focus is inside the dock): `Ctrl+T` new tab, `Ctrl+L` focus omnibox, `Ctrl+W` close tab, `Ctrl+R` reload tab, `Ctrl+Tab` / `Ctrl+Shift+Tab` cycle tabs.

### Session Partitions and Cookie Policies

| Policy Mode | Electron Partition ID | Login Persistence | History & Omnibox Indicator |
| --- | --- | --- | --- |
| Persistent cookies (default) | `persist:calcite-browser` | Retained across tabs and restarts | Logs visit history (up to `120` unique entries) |
| Session-only cookies | `calcite-browser-session` (increments on reset) | Memory only; cleared on app exit | Logs visit history; cookies never hit disk |
| Incognito mode | `calcite-browser-incognito-<nonce>` | Isolated ephemeral partition | Disables history logging; omnibox shows shield and **Private** label |

### Custom Search Engine URL Templates

```text
https://www.google.com/search?q=%s
https://duckduckgo.com/?q=%s
https://search.internal.corp/query?kw=%s
```

### Additional Settings (Settings -> Workbench Tools -> Built-in Browser)

| Setting | Default | Description |
| --- | --- | --- |
| Default Search Engine | `Bing` | Pick `Bing`, `Google`, `Baidu`, `DuckDuckGo`, or a custom template containing `%s` |
| Block Third-Party Cookies | Disabled | Blocks cross-site third-party cookies when enabled |
| Follow System Proxy | Enabled | Reuses the OS network proxy for external requests |
| Allow Background Run | Enabled | Keeps pages and browser automation bridges active while hidden |
| Default Home URL | `about:blank` | Initial startup URL; defaults to the Built-in New Tab Page |

## Guardrails & Caveats

> **Capacity Caps**: Up to `10` concurrent tabs are allowed; attempting another warns and reuses the active tab. Global Bookmarks hold up to `200` unique URLs, and Recently Visited history retains up to `120` deduplicated entries.

> **Desktop vs. Web Fallback**: Interactive `<webview>` tabs, session partition switching, and `target="_blank"` tab capture require the Electron desktop app. Standard web browsers automatically render daemon `web.fetch_preview` Markdown snapshots while keeping **Web Node** creation available.

> **AI Agent Activity Indicator**: When an agent drives the browser bridge, an animated status pill appears in the top-right bar and highlights the controlled tab. Switching tabs manually while an agent is busy does not hijack its active `webContents` handle; click the pill to jump back and watch live.

> **Web Source Node Protocol Rule**: **Web Node** activates only on valid `http://` or `https://` pages and stays disabled on New Tab Pages or `file://` URLs.

## Troubleshooting

| Symptom | Cause | Resolution |
| --- | --- | --- |
| Viewport shows **Built-in Browser is Disabled** | Built-in Browser was switched off under Workbench Tools settings | Click **Open Browser Settings** on the notice card and re-enable it |
| Banner reports **Could not connect to target URL** or timeout | Local server is stopped, port is wrong, host is unreachable, or proxy mismatches | Verify the service is running in Terminal Grid or inspect **Follow System Proxy**, then click **Retry** |
| Old login remains active after switching accounts | Cookie policy is **Persistent cookies**, retaining credentials in `persist:calcite-browser` | Open Browser Settings and clear cookies & site data to rebuild the partition, or switch to **Incognito mode** |
| Entering an address opens search results instead | Input contained spaces, missed a valid TLD, or looked like a plain number (`3.14`) | Prefix the target with `http://` or `https://` explicitly before pressing `Enter` |
| Visited URLs do not appear in **Recently Visited** | Browser is currently in **Incognito mode**, which suppresses history logging | Switch Cookie Policy to **Persistent cookies** or **Session-only cookies** |
| **Web Node** button in toolbar is disabled | Active tab is on the New Tab Page (`about:blank`) or a non-HTTP/HTTPS URL | Navigate to a valid `http://` or `https://` page to enable the button |
