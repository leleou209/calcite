#!/usr/bin/env node
/**
 * Calcite recursive test runner (zero-dependency, Windows-safe, Wave B QA-5 upgraded).
 *
 * Recursively discovers `*.test.ts` and `*.spec.ts` files across one or more target directories
 * so nested unit subdirectories (e.g. `tests/unit/u07/`, `tests/unit/gates/`,
 * `web/src/tests/gates/`, `web/src/tests/u05/`) are always collected without
 * shell glob depth limits.
 *
 * Usage:
 *   node scripts/run-tests.mjs tests/unit tests/integration
 *   node scripts/run-tests.mjs --fast tests/unit
 *   node scripts/run-tests.mjs --changed tests/unit
 *   node scripts/run-tests.mjs --summary-slowest=10 tests/unit
 *   node scripts/run-tests.mjs --list tests/unit tests/integration
 *   node scripts/run-tests.mjs --dry-run web/src/tests
 *   node scripts/run-tests.mjs --concurrency=4 --filter="smoke" tests/unit
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "build"]);

/**
 * Heavy multi-daemon / real-Git worktree / Win32 PowerShell / FFmpeg / Electron-packager / live-E2E
 * markers skipped under `--fast` so the inner-loop `pnpm test:fast` suite completes in <25s
 * while preserving 100% coverage in full `pnpm test`.
 */
const HEAVY_DIR_PREFIXES = ["tests/integration/", "tests/e2e/", "tests/testbed/", "tests/stress/"];
const HEAVY_FILE_RE =
  /(?:deepseek-scenarios|media-provider-bridge|scenarios-nodes-and-media-compose|wave3-model-service|wave6-model-catalog|commander-default-model)/i;
const HEAVY_CONTENT_RE =
  /\b(?:createCalciteDaemon|startDaemon|GitShadowVcs|GovernanceWorktreePool|VirtualStageManager|ParsecVddController|enableWindowsJobObject|deepseek-scenarios-e2e|electron-builder|TerminalSessionManager|WorkTerminalExecutor|CalciteModelService|LocalLoopbackProxyGateway|VideoSourceExecutor|runFfmpegToFile|VideoComposeExecutor)\b/;

/**
 * Recursively collect all `*.test.ts` / `*.spec.ts` files under `dir`.
 * @param {string} absDir
 * @param {string[]} out
 */
function collectTestFiles(absDir, out) {
  let entries;
  try {
    entries = readdirSync(absDir, { withFileTypes: true });
  } catch (err) {
    throw new Error(`Failed to read test directory "${absDir}": ${err instanceof Error ? err.message : String(err)}`);
  }

  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      collectTestFiles(path.join(absDir, entry.name), out);
    } else if (entry.isFile() && (entry.name.endsWith(".test.ts") || entry.name.endsWith(".spec.ts"))) {
      out.push(path.join(absDir, entry.name));
    }
  }
}

/**
 * Determine whether a test file is heavy (boots full daemon, runs real Git worktrees, or spawns Win32 PS stages).
 * @param {string} relFile POSIX-normalized relative path
 * @param {string} absFile
 */
function isHeavyTestFile(relFile, absFile) {
  if (HEAVY_DIR_PREFIXES.some((prefix) => relFile.startsWith(prefix))) {
    return true;
  }
  if (HEAVY_FILE_RE.test(relFile)) {
    return true;
  }
  try {
    const raw = readFileSync(absFile, "utf8");
    return HEAVY_CONTENT_RE.test(raw);
  } catch {
    return false;
  }
}

/**
 * Read changed/untracked repo-relative POSIX paths from git (read-only).
 * @param {string} cwd
 * @returns {string[]}
 */
function collectGitChangedFiles(cwd) {
  const changed = new Set();
  const statusRes = spawnSync("git", ["status", "--porcelain=v1", "-uall"], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  if (statusRes.status === 0 && typeof statusRes.stdout === "string") {
    for (const rawLine of statusRes.stdout.split(/\r?\n/)) {
      if (rawLine.length < 4) continue;
      const body = rawLine.slice(3).trim();
      const arrowIdx = body.indexOf(" -> ");
      const filePath = (arrowIdx >= 0 ? body.slice(arrowIdx + 4) : body).replace(/^"|"$/g, "").replace(/\\/g, "/");
      if (filePath) changed.add(filePath);
    }
  }
  const diffRes = spawnSync("git", ["diff", "--name-only", "HEAD"], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  if (diffRes.status === 0 && typeof diffRes.stdout === "string") {
    for (const line of diffRes.stdout.split(/\r?\n/)) {
      const trimmed = line.trim().replace(/\\/g, "/");
      if (trimmed) changed.add(trimmed);
    }
  }
  return [...changed];
}

/**
 * Select candidate test files affected by git-changed files (direct test edits + package/stem matches).
 * @param {string[]} relFiles
 * @param {string} cwd
 * @returns {string[]}
 */
function filterChangedTestFiles(relFiles, cwd) {
  const changed = collectGitChangedFiles(cwd);
  if (changed.length === 0) return [];

  const changedSet = new Set(changed);
  const touchedPackages = new Set();
  const touchedStems = new Set();

  for (const p of changed) {
    const pkgMatch = /^packages\/([^/]+)\//.exec(p);
    if (pkgMatch) touchedPackages.add(`@calcite/${pkgMatch[1]}`);
    const appMatch = /^apps\/([^/]+)\//.exec(p);
    if (appMatch) touchedPackages.add(`@calcite/${appMatch[1]}`);
    const base = path.basename(p).replace(/\.(?:test|spec)?\.(?:ts|tsx|mjs|js|css|json)$/i, "");
    if (base.length >= 4 && !/^(?:index|types|helpers|utils|constants)$/.test(base)) {
      touchedStems.add(base.toLowerCase());
    }
  }

  const selected = [];
  for (const rel of relFiles) {
    if (changedSet.has(rel)) {
      selected.push(rel);
      continue;
    }
    const relLow = rel.toLowerCase();
    let matched = false;
    for (const stem of touchedStems) {
      if (relLow.includes(stem)) {
        matched = true;
        break;
      }
    }
    if (!matched && touchedPackages.size > 0) {
      try {
        const raw = readFileSync(path.resolve(cwd, rel), "utf8");
        for (const pkg of touchedPackages) {
          if (raw.includes(pkg)) {
            matched = true;
            break;
          }
        }
      } catch {
        /* ignore unreadable file */
      }
    }
    if (matched) selected.push(rel);
  }
  return selected;
}

function parseArgs(argv) {
  const dirs = [];
  const nodeTestFlags = [];
  let listOnly = false;
  let fastMode = false;
  let changedOnly = false;
  let summarySlowest = 0;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--list" || arg === "--dry-run") {
      listOnly = true;
    } else if (arg === "--fast") {
      fastMode = true;
    } else if (arg === "--changed") {
      changedOnly = true;
    } else if (arg.startsWith("--summary-slowest=")) {
      const n = Number(arg.slice("--summary-slowest=".length));
      summarySlowest = Number.isFinite(n) && n > 0 ? Math.floor(n) : 10;
    } else if (arg === "--summary-slowest") {
      const next = argv[i + 1];
      if (next && /^\d+$/.test(next)) {
        i += 1;
        summarySlowest = Math.max(1, Number(next));
      } else {
        summarySlowest = 10;
      }
    } else if (arg.startsWith("--concurrency=")) {
      nodeTestFlags.push(`--test-concurrency=${arg.slice("--concurrency=".length)}`);
    } else if (arg === "--concurrency" && i + 1 < argv.length) {
      i += 1;
      nodeTestFlags.push(`--test-concurrency=${argv[i]}`);
    } else if (arg.startsWith("--filter=")) {
      nodeTestFlags.push(`--test-name-pattern=${arg.slice("--filter=".length)}`);
    } else if (arg === "--filter" && i + 1 < argv.length) {
      i += 1;
      nodeTestFlags.push(`--test-name-pattern=${argv[i]}`);
    } else if (arg.startsWith("--test-")) {
      nodeTestFlags.push(arg);
    } else if (arg === "--") {
      for (let j = i + 1; j < argv.length; j += 1) {
        dirs.push(argv[j]);
      }
      break;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      dirs.push(arg);
    }
  }

  return { dirs, nodeTestFlags, listOnly, fastMode, changedOnly, summarySlowest };
}

/**
 * Parse `✔ name (123.4ms)` / `✖ name (123.4ms)` spec-reporter lines and print Top-N slowest tests.
 * @param {string} combinedOutput
 * @param {number} limit
 */
function printSlowestSummary(combinedOutput, limit) {
  const entries = [];
  for (const line of combinedOutput.split(/\r?\n/)) {
    const clean = line.replace(/\u001b\[[0-9;]*m/g, "").trim();
    const m = /^([✔✖])\s+(.+?)\s+\(([0-9]+(?:\.[0-9]+)?)ms\)$/.exec(clean);
    if (!m) continue;
    const ms = Number(m[3]);
    if (!Number.isFinite(ms)) continue;
    entries.push({ mark: m[1], name: m[2], ms });
  }
  entries.sort((a, b) => b.ms - a.ms);
  const top = entries.slice(0, limit);
  if (top.length === 0) return;
  console.log(`\n[run-tests] Top ${top.length} slowest tests (of ${entries.length} measured):`);
  for (let i = 0; i < top.length; i += 1) {
    const item = top[i];
    const msText = `${item.ms.toFixed(1)}ms`.padStart(10, " ");
    console.log(`  ${String(i + 1).padStart(2, " ")}. ${msText}  ${item.mark} ${item.name}`);
  }
}

function main() {
  const { dirs, nodeTestFlags, listOnly, fastMode, changedOnly, summarySlowest } = parseArgs(
    process.argv.slice(2),
  );
  if (dirs.length === 0) {
    console.error(
      "Usage: node scripts/run-tests.mjs [--list|--dry-run] [--fast] [--changed] [--summary-slowest=N] [--concurrency=N] [--filter=PATTERN] <dir...>",
    );
    process.exit(2);
  }

  const cwd = process.cwd();
  const discovered = new Set();
  const missingDirs = [];

  for (const dirArg of dirs) {
    const absDir = path.resolve(cwd, dirArg);
    if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
      missingDirs.push(dirArg);
      continue;
    }
    const found = [];
    collectTestFiles(absDir, found);
    for (const file of found) {
      discovered.add(file);
    }
  }

  if (missingDirs.length > 0) {
    console.error(`[run-tests] Missing test director${missingDirs.length === 1 ? "y" : "ies"}: ${missingDirs.join(", ")}`);
    process.exit(1);
  }

  let relFiles = [...discovered]
    .map((absFile) => path.relative(cwd, absFile).replace(/\\/g, "/"))
    .sort((a, b) => a.localeCompare(b));

  const totalDiscovered = relFiles.length;
  let skippedHeavy = 0;

  if (fastMode) {
    const kept = [];
    for (const rel of relFiles) {
      if (isHeavyTestFile(rel, path.resolve(cwd, rel))) {
        skippedHeavy += 1;
      } else {
        kept.push(rel);
      }
    }
    relFiles = kept;
  }

  if (changedOnly) {
    relFiles = filterChangedTestFiles(relFiles, cwd);
    if (relFiles.length === 0) {
      console.log(
        `[run-tests] --changed matched 0 test files (out of ${totalDiscovered} discovered${fastMode ? `, skipped ${skippedHeavy} heavy` : ""}).`,
      );
      process.exit(0);
    }
  }

  const modeTags = [
    ...(fastMode ? [`fast: skipped ${skippedHeavy} heavy`] : []),
    ...(changedOnly ? ["changed-only"] : []),
  ];
  const suffix = modeTags.length > 0 ? ` [${modeTags.join(", ")}]` : "";
  console.log(
    `[run-tests] collected ${relFiles.length} test file${relFiles.length === 1 ? "" : "s"} from: ${dirs.join(", ")}${suffix}`,
  );

  if (relFiles.length === 0) {
    console.error("[run-tests] No *.test.ts or *.spec.ts files discovered.");
    process.exit(1);
  }

  if (listOnly) {
    for (const f of relFiles) {
      console.log(`  - ${f}`);
    }
    process.exit(0);
  }

  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;

  const hasExplicitIsolation = nodeTestFlags.some((f) => f.startsWith("--test-isolation"));
  const hasExplicitReporter = nodeTestFlags.some((f) => f.startsWith("--test-reporter"));
  const concurrencyFlag = nodeTestFlags.find((f) => f.startsWith("--test-concurrency="));
  const parsedConcurrency = concurrencyFlag
    ? Number(concurrencyFlag.slice("--test-concurrency=".length))
    : NaN;

  // In `--fast` mode with >6 pure unit files, shard across parallel `--test-isolation=none` workers
  // to eliminate Windows per-file Node cold-start + TypeScript strip-types overhead (~6x faster).
  if (fastMode && relFiles.length > 6 && !hasExplicitIsolation) {
    const cpuCount = Math.max(2, os.cpus().length);
    const defaultShards = Math.min(8, Math.max(2, Math.floor(cpuCount / 2)));
    const shardCount = Math.min(
      relFiles.length,
      Number.isFinite(parsedConcurrency) && parsedConcurrency >= 1
        ? Math.floor(parsedConcurrency)
        : defaultShards,
    );

    // Balance shards greedily by file size (largest files distributed first)
    const sized = relFiles.map((rel) => {
      let bytes = 1024;
      try {
        bytes = statSync(path.resolve(cwd, rel)).size;
      } catch {
        /* ignore */
      }
      return { rel, bytes };
    });
    sized.sort((a, b) => b.bytes - a.bytes);

    const buckets = Array.from({ length: shardCount }, () => ({ files: [], bytes: 0 }));
    for (const item of sized) {
      let lightest = buckets[0];
      for (let i = 1; i < buckets.length; i += 1) {
        if (buckets[i].bytes < lightest.bytes) lightest = buckets[i];
      }
      lightest.files.push(item.rel);
      lightest.bytes += item.bytes;
    }

    const forwardedFlags = nodeTestFlags.filter((f) => !f.startsWith("--test-concurrency="));
    const startedAt = Date.now();

    Promise.all(
      buckets.map(
        (bucket, idx) =>
          new Promise((resolve) => {
            const s0 = Date.now();
            const args = [
              "--test",
              "--test-isolation=none",
              ...(hasExplicitReporter
                ? []
                : ["--test-reporter=spec", "--test-reporter-destination=stdout"]),
              ...forwardedFlags,
              ...bucket.files,
            ];
            let stdout = "";
            let stderr = "";
            const child = spawn(process.execPath, args, {
              cwd,
              env: childEnv,
              stdio: ["ignore", "pipe", "pipe"],
            });
            child.stdout.setEncoding("utf8");
            child.stderr.setEncoding("utf8");
            child.stdout.on("data", (chunk) => {
              stdout += chunk;
            });
            child.stderr.on("data", (chunk) => {
              stderr += chunk;
            });
            child.on("error", (err) => {
              resolve({
                idx,
                code: 1,
                signal: null,
                files: bucket.files.length,
                elapsedMs: Date.now() - s0,
                stdout,
                stderr: `${stderr}\nFailed to spawn shard ${idx + 1}: ${err.message}`,
              });
            });
            child.on("close", (code, signal) => {
              resolve({
                idx,
                code: code ?? (signal ? 1 : 0),
                signal,
                files: bucket.files.length,
                elapsedMs: Date.now() - s0,
                stdout,
                stderr,
              });
            });
          }),
      ),
    ).then((results) => {
      let totalTests = 0;
      let totalPass = 0;
      let totalFail = 0;
      let totalSkipped = 0;
      let anyFailed = false;
      let combinedStdout = "";

      for (const r of results) {
        combinedStdout += `${r.stdout}\n`;
        const mTests = /ℹ tests (\d+)/.exec(r.stdout);
        const mPass = /ℹ pass (\d+)/.exec(r.stdout);
        const mFail = /ℹ fail (\d+)/.exec(r.stdout);
        const mSkip = /ℹ skipped (\d+)/.exec(r.stdout);
        const tests = mTests ? Number(mTests[1]) : 0;
        const pass = mPass ? Number(mPass[1]) : 0;
        const fail = mFail ? Number(mFail[1]) : 0;
        const skip = mSkip ? Number(mSkip[1]) : 0;
        totalTests += tests;
        totalPass += pass;
        totalFail += fail;
        totalSkipped += skip;

        const statusMark = r.code === 0 ? "✔" : "✖";
        console.log(
          `[run-tests:fast] shard ${r.idx + 1}/${shardCount} ${statusMark} (${r.files} files, ${pass}/${tests} pass, ${(r.elapsedMs / 1000).toFixed(2)}s)`,
        );
        if (r.code !== 0) {
          anyFailed = true;
          const failStart = r.stdout.indexOf("✖ failing tests:");
          if (failStart >= 0) {
            process.stdout.write(`${r.stdout.slice(failStart)}\n`);
          } else if (r.stdout.trim()) {
            process.stdout.write(`${r.stdout.slice(-4000)}\n`);
          }
          if (r.stderr.trim()) {
            process.stderr.write(`${r.stderr}\n`);
          }
        }
      }

      const wallMs = Date.now() - startedAt;
      console.log(
        `[run-tests:fast] summary: ${relFiles.length} files, ${totalTests} tests, ${totalPass} pass, ${totalFail} fail, ${totalSkipped} skipped (${(wallMs / 1000).toFixed(2)}s wall, ${shardCount} shards)`,
      );

      if (summarySlowest > 0) {
        printSlowestSummary(combinedStdout, summarySlowest);
      }

      process.exit(anyFailed || totalFail > 0 ? 1 : 0);
    });
    return;
  }

  if (summarySlowest > 0) {
    const args = [
      "--test",
      ...(hasExplicitReporter ? [] : ["--test-reporter=spec", "--test-reporter-destination=stdout"]),
      ...nodeTestFlags,
      ...relFiles,
    ];
    let captured = "";
    const child = spawn(process.execPath, args, {
      cwd,
      env: childEnv,
      stdio: ["inherit", "pipe", "inherit"],
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      process.stdout.write(chunk);
      captured += chunk;
    });
    child.on("error", (err) => {
      console.error(`[run-tests] Failed to invoke node --test: ${err.message}`);
      process.exit(1);
    });
    child.on("close", (code, signal) => {
      printSlowestSummary(captured, summarySlowest);
      if (signal) {
        console.error(`[run-tests] Test runner terminated by signal: ${signal}`);
        process.exit(1);
      }
      process.exit(code ?? 1);
    });
    return;
  }

  const args = ["--test", ...nodeTestFlags, ...relFiles];
  const result = spawnSync(process.execPath, args, {
    stdio: "inherit",
    cwd,
    env: childEnv,
  });

  if (result.error) {
    console.error(`[run-tests] Failed to invoke node --test: ${result.error.message}`);
    process.exit(1);
  }
  if (result.signal) {
    console.error(`[run-tests] Test runner terminated by signal: ${result.signal}`);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}

main();
