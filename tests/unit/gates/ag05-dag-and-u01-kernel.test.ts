/**
 * Architecture Gates [AG-05] (DAG & boundary rules), [U01] (`DaemonModuleHost` lifecycle),
 * and [AG-06] (file line caps on Wave 6 Track 6C kernel/shell files).
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DaemonModuleHost } from "../../../apps/daemon/src/kernel/module-host.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");

const IMPORT_SPEC_RE = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/g;

function walkFiles(dir: string, exts: readonly string[], skipDirs = new Set(["node_modules", "dist", ".git"])): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (skipDirs.has(entry)) continue;
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...walkFiles(full, exts, skipDirs));
    } else if (exts.some((ext) => entry.endsWith(ext))) {
      results.push(full);
    }
  }
  return results;
}

function extractImportSpecifiers(source: string): string[] {
  const specs: string[] = [];
  IMPORT_SPEC_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = IMPORT_SPEC_RE.exec(source)) !== null) {
    const spec = match[1] ?? match[2];
    if (spec) specs.push(spec);
  }
  return specs;
}

function countLines(absPath: string): number {
  const raw = readFileSync(absPath, "utf8");
  return raw.replace(/\r\n/g, "\n").split("\n").length;
}

test("[AG-05] openui and ui-kit layers NEVER import business units (features/, units/, governance)", () => {
  const dirs = [
    path.join(repoRoot, "packages/openui/src"),
    path.join(repoRoot, "apps/workbench/web/src/ui-kit"),
    path.join(repoRoot, "apps/workbench/web/src/openui"),
  ];
  const forbiddenRe = /(?:^|\/)(?:features|units|governance)(?:\/|$)|^@calcite\/governance/;
  const violations: string[] = [];

  for (const dir of dirs) {
    for (const file of walkFiles(dir, [".ts", ".tsx"])) {
      const specs = extractImportSpecifiers(readFileSync(file, "utf8"));
      for (const spec of specs) {
        if (forbiddenRe.test(spec)) {
          violations.push(`${path.relative(repoRoot, file)} -> ${spec}`);
        }
      }
    }
  }

  assert.equal(
    violations.length,
    0,
    `[AG-05] Forbidden UI/OpenUI -> business unit imports:\n  ${violations.join("\n  ")}`,
  );
});

test("[AG-05] daemon run-controller.ts and modules/runs/** NEVER import governance/", () => {
  const targets = [
    path.join(repoRoot, "apps/daemon/src/run-controller.ts"),
    ...walkFiles(path.join(repoRoot, "apps/daemon/src/modules/runs"), [".ts"]),
  ].filter((p) => existsSync(p));

  const violations: string[] = [];
  for (const file of targets) {
    const specs = extractImportSpecifiers(readFileSync(file, "utf8"));
    for (const spec of specs) {
      if (/(?:^|\/)governance(?:\/|$)|governance-runtime|governance-rpc/.test(spec)) {
        violations.push(`${path.relative(repoRoot, file)} -> ${spec}`);
      }
    }
  }

  assert.equal(
    violations.length,
    0,
    `[AG-05] Forbidden run-controller/runs -> governance imports:\n  ${violations.join("\n  ")}`,
  );
});

test("[AG-05] ZERO product files under packages/ (excl. spike/) or apps/ import @calcite/spike or scripts/phase6-harness", () => {
  const roots = [
    path.join(repoRoot, "packages"),
    path.join(repoRoot, "apps"),
  ];
  const violations: string[] = [];
  for (const root of roots) {
    for (const file of walkFiles(root, [".ts", ".tsx", ".mjs", ".js"])) {
      const rel = path.relative(repoRoot, file).replace(/\\/g, "/");
      if (rel.startsWith("packages/spike/")) continue;
      if (rel.includes("/tests/") || rel.endsWith(".test.ts") || rel.endsWith(".test.tsx")) continue;
      const specs = extractImportSpecifiers(readFileSync(file, "utf8"));
      for (const spec of specs) {
        if (spec === "@calcite/spike" || spec.startsWith("@calcite/spike/") || spec.includes("scripts/phase6-harness")) {
          violations.push(`${rel} -> ${spec}`);
        }
      }
    }
  }

  assert.equal(
    violations.length,
    0,
    `[AG-05] Forbidden imports of dev probe/harness from product code:\n  ${violations.join("\n  ")}`,
  );
});

test("[U01] DaemonModuleHost initializes in order, rolls back on partial failure, and closes idempotently in reverse order", async () => {
  const log: string[] = [];
  const host = new DaemonModuleHost();

  host
    .register({
      id: "a",
      init: () => { log.push("init:a"); },
      onWorkspaceSwitch: (dir, pid) => { log.push(`switch:a:${pid}:${dir}`); },
      close: (reason) => { log.push(`close:a:${reason ?? ""}`); },
    })
    .register({
      id: "b",
      init: () => { log.push("init:b"); },
      onWorkspaceSwitch: (dir, pid) => { log.push(`switch:b:${pid}:${dir}`); },
      close: () => {
        log.push("close:b");
        throw new Error("cleanup boom");
      },
    })
    .register({
      id: "c",
      init: () => { log.push("init:c"); },
      close: (reason) => { log.push(`close:c:${reason ?? ""}`); },
    });

  await host.initAll();
  assert.deepEqual(log, ["init:a", "init:b", "init:c"]);
  assert.equal(host.isInitialized("b"), true);

  await host.notifyWorkspaceSwitch("/ws/two", "proj-2");
  assert.deepEqual(log.slice(3), ["switch:a:proj-2:/ws/two", "switch:b:proj-2:/ws/two"]);

  // Concurrent & repeated close() must deduplicate and run strictly once in reverse order.
  await Promise.all([host.close("shutdown"), host.close("duplicate")]);
  await host.close("after-closed");
  assert.equal(host.isClosed(), true);
  assert.deepEqual(log.slice(5), ["close:c:shutdown", "close:b", "close:a:shutdown"]);

  // Partial init failure rolls back already-initialized modules in reverse order & rethrows original error.
  const failLog: string[] = [];
  const failHost = new DaemonModuleHost();
  const boom = new Error("boom-at-m3");
  failHost
    .register({
      id: "m1",
      init: () => { failLog.push("init:m1"); },
      close: (r) => { failLog.push(`close:m1:${r}`); },
    })
    .register({
      id: "m2",
      init: () => { failLog.push("init:m2"); },
      close: (r) => { failLog.push(`close:m2:${r}`); },
    })
    .register({
      id: "m3",
      init: () => { failLog.push("init:m3"); throw boom; },
      close: (r) => { failLog.push(`close:m3:${r}`); },
    });

  await assert.rejects(() => failHost.initAll(), (err) => err === boom);
  assert.deepEqual(failLog, ["init:m1", "init:m2", "init:m3", "close:m2:init_failed", "close:m1:init_failed"]);
});

test("[AG-06] Track 6C line caps on daemon bootstrap/kernel and workbench App/Modals/shell", () => {
  const daemonLimit = 1100;
  const workbenchLimit = 760;

  const daemonFiles = [
    path.join(repoRoot, "apps/daemon/src/bootstrap.ts"),
    ...walkFiles(path.join(repoRoot, "apps/daemon/src/kernel"), [".ts"]),
  ];
  const daemonViolations: string[] = [];
  for (const file of daemonFiles) {
    const lines = countLines(file);
    if (lines > daemonLimit) {
      daemonViolations.push(`${path.relative(repoRoot, file)}: ${lines} > ${daemonLimit}`);
    }
  }
  assert.equal(daemonViolations.length, 0, `[AG-06] Daemon line cap exceeded:\n  ${daemonViolations.join("\n  ")}`);

  const wbFiles = [
    path.join(repoRoot, "apps/workbench/web/src/App.tsx"),
    path.join(repoRoot, "apps/workbench/web/src/components/Modals.tsx"),
    ...walkFiles(path.join(repoRoot, "apps/workbench/web/src/shell"), [".ts", ".tsx"]),
  ];
  const wbViolations: string[] = [];
  for (const file of wbFiles) {
    const lines = countLines(file);
    if (lines > workbenchLimit) {
      wbViolations.push(`${path.relative(repoRoot, file)}: ${lines} > ${workbenchLimit}`);
    }
  }
  assert.equal(wbViolations.length, 0, `[AG-06] Workbench line cap exceeded:\n  ${wbViolations.join("\n  ")}`);
});
