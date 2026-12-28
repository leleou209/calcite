#!/usr/bin/env node
/**
 * 门禁③ 强化版：知识迁移分波次完整性 / 保真度 / 索引可达性自检（Wave 23 P2-D3 加固版）
 *
 * 与 check-stage3.mjs 的分工：
 *   - check-stage3.mjs：最小落盘契约（script-test 节点直接调用）
 *   - 本脚本：分波次（KW-1..KW-5）逐项核对，供 Stage 3/4 与封版使用
 *
 * 安全加固（P2-D3）：
 *   - 默认绝不盲信被检目录内部 `MIGRATION_MAP.json.derived` 的自证豁免声明；
 *   - 仅接受外部命令行 `--trusted-derived-manifest <path>`（或别名 `--allowlist <path>`）显式白名单；
 *   - 被检目录 `MIGRATION_MAP.json.derived` 中若声明了任何不在外部白名单内的路径，一律以
 *     `untrusted-derived-claim` 失败拦截（除非显式传入遗留兼容开关 `--allow-self-derived`）。
 *
 * 退出码：0 = PASS；1 = REJECT（输出 JSON 含 failures）。
 * 只读工作区 .calcite/knowledge/，不访问 @calcite 只读挂载。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

function normalizeRelPath(raw) {
  return raw.replace(/\\/g, "/").replace(/^\.\//, "");
}

function parseCliArgs(argv) {
  let rootDir = process.cwd();
  let trustedManifestPath = null;
  let allowSelfDerived = false;
  const cliErrors = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--allow-self-derived") {
      allowSelfDerived = true;
    } else if (arg === "--trusted-derived-manifest" || arg === "--allowlist") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        cliErrors.push(`${arg} requires a file path`);
      } else {
        trustedManifestPath = next;
        i += 1;
      }
    } else if (arg.startsWith("--trusted-derived-manifest=")) {
      trustedManifestPath = arg.slice("--trusted-derived-manifest=".length);
    } else if (arg.startsWith("--allowlist=")) {
      trustedManifestPath = arg.slice("--allowlist=".length);
    } else if (arg === "--root") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        cliErrors.push("--root requires a directory path");
      } else {
        rootDir = resolve(process.cwd(), next);
        i += 1;
      }
    } else if (arg.startsWith("--root=")) {
      rootDir = resolve(process.cwd(), arg.slice("--root=".length));
    }
  }
  return { rootDir, trustedManifestPath, allowSelfDerived, cliErrors };
}

function extractDerivedEntries(raw) {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object"
      ? (Array.isArray(raw.derived)
          ? raw.derived
          : Array.isArray(raw.allowedDerived)
            ? raw.allowedDerived
            : Array.isArray(raw.allowlist)
              ? raw.allowlist
              : null)
      : null;
  if (!list) return null;
  return list
    .map((entry) => (typeof entry === "string" ? entry : entry && typeof entry === "object" ? entry.path : null))
    .filter((rel) => typeof rel === "string" && rel.trim().length > 0)
    .map((rel) => normalizeRelPath(rel.trim()));
}

const { rootDir: root, trustedManifestPath, allowSelfDerived, cliErrors } = parseCliArgs(process.argv.slice(2));
const kb = join(root, ".calcite", "knowledge");
const failures = [];
const checks = [];
const fail = (wave, id, detail) => failures.push({ wave, id, detail });
const pass = (wave, id, detail = "") => checks.push({ wave, id, ok: true, detail });

for (const err of cliErrors) fail("KW-0", "cli-arg", err);

/** 读取外部可信派生白名单（仅外部显式传入，绝不读取被检目录自证列表作为信任源）。 */
const trustedDerived = new Set();
if (trustedManifestPath !== null) {
  try {
    const absTrusted = resolve(process.cwd(), trustedManifestPath);
    const parsedTrusted = JSON.parse(readFileSync(absTrusted, "utf8"));
    const entries = extractDerivedEntries(parsedTrusted);
    if (!entries) {
      fail("KW-0", "trusted-manifest-parse", `invalid format in ${trustedManifestPath}`);
    } else {
      for (const rel of entries) trustedDerived.add(rel);
      pass("KW-0", "trusted-manifest", `${trustedDerived.size} trusted derived entries`);
    }
  } catch (err) {
    fail("KW-0", "trusted-manifest-parse", String(err));
  }
}

const read = (rel) => readFileSync(join(root, rel), "utf8");
const exists = (rel) => existsSync(join(root, rel));

/** 1. 清单文件与落盘集合双向一致（缺失 / 多余 / 篡改 / 未授权派生声明）。 */
let manifest = null;
try {
  manifest = JSON.parse(read(".calcite/knowledge/MIGRATION_MAP.json"));
} catch (err) {
  fail("KW-0", "manifest-parse", String(err));
}

const manifestDerived = Array.isArray(manifest?.derived)
  ? manifest.derived
      .map((d) => (typeof d === "string" ? d : d && typeof d === "object" ? d.path : null))
      .filter((rel) => typeof rel === "string" && rel.trim().length > 0)
      .map((rel) => normalizeRelPath(rel.trim()))
  : [];

if (!allowSelfDerived) {
  for (const claimed of manifestDerived) {
    if (!trustedDerived.has(claimed)) {
      fail("KW-0", "untrusted-derived-claim", claimed);
    }
  }
}

const allowedDerived = allowSelfDerived
  ? [...new Set([...trustedDerived, ...manifestDerived])]
  : [...trustedDerived];
const allowedDerivedBasenames = new Set(
  allowedDerived
    .filter((rel) => rel.startsWith(".calcite/knowledge/waves/"))
    .map((rel) => rel.slice(".calcite/knowledge/waves/".length)),
);

if (manifest) {
  if (manifest.schemaVersion !== 1) fail("KW-0", "manifest-schema", `schemaVersion=${manifest.schemaVersion}`);
  if (!Array.isArray(manifest.files) || manifest.files.length !== 59) {
    fail("KW-0", "manifest-count", `files=${Array.isArray(manifest.files) ? manifest.files.length : "invalid"}, expected 59`);
  }
  const filesList = Array.isArray(manifest.files) ? manifest.files : [];
  const expected = new Map(filesList.map((f) => [f.dest, f]));
  const actual = new Set();
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const st = statSync(abs);
      if (st.isDirectory()) walk(abs);
      else actual.add(`.calcite/knowledge/${relative(kb, abs).split(sep).join("/")}`);
    }
  };
  if (existsSync(kb)) walk(kb);
  for (const rel of [".calcite/knowledge/README.md", ".calcite/knowledge/MIGRATION_MAP.json"]) actual.delete(rel);
  for (const rel of [...actual]) if (rel.startsWith(".calcite/knowledge/migrations/")) actual.delete(rel);
  // 仅从外部可信清单（或显式 --allow-self-derived 遗留模式）豁免派生载体。
  for (const rel of allowedDerived) actual.delete(rel);

  for (const [dest, meta] of expected) {
    if (!actual.has(dest)) { fail(meta.wave, "missing", dest); continue; }
    const buf = readFileSync(join(root, dest));
    if (buf.byteLength !== meta.bytes) fail(meta.wave, "bytes-drift", `${dest}: ${buf.byteLength} != ${meta.bytes}`);
    const sha = createHash("sha256").update(buf).digest("hex");
    if (sha !== meta.sha256) fail(meta.wave, "sha256-drift", dest);
    if (!meta.source) fail(meta.wave, "source-unmapped", dest);
  }
  for (const rel of actual) if (!expected.has(rel)) fail("KW-0", "unexpected-file", rel);
  if (!failures.length) pass("KW-0", "manifest", `${expected.size} files byte-identical`);

  const counts = manifest.counts?.byWave ?? {};
  const expectedCounts = { "KW-1": 7, "KW-2": 6, "KW-3": 32, "KW-4": 13, "KW-5": 1 };
  for (const [wave, n] of Object.entries(expectedCounts)) {
    if (counts[wave] !== n) fail(wave, "wave-count", `${wave}: ${counts[wave]} != ${n}`);
    else pass(wave, "wave-count", `${n} files`);
  }
}

/** 2. 源清单覆盖：docs(45) + .dev-plan(13) + skills(1) = 59。 */
const allFiles = Array.isArray(manifest?.files) ? manifest.files : [];
const bySource = { docs: 0, ".dev-plan": 0, skills: 0 };
for (const f of allFiles) {
  if (f.source?.startsWith("docs/")) bySource.docs++;
  else if (f.source?.startsWith(".dev-plan/")) bySource[".dev-plan"]++;
  else if (f.source?.startsWith("skills/")) bySource.skills++;
  else fail(f.wave, "source-prefix", f.source ?? f.dest);
}
const expectedSource = { docs: 45, ".dev-plan": 13, skills: 1 };
for (const [k, n] of Object.entries(expectedSource)) {
  if (bySource[k] !== n) fail("KW-0", "source-coverage", `${k}: ${bySource[k]} != ${n}`);
  else pass("KW-0", "source-coverage", `${k}=${n}`);
}

/** 3. 顶层必交文件 + 内容指纹（防止空壳/占位）。 */
const markers = {
  ".calcite/knowledge/wave-standard.md": ["五阶段门禁", "Stage 1", "Stage 5", "Wave Registry"],
  ".calcite/knowledge/graph-architecture.md": ["Barrier", "reject", "MessageFlowRuntime"],
  // W20-1：台账按源仓字节同步，波次号会随源推进（Wave 18 → 19 …），只校验「有台账行 + 结论」，不绑定具体波次。
  ".calcite/knowledge/method-ledger.md": ["Wave ", "固化", "Done"],
  ".calcite/knowledge/requirements-baseline.md": ["REQ-CORE-01", "北极星"],
  ".calcite/knowledge/specs/AUDIT-REDTEAM-v2.md": ["红队"],
  ".calcite/knowledge/skills/calcite-workbench.md": ["设计宪法", "反模式", "验证清单"],
  ".calcite/knowledge/architecture-master-plan.md": ["ARCHITECTURE"],
};
for (const [rel, needles] of Object.entries(markers)) {
  if (!exists(rel)) { fail("KW-0", "required-missing", rel); continue; }
  const text = read(rel);
  if (text.trim().length === 0) { fail("KW-0", "required-empty", rel); continue; }
  const miss = needles.filter((n) => !text.includes(n));
  if (miss.length) fail("KW-0", "content-marker", `${rel} 缺 ${miss.join(",")}`);
  else pass("KW-0", "content-marker", rel);
}

/** 4. 契约 specs 全集 01..05 + 红队审计。 */
if (!existsSync(join(kb, "specs"))) fail("KW-2", "spec-dir-missing", ".calcite/knowledge/specs/");
const specFiles = existsSync(join(kb, "specs")) ? readdirSync(join(kb, "specs")).filter((f) => f.endsWith(".md")).sort() : [];
for (const n of ["01-prefab-and-graph-engine.md", "02-archive-staleness-and-vcs.md", "03-runtime-executors-and-audit.md", "04-copilot-rpc-and-daemon.md", "05-workbench-ui-and-canvas-mapping.md", "AUDIT-REDTEAM-v2.md"]) {
  if (!specFiles.includes(n)) fail("KW-2", "spec-missing", n);
}
if (specFiles.length !== 6) fail("KW-2", "spec-count", `${specFiles.length} != 6`);
else pass("KW-2", "spec-set", specFiles.join(", "));

/** 5. 波次档案：详案与封版单配对；维护波次单册须带封版标记。 */
if (!existsSync(join(kb, "waves"))) fail("KW-3", "missing", ".calcite/knowledge/waves/");
const subdirs = existsSync(join(kb, "waves")) ? readdirSync(join(kb, "waves"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort() : [];
function subdirFiles() {
  let n = 0;
  for (const d of subdirs) n += readdirSync(join(kb, "waves", d)).filter((f) => f.endsWith(".md")).length;
  return n;
}
const allWaveFiles = existsSync(join(kb, "waves")) ? readdirSync(join(kb, "waves")).filter((f) => f.endsWith(".md")).sort() : [];
// 仅跳过经信任边界放行的派生载体，不参与波次配对与 32 件计数。
const waveFiles = allWaveFiles.filter((f) => !allowedDerivedBasenames.has(f));
const specWaves = waveFiles.filter((f) => /^wave-\d+-spec\.md$/.test(f)).map((f) => f.match(/^wave-(\d+)-/)[1]);
const acceptanceWaves = waveFiles.filter((f) => /^wave-\d+-acceptance\.md$/.test(f)).map((f) => f.match(/^wave-(\d+)-/)[1]);
const maintenance = ["wave-16-tool-group-fixes.md", "wave-17-de-daemon.md", "wave-18-proposal-ack.md"];
for (const w of specWaves) if (!acceptanceWaves.includes(w)) fail("KW-3", "acceptance-missing", `wave-${w}`);
for (const f of maintenance) {
  if (!waveFiles.includes(f)) { fail("KW-3", "maintenance-missing", f); continue; }
  if (!/已封版|Done/.test(read(`.calcite/knowledge/waves/${f}`))) fail("KW-3", "maintenance-not-frozen", f);
}
const covered = new Set([...specWaves, ...acceptanceWaves, "16", "17", "18"].map((w) => String(Number(w))));
for (let w = 2; w <= 18; w++) if (!covered.has(String(w))) fail("KW-3", "wave-gap", `wave-${w}`);
const waveTotal = waveFiles.filter((f) => f.startsWith("wave-")).length + subdirFiles();
if (waveTotal !== 32) fail("KW-3", "wave-file-count", `${waveTotal}`);
if (!failures.some((f) => f.wave === "KW-3")) pass("KW-3", "wave-pairs", `waves 2..18, ${waveFiles.length} files`);

/** 6. 分册（大波次子目录）保持原始相对结构。 */
const expectedSubdirs = ["wave-02", "wave-03", "wave-07"];
if (JSON.stringify(subdirs) !== JSON.stringify(expectedSubdirs)) fail("KW-3", "subdirs", `${JSON.stringify(subdirs)} != ${JSON.stringify(expectedSubdirs)}`);
else pass("KW-3", "subdirs", subdirs.join(","));

/** 7. 索引 README 存在且每个知识分区的链接可达。 */
const readmeRel = ".calcite/knowledge/README.md";
if (!exists(readmeRel)) fail("KW-5", "index-missing", readmeRel);
else {
  const md = read(readmeRel);
  const links = [...md.matchAll(/\]\(([^)]+)\)/g)].map((m) => decodeURI(m[1])).filter((h) => !h.startsWith("http") && !h.startsWith("#"));
  let broken = 0;
  for (const href of links) {
    const abs = join(root, ".calcite", "knowledge", href.split("#")[0]);
    if (!existsSync(abs)) { fail("KW-5", "broken-link", href); broken++; }
  }
  for (const needle of ["KW-1", "KW-2", "KW-3", "KW-4", "KW-5", "wave-standard.md", "skills/calcite-workbench.md"]) {
    if (!md.includes(needle)) fail("KW-5", "index-marker", needle);
  }
  if (!broken) pass("KW-5", "index-links", `${links.length} links`);
}

/** 8. 只读边界：迁移产物不得引入指向源仓的绝对路径依赖（同时拦截反斜杠与正斜杠绝对路径）。 */
const ABSOLUTE_USERS_PATH_RE = /[A-Za-z]:[\\/]Users[\\/]/i;
if (exists(readmeRel) && ABSOLUTE_USERS_PATH_RE.test(read(readmeRel))) {
  fail("KW-5", "absolute-source-path", readmeRel);
}
for (const f of allFiles) {
  if (!/\.(md|json|css|html|js|mjs)$/.test(f.dest)) continue;
  if (!existsSync(join(root, f.dest))) continue;
  const text = readFileSync(join(root, f.dest), "utf8");
  if (ABSOLUTE_USERS_PATH_RE.test(text)) fail(f.wave, "absolute-source-path", f.dest);
}
if (!failures.some((f) => f.id === "absolute-source-path")) pass("KW-0", "readonly-boundary", "no absolute source path");

const result = {
  gate: "kb-migration-multiwave",
  ok: failures.length === 0,
  trustMode: allowSelfDerived
    ? "self-derived-opt-in"
    : trustedManifestPath !== null
      ? "external-manifest"
      : "strict-no-derived",
  waves: ["KW-1 方法论主干", "KW-2 核心契约", "KW-3 波次档案", "KW-4 度量复盘", "KW-5 技能与索引"],
  files: allFiles.length,
  bytes: manifest?.counts?.bytes ?? 0,
  checks: checks.length,
  derived: allowedDerived.filter((rel) => existsSync(join(root, rel))),
  failures,
  checkedAt: new Date().toISOString(),
};
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
process.exit(result.ok ? 0 : 1);
