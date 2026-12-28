/**
 * Shared source-aggregation helpers for workbench tests.
 *
 * Supports both legacy monolith files (`styles.css`, `components/Shell.tsx`,
 * `components/Pages.tsx`, `App.tsx`) and future split unit directories
 * (`styles/`, `shell/`, `components/shell/`, `features/`, `components/pages/`)
 * transparently.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const WORKBENCH_SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "build", "tests"]);

function collectFilesRecursive(absDir: string, exts: readonly string[], out: string[]): void {
  const entries = readdirSync(absDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      collectFilesRecursive(path.join(absDir, entry.name), exts, out);
    } else if (entry.isFile() && exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(path.join(absDir, entry.name));
    }
  }
}

function readFileIfExists(relPath: string): string {
  const absPath = path.join(WORKBENCH_SRC_DIR, relPath);
  if (!existsSync(absPath) || !statSync(absPath).isFile()) return "";
  return readFileSync(absPath, "utf8");
}

/**
 * List source files under `relDir` (relative to `apps/workbench/web/src`),
 * returning POSIX-normalized paths sorted deterministically.
 */
export function listWorkbenchFiles(relDir = "", exts: readonly string[] = [".ts", ".tsx"]): string[] {
  const absDir = relDir ? path.join(WORKBENCH_SRC_DIR, relDir) : WORKBENCH_SRC_DIR;
  if (!existsSync(absDir) || !statSync(absDir).isDirectory()) return [];
  const files: string[] = [];
  collectFilesRecursive(absDir, exts, files);
  return files
    .map((absFile) => path.relative(WORKBENCH_SRC_DIR, absFile).replace(/\\/g, "/"))
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Read and concatenate all matching source files under `relDir` (returns `""` if absent).
 */
export function readWorkbenchDirSources(relDir: string, exts: readonly string[] = [".ts", ".tsx"]): string {
  const relFiles = listWorkbenchFiles(relDir, exts);
  if (relFiles.length === 0) return "";
  return relFiles.map((rel) => readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8")).join("\n");
}

function concatSources(parts: string[]): string {
  return parts.filter((part) => part.length > 0).join("\n");
}

/**
 * Recursively expand relative `@import "./...";` directives in exact browser cascade order.
 */
function expandRelativeCssImports(relPath: string, visited: Set<string>, out: string[]): void {
  const norm = relPath.replace(/\\/g, "/");
  if (visited.has(norm)) return;
  const absPath = path.join(WORKBENCH_SRC_DIR, norm);
  if (!existsSync(absPath) || !statSync(absPath).isFile()) return;
  visited.add(norm);

  const raw = readFileSync(absPath, "utf8");
  const baseDir = path.posix.dirname(norm);
  const lines = raw.split(/\r?\n/);
  const localLines: string[] = [];

  for (const line of lines) {
    const m = line.match(/^\s*@import\s+["'](\.[^"']+\.css)["']\s*;\s*$/);
    if (m) {
      if (localLines.length > 0) {
        const chunk = localLines.join("\n").trim();
        if (chunk.length > 0) out.push(chunk);
        localLines.length = 0;
      }
      const nextRel = path.posix.normalize(path.posix.join(baseDir, m[1]!));
      expandRelativeCssImports(nextRel, visited, out);
    } else {
      localLines.push(line);
    }
  }
  if (localLines.length > 0) {
    const chunk = localLines.join("\n");
    if (chunk.trim().length > 0) out.push(chunk);
  }
}

/**
 * Read the full workbench CSS bundle from legacy `styles.css` and/or split `styles/` directory,
 * preserving exact browser `@import` cascade order when `styles.css` / `styles/index.css` delegates layers.
 */
export function readWorkbenchStylesBundle(): string {
  const visited = new Set<string>();
  const parts: string[] = [];
  expandRelativeCssImports("styles.css", visited, parts);
  // Ensure any standalone feature stylesheets under `styles/` not imported via `styles.css` are also included.
  for (const rel of listWorkbenchFiles("styles", [".css"])) {
    if (!visited.has(rel)) {
      expandRelativeCssImports(rel, visited, parts);
    }
  }
  // If `styles.css` / `styles/index.css` were thin delegating entries, skip their wrapper comment-only chunks
  // so line 1 of the bundle matches the first real stylesheet layer.
  return parts
    .filter((part) => !/^\/\*\s*(?:Calcite Workbench layered CSS entry|Layered CSS entry)/.test(part.trim()) || part.includes("{"))
    .join("\n");
}

/**
 * Read shell and root layout sources across legacy monoliths and future split directories.
 */
export function readWorkbenchShellSources(): string {
  return concatSources([
    readFileIfExists("components/Shell.tsx"),
    readFileIfExists("components/Modals.tsx"),
    readFileIfExists("components/ProjectModal.tsx"),
    readFileIfExists("Shell.tsx"),
    readFileIfExists("App.tsx"),
    readWorkbenchDirSources("shell", [".ts", ".tsx"]),
    readWorkbenchDirSources("components/shell", [".ts", ".tsx"]),
  ]);
}

/**
 * Read page/feature sources across legacy `Pages.tsx` and future split feature directories.
 */
export function readWorkbenchPagesSources(): string {
  return concatSources([
    readFileIfExists("components/Pages.tsx"),
    readFileIfExists("Pages.tsx"),
    readWorkbenchDirSources("features", [".ts", ".tsx"]),
    readWorkbenchDirSources("components/pages", [".ts", ".tsx"]),
  ]);
}

export function readNodeUnitSources(): string {
  return concatSources([
    readFileIfExists("components/CalciteFlowNode.tsx"),
    readFileIfExists("components/NodeDesignPanel.tsx"),
    readWorkbenchDirSources("units/node", [".ts", ".tsx"]),
  ]);
}

export function readInspectorUnitSources(): string {
  return concatSources([
    readFileIfExists("components/Inspector.tsx"),
    readWorkbenchDirSources("units/inspector", [".ts", ".tsx"]),
  ]);
}

export function readPrefabFactoryUnitSources(): string {
  return concatSources([
    readFileIfExists("components/PrefabFactory.tsx"),
    readWorkbenchDirSources("units/prefab-factory", [".ts", ".tsx"]),
  ]);
}

export function readCanvasUnitSources(): string {
  return concatSources([
    readFileIfExists("components/FlowCanvas.tsx"),
    readFileIfExists("components/WiringFlowNodes.tsx"),
    readFileIfExists("lib/flow-graph.ts"),
    readFileIfExists("lib/port-wiring.ts"),
    readWorkbenchDirSources("units/canvas", [".ts", ".tsx"]),
  ]);
}

export function readAssistantUnitSources(): string {
  return concatSources([
    readFileIfExists("components/AssistantDrawer.tsx"),
    readFileIfExists("lib/conversation-annotations.ts"),
    readFileIfExists("lib/assistant-hud-logic.ts"),
    readWorkbenchDirSources("features/assistant", [".ts", ".tsx"]),
    readWorkbenchDirSources("features/annotations", [".ts", ".tsx"]),
  ]);
}

export function readModelsAndProxyUnitSources(): string {
  return concatSources([
    readFileIfExists("components/ProviderMenu.tsx"),
    readFileIfExists("components/NetworkProxyPanel.tsx"),
    readWorkbenchDirSources("features/models", [".ts", ".tsx"]),
    readWorkbenchDirSources("features/network", [".ts", ".tsx"]),
  ]);
}

export function readToolsUnitSources(): string {
  return concatSources([
    readFileIfExists("components/ToolsMcpMenu.tsx"),
    readWorkbenchDirSources("features/tools", [".ts", ".tsx"]),
  ]);
}

export function readKnowledgeAndResourcesUnitSources(): string {
  return concatSources([
    readFileIfExists("components/ResourceDrawer.tsx"),
    readFileIfExists("components/VaultWorkspacePage.tsx"),
    readFileIfExists("components/KnowledgeLibraryPage.tsx"),
    readFileIfExists("components/DataKnowledgeHub.tsx"),
    readWorkbenchDirSources("features/resources", [".ts", ".tsx"]),
    readWorkbenchDirSources("features/knowledge", [".ts", ".tsx"]),
  ]);
}

export function readEditorsAndTerminalUnitSources(): string {
  return concatSources([
    readFileIfExists("components/WorkbenchEditorModal.tsx"),
    readFileIfExists("components/NodeFocusStudio.tsx"),
    readFileIfExists("components/NodeIoPane.tsx"),
    readFileIfExists("components/OfficeStudioPane.tsx"),
    readFileIfExists("components/TerminalDock.tsx"),
    readWorkbenchDirSources("features/editors", [".ts", ".tsx"]),
    readWorkbenchDirSources("features/terminal-grid", [".ts", ".tsx"]),
  ]);
}

export function readTriggersUnitSources(): string {
  return concatSources([
    readFileIfExists("components/TriggersHubPage.tsx"),
    readWorkbenchDirSources("features/triggers", [".ts", ".tsx"]),
  ]);
}

export function readEnvBrowserSpecialistsUnitSources(): string {
  return concatSources([
    readFileIfExists("components/AppSpecialistsHub.tsx"),
    readFileIfExists("components/AppSpecialistOnboardingModal.tsx"),
    readFileIfExists("components/BuiltinComponentsWorkspace.tsx"),
    readFileIfExists("components/BrowserDock.tsx"),
    readWorkbenchDirSources("features/app-specialists", [".ts", ".tsx"]),
    readWorkbenchDirSources("features/browser", [".ts", ".tsx"]),
    readWorkbenchDirSources("features/environment", [".ts", ".tsx"]),
  ]);
}

export function readGovernanceUnitSources(): string {
  return concatSources([
    readFileIfExists("components/GovernancePanel.tsx"),
    readFileIfExists("lib/governance-view.ts"),
    readFileIfExists("api/demo-governance.ts"),
    readWorkbenchDirSources("features/governance", [".ts", ".tsx"]),
  ]);
}

export function readBottomConsoleUnitSources(): string {
  return concatSources([
    readFileIfExists("components/BottomConsole.tsx"),
    readFileIfExists("components/BottomConsolePanes.tsx"),
    readFileIfExists("components/bottom-console-helpers.ts"),
  ]);
}

export function readAllWorkbenchComponentSources(): string {
  return concatSources([
    readWorkbenchDirSources("components", [".ts", ".tsx"]),
    readWorkbenchDirSources("shell", [".ts", ".tsx"]),
    readWorkbenchDirSources("ui-kit", [".ts", ".tsx"]),
    readWorkbenchDirSources("units", [".ts", ".tsx"]),
    readWorkbenchDirSources("features", [".ts", ".tsx"]),
  ]);
}
