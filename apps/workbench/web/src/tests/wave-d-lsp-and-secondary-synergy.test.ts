import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_SRC = resolve(__dirname, "..");

function readSrc(relPath: string): string {
  return readFileSync(join(WEB_SRC, relPath), "utf8");
}

test("Wave D1: MonacoCodeMount and CodeDocumentSurface register native Hover & Definition providers within line caps", () => {
  const mountSrc = readSrc("features/editor-kernels/MonacoCodeMount.tsx");
  const surfaceSrc = readSrc("features/workbench-dock/CodeDocumentSurface.tsx");

  assert.match(mountSrc, /registerHoverProvider/);
  assert.match(mountSrc, /registerDefinitionProvider/);
  assert.match(mountSrc, /hoverDisp\?\.dispose\(\)/);
  assert.match(mountSrc, /defDisp\?\.dispose\(\)/);
  assert.ok(mountSrc.split(/\r?\n/).length <= 520, "MonacoCodeMount.tsx must stay <= 520 lines");

  assert.match(surfaceSrc, /onRequestHover=\{stableHoverRequest\}/);
  assert.match(surfaceSrc, /onRequestDefinition=\{stableDefRequest\}/);
  assert.ok(surfaceSrc.split(/\r?\n/).length <= 520, "CodeDocumentSurface.tsx must stay <= 520 lines");
});

test("Wave D1: useWorkbenchDockShell hydrates discovered Spec v2 apps into workbenchKernel.registerApp", () => {
  const shellSrc = readSrc("shell/useWorkbenchDockShell.ts");
  assert.match(shellSrc, /workbenchKernel\.registerApp\(/);
  assert.match(shellSrc, /item\.trusted !== false/);
  assert.match(shellSrc, /apiVersion: "2"/);
  assert.match(shellSrc, /kind: "workspace"/);
});

test("Wave D2: Terminal links file:line to Editor, sends output to AI, and syncs workspace CWD", () => {
  const xtermSrc = readSrc("components/XtermPane.tsx");
  const stageSrc = readSrc("features/terminal-grid/TerminalGridStage.tsx");
  const dockSrc = readSrc("components/TerminalDock.tsx");
  const topbarSrc = readSrc("features/terminal-grid/TerminalTopbar.tsx");
  const appSrc = readSrc("App.tsx");

  assert.match(xtermSrc, /registerLinkProvider/);
  assert.match(xtermSrc, /parseWorkspaceFileRef/);
  assert.match(xtermSrc, /dispatchOpenWorkspaceFile/);
  assert.match(xtermSrc, /fileLinkDisposable\.dispose\(\)/);

  assert.match(stageSrc, /terminal-send-ai-btn-/);
  assert.match(stageSrc, /dispatchAssistantPrompt/);

  assert.match(appSrc, /calcite:workspace-switched/);
  assert.match(dockSrc, /calcite:workspace-switched/);
  assert.match(dockSrc, /handleSyncWorkspaceCwd/);
  assert.match(topbarSrc, /terminal-sync-cwd-btn/);
});

test("Wave D2: Vault, CollabTable, EnvironmentMonitor, and BottomDockProblems connect cleanly to Editor, AI, and E-Stop", () => {
  const vaultSrc = readSrc("features/knowledge/vault/VaultSidebarAndHeader.tsx");
  const tableSrc = readSrc("components/CollabTableModal.tsx");
  const envSrc = readSrc("components/EnvironmentMonitorPanel.tsx");
  const problemsSrc = readSrc("features/workbench-dock/BottomDockIdePanels.tsx");

  assert.match(vaultSrc, /vault-open-editor-btn/);
  assert.match(vaultSrc, /vault-send-ai-btn/);
  assert.match(vaultSrc, /dispatchOpenWorkspaceFile/);
  assert.match(vaultSrc, /dispatchAssistantPrompt/);

  assert.match(tableSrc, /collab-table-open-editor-btn/);
  assert.match(tableSrc, /collab-table-send-ai-btn/);
  assert.match(tableSrc, /table:\/\//);

  assert.match(envSrc, /env-monitor-estop-btn/);
  assert.match(envSrc, /desktop\.emergency_stop/);
  assert.match(envSrc, /desktop\.reset_stop/);
  assert.match(envSrc, /calcite:desktop-status-changed/);

  assert.match(problemsSrc, /ide-problem-ai-btn/);
  assert.match(problemsSrc, /role="button"/);
  assert.match(problemsSrc, /dispatchAssistantPrompt/);
});
