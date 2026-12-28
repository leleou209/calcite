#!/usr/bin/env node
/**
 * Stage 4 · 破坏性对抗自检（等价「对抗实机」）
 *
 * 在系统临时目录复制一份 knowledge + gates，逐项制造真实破坏，
 * 断言门禁必须 REJECT 且命中预期失败码；最后恢复并断言 PASS。
 * 生产目录全程只读，临时目录结束后删除。
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = process.cwd();
const extraArgs = process.argv.slice(2);
const siblingGate = fileURLToPath(new URL("./check-kb-migration.mjs", import.meta.url));
const sourceGateScript = existsSync(siblingGate)
  ? siblingGate
  : join(root, ".calcite", "gates", "check-kb-migration.mjs");
const work = mkdtempSync(join(tmpdir(), "calcite-kb-adv-"));
const scenarios = [];

function seed() {
  rmSync(join(work, ".calcite"), { recursive: true, force: true });
  cpSync(join(root, ".calcite", "knowledge"), join(work, ".calcite", "knowledge"), { recursive: true });
  const gateDst = join(work, ".calcite", "gates", "check-kb-migration.mjs");
  mkdirSync(dirname(gateDst), { recursive: true });
  cpSync(sourceGateScript, gateDst);
}
function runGate(args = extraArgs) {
  try {
    const out = execFileSync(
      process.execPath,
      [join(work, ".calcite", "gates", "check-kb-migration.mjs"), ...args],
      { cwd: work, encoding: "utf8" },
    );
    return { code: 0, json: JSON.parse(out) };
  } catch (err) {
    return { code: err.status ?? 1, json: JSON.parse(err.stdout || "{}") };
  }
}
function record(name, expectCode, expectIds, args = extraArgs) {
  const { code, json } = runGate(args);
  const ids = (json.failures ?? []).map((f) => f.id);
  const ok = code === expectCode && (expectIds.length === 0 || expectIds.some((id) => ids.includes(id)));
  scenarios.push({ name, ok, expectCode, actualCode: code, expectIds, actualIds: [...new Set(ids)] });
}

// 1. 基线
seed();
record("baseline 全量一致", 0, []);

// 2. 截断必交文件（保留文件但清空）
seed();
writeFileSync(join(work, ".calcite", "knowledge", "wave-standard.md"), "");
record("截断 wave-standard.md → 空文件", 1, ["bytes-drift", "sha256-drift", "content-marker"]);

// 3. 篡改一个字节（契约正文）
seed();
{
  const p = join(work, ".calcite", "knowledge", "specs", "02-archive-staleness-and-vcs.md");
  const buf = readFileSync(p);
  buf[buf.length - 1] = buf[buf.length - 1] === 0x0a ? 0x20 : 0x0a;
  writeFileSync(p, buf);
}
record("篡改 specs/02 末字节 → 哈希漂移", 1, ["sha256-drift"]);

// 4. 删除整个波次目录
seed();
rmSync(join(work, ".calcite", "knowledge", "waves"), { recursive: true, force: true });
record("删除 waves/ → 目录缺失", 1, ["missing", "wave-gap", "spec-count"]);

// 5. 注入未登记文件
seed();
writeFileSync(join(work, ".calcite", "knowledge", "specs", "99-injected.md"), "# 注入\n");
record("注入 specs/99-injected.md → 多余文件", 1, ["unexpected-file"]);

// 6. 索引断链
seed();
{
  const p = join(work, ".calcite", "knowledge", "README.md");
  writeFileSync(p, `${readFileSync(p, "utf8")}\n[坏链](./migrations/not-exist.md)\n`);
}
record("README 注入死链 → broken-link", 1, ["broken-link"]);

// 7. 二进制腐坏（PNG 改一字节）
seed();
{
  const p = join(work, ".calcite", "knowledge", "assets", "ui-beauty-contest", "preview-a.png");
  const buf = readFileSync(p);
  buf[100] ^= 0xff;
  writeFileSync(p, buf);
}
record("PNG 翻转一字节 → 二进制哈希漂移", 1, ["sha256-drift"]);

// 8. P2-D3 自证派生白名单绕过对抗：目标目录内篡改 MIGRATION_MAP.json.derived 试图豁免注入文件
seed();
{
  const injectedRel = ".calcite/knowledge/specs/99-self-attested.md";
  writeFileSync(join(work, injectedRel), "# 试图自证豁免\n");
  const mapPath = join(work, ".calcite", "knowledge", "MIGRATION_MAP.json");
  const map = JSON.parse(readFileSync(mapPath, "utf8"));
  map.derived = [...(Array.isArray(map.derived) ? map.derived : []), injectedRel];
  writeFileSync(mapPath, `${JSON.stringify(map, null, 2)}\n`, "utf8");
}
record(
  "自证 MIGRATION_MAP.derived 绕过 → untrusted-derived-claim",
  1,
  ["untrusted-derived-claim"],
  extraArgs.filter((a) => a !== "--allow-self-derived"),
);

// 9. 恢复后复测
seed();
record("恢复后复测 PASS", 0, []);

rmSync(work, { recursive: true, force: true });

const ok = scenarios.every((s) => s.ok);
process.stdout.write(`${JSON.stringify({
  gate: "stage4-adversarial-kb",
  ok,
  scenarios,
  tempDir: work,
  cleaned: !existsSync(work),
  checkedAt: new Date().toISOString(),
}, null, 2)}\n`);
process.exit(ok ? 0 : 1);
