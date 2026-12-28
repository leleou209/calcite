/**
 * 3 天稳定更新节奏、不绑定特定 Agent 治理文件与发布脚本干跑契约测试。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

const REQUIRED_GOVERNANCE_FILES = [
  "AGENTS.md",
  "CLAUDE.md",
  "README.md",
  "CHANGELOG.md",
  "docs/MAINTENANCE_AND_RELEASE_PLAYBOOK.md",
  "docs/UPSTREAM_TRACKING.md",
  "docs/pi-model-catalog-baseline.json",
  ".github/ISSUE_TEMPLATE/bug_report.yml",
  ".github/ISSUE_TEMPLATE/feature_request.yml",
  ".github/ISSUE_TEMPLATE/config.yml",
  ".github/pull_request_template.md",
  ".github/workflows/ci.yml",
  "scripts/upstream-manifest.mjs",
  "scripts/check-upstreams.mjs",
  "scripts/triage-cycle.mjs",
  "scripts/release-pack.mjs",
  "scripts/release-publish.mjs",
];

test("全局治理与协作文件齐备，且严格保持 Agent-Agnostic（不绑定特定 Agent 平台）", () => {
  for (const rel of REQUIRED_GOVERNANCE_FILES) {
    assert.equal(existsSync(join(REPO_ROOT, rel)), true, `缺少治理/发布关键文件：${rel}`);
  }

  // 核心全局文档不得出现绑定特定 Agent 平台或私有宿主路径的指令
  const vendorLockRe = /\b(?:antigravity|terminal-grid|小C|小P|\/schedule|\/teamwork|\/boost)\b/i;
  for (const rel of [
    "AGENTS.md",
    "CLAUDE.md",
    "README.md",
    "docs/MAINTENANCE_AND_RELEASE_PLAYBOOK.md",
    "docs/UPSTREAM_TRACKING.md",
    ".github/pull_request_template.md",
    ".github/workflows/ci.yml",
  ]) {
    const content = readFileSync(join(REPO_ROOT, rel), "utf8");
    assert.doesNotMatch(
      content,
      vendorLockRe,
      `${rel} 不应包含绑定特定 Agent 平台的指令或称呼，必须保持任意 Agent 通用`,
    );
  }

  const playbook = readFileSync(join(REPO_ROOT, "docs/MAINTENANCE_AND_RELEASE_PLAYBOOK.md"), "utf8");
  assert.match(playbook, /3 天/);
  assert.match(playbook, /pnpm cycle:triage/);
  assert.match(playbook, /pnpm upstream:check/);
  assert.match(playbook, /--tier=release/);
  assert.match(playbook, /pnpm release:pack/);
  assert.match(playbook, /pnpm release:publish/);

  const agents = readFileSync(join(REPO_ROOT, "AGENTS.md"), "utf8");
  assert.match(agents, /MAINTENANCE_AND_RELEASE_PLAYBOOK\.md/);
  assert.match(agents, /UPSTREAM_TRACKING\.md/);
  assert.match(agents, /CHANGELOG\.md/);
});

test("发布门禁、周期分诊、打包与发布脚本 dry-run 全部健康可执行", () => {
  // 1. run-gates.mjs --tier=release --dry-run
  const gateRes = spawnSync(process.execPath, ["scripts/run-gates.mjs", "--tier=release", "--dry-run", "--json"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(gateRes.status, 0, `run-gates --tier=release --dry-run 失败：\n${gateRes.stderr || gateRes.stdout}`);
  assert.match(gateRes.stdout, /upstream-check-offline/);
  assert.match(gateRes.stdout, /upstream-and-governance-contracts/);
  assert.match(gateRes.stdout, /ui-sweep/);
  assert.match(gateRes.stdout, /extra-stress-suite/);

  // 2. triage-cycle.mjs --offline --dry-run
  const triageRes = spawnSync(process.execPath, ["scripts/triage-cycle.mjs", "--offline", "--dry-run"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(triageRes.status, 0, `triage-cycle dry-run 失败：\n${triageRes.stderr || triageRes.stdout}`);
  assert.match(triageRes.stdout, /3 天发布周期看板/);

  // 3. release-pack.mjs --dry-run
  const packRes = spawnSync(process.execPath, ["scripts/release-pack.mjs", "--dry-run"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(packRes.status, 0, `release-pack dry-run 失败：\n${packRes.stderr || packRes.stdout}`);
  const packJson = JSON.parse(packRes.stdout) as { dryRun: boolean; version: string };
  assert.equal(packJson.dryRun, true);
  assert.match(packJson.version, /^\d+\.\d+\.\d+/);

  // 4. release-publish.mjs（默认 dry-run，只检不推）
  const pubRes = spawnSync(process.execPath, ["scripts/release-publish.mjs", "--json"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(pubRes.status, 0, `release-publish dry-run 失败：\n${pubRes.stderr || pubRes.stdout}`);
  const pubJson = JSON.parse(pubRes.stdout) as { mode: string; checks: Array<{ id: string }> };
  assert.equal(pubJson.mode, "dry-run");
  assert.ok(pubJson.checks.some((c) => c.id === "changelog"));
  assert.ok(pubJson.checks.some((c) => c.id === "sha256"));
});
