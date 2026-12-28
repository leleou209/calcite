/**
 * 测试床汇总报告生成器（Stage 0B / D-29 · Cycle 1 T03 强化版）。
 *
 * 将运行结果、点击覆盖统计、TB-01~TB-05 违规计数、失败截图与 Playwright trace 路径写入：
 *   `.calcite-work/testbed-runs/<runId>/summary.json`
 *   `.calcite-work/testbed-runs/<runId>/summary.md`
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GeometryAuditReport } from "../harness/geometry-audit.ts";
import type { WatchdogSummary } from "../harness/page-watchdog.ts";

export interface ReleaseGateSummaryInput {
  runId: string;
  runOutputDir: string;
  suite: string;
  browserLabel: string;
  startedAtIso: string;
  finishedAtIso: string;
  passed: boolean;
  watchdog: WatchdogSummary;
  geometry?: GeometryAuditReport;
  traces?: string[];
  notes?: string[];
}

export interface ReleaseGateSummaryPaths {
  jsonPath: string;
  markdownPath: string;
}

export function writeReleaseGateSummary(input: ReleaseGateSummaryInput): ReleaseGateSummaryPaths {
  mkdirSync(input.runOutputDir, { recursive: true });
  const tb05Count = input.geometry?.totalIssues ?? 0;

  const payload = {
    runId: input.runId,
    suite: input.suite,
    browserLabel: input.browserLabel,
    startedAt: input.startedAtIso,
    finishedAt: input.finishedAtIso,
    passed: input.passed,
    coverage: {
      clicksVerified: input.watchdog.clicksVerified,
      reloadsVerified: input.watchdog.reloadsVerified,
      expectedErrorsMatched: input.watchdog.expectedErrorsMatched,
    },
    detectors: {
      "TB-01": input.watchdog.tb01Count,
      "TB-02": input.watchdog.tb02Count,
      "TB-03": input.watchdog.tb03Count,
      "TB-04": input.watchdog.tb04Count,
      "TB-05": tb05Count,
    },
    screenshots: input.watchdog.screenshots,
    traces: input.traces ?? [],
    violations: input.watchdog.violations,
    geometry: input.geometry ?? null,
    notes: input.notes ?? [],
  };

  const jsonPath = join(input.runOutputDir, "summary.json");
  const markdownPath = join(input.runOutputDir, "summary.md");
  writeFileSync(jsonPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");

  const mdLines = [
    `# Calcite L3 Testbed Summary — ${input.suite}`,
    ``,
    `- **Run ID**: \`${input.runId}\``,
    `- **Result**: ${input.passed ? "PASS" : "FAIL"}`,
    `- **Browser**: \`${input.browserLabel}\``,
    `- **Window**: ${input.startedAtIso} → ${input.finishedAtIso}`,
    `- **Clicks Verified (TB-03)**: ${input.watchdog.clicksVerified}`,
    `- **Reloads Verified (TB-04)**: ${input.watchdog.reloadsVerified}`,
    `- **Expected Errors Matched**: ${input.watchdog.expectedErrorsMatched}`,
    ``,
    `## Detector Counts`,
    ``,
    `| Detector | Violations |`,
    `|---|---:|`,
    `| TB-01 (pageerror / console.error / crash / ErrorBoundary) | ${input.watchdog.tb01Count} |`,
    `| TB-02 (HTTP >= 400 / requestfailed / RPC error / raw error strings) | ${input.watchdog.tb02Count} |`,
    `| TB-03 (dead button / double-click reentry) | ${input.watchdog.tb03Count} |`,
    `| TB-04 (hard reload persistence) | ${input.watchdog.tb04Count} |`,
    `| TB-05 (viewport geometry / occlusion / broken media) | ${tb05Count} |`,
    ``,
  ];

  if (input.geometry) {
    mdLines.push(`## TB-05 Geometry Findings`, ``);
    for (const r of input.geometry.results) {
      mdLines.push(
        `- **${r.viewport}** (${r.width}×${r.height}): scrollW=${r.scrollWidth}/${r.clientWidth}, topbar=${
          r.topbarScrollWidth ?? "n/a"
        }/${r.topbarClientWidth ?? "n/a"}, buttons=${r.buttonsChecked}, portals=${r.portalsChecked}, images=${
          r.imagesChecked
        }, issues=${r.issues.length}`,
      );
      for (const issue of r.issues) {
        mdLines.push(`  - [${issue.kind}] ${issue.message}`);
      }
    }
    mdLines.push(``);
  }

  if (input.watchdog.violations.length > 0) {
    mdLines.push(`## Watchdog Violations`, ``);
    for (const v of input.watchdog.violations) {
      mdLines.push(`- [${v.detector}/${v.kind}] ${v.message}`);
    }
    mdLines.push(``);
  }

  if (input.watchdog.screenshots.length > 0) {
    mdLines.push(`## Screenshots`, ``);
    for (const s of input.watchdog.screenshots) {
      mdLines.push(`- \`${s}\``);
    }
    mdLines.push(``);
  }

  if (input.traces && input.traces.length > 0) {
    mdLines.push(`## Playwright Traces`, ``);
    for (const tr of input.traces) {
      mdLines.push(`- \`${tr}\``);
    }
    mdLines.push(``);
  }

  if (input.notes && input.notes.length > 0) {
    mdLines.push(`## Notes`, ``);
    for (const n of input.notes) {
      mdLines.push(`- ${n}`);
    }
    mdLines.push(``);
  }

  writeFileSync(markdownPath, `${mdLines.join("\n")}\n`, "utf8");
  return { jsonPath, markdownPath };
}
