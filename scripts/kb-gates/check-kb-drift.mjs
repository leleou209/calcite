#!/usr/bin/env node
/**
 * 门禁：知识基线漂移检查（W20-1）
 *
 * 与 check-kb-migration.mjs 的分工：
 *   - check-kb-migration.mjs：以工作区 MIGRATION_MAP 为真源，校验「已迁移件自洽 + 分波次完整性」；
 *   - 本脚本：以 **@calcite 源仓**为真源，校验指定的关键基线文件与工作区副本**字节级一致**。
 *
 * 为什么需要它：源仓仍在演进（Wave 19/19.1 已改 WAVE_STANDARD / method-ledger / specs/01），
 * 工作区副本若只靠「迁移时一次性哈希」会静默落后；漂移门禁要求每次 Stage 3 都能发现「源已更新、副本未同步」。
 *
 * 源根：环境变量 CALCITE_SOURCE_REPO 覆盖，默认本机只读源仓绝对路径。
 * 退出码：0 = PASS；1 = REJECT（drift / missing）。
 * 只读：不写任何文件。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const sourceRoot = (process.env.CALCITE_SOURCE_REPO ?? root).replace(/\\/g, "/");

/** 必须与源仓保持字节级一致的关键基线（源相对路径 → 工作区相对路径）。 */
const PAIRS = [
  { source: "docs/WAVE_STANDARD.md", dest: ".calcite/knowledge/wave-standard.md" },
  { source: ".dev-plan/method-ledger.md", dest: ".calcite/knowledge/method-ledger.md" },
  { source: "docs/specs/01-prefab-and-graph-engine.md", dest: ".calcite/knowledge/specs/01-prefab-and-graph-engine.md" },
];

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

const checked = [];
const drift = [];
const missing = [];

for (const pair of PAIRS) {
  const sourceAbs = join(sourceRoot, pair.source);
  const destAbs = join(root, pair.dest);
  const item = {
    source: pair.source,
    dest: pair.dest,
    sourceSha256: null,
    workspaceSha256: null,
    sourceBytes: null,
    workspaceBytes: null,
    status: "ok",
  };
  if (!existsSync(sourceAbs)) {
    item.status = "missing-source";
    missing.push({ path: pair.source, kind: "source" });
  } else {
    const buf = readFileSync(sourceAbs);
    item.sourceBytes = buf.byteLength;
    item.sourceSha256 = sha256(buf);
  }
  if (!existsSync(destAbs)) {
    item.status = "missing-workspace";
    missing.push({ path: pair.dest, kind: "workspace" });
  } else {
    const buf = readFileSync(destAbs);
    item.workspaceBytes = buf.byteLength;
    item.workspaceSha256 = sha256(buf);
  }
  if (item.status === "ok" && item.sourceSha256 !== item.workspaceSha256) {
    item.status = "drift";
    drift.push({ dest: pair.dest, source: pair.source });
  }
  checked.push(item);
}

const ok = drift.length === 0 && missing.length === 0;
process.stdout.write(
  `${JSON.stringify(
    {
      gate: "kb-drift",
      ok,
      sourceRoot,
      pairs: PAIRS.length,
      drift,
      missing,
      checked,
      hint: "源仓已更新时：把源文件字节级复制到 dest，再跑 build-migration-manifest.mjs 更新 MIGRATION_MAP",
      checkedAt: new Date().toISOString(),
    },
    null,
    2,
  )}\n`,
);
process.exit(ok ? 0 : 1);
