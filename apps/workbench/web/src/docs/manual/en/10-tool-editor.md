## Overview & When to Use

The built-in **Editor** (`Ctrl+E`) is Calcite's multi-tab code, document, and media studio. It runs as a floating modal (with one-click fullscreen) or embedded full-page under **Workbench Tools**. It reads and writes directly against the project `@workspace` and external read-write (`readwrite`) mounts while integrating with canvas nodes and AI assistant drafts.

Use the built-in Editor whenever you need to:

- **Manage project files in one studio**: Open code, Markdown, JSON, Office files, images, audio, video, or `.excalidraw` boards straight from the left **Resources** panel into parallel tabs.
- **Author pipeline node logic cleanly**: Edit JavaScript or Python script nodes, command nodes, source content, or agent prompts with `{{nodeUid.portId}}` variable completion and port-sync headers.
- **Dry-run script nodes before running pipelines**: Open the collapsible **Script Sandbox** on `.js` / `.py` tabs to pass mock text and multi-port JSON inputs and inspect outputs immediately.
- **Process visual assets in place**: Zoom, rotate, flip, and crop images to overwrite or save PNG copies to `@workspace`, or launch Excalidraw with the image embedded as a background layer.
- **Send targeted selection annotations to the AI assistant**: Capture code spans or image regions with per-item instructions into the conversation draft without altering disk files.

## Entry Points & Interface Map

Press `Ctrl+E` or click **Editor** in the top bar to open the studio. Clicking any supported file in the left **Resources** tree or triggering full-editor mode on a canvas node opens its tab directly.

| Interface Area | Location & Trigger | Core Capabilities |
| --- | --- | --- |
| Multi-Tab Strip | Top-left header | Lists open files, nodes, media, and boards; shows a dirty dot for unsaved edits; click **+ New File** to open the creation panel |
| Header Action Bar | Top-right header | Displays format/language badge, **Add Selection**, **Save (Ctrl+S)**, **Read-only - Save Copy to @workspace**, **Fullscreen / Restore**, and close |
| New File Panel | Shown when zero tabs are open, or via **+ New File** | Set file name, starter template, writable mount (`@workspace` or external RW mount), and optional subdirectory; writes to disk and opens |
| Main Studio Pane | Center body | Dispatches by type to CodeMirror 6, Image Studio, Audio/Video Player, Office/PDF Studio, or Excalidraw Board Studio |
| Script Sandbox Bar | Collapsible footer on `.js` / `.py` tabs | Click **Dry Run** to enter mock `inputs.text` and multi-port JSON, run isolated contract checks, and inspect timing and outputs |
| Selection Draft Bar | Above bottom footer (when selections exist) | Displays captured text spans, image pins/regions, or board items; add per-item instructions, undo removals, or jump to conversation |
| Status & Tip Footer | Bottom edge | Shows active file URI, context tips, and live line and character counts for code and text tabs |

## Step-by-Step Workflows

### Create or Open Disk Files with Variable Autocomplete

1. Press `Ctrl+E` to open the Editor. Click any existing file in **Resources** on the left, or click **+ New File** in the tab strip.
2. Enter a file name and choose a template (`Markdown (.md)`, `JavaScript (.js)`, `Python (.py)`, `JSON (.json)`, or `.excalidraw`) to apply the matching extension and starter snippet.
3. Under **Save Location (Writable)**, choose `@workspace (Main)` or an authorized `readwrite` mount, and optionally enter a **Subdirectory** (`docs`, `scripts`, or blank for root).
4. Click **Create & Open** to write the file atomically and sync it immediately to **Resources**.
5. Inside a code or Markdown tab, type `{{` to list active pipeline node outputs, named ports, and blackboard keys:

```text
{{fetch_node.output}}       -> Upstream node primary output
{{parser_node.summary}}     -> Upstream node named output port
{{blackboard.target_env}}   -> Active pipeline shared blackboard variable
```

6. Pick a suggestion and press `Ctrl+S`; the header button switches to **Saved** with a confirmation toast.

### Declare Script Ports and Dry-Run with Mock Data

1. Select a JavaScript or Python script node on the canvas and open it in the Editor (tab title reads `Node - <Label>`).
2. Declare input and output ports at the top of the script so saving auto-syncs node canvas ports:

```javascript
// @in raw:text Raw text
// @out summary:text Summary output
return { content: inputs.raw ?? inputs.text };
```

3. Click **Dry Run** at the bottom of the editor pane to open the **Script Sandbox**.
4. Enter sample text in **Mock Upstream Input (`inputs.text`)** and valid JSON in **Multi-port Input JSON (`inputs.<portId>`)** (such as `{"raw": "Test payload"}`).
5. Click **Run Test**. The sandbox runs your unsaved buffer in isolation and reports pass/fail status, elapsed milliseconds, main output, and named port outputs. Press `Ctrl+S` once verified.

### Edit Images and Send Selection Annotations to the AI Assistant

1. Open an image from **Resources** or click edit on an image source node to launch **Image Studio**.
2. Adjust framing using `-` / `+`, mouse wheel, or **Fit** (`10%`-`800%`), plus **Rotate Left**, **Rotate Right** (`90` degrees), and **Flip H**.
3. Click **Crop** and drag across the image while tracking the bottom pixel readout for freeform or `16:9`, `1:1`, and `4:3` ratios; click **Overwrite** (after confirmation) or **Save Copy to @workspace** to export a PNG under `@workspace/edited/`.
4. For callouts, arrows, or multi-image collages, click **Annotate in Excalidraw** to seed the image into a new `.excalidraw` tab.
5. To discuss specific details with the AI assistant without modifying files: in Image Studio click **Annotate**, click a pin or drag a region, enter an instruction, and toggle **Overview+Crop** vs. **Crop Only**; in code tabs highlight text and click **Add Selection**. Review cards in the footer bar and jump to the conversation to send.

## Formats, Modes & Reference

### Supported Studio Modules and Media Types

| Studio Module | Supported Files & Targets | Core Capabilities |
| --- | --- | --- |
| Code & Markdown | `.md`, `.js`, `.ts`, `.py`, `.json`, `.txt`, and canvas node scripts/prompts | CodeMirror 6 with line numbers, folding, bracket matching, wrap, `Ctrl+S`, `{{...}}` completion, and multi-range selection capture |
| Image Studio | `.png`, `.jpg`, `.webp`, `.gif`, and image source nodes | `10%`-`800%` zoom, 90-degree rotation, horizontal flip, drag crop, PNG overwrite/copy export, Excalidraw handoff, non-destructive annotations |
| Audio & Video Player | `.mp4`, `.webm`, `.mp3`, `.wav`, and media source nodes | Native streaming playback, scrubbing, `0.5x` / `1x` / `1.5x` / `2x` speed presets, URI and byte-size readout |
| Excalidraw Board | `.excalidraw`, Obsidian `.excalidraw.md`, board nodes | Bidirectional Obsidian format support, `Ctrl+V` screenshot pasting; board nodes export HD PNG + semantic text back to canvas on save |
| Office & PDF Studio | `.pdf`, `.docx`, `.pptx`, `.xlsx`, `.csv` | Native PDF and extracted text views; sheet search and inline CSV editing; one-click Markdown extraction for AI nodes |

### Writable Mount Path Examples

```text
@workspace/docs/spec.md            -> Primary workspace docs folder (read-write)
@external_rw/scripts/clean.py      -> Authorized external readwrite mount
@external_ro/archive/manual.md     -> External readonly mount (save copy to @workspace)
```

### Editor Settings (Settings -> Workbench Tools -> Editor)

| Setting | Default | Behavior |
| --- | --- | --- |
| Master & Submodule Toggles | All enabled | Independently toggle Code & Markdown, Image Studio, Media Player, Office Preview, and EL Canvas tabs |
| Font Size & Tab Size | `13px` / `2` spaces | Font size spans `11px` to `20px`; tab width toggles between `2` and `4` spaces |
| Line Numbers, Folding & Wrap | All enabled | Controls visual density and soft wrapping inside CodeMirror tabs |
| Variable Autocomplete | Enabled | Controls whether typing `{{` queries active pipeline node ports and shared blackboard keys |

## Guardrails & Caveats

> **Read-Only Mount Protection**: Files from `readonly` mounts cannot overwrite originals. Code tabs show **Read-only - Save Copy to @workspace**, and Image Studio exposes only **Save Copy to @workspace**.

> **Unsaved-Edit Guard & Escape Safety**: Dirty tabs display a dot indicator and prompt before closing a tab, pressing `Esc`, or clicking the backdrop. Pressing `Esc` during autocomplete or IME composition never dismisses the editor.

> **Non-Destructive Selection Annotations**: **Add Selection** and Image Studio **Annotate** append references and snapshot crops only to the conversation draft without saving or editing disk files; unsaved buffers are labeled clearly.

> **Script Sandbox Scope**: **Dry Run** executes your current editor buffer to validate input/output contracts. It does not auto-save changes or run upstream pipeline nodes; press `Ctrl+S` after verification.

## Troubleshooting

| Symptom | Cause | Resolution |
| --- | --- | --- |
| Tab displays a disabled module notice | Editor master toggle or a specific media submodule is disabled in settings | Re-enable the Editor and required submodules under **Settings -> Workbench Tools -> Editor** |
| Typing `{{` shows no variable completions | Variable autocomplete is turned off, or no pipeline with active nodes is loaded | Enable **Variable Autocomplete** in Editor settings and ensure a pipeline is open on the canvas |
| Save is disabled or only **Save Copy to @workspace** appears | File is clean or lives inside a `readonly` external mount | Click **Read-only - Save Copy to @workspace** to work on an editable workspace copy |
| Script dry run sees empty multi-port inputs | **Multi-port Input JSON** has invalid syntax (single quotes or trailing commas) and falls back to `{}` | Supply valid double-quoted JSON (such as `{"in_1": "hello"}`) and click **Run Test** again |
| **Overwrite** is disabled in Image Studio | No rotation, flip, or crop transform has been applied, or the image is read-only | Apply a transform before overwriting, or click **Save Copy to @workspace** to export a PNG |
| **Add Selection** asks you to select text first | Cursor is active with an empty selection range | Highlight one or more non-empty text ranges in the editor, then click **Add Selection** |
