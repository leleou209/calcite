import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { commanderReportPayload } from "../../packages/node-agent/src/commander-runtime.ts";
import {
  appendCommanderReport,
  commanderReportFile,
  formatCommanderReports,
  readCommanderReports,
} from "../../packages/node-agent/src/commander-report-store.ts";

test("下级 report 按 parentCommanderId 投递，父指挥官可读取并注入系统提示", () => {
  const workspace = mkdtempSync(join(tmpdir(), "calcite-commander-reports-"));
  try {
    const first = commanderReportPayload(
      {
        currentOrder: "搭建辖区",
        report: "第一阶段完成",
        status: "executing",
        goals: [{ id: "G1", title: "搭骨架", status: "done" }],
      },
      "C-01",
    )!;
    appendCommanderReport(workspace, {
      ...first,
      fromCommanderId: "C-01-01",
      graphId: "g-root",
      createdAt: 1,
    });
    const second = commanderReportPayload(
      { currentOrder: "搭建辖区", report: "验收完成", status: "done" },
      "C-01",
    )!;
    appendCommanderReport(workspace, {
      ...second,
      fromCommanderId: "C-01-02",
      graphId: "g-root",
      createdAt: 2,
    });
    appendCommanderReport(workspace, {
      ...second,
      parentCommanderId: "C-02",
      fromCommanderId: "C-02-01",
      graphId: "g-root",
      createdAt: 3,
    });

    const reports = readCommanderReports(workspace, "C-01");
    assert.deepEqual(reports.map((report) => report.fromCommanderId), ["C-01-01", "C-01-02"]);
    assert.equal(reports[0]?.report, "第一阶段完成");
    assert.equal(reports[1]?.status, "done");
    const prompt = formatCommanderReports(reports);
    assert.match(prompt, /下级指挥官报告/);
    assert.match(prompt, /C-01-01/);
    assert.match(prompt, /验收完成/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("坏行/无关 JSON 不阻断读取，limit 只保留最近报告", () => {
  const workspace = mkdtempSync(join(tmpdir(), "calcite-commander-reports-bad-"));
  try {
    const file = commanderReportFile(workspace);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, "not-json\n{\"foo\":1}\n", "utf8");
    for (let index = 0; index < 5; index += 1) {
      appendCommanderReport(workspace, {
        parentCommanderId: "C-01",
        fromCommanderId: `C-01-0${index + 1}`,
        graphId: "g-root",
        currentOrder: "order",
        report: `report-${index}`,
        status: "done",
        goals: [],
        createdAt: index,
      });
    }
    const reports = readCommanderReports(workspace, "C-01", 2);
    assert.deepEqual(reports.map((report) => report.report), ["report-3", "report-4"]);
    assert.equal(readCommanderReports(workspace, "").length, 0);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});