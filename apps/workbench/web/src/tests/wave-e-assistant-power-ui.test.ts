import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CLIENT_SLASH_COMMANDS,
  extractActiveSlashQuery,
  filterSlashCommands,
  formatSlashInsertText,
  parseClientSlashAction,
} from "../features/assistant/assistant-slash-logic.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_SRC = resolve(__dirname, "..");

function readSrc(relPath: string): string {
  return readFileSync(join(WEB_SRC, relPath), "utf8");
}

test("Wave E1: assistant-slash-logic parses leading / queries cleanly without colliding with mid-text paths", () => {
  assert.deepEqual(extractActiveSlashQuery("/", 1), { start: 0, end: 1, query: "" });
  assert.deepEqual(extractActiveSlashQuery("/go", 3), { start: 0, end: 3, query: "go" });
  assert.equal(extractActiveSlashQuery("/goal fix bug", 13), null);
  assert.equal(extractActiveSlashQuery("check src/app.ts", 16), null);

  const filtered = filterSlashCommands(DEFAULT_CLIENT_SLASH_COMMANDS, "go");
  assert.equal(filtered[0]?.name, "goal");

  assert.deepEqual(parseClientSlashAction("/compact"), { kind: "compact" });
  assert.deepEqual(parseClientSlashAction("/compact keep auth notes"), { kind: "compact", customSummary: "keep auth notes" });
  assert.deepEqual(parseClientSlashAction("/mission build v2 kernel"), { kind: "mission", objective: "build v2 kernel" });
  assert.deepEqual(parseClientSlashAction("/checkpoint"), { kind: "checkpoint" });
  assert.equal(parseClientSlashAction("/goal run tests"), null);

  const compactCmd = DEFAULT_CLIENT_SLASH_COMMANDS.find((c) => c.name === "compact")!;
  const goalCmd = DEFAULT_CLIENT_SLASH_COMMANDS.find((c) => c.name === "goal")!;
  assert.equal(formatSlashInsertText(compactCmd), "/compact");
  assert.equal(formatSlashInsertText(goalCmd), "/goal ");
});

test("Wave E2-E5: AssistantComposer, AssistantDrawerShell, GoalStrip, CheckpointBar, and Trigger UI wiring", () => {
  const composerSrc = readSrc("features/assistant/AssistantComposer.tsx");
  const drawerSrc = readSrc("features/assistant/AssistantDrawerShell.tsx");
  const goalSrc = readSrc("features/assistant/AssistantGoalStrip.tsx");
  const ckptSrc = readSrc("features/assistant/AssistantCheckpointBar.tsx");
  const powerSrc = readSrc("features/assistant/useAssistantPowerSuite.ts");
  const triggerSrc = readSrc("features/triggers/TriggerTargetAndPolicyCards.tsx");

  assert.match(composerSrc, /AssistantSlashMenu/);
  assert.match(composerSrc, /extractActiveSlashQuery/);
  assert.match(composerSrc, /applySlashCommand/);

  assert.match(drawerSrc, /AssistantGoalStrip/);
  assert.match(drawerSrc, /AssistantCheckpointBar/);
  assert.match(drawerSrc, /AssistantCustomSlashModal/);
  assert.match(drawerSrc, /subagent-revert-btn-/);
  assert.match(drawerSrc, /\{revertConfirm\.dialog\}/);
  assert.ok(drawerSrc.split(/\r?\n/).length <= 800, "AssistantDrawerShell.tsx must stay <= 800 lines");

  assert.match(goalSrc, /assistant-goal-strip/);
  assert.match(goalSrc, /goal-escalate-mission-btn/);
  assert.match(goalSrc, /goal-resume-btn/);

  assert.match(ckptSrc, /assistant-checkpoint-bar/);
  assert.match(ckptSrc, /assistant-custom-slash-modal/);
  assert.match(ckptSrc, /\{confirmDialog\.dialog\}/);

  assert.match(powerSrc, /governance\.start/);
  assert.match(powerSrc, /editorBufferStore\.notifyFilesChanged/);
  assert.match(powerSrc, /compactAssistantContext/);

  assert.match(triggerSrc, /__workspace__/);
  assert.match(triggerSrc, /hub-assistant-slash-chip-/);
  assert.match(triggerSrc, /\/goal 自治目标/);
});

test("Round 3: Instant 0ms agent sync, lightweight streaming runs poll, full custom /skill CRUD, and approxTokens dedup", () => {
  const dockSrc = readSrc("shell/WorkbenchRightDock.tsx");
  const panelSrc = readSrc("features/assistant/AssistantControlPanel.tsx");
  const drawerSrc = readSrc("features/assistant/AssistantDrawerShell.tsx");
  const composerSrc = readSrc("features/assistant/AssistantComposer.tsx");
  const slashMenuSrc = readSrc("features/assistant/AssistantSlashMenu.tsx");
  const ckptSrc = readSrc("features/assistant/AssistantCheckpointBar.tsx");
  const powerSrc = readSrc("features/assistant/useAssistantPowerSuite.ts");
  const apiSrc = readSrc("features/assistant/assistant-agents-api.ts");

  // 1) Bug #3: 0ms agent sync + lightweight streaming /api/assistant/subagents/runs poll
  assert.match(apiSrc, /export async function fetchSubagentRuns\(/);
  assert.match(apiSrc, /\/api\/assistant\/external-clis\/probe/);
  assert.match(panelSrc, /onAgentsUpdated\?\./);
  assert.match(dockSrc, /onAgentsUpdated=\{setSyncedAssistantAgents\}/);
  assert.match(dockSrc, /syncedAssistantAgents=\{syncedAssistantAgents\}/);
  assert.match(drawerSrc, /props\.syncedAssistantAgents \?\? assistantAgents/);
  assert.match(drawerSrc, /fetchSubagentRuns\(/);
  assert.doesNotMatch(drawerSrc, /setInterval\(syncCatalog/);
  assert.ok(drawerSrc.split(/\r?\n/).length <= 800, "AssistantDrawerShell.tsx must stay <= 800 lines");

  // 2) Feature A: Full custom /skill CRUD (Edit / Delete with useConfirmDialog / Open .md source)
  assert.match(slashMenuSrc, /assistant-slash-edit-\$\{cmd\.name\}/);
  assert.match(slashMenuSrc, /assistant-slash-source-\$\{cmd\.name\}/);
  assert.match(slashMenuSrc, /assistant-slash-delete-\$\{cmd\.name\}/);
  assert.match(composerSrc, /onEditCustomSkill/);
  assert.match(composerSrc, /onDeleteCustomSkill/);
  assert.match(composerSrc, /onOpenSkillSource/);
  assert.match(ckptSrc, /export function formatCustomSlashMarkdown\(/);
  assert.match(ckptSrc, /custom-slash-source-preview/);
  assert.match(ckptSrc, /custom-slash-delete-btn/);
  assert.match(ckptSrc, /\{deleteConfirm\.dialog\}/);
  assert.match(powerSrc, /deleteCustomAssistantCommand/);
  assert.match(powerSrc, /handleDeleteCustomSlash/);
  assert.match(drawerSrc, /const skillDeleteConfirm = useConfirmDialog\(\)/);
  assert.match(drawerSrc, /\{skillDeleteConfirm\.dialog\}/);

  // 3) Prune/Dedup: zero duplicate approxTokens across all 4 Assistant modal/tab files + <= 600L + testIds intact
  for (const rel of [
    "features/assistant/AssistantContextModals.tsx",
    "features/assistant/AssistantContextTab.tsx",
    "features/assistant/AssistantSubagentModals.tsx",
    "features/assistant/AssistantSubagentsTab.tsx",
  ]) {
    const src = readSrc(rel);
    assert.doesNotMatch(src, /function approxTokens\(/, `${rel} must reuse shared estimateTextTokens`);
    assert.match(src, /estimateTextTokens/, `${rel} must import estimateTextTokens`);
    assert.ok(src.split(/\r?\n/).length <= 600, `${rel} must stay <= 600 lines`);
  }
  assert.match(readSrc("features/assistant/AssistantSubagentModals.tsx"), /main-assistant-prompt-modal/);
  assert.match(readSrc("features/assistant/AssistantContextModals.tsx"), /ctx-main-prompt-modal/);
});
