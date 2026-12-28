#!/usr/bin/env node
/**
 * 方解石（Calcite）分层上游巡检 + Pi 模型目录/适配 Diff 工具。
 *
 * 用法：
 *   node scripts/check-upstreams.mjs                     # 联网检查 Tier 1 + 2 版本 + Pi 模型目录/适配审计 + CUA 探测
 *   node scripts/check-upstreams.mjs --offline           # 纯离线：仅审计锁版一致性、Pi 模型目录 diff、打包内部路径与本机 cua-driver
 *   node scripts/check-upstreams.mjs --tier=1            # 仅查 Tier 1 核心重依赖上游
 *   node scripts/check-upstreams.mjs --tier=all          # 含 Tier 3 稳定冻结上游一起打印
 *   node scripts/check-upstreams.mjs --update-baseline   # 将当前已验证的 Pi 模型目录写入 docs/pi-model-catalog-baseline.json
 *   node scripts/check-upstreams.mjs --json              # 输出结构化 JSON 供脚本/自动化消费
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  TIER_META,
  UPSTREAM_REGISTRY,
  collectWorkspaceDependencies,
  findUpstreamEntryForPackage,
  resolveRepoRoot,
} from "./upstream-manifest.mjs";

const repoRoot = resolveRepoRoot();
const baselineFile = join(repoRoot, "docs", "pi-model-catalog-baseline.json");

const argv = process.argv.slice(2);
const offline = argv.includes("--offline");
const jsonOut = argv.includes("--json");
const updateBaseline = argv.includes("--update-baseline");
const tierArg = argv.find((a) => a.startsWith("--tier="))?.slice("--tier=".length) ?? "1,2";
const selectedTiers = new Set(
  tierArg === "all"
    ? ["heavy-active", "feature-driven", "stable-frozen"]
    : tierArg
        .split(",")
        .map((s) => s.trim())
        .map((s) => (s === "1" ? "heavy-active" : s === "2" ? "feature-driven" : s === "3" ? "stable-frozen" : s)),
);

function cleanVersion(spec) {
  return String(spec ?? "").replace(/^[\^~>=<\s]+/, "").trim();
}

async function fetchNpmLatest(pkgName) {
  try {
    const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(pkgName)}/latest`, {
      signal: AbortSignal.timeout(6000),
      headers: { accept: "application/json" },
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const data = await res.json();
    return { ok: true, version: String(data.version ?? "") };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function probeLocalCuaDriver() {
  const candidates = [];
  const localAppData = process.env.LOCALAPPDATA?.trim();
  if (process.platform === "win32" && localAppData) {
    candidates.push(join(localAppData, "Programs", "Cua", "cua-driver", "bin", "cua-driver.exe"));
  }
  candidates.push(process.platform === "win32" ? "cua-driver.exe" : "cua-driver");
  for (const bin of candidates) {
    try {
      const out = execFileSync(bin, ["--version"], {
        encoding: "utf8",
        timeout: 3000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      if (out) {
        const m = /(\d+\.\d+\.\d+(?:[-+][^\s]+)?)/.exec(out);
        return { found: true, bin, raw: out, version: m ? m[1] : out };
      }
    } catch {
      /* try next candidate */
    }
  }
  return { found: false, version: null };
}

/** 检查 `esbuild-pi-compat.mjs` 与 `apps/desktop/scripts/build.mjs` 所依赖的 Pi 内部路径是否健康。 */
function auditPiBundleInternalPaths() {
  const piPkgJson = join(
    repoRoot,
    "packages",
    "node-agent",
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    "package.json",
  );
  if (!existsSync(piPkgJson)) {
    return { ok: false, piVersion: null, checks: [{ name: "pi-coding-agent package.json", ok: false }] };
  }
  const realPkgJson = realpathSync(piPkgJson);
  const piRoot = dirname(realPkgJson);
  const piVersion = JSON.parse(readFileSync(realPkgJson, "utf8")).version ?? "unknown";
  const req = createRequire(realPkgJson);

  const checks = [];
  const checkFile = (name, relPath, mustContain) => {
    const abs = join(piRoot, relPath);
    const exists = existsSync(abs);
    let patternMatched = true;
    if (exists && mustContain) {
      patternMatched = mustContain.test(readFileSync(abs, "utf8"));
    }
    checks.push({ name, path: relPath, ok: exists && patternMatched, exists, patternMatched });
  };

  checkFile("image-resize.js (asarWorkerUrlPlugin)", "dist/utils/image-resize.js", /image-resize-worker/);
  checkFile("image-resize-worker.js (desktop worker)", "dist/utils/image-resize-worker.js");
  checkFile("package-manager.js (node20GlobCompatPlugin)", "dist/core/package-manager.js");

  for (const [label, spec] of [
    ["photon_rs_bg.wasm", "@silvia-odwyer/photon-node/photon_rs_bg.wasm"],
    ["quickjs.wasm (optional)", "quickjs-wasi/quickjs.wasm"],
  ]) {
    let resolved = null;
    try {
      resolved = req.resolve(spec);
    } catch {
      resolved = null;
    }
    checks.push({
      name: label,
      spec,
      ok: Boolean(resolved) || label.includes("optional"),
      exists: Boolean(resolved),
    });
  }

  return {
    ok: checks.every((c) => c.ok),
    piVersion,
    checks,
  };
}

/** 采集当前已安装 Pi 内置模型目录 + 运行 `@calcite/contract` 分类规则检测未知家族与适配漂移。 */
async function auditPiModelCatalogAndAdapters() {
  const piEntry = realpathSync(
    join(repoRoot, "packages", "node-agent", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"),
  );
  const piPkgPath = realpathSync(
    join(repoRoot, "packages", "node-agent", "node_modules", "@earendil-works", "pi-coding-agent", "package.json"),
  );
  const piVersion = JSON.parse(readFileSync(piPkgPath, "utf8")).version ?? "unknown";
  const piMod = await import(pathToFileURL(piEntry).href);
  const contractMod = await import(pathToFileURL(join(repoRoot, "packages", "contract", "src", "model-classification.ts")).href);
  const helpersMod = await import(
    pathToFileURL(join(repoRoot, "packages", "node-agent", "src", "models-and-network", "provider-catalog-helpers.ts")).href,
  );

  const scratch = mkdtempSync(join(tmpdir(), "calcite-upstream-pi-"));
  try {
    const rt = await piMod.ModelRuntime.create({
      authPath: join(scratch, "auth.json"),
      modelsPath: join(scratch, "models.json"),
      modelsStorePath: join(scratch, "models-store.json"),
      allowModelNetwork: false,
      refreshOnCreate: false,
    });

    const providers = rt.getProviders();
    const apis = new Set();
    const oauthProviders = [];
    const providerMap = {};
    const allInputs = [];

    for (const p of providers) {
      const models = rt.getModels(p.id);
      const pApis = new Set();
      for (const m of models) {
        if (m.api) {
          apis.add(m.api);
          pApis.add(m.api);
        }
        allInputs.push({
          providerId: p.id,
          id: m.id,
          name: m.name,
          reasoning: m.reasoning,
          contextWindow: m.contextWindow,
          cost: m.cost,
          input: m.input,
        });
      }
      if (p.auth?.oauth) oauthProviders.push(p.id);
      providerMap[p.id] = {
        modelCount: models.length,
        oauth: Boolean(p.auth?.oauth),
        apiKey: Boolean(p.auth?.apiKey),
        apis: [...pApis].sort(),
        modelIds: models.map((m) => m.id).sort(),
      };
    }

    // 用 Calcite 唯一模型分类器扫描全部内置模型，统计未知/未分级情况
    const classified = contractMod.classifyModelCatalog(allInputs);
    const knownFeatured = new Set(helpersMod.FEATURED_PROVIDERS);
    const missingFeatured = [...knownFeatured].filter(
      (id) => id !== "google-gemini-cli" && !Object.prototype.hasOwnProperty.call(providerMap, id),
    );
    const unclassifiedInFeatured = [];
    for (const item of classified) {
      if (!knownFeatured.has(item.providerId)) continue;
      const view = item.classification;
      if (view && view.tier === "unclassified" && view.modality === "chat") {
        unclassifiedInFeatured.push(`${item.providerId}/${item.id} (family=${view.family})`);
      }
    }

    const snapshot = {
      schemaVersion: 1,
      piVersion,
      totalProviders: providers.length,
      totalModels: allInputs.length,
      apis: [...apis].sort(),
      oauthProviders: oauthProviders.sort(),
      providers: Object.fromEntries(
        Object.entries(providerMap)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([id, info]) => [
            id,
            {
              modelCount: info.modelCount,
              oauth: info.oauth,
              apiKey: info.apiKey,
              apis: info.apis,
              // 重点厂商保留完整模型 ID 用于精确 diff；聚合大厂仅记数量以保持基线紧凑
              ...(knownFeatured.has(id) && id !== "openrouter" ? { modelIds: info.modelIds } : {}),
            },
          ]),
      ),
    };

    let diff = null;
    if (existsSync(baselineFile)) {
      const base = JSON.parse(readFileSync(baselineFile, "utf8"));
      const baseProvIds = new Set(Object.keys(base.providers ?? {}));
      const currProvIds = new Set(Object.keys(snapshot.providers));
      const addedProviders = [...currProvIds].filter((id) => !baseProvIds.has(id));
      const removedProviders = [...baseProvIds].filter((id) => !currProvIds.has(id));
      const baseApis = new Set(base.apis ?? []);
      const currApis = new Set(snapshot.apis);
      const addedApis = [...currApis].filter((a) => !baseApis.has(a));
      const removedApis = [...baseApis].filter((a) => !currApis.has(a));
      const baseOauth = new Set(base.oauthProviders ?? []);
      const currOauth = new Set(snapshot.oauthProviders);
      const addedOauth = [...currOauth].filter((id) => !baseOauth.has(id));
      const removedOauth = [...baseOauth].filter((id) => !currOauth.has(id));
      const featuredModelDeltas = {};
      for (const id of Object.keys(snapshot.providers)) {
        const currIds = snapshot.providers[id]?.modelIds;
        const prevIds = base.providers?.[id]?.modelIds;
        if (!Array.isArray(currIds) || !Array.isArray(prevIds)) continue;
        const prevSet = new Set(prevIds);
        const currSet = new Set(currIds);
        const added = currIds.filter((m) => !prevSet.has(m));
        const removed = prevIds.filter((m) => !currSet.has(m));
        if (added.length > 0 || removed.length > 0) {
          featuredModelDeltas[id] = { added, removed };
        }
      }
      diff = {
        baselinePiVersion: base.piVersion,
        currentPiVersion: snapshot.piVersion,
        modelCountDelta: snapshot.totalModels - (base.totalModels ?? 0),
        addedProviders,
        removedProviders,
        addedApis,
        removedApis,
        addedOauth,
        removedOauth,
        featuredModelDeltas,
      };
    }

    return {
      snapshot,
      diff,
      missingFeatured,
      unclassifiedInFeaturedCount: unclassifiedInFeatured.length,
      unclassifiedInFeaturedSample: unclassifiedInFeatured.slice(0, 10),
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function main() {
  const { catalog, dependencies } = collectWorkspaceDependencies(repoRoot);
  const untrackedPackages = [...dependencies.keys()].filter((name) => !findUpstreamEntryForPackage(name)).sort();

  const entriesToInspect = UPSTREAM_REGISTRY.filter((e) => selectedTiers.has(e.tier));
  const versionReports = await Promise.all(
    entriesToInspect.map(async (entry) => {
      if (entry.source === "binary" && entry.id === "cua-driver") {
        const probe = probeLocalCuaDriver();
        return {
          id: entry.id,
          tier: entry.tier,
          source: entry.source,
          area: entry.area,
          current: probe.version ?? "(not installed on PATH)",
          latest: "check via `cua-driver check-for-update`",
          status: probe.found ? "local-installed" : "missing",
        };
      }
      if (entry.source === "protocol") {
        return {
          id: entry.id,
          tier: entry.tier,
          source: entry.source,
          area: entry.area,
          current: "protocol-adapter",
          latest: "track upstream spec",
          status: "protocol",
        };
      }
      const dep = entry.npmPackage ? dependencies.get(entry.npmPackage) : undefined;
      const resolvedSpecs = dep ? [...dep.resolvedSpecs] : [];
      const current = resolvedSpecs[0] ? cleanVersion(resolvedSpecs[0]) : catalog[entry.npmPackage] ?? "unknown";
      let latest = offline ? "(offline)" : "unknown";
      let status = offline ? "offline" : "unknown";
      if (!offline && entry.npmPackage) {
        const res = await fetchNpmLatest(entry.npmPackage);
        if (res.ok) {
          latest = res.version;
          status = cleanVersion(current) === cleanVersion(latest) ? "up-to-date" : "update-available";
        } else {
          latest = `err: ${res.error}`;
          status = "fetch-error";
        }
      }
      return {
        id: entry.id,
        tier: entry.tier,
        source: entry.source,
        npmPackage: entry.npmPackage,
        area: entry.area,
        current,
        latest,
        status,
        specDrift: resolvedSpecs.length > 1 ? resolvedSpecs : undefined,
      };
    }),
  );

  const piPaths = auditPiBundleInternalPaths();
  const piModels = await auditPiModelCatalogAndAdapters();

  if (updateBaseline) {
    writeFileSync(baselineFile, `${JSON.stringify(piModels.snapshot, null, 2)}\n`, "utf8");
  }

  const report = {
    checkedAt: new Date().toISOString(),
    offline,
    baselineUpdated: updateBaseline,
    untrackedPackages,
    upstreams: versionReports,
    piInternalPaths: piPaths,
    piModelCatalog: {
      piVersion: piModels.snapshot.piVersion,
      totalProviders: piModels.snapshot.totalProviders,
      totalModels: piModels.snapshot.totalModels,
      apiCount: piModels.snapshot.apis.length,
      oauthProviderCount: piModels.snapshot.oauthProviders.length,
      missingFeatured: piModels.missingFeatured,
      unclassifiedInFeaturedCount: piModels.unclassifiedInFeaturedCount,
      unclassifiedInFeaturedSample: piModels.unclassifiedInFeaturedSample,
      diffFromBaseline: piModels.diff,
    },
  };

  if (jsonOut) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log("=== Calcite 分层上游跟进巡检报告 ===");
  console.log(`模式: ${offline ? "离线审计" : "联网巡检"} | Catalog 收口: ${Object.entries(catalog).map(([k, v]) => `${k}@${v}`).join(", ")}`);
  if (untrackedPackages.length > 0) {
    console.log(`\n[WARN] 发现未纳入分层清单的依赖 (${untrackedPackages.length}): ${untrackedPackages.join(", ")}`);
  } else {
    console.log("依赖清单覆盖度: 100%（零漏网外部包）");
  }

  for (const tierKey of ["heavy-active", "feature-driven", "stable-frozen"]) {
    const group = versionReports.filter((r) => r.tier === tierKey);
    if (group.length === 0) continue;
    const meta = TIER_META[tierKey];
    console.log(`\n── ${meta.labelZh}（${meta.cadence}）──`);
    for (const r of group) {
      const tag =
        r.status === "update-available"
          ? "⬆ 可升"
          : r.status === "up-to-date"
            ? "✓ 最新"
            : r.status === "local-installed"
              ? "● 本机"
              : r.status === "protocol"
                ? "◆ 协议"
                : "• 离线";
      console.log(`  ${tag} ${r.id.padEnd(28)} 当前=${String(r.current).padEnd(16)} 最新=${String(r.latest).padEnd(18)} | ${r.area}`);
    }
  }

  console.log("\n── Pi 模型列表与协议适配审计 ──");
  console.log(
    `  Pi=${piModels.snapshot.piVersion} | 内置厂商=${piModels.snapshot.totalProviders} | 内置模型=${piModels.snapshot.totalModels} | 线协议=${piModels.snapshot.apis.length} | OAuth厂商=${piModels.snapshot.oauthProviders.length}`,
  );
  console.log(`  重点厂商缺失: ${piModels.missingFeatured.length === 0 ? "无" : piModels.missingFeatured.join(", ")}`);
  console.log(`  打包内部路径健康度: ${piPaths.ok ? "PASS" : "FAIL"} (${piPaths.checks.filter((c) => c.ok).length}/${piPaths.checks.length})`);
  if (piModels.diff) {
    const d = piModels.diff;
    console.log(
      `  对比基线 (${d.baselinePiVersion} → ${d.currentPiVersion}): 模型数变化=${d.modelCountDelta >= 0 ? "+" : ""}${d.modelCountDelta}, 新增厂商=${d.addedProviders.length}, 移除厂商=${d.removedProviders.length}, 新增线协议=${d.addedApis.length}, OAuth变动=+${d.addedOauth.length}/-${d.removedOauth.length}`,
    );
  } else {
    console.log("  尚未生成模型基线，可运行 `node scripts/check-upstreams.mjs --offline --update-baseline` 生成基线。");
  }
  if (updateBaseline) {
    console.log(`\n✓ 已写入模型目录基线: ${baselineFile}`);
  }
}

main().catch((err) => {
  console.error("[check-upstreams] failed:", err);
  process.exitCode = 1;
});
