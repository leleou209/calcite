#!/usr/bin/env node
/**
 * AR-1 / AR-5 · Cross-Platform Calcite Gate Orchestrator (Windows PowerShell 5.1 & POSIX safe).
 *
 * Replaces fragile POSIX `&&` shell chains with deterministic per-step `spawnSync` execution,
 * structured step timing summary, and clear exit-code propagation.
 *
 * Usage:
 *   node scripts/run-gates.mjs --tier=fast
 *   node scripts/run-gates.mjs --tier=pr
 *   node scripts/run-gates.mjs --tier=all
 *   node scripts/run-gates.mjs --tier=release
 *   node scripts/run-gates.mjs --tier=fast --dry-run
 *   node scripts/run-gates.mjs --tier=pr --no-fail-fast --json
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VALID_TIERS = new Set(["fast", "pr", "all", "release"]);

function hasRootScript(name) {
  try {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    return Boolean(pkg?.scripts && typeof pkg.scripts[name] === "string");
  } catch {
    return false;
  }
}

function runTestsSupportsFastFlag() {
  const runnerPath = path.join(REPO_ROOT, "scripts", "run-tests.mjs");
  if (!existsSync(runnerPath)) return false;
  try {
    return readFileSync(runnerPath, "utf8").includes("--fast");
  } catch {
    return false;
  }
}

function buildFastUnitStep() {
  if (runTestsSupportsFastFlag()) {
    return {
      id: "unit-fast",
      kind: "node",
      args: ["scripts/run-tests.mjs", "--fast", "tests/unit"],
      label: "node scripts/run-tests.mjs --fast tests/unit",
    };
  }
  const fallbackFiles = [
    "tests/unit/gates/engineering-standards-gate.test.ts",
    "tests/unit/desktop-packaging-and-ffmpeg-bundle.test.ts",
    "tests/unit/deepseek-scenarios-harness-contract.test.ts",
    "tests/unit/rpc-v2.test.ts",
  ].filter((rel) => existsSync(path.join(REPO_ROOT, rel)));
  return {
    id: "unit-fast",
    kind: "node",
    args: ["--test", ...fallbackFiles],
    label: `node --test ${fallbackFiles.join(" ")}`,
  };
}

function buildStepsForTier(tier) {
  const rpcCheck = {
    id: "rpc-surface-check",
    kind: "node",
    args: ["scripts/generate-rpc-surface.mjs", "--check"],
    label: "node scripts/generate-rpc-surface.mjs --check",
  };
  const piAssetsCheck = {
    id: "pi-bundle-assets",
    kind: "node",
    args: ["scripts/verify-pi-bundle-assets.mjs"],
    label: "node scripts/verify-pi-bundle-assets.mjs",
  };
  const upstreamOfflineCheck = {
    id: "upstream-check-offline",
    kind: "node",
    args: ["scripts/check-upstreams.mjs", "--offline"],
    label: "node scripts/check-upstreams.mjs --offline",
  };
  const upstreamContractTest = {
    id: "upstream-and-governance-contracts",
    kind: "node",
    args: [
      "--test",
      "tests/unit/upstream-pi-and-cua-contract.test.ts",
      "tests/unit/release-cadence-and-governance.test.ts",
    ],
    label: "node --test tests/unit/upstream-pi-and-cua-contract.test.ts tests/unit/release-cadence-and-governance.test.ts",
  };
  const typecheckRoot = {
    id: "typecheck-root",
    kind: "pnpm",
    args: ["typecheck"],
    label: "pnpm typecheck",
  };
  const typecheckWorkbench = {
    id: "typecheck-workbench",
    kind: "pnpm",
    args: ["--filter", "@calcite/workbench", "typecheck"],
    label: "pnpm --filter @calcite/workbench typecheck",
  };
  const typecheckDesktop = {
    id: "typecheck-desktop",
    kind: "pnpm",
    args: ["--dir", "apps/desktop", "typecheck"],
    label: "pnpm --dir apps/desktop typecheck",
  };
  const desktopBuild = {
    id: "desktop-build",
    kind: "node",
    args: ["apps/desktop/scripts/build.mjs"],
    label: "node apps/desktop/scripts/build.mjs",
  };
  const deepseekMock = {
    id: "deepseek-scenarios-mock",
    kind: "node",
    args: ["tests/live/deepseek-scenarios-e2e.mjs"],
    label: "node tests/live/deepseek-scenarios-e2e.mjs",
  };
  const workbenchTest = {
    id: "workbench-test",
    kind: "pnpm",
    args: ["--filter", "@calcite/workbench", "test"],
    label: "pnpm --filter @calcite/workbench test",
  };
  const workbenchBuild = {
    id: "workbench-build",
    kind: "pnpm",
    args: ["--filter", "@calcite/workbench", "build"],
    label: "pnpm --filter @calcite/workbench build",
  };
  const perfTest = {
    id: "perf-test",
    kind: "pnpm",
    args: ["test:perf"],
    label: "pnpm test:perf",
  };
  const unitIntegrationTest = {
    id: "unit-and-integration",
    kind: "pnpm",
    args: ["test"],
    label: "pnpm test",
  };
  const liveVisualSmoke = {
    id: "deepseek-visual-smoke",
    kind: "pnpm",
    args: ["test:live"],
    label: "pnpm test:live",
  };
  const uiSmoke = {
    id: "ui-smoke",
    kind: "pnpm",
    args: ["test:ui"],
    label: "pnpm test:ui",
  };
  const uiSweep = {
    id: "ui-sweep",
    kind: "pnpm",
    args: ["test:ui:sweep"],
    label: "pnpm test:ui:sweep",
  };
  const desktopE2e = {
    id: "desktop-e2e",
    kind: "pnpm",
    args: ["test:desktop"],
    label: "pnpm test:desktop",
  };

  if (tier === "fast") {
    return [
      rpcCheck,
      piAssetsCheck,
      upstreamOfflineCheck,
      upstreamContractTest,
      typecheckRoot,
      typecheckDesktop,
      deepseekMock,
      buildFastUnitStep(),
    ];
  }
  if (tier === "pr") {
    return [
      rpcCheck,
      piAssetsCheck,
      upstreamOfflineCheck,
      upstreamContractTest,
      typecheckRoot,
      typecheckWorkbench,
      typecheckDesktop,
      desktopBuild,
      workbenchTest,
      perfTest,
      deepseekMock,
      uiSmoke,
    ];
  }
  if (tier === "release") {
    // 发版级全量门禁：覆盖三端类型、上游/模型基线、全量 unit/integration/perf/workbench、全量测试床（含 global-suite 全压力与真机桌面端）
    const steps = [
      rpcCheck,
      piAssetsCheck,
      upstreamOfflineCheck,
      upstreamContractTest,
      typecheckRoot,
      typecheckWorkbench,
      typecheckDesktop,
      desktopBuild,
      workbenchBuild,
      unitIntegrationTest,
      workbenchTest,
      perfTest,
      deepseekMock,
      uiSweep,
    ];
    // 若并行压力测试线新增独立 `test:stress` 脚本或 `tests/stress/` 目录，发版门禁自动纳入
    if (hasRootScript("test:stress")) {
      steps.push({ id: "extra-stress-suite", kind: "pnpm", args: ["test:stress"], label: "pnpm test:stress" });
    } else if (existsSync(path.join(REPO_ROOT, "tests", "stress"))) {
      steps.push({
        id: "extra-stress-dir",
        kind: "node",
        args: ["scripts/run-tests.mjs", "tests/stress"],
        label: "node scripts/run-tests.mjs tests/stress",
      });
    }
    return steps;
  }
  return [
    rpcCheck,
    piAssetsCheck,
    upstreamOfflineCheck,
    typecheckRoot,
    typecheckWorkbench,
    typecheckDesktop,
    desktopBuild,
    workbenchBuild,
    unitIntegrationTest,
    workbenchTest,
    perfTest,
    deepseekMock,
    liveVisualSmoke,
    uiSweep,
    desktopE2e,
  ];
}

function parseCliArgs(argv) {
  let tier = "fast";
  let dryRun = false;
  let failFast = true;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--tier=")) {
      tier = arg.slice("--tier=".length).trim().toLowerCase();
    } else if (arg === "--tier" && i + 1 < argv.length) {
      i += 1;
      tier = argv[i].trim().toLowerCase();
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--no-fail-fast") {
      failFast = false;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/run-gates.mjs --tier=fast|pr|all|release [--dry-run] [--no-fail-fast] [--json]");
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!VALID_TIERS.has(tier)) {
    throw new Error(`Invalid --tier="${tier}". Expected one of: fast, pr, all, release`);
  }
  return { tier, dryRun, failFast, json };
}

function runStep(step) {
  const started = Date.now();
  let result;
  if (step.kind === "node") {
    result = spawnSync(process.execPath, step.args, {
      cwd: REPO_ROOT,
      stdio: "inherit",
      windowsHide: true,
    });
  } else if (step.kind === "pnpm") {
    if (process.platform === "win32") {
      const comspec = process.env.ComSpec || "cmd.exe";
      result = spawnSync(comspec, ["/d", "/s", "/c", "pnpm", ...step.args], {
        cwd: REPO_ROOT,
        stdio: "inherit",
        windowsHide: true,
      });
    } else {
      result = spawnSync("pnpm", step.args, {
        cwd: REPO_ROOT,
        stdio: "inherit",
      });
    }
  } else {
    throw new Error(`Unsupported step kind: ${step.kind}`);
  }

  const durationMs = Date.now() - started;
  if (result.error) {
    console.error(`[run-gates] step "${step.id}" failed to spawn: ${result.error.message}`);
    return { id: step.id, label: step.label, status: "FAIL", exitCode: 1, durationMs };
  }
  const exitCode = typeof result.status === "number" ? result.status : 1;
  return {
    id: step.id,
    label: step.label,
    status: exitCode === 0 ? "PASS" : "FAIL",
    exitCode,
    durationMs,
  };
}

function printSummaryTable(tier, results, totalMs) {
  console.log(`\n[run-gates] Summary (tier=${tier}, total=${(totalMs / 1000).toFixed(2)}s)`);
  console.log("  STATUS  DURATION    STEP                      COMMAND");
  console.log("  ------  ----------  ------------------------  ----------------------------------------");
  for (const r of results) {
    const dur = `${(r.durationMs / 1000).toFixed(2)}s`.padEnd(10);
    const id = r.id.padEnd(24);
    console.log(`  ${r.status.padEnd(6)}  ${dur}  ${id}  ${r.label}`);
  }
}

function main() {
  const { tier, dryRun, failFast, json } = parseCliArgs(process.argv.slice(2));
  const steps = buildStepsForTier(tier);

  if (dryRun) {
    if (json) {
      console.log(JSON.stringify({ tier, dryRun: true, steps: steps.map((s) => ({ id: s.id, label: s.label })) }, null, 2));
    } else {
      console.log(`[run-gates] Dry run (tier=${tier}, ${steps.length} steps):`);
      for (const s of steps) {
        console.log(`  - ${s.id}: ${s.label}`);
      }
    }
    return;
  }

  const startedAt = Date.now();
  const results = [];
  let firstFailureCode = 0;

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    console.log(`\n[run-gates] (${i + 1}/${steps.length}) ${step.id} -> ${step.label}`);
    const res = runStep(step);
    results.push(res);
    if (res.exitCode !== 0) {
      if (firstFailureCode === 0) firstFailureCode = res.exitCode;
      if (failFast) break;
    }
  }

  const totalMs = Date.now() - startedAt;
  printSummaryTable(tier, results, totalMs);
  if (json) {
    console.log(JSON.stringify({ tier, passed: firstFailureCode === 0, totalMs, results }));
  }
  if (firstFailureCode !== 0) {
    process.exit(firstFailureCode);
  }
}

try {
  main();
} catch (err) {
  console.error(`[run-gates] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}
