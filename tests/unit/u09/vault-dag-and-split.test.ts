/**
 * U09 架构门禁测试：
 * - [AG-05] `vault-store.ts` 与 `knowledge-domain/**` 严禁反向导入 U13 (`jurisdiction-archive`)；
 * - [AG-06] `vault-store.ts` 行数 <= 1,200；
 * - `VaultTemplateRegistry` 注册、读取、列表与幂等建柜行为验证（全部隔离在临时目录，用后清理）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { GlobalVaultStore } from "../../../packages/node-agent/src/vault-store.ts";
import {
  applyVaultTemplate,
  getVaultTemplate,
  listVaultTemplates,
  registerVaultTemplate,
} from "../../../packages/node-agent/src/knowledge-domain/vault-template-registry.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const NODE_AGENT_SRC = join(REPO_ROOT, "packages", "node-agent", "src");

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...collectTsFiles(full));
    else if (name.endsWith(".ts")) out.push(full);
  }
  return out;
}

test("[AG-05] vault-store.ts 与 knowledge-domain/** 零反向导入 jurisdiction-archive", () => {
  const targets = [
    join(NODE_AGENT_SRC, "vault-store.ts"),
    ...collectTsFiles(join(NODE_AGENT_SRC, "knowledge-domain")),
  ];
  assert.ok(targets.length >= 3, "knowledge-domain 至少包含模板注册表、格式工具与入口");
  const importRe = /from\s+["'][^"']*jurisdiction-archive[^"']*["']|import\s+["'][^"']*jurisdiction-archive[^"']*["']/;
  for (const file of targets) {
    const src = readFileSync(file, "utf8");
    assert.equal(importRe.test(src), false, `检测到禁止的逆向导入 jurisdiction-archive：${file}`);
  }
});

test("[AG-06] vault-store.ts 拆分后行数 <= 1,200", () => {
  const src = readFileSync(join(NODE_AGENT_SRC, "vault-store.ts"), "utf8");
  const lines = src.split(/\r?\n/).length;
  assert.ok(lines <= 1200, `vault-store.ts 行数 ${lines} > 1200`);
});

test("VaultTemplateRegistry 支持默认模板与自定义注册且幂等不覆盖已有文档", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-vault-tpl-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const vault = new GlobalVaultStore(dir);
  const ids = listVaultTemplates().map((tpl) => tpl.id);
  assert.ok(ids.includes("headquarters"));
  assert.ok(ids.includes("jurisdiction"));
  assert.ok(getVaultTemplate("headquarters")?.docs.length);

  vault.write({ path: "辖区甲/工作计划.md", content: "# 保留原文" });
  const first = vault.mkdir("辖区甲", { title: "辖区甲", category: "辖区档案" }, "jurisdiction");
  assert.equal(first.ok, true);
  assert.equal(vault.read("辖区甲/工作计划.md")?.content, "# 保留原文");
  assert.ok((first.createdDocs?.length ?? 0) >= 3);

  const customId = `custom-test-${Date.now()}`;
  registerVaultTemplate({
    id: customId,
    defaultCategory: "自定义",
    defaultSummary: (title) => `${title} 自定义摘要`,
    docs: [{ filename: "README.md", title: "说明", stub: "# 说明\n" }],
  });
  const res = applyVaultTemplate(vault, {
    folder: "自定义柜",
    title: "测试柜",
    templateId: customId,
    seedDefaultDocs: true,
  });
  assert.equal(res.createdDocs.length, 1);
  assert.equal(vault.read("自定义柜/README.md")?.content, "# 说明\n");
});
