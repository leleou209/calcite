/**
 * Wave 5 · Track 5C · U01 / U08 / U11 Monolith Deconstruction Gate Test.
 *
 * Asserts AG-06 line caps, zero `<style>` tags, zero AG-02 hardcoded hex colors,
 * and preserved exports/contracts across all split directories and thin facades:
 * - packages/contract/src/domain/* (≤ 1,100L) & v2-types.ts (≤ 120L)
 * - apps/daemon/src/triggers/* (≤ 1,150L) & target-port.ts
 * - apps/workbench/web/src/api/demo/* (≤ 780L) & demo-daemon.ts (≤ 780L)
 * - apps/workbench/web/src/api/client/* (≤ 780L) & daemon-client.ts (≤ 780L)
 * - apps/workbench/web/src/features/tools/* (≤ 760L) & components/ToolsMcpMenu.tsx (≤ 760L)
 * - apps/workbench/web/src/features/triggers/* (≤ 760L) & components/TriggersHubPage.tsx (≤ 760L)
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../../..");
const WEB_SRC = path.join(REPO_ROOT, "apps/workbench/web/src");

function listFiles(absDir: string, exts = [".ts", ".tsx"]): string[] {
  if (!existsSync(absDir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    const full = path.join(absDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFiles(full, exts));
    } else if (entry.isFile() && exts.some((e) => entry.name.endsWith(e))) {
      out.push(full);
    }
  }
  return out.sort();
}

function lineCount(absFile: string): number {
  return readFileSync(absFile, "utf8").split(/\r?\n/).length;
}

function rel(absFile: string): string {
  return path.relative(REPO_ROOT, absFile).replace(/\\/g, "/");
}

function assertDirCap(relDir: string, maxLines: number): string[] {
  const files = listFiles(path.join(REPO_ROOT, relDir));
  assert.ok(files.length > 0, `Expected split files under ${relDir}`);
  for (const f of files) {
    const n = lineCount(f);
    assert.ok(n <= maxLines, `${rel(f)} has ${n} lines (cap ${maxLines})`);
  }
  return files;
}

test("U01 contract/domain line caps & pure runtime isolation", () => {
  const files = assertDirCap("packages/contract/src/domain", 1100);
  const facade = path.join(REPO_ROOT, "packages/contract/src/v2-types.ts");
  assert.ok(lineCount(facade) <= 120, `v2-types.ts exceeds 120 lines (${lineCount(facade)})`);
  for (const f of [...files, facade]) {
    const src = readFileSync(f, "utf8");
    assert.equal(/from\s+["']node:/.test(src), false, `${rel(f)} must not import node:*`);
    assert.equal(/from\s+["']react/.test(src), false, `${rel(f)} must not import react`);
    assert.equal(/\b(window|document)\./.test(src), false, `${rel(f)} must not access DOM`);
  }
});

test("U11 daemon triggers line caps & TriggerTargetPort boundary", () => {
  const files = assertDirCap("apps/daemon/src/triggers", 1150);
  const targetPortPath = path.join(REPO_ROOT, "apps/daemon/src/triggers/target-port.ts");
  assert.ok(existsSync(targetPortPath), "target-port.ts must exist");
  const tpSrc = readFileSync(targetPortPath, "utf8");
  assert.match(tpSrc, /export interface TriggerTargetPort/);
  assert.match(tpSrc, /export interface TriggerTargetRegistry/);
  assert.match(tpSrc, /export function createTriggerTargetRegistry/);
  assert.equal(/@calcite\/copilot/.test(tpSrc), false, "target-port.ts must not depend on U06");
  const mgrSrc = readFileSync(path.join(REPO_ROOT, "apps/daemon/src/triggers/manager.ts"), "utf8");
  assert.match(mgrSrc, /TriggerTargetRegistry/);
  assert.ok(files.length >= 6, "Expected triggers split modules under apps/daemon/src/triggers");
});

test("U01 api/demo & api/client AG-06 line caps (≤ 780L)", () => {
  assertDirCap("apps/workbench/web/src/api/demo", 780);
  assertDirCap("apps/workbench/web/src/api/client", 780);
  for (const facadeRel of [
    "apps/workbench/web/src/api/demo-daemon.ts",
    "apps/workbench/web/src/api/daemon-client.ts",
  ]) {
    const n = lineCount(path.join(REPO_ROOT, facadeRel));
    assert.ok(n <= 780, `${facadeRel} has ${n} lines (cap 780)`);
  }
});

test("U08 features/tools & U11 features/triggers AG-06 line caps (≤ 760L), 0 <style>, 0 AG-02 hex", () => {
  const toolsFiles = assertDirCap("apps/workbench/web/src/features/tools", 760);
  const triggersFiles = assertDirCap("apps/workbench/web/src/features/triggers", 760);
  const facades = [
    path.join(WEB_SRC, "components/ToolsMcpMenu.tsx"),
    path.join(WEB_SRC, "components/TriggersHubPage.tsx"),
  ];
  for (const f of facades) {
    const n = lineCount(f);
    assert.ok(n <= 760, `${rel(f)} has ${n} lines (cap 760)`);
  }
  for (const f of [...toolsFiles, ...triggersFiles, ...facades]) {
    const src = readFileSync(f, "utf8");
    assert.equal(/<style[\s>]/i.test(src), false, `${rel(f)} must not contain <style> tags`);
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(src), false, `${rel(f)} must not contain hardcoded hex colors (AG-02)`);
  }
});

test("Facade export compatibility smoke check", async () => {
  const contract = await import("../../../../../../packages/contract/src/v2-types.ts");
  assert.equal(typeof contract.resolveNodeClass, "function");
  assert.equal(typeof contract.resolvePrefabAssetKind, "function");
  assert.equal(typeof contract.classifyRunKind, "function");

  const demoMod = await import("../../api/demo-daemon.ts");
  assert.equal(typeof demoMod.DemoDaemon, "function");
  assert.equal(typeof demoMod.DemoRpcError, "function");
  assert.equal(typeof demoMod.normalizeDemoPath, "function");
  assert.ok(demoMod.CONTEXT_FILE_WHITELIST);
  assert.ok(demoMod.DEMO_ENVIRONMENT_MD);

  const clientMod = await import("../../api/daemon-client.ts");
  assert.equal(typeof clientMod.DaemonClient, "function");
  assert.equal(typeof clientMod.DaemonError, "function");
  assert.equal(typeof clientMod.governanceApiFromTransport, "function");
  assert.equal(typeof clientMod.loadSlotsBatch, "function");

  const triggersPortMod = await import("../../../../../../apps/daemon/src/triggers/target-port.ts");
  const reg = triggersPortMod.createTriggerTargetRegistry();
  assert.deepEqual(reg.kinds(), []);
});
