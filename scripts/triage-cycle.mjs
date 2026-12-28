#!/usr/bin/env node
/**
 * 方解石（Calcite）3 天发布周期 · Day 1 Issue 收集与分诊脚本（不绑定任何特定 Agent）。
 *
 * 用法：
 *   node scripts/triage-cycle.mjs                     # 拉取 GitHub 未关闭 Issue，生成 docs/cycles/cycle-YYYYMMDD.md
 *   node scripts/triage-cycle.mjs --offline           # 无网络 / 未登录 gh 时，生成离线周期看板模板
 *   node scripts/triage-cycle.mjs --dry-run           # 仅打印预览，不写磁盘
 *   node scripts/triage-cycle.mjs --force             # 覆盖当天已存在的周期看板
 *   node scripts/triage-cycle.mjs --days=3            # 标记近 N 天新增条目（默认 3）
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const argv = process.argv.slice(2);
const offline = argv.includes("--offline");
const dryRun = argv.includes("--dry-run");
const force = argv.includes("--force");
const daysRaw = argv.find((a) => a.startsWith("--days="))?.slice("--days=".length);
const windowDays = daysRaw && Number.isFinite(Number(daysRaw)) && Number(daysRaw) > 0 ? Math.floor(Number(daysRaw)) : 3;

function formatDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatDateCompact(d) {
  return formatDate(d).replace(/-/g, "");
}

function readDesktopVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "apps", "desktop", "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function suggestNextPatchVersion(ver) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(ver);
  if (!m) return `${ver}-next`;
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}

function checkUpstreamCadenceReminder(now) {
  const ledgerPath = join(REPO_ROOT, "docs", "UPSTREAM_TRACKING.md");
  if (!existsSync(ledgerPath)) return { due: true, reason: "未找到 docs/UPSTREAM_TRACKING.md" };
  const text = readFileSync(ledgerPath, "utf8");
  const dates = [...text.matchAll(/\|\s*(\d{4}-\d{2}-\d{2})\s*\|/g)].map((m) => m[1]);
  if (dates.length === 0) return { due: true, reason: "台账暂无历史巡检日期" };
  const latest = dates.sort().at(-1);
  const diffDays = Math.floor((now.getTime() - new Date(`${latest}T00:00:00Z`).getTime()) / (24 * 3600 * 1000));
  return {
    due: diffDays >= 9,
    lastDate: latest,
    diffDays,
    reason:
      diffDays >= 9
        ? `距上次上游台账记录 (${latest}) 已过 ${diffDays} 天（>= 9 天），建议本周期 Day 1 运行 pnpm upstream:check -- --tier=1`
        : `距上次上游记录 (${latest}) 仅 ${Math.max(0, diffDays)} 天，本周期可跳过 Tier 1 升版，仅保持离线基线绿灯`,
  };
}

function fetchOpenGithubIssues() {
  if (offline) return { ok: false, source: "offline", issues: [], note: "已指定 --offline，跳过 GitHub 拉取" };
  try {
    const out = execFileSync(
      "gh",
      [
        "issue",
        "list",
        "--state",
        "open",
        "--limit",
        "100",
        "--json",
        "number,title,labels,createdAt,updatedAt,url,body",
      ],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 15_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    const parsed = JSON.parse(out);
    return { ok: true, source: "github", issues: Array.isArray(parsed) ? parsed : [], note: "" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      source: "gh-unavailable",
      issues: [],
      note: `无法通过 gh CLI 拉取 GitHub Issues（${msg.split(/\r?\n/)[0]}），已自动回落为离线模板`,
    };
  }
}

function classifyIssue(issue) {
  const labels = (issue.labels ?? []).map((l) => String(l.name ?? "").toLowerCase());
  const hay = `${issue.title ?? ""} ${issue.body ?? ""} ${labels.join(" ")}`.toLowerCase();
  if (labels.includes("p0") || /\bp0\b|崩溃|crash|数据丢失|data loss|无法安装|nsis error|白屏/.test(hay)) return "P0";
  if (labels.includes("upstream") || /\bpi-coding-agent\b|\bpi-ai\b|\bcua-driver\b|上游升级/.test(hay)) return "UPSTREAM";
  if (labels.includes("enhancement") || labels.includes("feature") || /^\[feature\]/i.test(issue.title ?? "")) return "FEATURE";
  if (labels.includes("p1") || /\bp1\b|阻塞|黑屏|失效|报错/.test(hay)) return "P1";
  return "P2";
}

function formatIssueLine(issue, cutoffMs) {
  const createdMs = Date.parse(issue.createdAt ?? "") || 0;
  const recentTag = createdMs >= cutoffMs ? " `NEW`" : "";
  const labelText = (issue.labels ?? []).map((l) => l.name).filter(Boolean).join(", ");
  const suffix = labelText ? ` [${labelText}]` : "";
  return `- [ ] #${issue.number} ${issue.title}${recentTag}${suffix} — ${issue.url}`;
}

function main() {
  const now = new Date();
  const today = formatDate(now);
  const compact = formatDateCompact(now);
  const shipDate = formatDate(new Date(now.getTime() + 2 * 24 * 3600 * 1000));
  const currentVersion = readDesktopVersion();
  const targetVersion = suggestNextPatchVersion(currentVersion);
  const cutoffMs = now.getTime() - windowDays * 24 * 3600 * 1000;

  const upstreamReminder = checkUpstreamCadenceReminder(now);
  const fetched = fetchOpenGithubIssues();

  const buckets = { P0: [], P1: [], P2: [], FEATURE: [], UPSTREAM: [] };
  for (const issue of fetched.issues) {
    buckets[classifyIssue(issue)].push(issue);
  }

  const renderBucket = (items, emptyHint) =>
    items.length > 0 ? items.map((i) => formatIssueLine(i, cutoffMs)).join("\n") : `- （${emptyHint}）`;

  const markdown = [
    `# 3 天发布周期看板 · Cycle ${compact}（目标版本 \`v${targetVersion}\`）`,
    "",
    `- **周期窗口**：${today}（Day 1）→ ${shipDate}（Day 3 发版）`,
    `- **基线版本**：\`v${currentVersion}\` → 目标 \`v${targetVersion}\``,
    `- **数据来源**：${fetched.ok ? `GitHub Open Issues（共 ${fetched.issues.length} 条，近 ${windowDays} 天标 \`NEW\`）` : fetched.note}`,
    `- **上游巡检提示**：${upstreamReminder.reason}`,
    `- **操作规范**：[docs/MAINTENANCE_AND_RELEASE_PLAYBOOK.md](../MAINTENANCE_AND_RELEASE_PLAYBOOK.md)`,
    "",
    "---",
    "",
    "## 1. P0 · 必须本期修复（崩溃 / 安装失败 / 数据丢失 / 主流程阻断）",
    renderBucket(buckets.P0, "暂无 P0 Issue；如有紧急反馈请手动补充"),
    "",
    "## 2. P1 · 核心缺陷优先纳入",
    renderBucket(buckets.P1, "暂无 P1 Issue"),
    "",
    "## 3. P2 · 体验微调与次要修复（按容量择优纳入，超容顺延下周期）",
    renderBucket(buckets.P2, "暂无 P2 Issue"),
    "",
    "## 4. 功能建议与体验增量（精选 1–2 项，禁止临发版前扩 scope）",
    renderBucket(buckets.FEATURE, "暂无新增功能建议"),
    "",
    "## 5. 上游跟进项（仅 Tier 1，参考 `docs/UPSTREAM_TRACKING.md`）",
    renderBucket(buckets.UPSTREAM, upstreamReminder.due ? "建议执行 `pnpm upstream:check -- --tier=1` 评估 Pi / CUA / Electron" : "本周期无计划内上游升版"),
    "",
    "---",
    "",
    "## 6. Day 3 发版验收清单（全绿后才允许推送）",
    "",
    "- [ ] 已为所有本期修复补充最小回归测试（unit / integration / testbed）",
    "- [ ] 已将本期变更归档到 `CHANGELOG.md` 的 `## [" + targetVersion + "]`",
    "- [ ] 已更新 `apps/desktop/package.json` 版本号为 `" + targetVersion + "`",
    "- [ ] 已通过全量发版门禁：`node scripts/run-gates.mjs --tier=release`",
    "- [ ] 已通过安全打包与 NSIS 向导冒烟：`pnpm release:pack`",
    "- [ ] 已通过发布预演并正式推送：`pnpm release:publish` → `node scripts/release-publish.mjs --execute`",
    "- [ ] 已在关闭的 Issue 下回复版本号与 Release 下载链接",
    "",
  ].join("\n");

  const outDir = join(REPO_ROOT, "docs", "cycles");
  const outFile = join(outDir, `cycle-${compact}.md`);

  if (dryRun) {
    console.log(`[cycle:triage] --dry-run target=${outFile}`);
    console.log(markdown);
    return;
  }

  mkdirSync(outDir, { recursive: true });
  if (existsSync(outFile) && !force) {
    console.log(`[cycle:triage] 看板已存在：${outFile}（如需覆盖请追加 --force）`);
    return;
  }
  writeFileSync(outFile, markdown, "utf8");
  console.log(`[cycle:triage] 已生成 3 天周期看板：${outFile}`);
}

main();
