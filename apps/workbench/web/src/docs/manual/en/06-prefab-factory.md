## Overview & When to Use

The Prefab Factory turns battle-tested nodes, multi-step subflows, and reusable node templates into Project Prefabs that you can share across pipelines. Its dedicated live stage lets you sculpt node silhouettes, arrange typed port slots, pin interactive inline controls onto the card face, and preview every runtime state before placing the prefab onto a canvas.

Open Prefab Factory or use composition reuse whenever you need to:

- **Standardize recurring specialist nodes**: Maintain one authoritative definition for an agent prompt, tool policy, MCP binding, or media generation setup, and propagate updates selectively to linked canvas instances.
- **Improve canvas ergonomics and readability**: Surface frequently adjusted settings (such as aspect ratio, thinking depth, retrieval count, or random seed) directly on the node face, or differentiate key stages with custom geometry, accent colors, and rail styles.
- **Package multi-step workflows with the right boundary**: Collapse an internal flow into an encapsulated drill-in black box (Subflow), share a separately versioned workflow across pipelines (Pipeline Ref), or drop an immediately editable multi-node starter skeleton (Node Pack).

## Entry Points & Interface Map

Open Prefab Factory from the empty-tab hub, the left sidebar, or the topbar **Tools** menu. When a prefab-linked node is selected on a pipeline canvas, you can also click **Edit in Factory** inside the Inspector's **Prefab Link** section, or right-click selected canvas nodes to choose **Wrap into Subflow**, **Save as Subflow Prefab**, or **Save as Node Pack**.

| Interface Zone | Key Controls & Sections | Purpose |
| --- | --- | --- |
| Top Studio Bar | `Library` toggle, active asset title & origin badge, Undo/Redo, `New` menu, `N Used` instance sync capsule, `Save` / `Fork Custom`, `Insert to Canvas`, right inspector toggle | Manage prefab lifecycle, create nodes/subflows/packs, inspect and sync outdated canvas instances, and place finished assets onto the active canvas. |
| Left Prefab Library | Search box, Kind filter (`All Kinds` / `Node` / `Subflow` / `Pack`), Category filter, `Project Prefabs` section, `Built-in Prefabs` section | Browse and filter all available assets; when authoring a Subflow or Node Pack, drag items or click the inline `+` button to insert members directly. |
| Center Stage & Live Lab Bar | Stage Mode (`Interact I` / `Edit Shape E` / `Pen Draw P`), `Sculpt` menu, `+ Port` menu, `Render Pass C`, `Run State`, `Simulate` menu, zoom presets, and bottom status bar | Test inline controls live, drag outer edges and port rails, draw custom polygons, compare Clay vs Shaded renders, and stress-test port overflow. |
| Right Inspector | Single Node & Subflow: `Config` / `Interface` / `Look` tabs; Node Pack: `Config` / `Members` tabs | Edit identity and capability defaults, configure ports and inline controls, sculpt silhouette and visual styling, or inspect Node Pack members and edges. |
| Canvas Inspector Link Area | `Prefab Link` card (`Edit in Factory`, `Sync Version`, `Push to Prefab`, `Reset to Prefab`, `Unlink`, `Save as New Prefab`) | Track per-node overrides on the main canvas, push selected overrides back to a Project Prefab, or fork a node into a new prefab. |

## Step-by-Step Workflows

### Workflow 1: Fork a Built-in Prefab and Customize Controls, Ports, and Geometry

1. Open **Prefab Factory** and pick the closest read-only blueprint under **Built-in Prefabs** in the left library.
2. Click **Fork Custom** in the top bar (or start editing any field or stage handle directly, which automatically forks a custom variant and notifies you). In the **Config** tab, update the name, click the icon button to pick a custom icon, and toggle the needed **Capabilities & Defaults** modules.
3. Switch to the **Interface** tab. Under **Ports**, click **Add Port** to add input or output ports and configure their data type, role, delivery mode, and bundling. Under **Controls**, click **Add Control** to pin recommended fields or add a custom parameter.
4. Switch to the **Look** tab to pick a **Base Shape**, **Rail Style**, **Shape**, **Color & Radius**, and **Visible Sections**. Press `E` to enter **Edit Shape** mode and drag outer edges, shoulder drops, or port slots; press `C` to cycle into **Split** mode for a side-by-side Clay and Shaded view.
5. Press `I` to return to **Interact** mode and test your inline sliders, dropdowns, and toggles directly on the stage card. To make those trial values the prefab defaults, click **Set Defaults** on the lab bar (or **Apply Lab Values as Defaults** in the **Interface** tab).
6. Press `Ctrl+S` (or click **Save**) to store `v1` in **Project Prefabs**, then click **Insert to Canvas**.

Expected result: Your customized prefab appears under **Project Prefabs** and lands on the active canvas with identical geometry, ports, and interactive controls.

### Workflow 2: Sync Canvas Instances and Push Overrides Back to a Prefab

1. On a pipeline canvas, select a node linked to a Project Prefab and adjust fields such as its prompt, model, or parameters. The Inspector's **Prefab Link** panel lists every local change under **Node overrides**.
2. Check the specific override fields you want to promote back to the template and click **Push to Prefab**. The confirmation dialog previews how many linked nodes across the project will inherit the change and flags any instances whose own local overrides will remain untouched.
3. Click **Push N Overrides** to update the prefab. If the node points to a read-only Built-in Prefab, Calcite automatically guides you into **Save as New Prefab**, where you can choose **Derive Variant** or **Standalone Prefab** and optionally relink the current node.
4. Going in the opposite direction, after editing and saving a prefab in **Prefab Factory**, the topbar capsule updates to **N Used - M outdated**. Open the capsule and click **Sync All Outdated** (or select individual instances) to bring existing canvas nodes up to date.

Expected result: Unmodified fields across linked canvas instances upgrade cleanly to the latest prefab version while deliberate node-level overrides stay intact.

### Workflow 3: Encapsulate and Reuse an Inline Subflow

1. In Prefab Factory, click **New -> Inline Subflow** (or select multiple nodes on a canvas, right-click, and choose **Save as Subflow Prefab**).
2. In the **Internal Flow** view, drag nodes from the left library or use the **Add** search popover (which also includes **+ In Pin** and **+ Out Pin**), connect internal nodes to the input/output buses, and run **Actions -> Auto Arrange**.
3. Open the **Interface** tab and use **Expose Inner Parameters** to promote only the key inner-node settings onto the outer Subflow card face.
4. Switch the lab view dropdown to **Split** or **Outer Node** to verify external pins, card controls, and silhouette. Save with `Ctrl+S` and click **Insert to Canvas**.

Expected result: A single clean Subflow node appears on the canvas; double-click it anytime to drill into its inner graph and use the top breadcrumbs to climb back.

## Modes, Parameters & Reference

### Stage Interaction Modes & Shortcuts

| Shortcut | Mode or Action | Behavior |
| --- | --- | --- |
| `I` | Interact | Default safe mode. Adjust inline sliders, dropdowns, and switches on the live card without altering geometry or port positions. |
| `E` or `V` | Edit Shape | Enables direct stage manipulation: drag outer edges, diamond shoulder handles, and corner-radius handles in rail mode; in polygon mode, drag vertices (`Shift` locks 0/45/90 deg, `Alt` enables 0.25 fine snap, double-click an edge or drag `+` midpoints to insert vertices, right-click or press `Delete` to remove). |
| `P` | Pen Draw | Plot a custom polygonal silhouette point-by-point on the stage; finishing returns automatically to Edit Shape mode. |
| `G` | Toggle Grid Snap | Switches coordinate snapping between **Half Grid (0.5)** and **Full Grid (1.0)**; configure symmetry (`Off`, `Horizontal`, `Vertical`, `Both`) in the **Sculpt** menu. |
| `C` | Cycle Render Pass | Cycles through **Shaded**, **Clay** (blueprint wireframe with coordinate readout), and **Split** (Clay and Shaded side by side). |
| `0` / `1` / `+` / `-` | Stage Viewport Controls | `0` resets pan and zoom, `1` sets 100% zoom, `+` and `-` step zoom; press `Esc` to abort an active drag transaction or exit Pen/Edit mode. |

### Inspector Tabs & Instance Sync Reference

Prefab Factory organizes identity, I/O interface, styling, and pack membership into focused right-hand inspector tabs while keeping canvas instance synchronization accessible in the top bar:

| Area / Tab | Applies To | Core Controls |
| --- | --- | --- |
| `Config` | Node, Subflow, Node Pack | Icon picker and name, Node Class selector (for new blank nodes), `Capabilities & Defaults` switches with inline pinning, and collapsible `Metadata & AI Guidance` (Summary, Notes, AI Invocation Prompt with token estimate, Internal ID). Clicking an inner node or edge inside a Subflow or Node Pack switches this tab to contextual inner editing. |
| `Interface` | Node, Subflow | Combines `Ports` / `Pins` (add, reorder, data type, role, delivery, bundling), `Controls` (recommended pins, custom params, Subflow `Expose Inner Parameters`, `Apply Lab Values as Defaults`), and `Port Display Behavior`. |
| `Look` | Node, Subflow | `Silhouette & Rails` (Base Shape, Rail Style, Shoulder Drop, or Grid Sculptor), `Layout & Shape` (Shape, Orientation, Aspect Ratio, W/H), `Color & Radius` (Accent, Surface Tint, Corner Radius, Reset Style), and `Visible Sections`. |
| `Members` | Node Pack | Lists all member nodes and internal edges with click-to-edit routing back to `Config` and one-click removal. |
| Topbar `N Used` Capsule | Node, Subflow | Tracks active canvas instances referencing this prefab and provides `Sync All Outdated` or per-instance version sync. |

### Elastic Silhouettes, Port Rails & Live State Simulation

- **Rails & Elastic Grid**: The default **Modular Wing Cartridge** supports **Bridged Pods (Default)** and **Welded Shell** rail styles plus adjustable **Shoulder Drop** (`0` to `120 px`) in the **Look** tab. Choosing a grid-based shape unlocks the interactive `XY` matrix with four brushes (**Body**, **Wing**, **45 deg Chamfer**, **Erase**), column/row expansion, and clickable axis numbers to mark elastic columns and rows that absorb resizing.
- **Port Slots & Overflow Behavior**: In **Edit Shape** mode, drag ports vertically to reorder them or drag across the card to switch sides (Input vs Output). Under **Interface -> Port Display Behavior**, choose among four overflow strategies (**Elongate -> Scroll**, **Centered Elongate**, **Always Scroll**, **Category Fold**), tune **Max Visible Slots** (`2` to `12`), toggle **Flatten empty side wing**, and control **Always show port labels**.
- **Runtime States & Stress Testing**: The **Run State** dropdown previews **Idle**, **Running**, **Waiting**, **Done**, and **Failed** appearances. The **Simulate** menu overlays **Selected State**, **Collapsed State**, **Bypass**, **Mute**, **Simulated Wires**, and up to `+10` temporary stress input/output slots (including **Stress +6 Slots**). Simulation toggles never pollute saved prefab definitions.

### Comparison of the Three Composition Reuse Forms

| Form | How to Create | Canvas Behavior on Drop | How Changes Propagate | Best Fit |
| --- | --- | --- | --- | --- |
| Subflow | Factory `New -> Inline Subflow`; canvas right-click `Wrap into Subflow` or `Save as Subflow Prefab` | Appears as one encapsulated black-box node exposing pins and promoted controls; double-click to drill in | When saved as a Project Prefab, version updates sync via the topbar `N Used` menu or Inspector `Sync Version` | Self-contained multi-step units where internal wiring should stay hidden behind clean parameters |
| Pipeline Ref | Canvas multi-select `Extract as Pipeline Ref`, or place a pipeline reference node targeting another pipeline | Appears as a single reference card whose external ports map automatically to crossing incoming and outgoing edges | Points live to another standalone pipeline in the same project, inheriting its updates directly | Shared public workflows that need independent version history and branches across multiple pipelines |
| Node Pack | Factory `New -> Node Pack`; canvas right-click `Save as Node Pack` | Unpacks immediately on drop into ordinary, independent editable nodes and edges with no outer wrapper | Decoupled after drop; later edits to the Node Pack do not alter previously unpacked canvas nodes | Starter skeletons and recurring patterns (such as Plan -> Code -> Review) meant to be customized per pipeline |

## Guardrails & Caveats

> **Built-in Prefabs are strictly read-only**: Modifying any setting, port, or edge on a Built-in Prefab automatically forks a custom draft with a `ws:` identifier prefix. You must click **Save** (`Ctrl+S`) to persist the forked prefab into **Project Prefabs**.

> **Connected-shape and self-intersection protection**: In the grid sculptor, erasing a bridge cell that would split the silhouette into disconnected islands is blocked with a notification. In freeform polygon mode, shapes must retain at least 3 vertices and drags that create self-intersecting edges are clamped automatically.

> **Safe propagation and deletion boundaries**: Pushing overrides back to a prefab never overwrites fields that other instances have explicitly overridden locally. Deleting a custom prefab via the topbar more menu safely unpacks existing canvas instances into standalone nodes so no pipeline breaks.

## Troubleshooting

| Symptom | Cause | Resolution |
| --- | --- | --- |
| Clicking an inline control resizes the card, or edge drag handles do not appear | The active stage mode does not match your intent | Press `I` (**Interact**) to test inline controls, or press `E` (**Edit Shape**) to drag edges, shoulders, and port slots. |
| Saving a prefab does not immediately change existing nodes on the canvas | Linked instances stay pinned to their synced version until explicitly updated | Open the topbar **N Used - M outdated** capsule and click **Sync All Outdated**, or click **Sync Version** on an individual node in the canvas Inspector. |
| **Push to Prefab** is disabled in the canvas Inspector | The node has no local overrides, is unlinked, or no override checkboxes are selected | Select at least one field under **Node overrides**; for standalone nodes or Built-in Prefabs, use **Save as New Prefab** instead. |
| Nodes grow too tall or port labels look crowded as ports accumulate | Overflow mode elongates indefinitely or permanent labels consume horizontal space | Under **Interface -> Port Display Behavior**, switch **Port Overflow** to **Elongate -> Scroll** or **Category Fold**, reduce **Max Visible Slots**, or disable **Always show port labels**. |
| Switching assets after inspecting a Built-in Prefab warns about unsaved changes | Editing a property or handle on the built-in template triggered an auto-forked custom draft | Press `Ctrl+S` if you want to keep the custom variant, or confirm **Discard & Continue** to abandon the trial edit. |
