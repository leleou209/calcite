## Overview & When to Use

Every `Project` in Calcite corresponds one-to-one with a real folder on your local disk, strictly isolating its pipelines, project prefabs, triggers, and run history. Paired with it, the Resource Explorer (under the left activity rail's `Files` bookmark) unifies your active workspace (`@workspace`) and any mounted external directories into one multi-root browser—letting you preview media, open code in the built-in Editor, and drag assets straight onto the canvas.

Use these tools when you need to:

- **Keep multiple codebases cleanly separated**: Switch between repositories or client projects with automatic isolation of pipelines, project prefabs, and run history.
- **Share engineering context once via `environment.md`**: Document tech stack, test commands, and folder conventions inside `.calcite/environment.md` so every node and AI Assistant session stays aligned.
- **Reuse large asset folders or reference repos without copying**: Mount external folders as read-only or controlled read-write roots and authorize access per node.

## Entry Points & Interface Map

| Capability | Entry Path | Key Controls | Function |
| --- | --- | --- | --- |
| Project manager | Left `Proj` rail -> top project card / Top-left App Menu -> `Switch / Manage Project...` | `Switch Project` tab: `+ New Project`, `Open Folder`, registered list, `Prune Stale Entries` | Creates or opens local folders, shows Git branch/dirty status badges, switches projects, or cleans stale entries |
| Project environment doc | `Projects` modal -> `Environment Doc · environment.md` tab | Markdown editor, `Insert Template`, `Reload`, `Save environment.md` | Edits `<project>/.calcite/environment.md`, shared across all pipelines and AI Assistant in the project |
| Resource Explorer header | Left activity rail -> `Files` bookmark | Mounted root count, `+ Folder`, `+ Mount Folder` | Creates subfolders inside `@workspace` and mounts external directories under `@alias` |
| View, search & filter bar | Resource Explorer toolbar | `Tree` / `Media Grid` tabs, search input (`Search files...`), type filters (`All`, `Images`, `Videos`, `Audio`, `Scripts`, `Docs`), sort button (`Recent`, `A-Z`, `Size`) | Searches filenames across all mounted roots, filters by category, and toggles hierarchical tree vs. media grid |
| Root action menu | Action menu on each root row in `Tree` view | `Switch to Read/Write (RW)` / `Read-only (RO)`, `Refresh Folder`, `Reveal in File Explorer`, `Remove from List` | Changes external mount access mode, refreshes listings, opens OS explorer (desktop), or unmounts safely |
| Media preview lightbox | Click any image, video, or audio item | Centered modal preview displaying full media, mount URI, and file size | Previews media inline without leaving Calcite; code and text files open directly in `Editor` |

## Step-by-Step Workflows

### Workflow 1: Create or Switch a Project and Write `environment.md`

1. **Open the Projects modal**
   - Click `Proj` on the left activity rail -> click the top project name and path card.

2. **Create, open, or switch a local directory**
   - **Create new**: Keep `+ New Project` selected -> click `Browse Parent...` (desktop) or type a parent directory -> fill in `New Project Folder Name` -> keep `Initialize Git repo` checked -> click `Create & Open Project`.
   - **Open existing**: Switch to `Open Folder` -> browse or enter the full path, plus an optional display name -> click `Open & Switch`.
   - **Switch registered project**: Under `ALL PROJECTS`, click `Switch` on any listed entry. Calcite reloads all pipelines, project prefabs, branches, and run history for that folder.

3. **Save shared project instructions in `environment.md`**
   - Switch to the `Environment Doc · environment.md` tab.
   - If not created yet, click `Insert Template` to seed Tech Stack, Run Commands, Coding Conventions, and Directory Layout sections.
   - Customize the Markdown and click `Save environment.md` -> the badge updates to `Saved` at `<project>/.calcite/environment.md`, immediately readable by all nodes and AI Assistant threads in the project.

### Workflow 2: Mount External Directories and Authorize Specific Nodes

1. **Open the external mount form**
   - Switch to the `Files` bookmark on the left rail (`@workspace` is mounted automatically).
   - Click `+ Mount Folder` at the top right.

2. **Enter path, alias, kind, and access level**
   - **Local Directory Path**: Click `Browse...` (desktop) or type an absolute folder path.
   - **Alias (`@`) & Display Name**: Choose a short lowercase alias (e.g., `brand-assets`, referenced as `@brand-assets`) and an optional label.
   - **Type & Access**: Select `Code Repo`, `Media`, `Docs`, or `Folder`; leave Access at `Read-only RO (Recommended)` unless nodes must write into this folder (`Read/Write RW`).

3. **Mount and grant runtime access per node**
   - Click `Mount Folder` -> the new root appears and auto-expands in the explorer.
   - To allow an AI node to read or write that mount during runs, select the node on the canvas -> Inspector -> expand `Advanced Tools, Guardrails & Mounts` -> under `External Mounts`, check `@alias` and choose `Read-only` or `Read/Write`.

### Workflow 3: Preview in Media Grid and Drag Assets onto the Canvas

1. **Browse and preview visually in Media Grid**
   - Switch the Resource Explorer toolbar to `Media Grid` -> choose a root chip (e.g., `@brand-assets`) and navigate subfolders via breadcrumbs.
   - Click `Current Only` beside the breadcrumbs to toggle `Include Subdirs` when you want nested media flattened into a single grid.
   - Combine category filter buttons (`Images`, `Videos`, `Audio`) with sort modes (`Recent`, `A-Z`, `Size`), then click any card to inspect it in the lightbox.

2. **Drag assets onto the canvas to spawn typed nodes**
   - Keep a pipeline canvas open and drag any file from `Tree`, `Media Grid`, or search results onto the canvas:
   - **Images, videos, audio**: Creates the matching media source node with preview metadata. Dropping an image **directly onto an image or video generation node** automatically spawns the reference image source to its left and wires it straight into `ref_image` (or `first_frame` / `last_frame`).
   - **Scripts (`.js`, `.mjs`, `.ts`, `.py`, `.ps1`, `.sh`)**: Spawns a `Custom Script` node loaded with the file's code and parses any port annotations automatically.
   - **Whiteboards (`.excalidraw`), documents, and URLs**: Spawns a `Whiteboard`, document source, or `Web Source` node respectively.

## Key Concepts, Options & Reference

### Project Isolation Scope Matrix

| Data Category | Isolation Boundary | Behavior on Project Switch |
| --- | --- | --- |
| Pipelines, versions, and branches | Per-project | Only pipelines and version histories inside the active directory are loaded |
| Project Prefabs | Per-project | Saved with the project; Built-in Prefabs remain global read-only blueprints |
| `environment.md` & external mounts | Per-project | Each project keeps its own environment file and `@alias` mount registry |
| Resource tree expansion state | Persisted per project path | Restores your last expanded roots and subfolders upon returning |
| Run history, artifacts & dock scope | Per-project | Bottom console resets pinned pipeline scopes from the old project |
| Model keys, proxy & appearance | Global local workbench | Shared across all projects without re-entering credentials |

### Recommended `environment.md` Structure

```text
Project Environment (saved at <project>/.calcite/environment.md)

[Tech Stack]
- TypeScript 5.9 / Node 22

[Verification Commands]
- pnpm typecheck
- pnpm test

[Directory Conventions]
- src/ source code; tests/ automated tests; artifacts stored under .calcite/.
```

### Mount Validation & Path Constraints

| Parameter | Constraint / Default | Runtime Behavior |
| --- | --- | --- |
| Alias (`alias`) | Lowercase letters, digits, `-`, `_` (1-32 chars, starts with letter or digit) | `workspace` and `artifacts` are reserved system aliases |
| Access (`access`) | Defaults to `Read-only RO`; toggleable in root menu | In `Read/Write RW` mode, external Git repos check out in isolated `.calcite/worktrees/mounts/`; plain folders may be written directly |
| New subfolder (`+ Folder`) | Supports nested relative paths (e.g., `docs/reports`) | Blocks leading slashes, `..` traversal, and `: * ? " < > |` characters |
| `environment.md` path | `<project>/.calcite/environment.md` | Real Markdown file stored in the project directory |

## Guardrails & Caveats

> **`Remove` and `Prune Stale Entries` never delete files on disk**: Removing a project entry from the `Projects` modal, pruning missing/temp entries, or selecting `Remove from List` on an external mount only clears Calcite's registry list. Your real folders and files remain untouched.

> **Prefer Read-only (RO) for non-Git external folders**: External Git repositories in RW mode run in isolated worktrees under `.calcite/worktrees/mounts/`, whereas plain folders with RW permission may be modified directly by nodes with write tools. Keep reference folders Read-only.

> **Desktop vs. browser Web drag-and-drop**: The desktop app supports dragging local files straight from your OS file manager onto the canvas. In browser Web mode, browser security sandboxes hide true local paths—mount the directory under `Files` first and drag from there.

## Troubleshooting

| Symptom | Cause | Resolution |
| --- | --- | --- |
| Mounting fails with an invalid or reserved alias error | The alias contains uppercase letters, spaces, symbols, or uses `workspace` / `artifacts` | Use lowercase letters, digits, `-`, or `_` (e.g., `media-ref`) and place human-readable text in `Display Name` |
| `Media Grid` appears empty even though images exist in the folder | Assets live in nested subfolders while `Current Only` is enabled, or a conflicting filter is active | Click `Current Only` beside the breadcrumb bar to switch to `Include Subdirs`, or click `Reset Filters` |
| An external folder is mounted, yet an AI node cannot read files inside it | Mounting exposes files in the explorer but still requires explicit per-node access grants | Select the AI node -> Inspector -> `Advanced Tools, Guardrails & Mounts` -> `External Mounts` -> check `@alias` |
| `Remove` is disabled on a project row in the `Projects` modal | The currently active project cannot be removed while open | Switch to another project first, then click `Remove` on the previous project |
