#!/usr/bin/env node
/**
 * 门禁③：知识迁移完整性自检（Stage 3 · 自动化门禁）
 *
 * 运行位置：工作区根目录（自进化产线 shared workspace）。
 * 退出码：0 = PASS；1 = 缺失/空文件（REJECT）。
 * 输出：单段 JSON，便于 script 节点与产物页直接判读。
 *
 * 设计约束：不依赖 @calcite 只读挂载，只看本工作区 .calcite/knowledge/ 的落盘结果。
 * —— 小P
 */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const knowledge = join(root, ".calcite", "knowledge");

/** 必交知识文件（来自 migration_manifest 初始清单）。 */
const requiredFiles = [
  ".calcite/knowledge/wave-standard.md",
  ".calcite/knowledge/graph-architecture.md",
  ".calcite/knowledge/method-ledger.md",
  ".calcite/knowledge/requirements-baseline.md",
];

/** 必交目录（至少一个非空文件）。 */
const requiredDirs = [".calcite/knowledge/specs", ".calcite/knowledge/waves"];

const missing = [];
const empty = [];

for (const rel of requiredFiles) {
  const abs = join(root, rel);
  if (!existsSync(abs)) {
    missing.push(rel);
    continue;
  }
  if (statSync(abs).size === 0) empty.push(rel);
}

for (const rel of requiredDirs) {
  const abs = join(root, rel);
  if (!existsSync(abs)) {
    missing.push(`${rel}/`);
  }
}

const result = {
  gate: "stage3-knowledge-integrity",
  ok: missing.length === 0 && empty.length === 0,
  knowledgeDir: ".calcite/knowledge",
  requiredFiles: requiredFiles.length,
  missing,
  empty,
  hint: "先跑知识迁移（n_kb_migrate）把 @calcite 的 docs/.dev-plan/skills 落到 .calcite/knowledge/，再重跑本条门禁",
  checkedAt: new Date().toISOString(),
};

process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
process.exit(result.ok ? 0 : 1);
