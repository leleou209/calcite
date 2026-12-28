/**
 * U07 · 模型与网络代理拆解门禁测试（AG-06 / 零 <style> / 零 AG-02 hex / D-17 原子写去重 / 导出对等）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROVIDER_PRESETS,
  isLocalBaseUrl,
  parseModelIdsInput,
  validateBaseUrl,
  validateProviderId,
  validateProviderName,
} from "../../features/models/ProviderFormHelpers.ts";
import { formatProbeBadge, topTierOf } from "../../features/network/proxy-helpers.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webSrc = resolve(__dirname, "../..");
const repoRoot = resolve(webSrc, "../../../..");

function listFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

function lineCount(filePath: string): number {
  const content = readFileSync(filePath, "utf8");
  return content.split(/\r?\n/).length;
}

test("AG-06 line count budgets: frontend <= 800L, model-service.ts <= 1150L", () => {
  const frontendFiles = [
    ...listFilesRecursive(resolve(webSrc, "features/models")),
    ...listFilesRecursive(resolve(webSrc, "features/network")),
    resolve(webSrc, "components/ProviderMenu.tsx"),
    resolve(webSrc, "components/NetworkProxyPanel.tsx"),
  ];
  assert.ok(frontendFiles.length >= 10, "expected decomposed feature modules");

  for (const file of frontendFiles) {
    const count = lineCount(file);
    assert.ok(count <= 800, `${file} exceeds 800 lines (${count})`);
  }

  const modelServicePath = resolve(repoRoot, "packages/node-agent/src/model-service.ts");
  const modelServiceLines = lineCount(modelServicePath);
  assert.ok(modelServiceLines <= 1150, `model-service.ts exceeds 1150 lines (${modelServiceLines})`);
});

test("AG-02 / AG-03 hygiene: 0 <style>, 0 hardcoded hex, 0 native <select>, 0 window.confirm", () => {
  const frontendFiles = [
    ...listFilesRecursive(resolve(webSrc, "features/models")),
    ...listFilesRecursive(resolve(webSrc, "features/network")),
    resolve(webSrc, "components/ProviderMenu.tsx"),
    resolve(webSrc, "components/NetworkProxyPanel.tsx"),
  ];
  const hexPattern = /#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/;

  for (const file of frontendFiles) {
    const src = readFileSync(file, "utf8");
    assert.doesNotMatch(src, /<style[\s>]/i, `${file} must not contain <style>`);
    assert.doesNotMatch(src, hexPattern, `${file} must not contain hardcoded hex colors (AG-02)`);
    assert.doesNotMatch(src, /<select[\s>]/i, `${file} must not contain native <select> (AG-03)`);
    assert.doesNotMatch(src, /window\.confirm\s*\(/, `${file} must not call window.confirm`);
  }
});

test("D-17 atomicWriteFile convergence: 0 duplicate local definitions in the 3 U07 backend files", () => {
  const backendFiles = [
    "packages/node-agent/src/model-service.ts",
    "packages/node-agent/src/network-proxy.ts",
    "packages/node-agent/src/subscription-tunnel.ts",
  ];
  for (const rel of backendFiles) {
    const src = readFileSync(resolve(repoRoot, rel), "utf8");
    assert.doesNotMatch(src, /function\s+atomicWriteFile\b/, `${rel} must not define duplicate atomicWriteFile`);
    assert.match(src, /models-and-network\/(index|atomic-file)\.ts/, `${rel} must import atomicWriteFile from models-and-network`);
  }
  const canonical = readFileSync(resolve(repoRoot, "packages/node-agent/src/models-and-network/atomic-file.ts"), "utf8");
  assert.match(canonical, /export function atomicWriteFile\b/);
  assert.match(canonical, /export function atomicWriteJson\b/);
  assert.match(canonical, /EBUSY/);
  assert.match(canonical, /EPERM/);
  assert.match(canonical, /EACCES/);
});

test("Export parity & U07#commander-default ModelSelector helpers", () => {
  assert.equal(Array.isArray(PROVIDER_PRESETS), true);
  assert.equal(PROVIDER_PRESETS.length, 5);

  assert.equal(validateProviderId("custom-relay"), null);
  assert.ok(validateProviderId(""));
  assert.equal(validateProviderName("My Relay"), null);
  assert.equal(validateBaseUrl("https://api.example.com/v1"), null);
  assert.ok(validateBaseUrl("ftp://invalid.example.com"));
  assert.equal(isLocalBaseUrl("http://127.0.0.1:11434/v1"), true);
  assert.equal(isLocalBaseUrl("https://api.openai.com/v1"), false);
  assert.deepEqual(parseModelIdsInput("gpt-4.1, deepseek-chat；qwen\ngpt-4.1"), ["gpt-4.1", "deepseek-chat", "qwen"]);
  assert.equal(formatProbeBadge({ reachable: true, latencyMs: 42 }), "42ms");
  assert.equal(formatProbeBadge({ reachable: false }), "不可达");
  assert.equal(topTierOf("direct"), "off");
  assert.equal(topTierOf("builtin"), "builtin");
  assert.equal(topTierOf("smart"), "system");

  const providerMenuSrc = readFileSync(resolve(webSrc, "components/ProviderMenu.tsx"), "utf8");
  for (const name of [
    "PROVIDER_PRESETS",
    "isLocalBaseUrl",
    "parseModelIdsInput",
    "validateBaseUrl",
    "validateProviderId",
    "validateProviderName",
    "ProviderPreset",
    "ProviderMenuSectionMode",
    "ProviderMenuProps",
    "export function ProviderMenu",
    "ProviderDefaultsBar",
  ]) {
    assert.ok(providerMenuSrc.includes(name), `ProviderMenu.tsx must export/use ${name}`);
  }

  const networkPanelSrc = readFileSync(resolve(webSrc, "components/NetworkProxyPanel.tsx"), "utf8");
  for (const name of [
    "formatProbeBadge",
    "NetworkProxySubpage",
    "NetworkProxyPanelProps",
    "export function NetworkProxyPanel",
  ]) {
    assert.ok(networkPanelSrc.includes(name), `NetworkProxyPanel.tsx must export ${name}`);
  }

  const selectorSrc = readFileSync(resolve(webSrc, "features/models/ModelSelector.tsx"), "utf8");
  assert.match(selectorSrc, /沿用原有设置/);
  assert.match(selectorSrc, /ModelClassBadges/);
  assert.match(selectorSrc, /export function ModelSelector/);
  assert.match(selectorSrc, /export function CommanderDefaultPicker/);
  assert.match(selectorSrc, /export function encodeModelSelection/);
  assert.match(selectorSrc, /export function decodeModelSelection/);
});
