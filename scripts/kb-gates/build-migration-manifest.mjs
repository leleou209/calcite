#!/usr/bin/env node
/**
 * 生成 .calcite/knowledge/MIGRATION_MAP.json
 *
 * 只扫描工作区（不读 @calcite 只读源），把已落盘知识文件按「源路径 → 落点」
 * 规则登记为可复核清单：sha256 / bytes / 迁移波次。
 * 规则变更必须同时更新 check-kb-migration.mjs 的期望集合。
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

const root = process.cwd();
const kb = join(root, ".calcite", "knowledge");

/** 顶层文件重命名映射：落点相对路径 → 只读源相对路径。 */
const TOP_LEVEL = {
  "wave-standard.md": "docs/WAVE_STANDARD.md",
  "graph-architecture.md": "docs/GRAPH_ARCHITECTURE.md",
  "architecture-master-plan.md": "docs/ARCHITECTURE_MASTER_PLAN.md",
  "rpc-surface.md": "docs/RPC_SURFACE.md",
  "qa-acceptance-summary.md": "docs/QA_ACCEPTANCE_SUMMARY.md",
  "review-2026-11-30.md": "docs/REVIEW-2026-11-30.md",
  "discussion-2026-12-01.md": "docs/12-1日讨论计划.md",
  "method-ledger.md": ".dev-plan/method-ledger.md",
  "requirements-baseline.md": ".dev-plan/requirements-baseline.md",
  "l5-l6-synthesis.md": ".dev-plan/l5-l6-synthesis-and-wave4-plan.md",
};

/** 目录内同名映射：落点前缀 → 源前缀。 */
const PREFIXES = {
  specs: "docs/specs",
  waves: "docs/waves",
  "skills/calcite-workbench.md": null, // 单文件特例
  "assets/ui-beauty-contest": ".dev-plan/ui-beauty-contest",
};

/** 波次归属：按落点前缀判定，决定 Stage 3/4 的分波门禁。 */
function waveOf(rel) {
  if (["wave-standard.md", "graph-architecture.md", "architecture-master-plan.md", "rpc-surface.md", "qa-acceptance-summary.md", "review-2026-11-30.md", "discussion-2026-12-01.md"].includes(rel)) return "KW-1";
  if (rel.startsWith("specs/")) return "KW-2";
  if (rel.startsWith("waves/")) return "KW-3";
  if (["method-ledger.md", "requirements-baseline.md", "l5-l6-synthesis.md"].includes(rel) || rel.startsWith("assets/")) return "KW-4";
  if (rel.startsWith("skills/")) return "KW-5";
  return "derived";
}

function sourceOf(rel) {
  if (rel in TOP_LEVEL) return TOP_LEVEL[rel];
  if (rel === "skills/calcite-workbench.md") return "skills/calcite-workbench/SKILL.md";
  if (rel.startsWith("specs/")) return `docs/specs/${rel.slice("specs/".length)}`;
  if (rel.startsWith("waves/")) return `docs/waves/${rel.slice("waves/".length)}`;
  if (rel.startsWith("assets/ui-beauty-contest/")) return `.dev-plan/ui-beauty-contest/${rel.slice("assets/ui-beauty-contest/".length)}`;
  return null;
}

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const abs = join(dir, name);
    const st = statSync(abs);
    if (st.isDirectory()) out.push(...walk(abs));
    else out.push(abs);
  }
  return out;
}

const files = [];
for (const abs of walk(kb)) {
  const rel = relative(kb, abs).split(sep).join("/");
  if (rel === "MIGRATION_MAP.json" || rel === "README.md" || rel.startsWith("migrations/")) continue;
  const buf = readFileSync(abs);
  files.push({
    dest: `.calcite/knowledge/${rel}`,
    source: sourceOf(rel),
    wave: waveOf(rel),
    bytes: buf.byteLength,
    sha256: createHash("sha256").update(buf).digest("hex"),
  });
}

const byWave = {};
for (const f of files) byWave[f.wave] = (byWave[f.wave] ?? 0) + 1;

const map = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  readonlySource: "@calcite (CALCITE_SOURCE_REPO)",
  knowledgeDir: ".calcite/knowledge",
  counts: { files: files.length, bytes: files.reduce((n, f) => n + f.bytes, 0), byWave },
  files,
};

writeFileSync(join(kb, "MIGRATION_MAP.json"), `${JSON.stringify(map, null, 2)}\n`, "utf8");
process.stdout.write(`${JSON.stringify({ ok: true, files: files.length, bytes: map.counts.bytes, byWave })}\n`);
