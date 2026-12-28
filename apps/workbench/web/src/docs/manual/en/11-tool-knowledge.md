## Overview & When to Use

The **Data Knowledge Base** is Calcite's local-first persistent memory and structured collaboration hub for humans and AI agents. All files reside directly on disk under the Global Vault (`~/.calcite/vault/`) and the active project directory (`.calcite/`), providing cross-project retrieval, version rollback, and live teamwork without external databases.

Use the Data Knowledge Base when you want to:

- **Retain cross-project knowledge**: Store standards, postmortems, glossaries, and key-value settings inside Global File Cabinets for on-demand agent retrieval.
- **Track human-agent work in tables**: Maintain live deliverables, status transitions, owners, and artifact paths inside **Project Collab Tables**.
- **Author software operation playbooks**: Record target-app UI anchors, action recipes, and pitfall rules inside **App Control Guides (Playbooks)** for desktop automation agents.
- **Govern pipeline and Mission War Room archives**: Mount writable jurisdiction cabinets with strict folder fences and automatic revision snapshots.

## Entry Points & Interface Map

Open **Data Knowledge Base** from the workbench navigation bar or top tabs. Switch between **Overview** (search, favorites, rankings, and recent writes) and **Library** (the three-pane workspace).

| Interface Area | Location | Core Capabilities |
| --- | --- | --- |
| Overview Dashboard | Home subtab | Unified cross-vault search, **Pinned Favorites**, most-accessed rankings (filterable by format, playbooks, and tables), and recent write activity |
| Sidebar Controls & Filters | Library left pane top | **Browse cabinets** home link, **New File** / **Folder** forms, keyword filter, format pills (`All`, `MD`, `CSV`, `TXT`, `KV`, `Ctrl`), and tag filter |
| Four-Section Navigation Tree | Library left pane scroll area | Lists **Pinned** (`Core` files), **Documents & guides** (Global Cabinets + **App Control Guides**), **Current project** (Project Docs + **Project Collab Tables**), and `#tags` |
| Cabinet Browser (Catalog) | Center pane (no file selected) | Five views: **Folders**, **Pipelines**, **Categories**, **Relations** (mount topology), and **Organize** (empty cabinets / unfiled notes), plus **New cabinet** |
| Adaptive Multi-Format Editor | Center pane (item selected) | Renders Markdown (`Read` / `Split` / `Edit`), CSV (`Grid` / `CSV`), KV (`KV Table` / `JSON`), `TXT`, Playbooks, or Project Collab Tables |
| Right Inspector Panel | Library right pane (global files) | Shows tier, format, hits, revision, **Copy pinned reference**, Document **Outline**, **Backlinks**, **Outgoing Links**, and **Revision History** with **Restore** |

## Step-by-Step Workflows

### Create a Global Cabinet and Author Linked Knowledge Files

1. Open **Data Knowledge Base -> Library**, click **Browse cabinets** in the left pane, then click **New cabinet** in the top-right corner.
2. Enter a **Folder path** (such as `Calcite/Engineering`) and **Cabinet name**. Optionally pick an **Archive template** (**Headquarters archive** or **Jurisdiction archive**) to seed standard files without overwriting existing documents. Set **Category** and optional **Pipeline ID**, then click **Create cabinet**.
3. Click **New File** in the left pane, choose format (`.md`, `.csv`, `.txt`, or `.kv.json`) and priority tier (`Core`, `Active`, or `Draft`), type the relative path, and press `Enter`.
4. Edit Markdown in **Read**, **Split**, or **Edit** mode. Insert `[[Note Name]]` for clickable wikilinks and `#tag` for indexing, then press `Ctrl+S`.
5. Verify the refreshed **Outline**, **Outgoing Links**, **Backlinks**, and revision snapshot (`rev 2`) in the right inspector. Click the header star icon to pin the document to **Pinned Favorites**.

### Coordinate Tasks in a Project Collab Table and Promote to Global CSV

1. Under **Current project** in the sidebar, open an existing table or click **+ New Project Table**.
2. Click cells inline to update tasks, change status dropdowns (`To Do`, `In Progress`, `In Review`, `Blocked`, `Done`), assign owners, or link artifacts. Use the toolbar to add rows/columns, filter rows, or import/export CSV and JSONL.
3. Once a milestone concludes, click **Promote to Global CSV** in the top bar to archive the table into the Global Vault. Similarly, open `.calcite/environment.md` and click **Promote to Global** to upgrade reusable project notes.

### Mount Cabinets onto Pipelines and Mission War Rooms

1. Select a cabinet and click **Copy cabinet reference** (`cabinetId://<id>`), or open a global file and click **Copy reference** (`fileId://<id>`); use **Copy pinned reference** in the right pane to lock a specific revision.
2. Bind the reference inside your pipeline node settings or Mission War Room archive configuration, distinguishing read-only references from writable jurisdiction folders.
3. Open **Browse cabinets -> Relations**, select the pipeline, and click **Refresh** to verify all three binding layers:

```text
Owned by this pipeline                 -> Cabinets tagged with this pipeline ID
Mounted cabinets                       -> Long-term cabinets mounted onto specific nodes
Cabinet nodes and downstream edges     -> Canvas cabinet source nodes and connected targets
```

4. At runtime, agents follow four-level progressive disclosure (`vault_tree`, `vault_search`, `vault_outline`, `vault_read`) and write via `vault_write` / `vault_append` / `vault_kv_set` only within mounted writable folders.

## Formats, Modes & Reference

### Four Content Areas and Disk Paths

| Content Area | Storage Path | Purpose & Workflow |
| --- | --- | --- |
| Global File Cabinets | `~/.calcite/vault/` | Cross-project MD, CSV, KV, and TXT files with cabinet views, wikilinks, priority tiers, and revision rollback |
| Project Documents | `<project-root>/.calcite/` | Project-scoped `environment.md` and mistake logs; upgrade via **Promote to Global** |
| App Control Guides (Playbooks) | Global Knowledge Library | Three-layer automation specs: L1 UI Anchors (`(rx, ry)` + UIA), L2 Action Recipes (steps, hit rate), and L3 Experience & Pitfall Rules |
| Project Collab Tables | `<project-root>/.calcite/tables/*.json` | Human-agent shared tables (`text`, `status`, `tag`, `owner`, `number`, `link`, `check` columns) with **Promote to Global CSV** |

### Native Formats and Editor Views

| Format | Extension | View Modes | Native Features |
| --- | --- | --- | --- |
| `MD` | `.md` | `Read` / `Split` / `Edit` | GFM rendering, clickable `[[target]]` and `[[target|alias]]` wikilinks, `#tag` cloud, automatic heading outline |
| `CSV` | `.csv` | `Grid` / `CSV` | Spreadsheet grid with inline header/cell editing, add/delete rows and add columns, plus raw CSV source view |
| `KV` | `.kv.json` | `KV Table` / `JSON` | Typed parsing (string, number, boolean, JSON object/array), live filter, and inline key add/delete |
| `TXT` | `.txt` | Plain text editor | Live line and character counters for logs, prompt drafts, and raw notes |

### KV Document Structure Example

```json
{
  "schemaVersion": 1,
  "description": "Global project parameter registry",
  "entries": {
    "export.format": { "value": "png", "note": "Default export format" },
    "retry.limit": { "value": 3, "note": "Max retries on script failure" }
  }
}
```

### Active / Archive Layering and Priority Tiers

- **Active vs. Archive Layering**: Fast-moving execution notes and live Collab Tables live inside the project `.calcite/` **Active** layer so temporary churn stays isolated. Validated outcomes move into the **Archive** layer via **Promote to Global**, **Promote to Global CSV**, or structured cabinet templates (**Headquarters archive** / **Jurisdiction archive**), optionally pinned by revision (`{"source":"vault","ref":"fileId://...","revision":3}`).
- **Global File Priority Tiers**: Toggle any global document in the editor header between `Core` (pinned in the sidebar and prioritized in AI retrieval), `Active` (standard working knowledge), and `Draft` (work-in-progress notes).

## Guardrails & Caveats

> **Read-Only Project Documents**: Inside **Current project**, `.calcite/environment.md` is directly editable. System-generated project diagnostic files open read-only; click **Promote to Global** to create an editable global copy.

> **Cabinets Register Without Moving Files**: Clicking **Use as cabinet** or applying an archive template leaves existing files untouched in place and only seeds missing stubs. `fileId://` links stay intact even if folders are reorganized later.

> **Writable Folder Fences**: When a pipeline turn or Mission War Room assigns `writableFolders`, agent writes (`vault_write`, `vault_append`, `vault_kv_set`) are strictly confined to mounted writable cabinets while unmounted global docs stay read-only.

> **Unsaved-Edit Guard & Revision Snapshots**: Leaving an **Unsaved** document prompts for confirmation. Every Global Vault save creates a new revision snapshot (`rev N`) so unwanted human or model edits can be rolled back in one click.

## Troubleshooting

| Symptom | Cause | Resolution |
| --- | --- | --- |
| Center pane displays **Library unavailable** | Local workbench backend disconnected or restarted during scan | Confirm the backend service is running and click **Reload** |
| Newly created files are missing from the sidebar | An active search query, format filter (`MD`/`CSV`/`Ctrl`), or `#tag` filter is hiding them | Clear the search box, reset the format pill to **All**, and click **Clear** on active tags |
| Clicking a `[[wikilink]]` warns target not found | The linked note does not exist yet or the target name/path does not match | Create the target note first, or verify spelling inside `[[...]]` (or use `fileId://`) |
| Another project cannot find a project note or table | Project files and Collab Tables are isolated under each project's `.calcite/` folder | Click **Promote to Global** on the note or **Promote to Global CSV** on the table |
| **Relations** tab marks a mounted cabinet **Unavailable** | The underlying cabinet folder was removed while a pipeline node still references it | Open the listed pipeline canvas and unmount or re-select a valid cabinet in node settings |
| An AI agent overwrote key paragraphs in a global doc | Automated writes modified the note unexpectedly | Open **Revision History** in the right inspector, find the prior revision, and click **Restore** |
