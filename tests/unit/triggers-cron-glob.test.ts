/**
 * Wave 28 · 触发器与定时任务纯逻辑单测：
 * 1. Cron 5 段解析、宏展开、IANA 时区换算、Vixie DOM+DOW OR 语义与非法表达式报错；
 * 2. Interval / Once 定时计算与 previewSchedule；
 * 3. Glob 匹配与内核硬排除防自触发环；
 * 4. 全工作区按触发对象所属单位文件夹聚合（groupTriggersByUnit）同源确定性。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCanvasTriggerId,
  groupTriggersByUnit,
  parseCanvasTriggerId,
  type WorkspaceTriggerItem,
} from "@calcite/contract";
import {
  describeSchedule,
  HARD_EXCLUDED_GLOBS,
  isHardExcludedPath,
  matchGlob,
  matchesWatchFilter,
  nextCronTime,
  parseCronExpression,
  previewSchedule,
  validateCronExpression,
} from "@calcite/daemon";

test("Cron 解析：标准 5 段、步长、区间、名称与宏", () => {
  const c1 = parseCronExpression("*/15 9-17 * * MON-FRI");
  assert.deepEqual([...c1.minutes].sort((a, b) => a - b), [0, 15, 30, 45]);
  assert.equal(c1.hours.has(9), true);
  assert.equal(c1.hours.has(17), true);
  assert.equal(c1.hours.has(18), false);
  assert.deepEqual([...c1.daysOfWeek].sort((a, b) => a - b), [1, 2, 3, 4, 5]);

  const c2 = parseCronExpression("@daily");
  assert.equal(c2.expression, "0 0 * * *");
  assert.deepEqual([...c2.minutes], [0]);
  assert.deepEqual([...c2.hours], [0]);

  const c3 = parseCronExpression("0 8 * * 5-7");
  assert.deepEqual([...c3.daysOfWeek].sort((a, b) => a - b), [0, 5, 6]);
});

test("Cron 非法表达式 fail-loud 拒绝", () => {
  for (const bad of ["", "* * *", "60 * * * *", "0 25 * * *", "0 9 * * */0", "0 9 32 * *"]) {
    const res = validateCronExpression(bad);
    assert.equal(res.ok, false, `非法 Cron 应被拒绝：${bad}`);
  }
});

test("Cron 时区换算：Asia/Shanghai 09:00 精确等于 UTC 01:00", () => {
  const base = Date.parse("2026-12-18T00:00:00.000Z");
  const shanghaiNext = nextCronTime("0 9 * * *", base, "Asia/Shanghai");
  const utcNext = nextCronTime("0 9 * * *", base, "UTC");
  assert.equal(shanghaiNext, Date.parse("2026-12-18T01:00:00.000Z"));
  assert.equal(utcNext, Date.parse("2026-12-18T09:00:00.000Z"));
});

test("previewSchedule：支持 cron / interval / once 并给出可读中英摘要", () => {
  const now = Date.parse("2026-12-18T00:00:00.000Z");
  const p1 = previewSchedule({ mode: "cron", cron: "0 9 * * *", timezone: "UTC" }, 3, now);
  assert.equal(p1.valid, true);
  assert.equal(p1.nextRuns.length, 3);
  assert.equal(p1.nextRuns[0], Date.parse("2026-12-18T09:00:00.000Z"));
  assert.equal(p1.nextRuns[1], Date.parse("2026-12-19T09:00:00.000Z"));
  assert.match(p1.descriptionZh ?? "", /每日 09:00/);

  const p2 = previewSchedule({ mode: "interval", intervalSec: 300 }, 2, now);
  assert.equal(p2.valid, true);
  assert.deepEqual(p2.nextRuns, [now + 300_000, now + 600_000]);
  assert.equal(describeSchedule({ mode: "interval", intervalSec: 300 }).zh, "每 5 分钟");

  const badInterval = previewSchedule({ mode: "interval", intervalSec: 3 }, 2, now);
  assert.equal(badInterval.valid, false);

  const p3 = previewSchedule({ mode: "once", onceAtIso: "2026-12-19T08:00:00.000Z" }, 3, now);
  assert.equal(p3.valid, true);
  assert.deepEqual(p3.nextRuns, [Date.parse("2026-12-19T08:00:00.000Z")]);
});

test("Glob 匹配与内核硬排除：.calcite / .git / node_modules / 临时文件永不触发", () => {
  assert.ok(HARD_EXCLUDED_GLOBS.length >= 10);
  assert.equal(matchGlob("**/*.md", "docs/notes/hello.md"), true);
  assert.equal(matchGlob("inbox/*.json", "inbox/order.json"), true);
  assert.equal(matchGlob("inbox/*.json", "inbox/sub/order.json"), false);

  assert.equal(isHardExcludedPath(".calcite/automations/state.json"), true);
  assert.equal(isHardExcludedPath(".git/index"), true);
  assert.equal(isHardExcludedPath("node_modules/pkg/index.js"), true);
  assert.equal(isHardExcludedPath("docs/~$report.docx"), true);
  assert.equal(isHardExcludedPath("data/draft.tmp"), true);

  assert.equal(matchesWatchFilter(".calcite/graphs/main/graph.json", ["**/*"], []), false);
  assert.equal(matchesWatchFilter("inbox/task.md", ["**/*.md"], ["inbox/ignore/**"]), true);
  assert.equal(matchesWatchFilter("inbox/ignore/a.md", ["**/*.md"], ["inbox/ignore/**"]), false);
});

test("groupTriggersByUnit：全工作区跨图谱 + 画布节点 + 独立任务 + AI 助手 + 孤儿精准按单位分文件夹", () => {
  const cid = buildCanvasTriggerId("g_alpha", "n_trig_1");
  assert.equal(cid, "node:g_alpha:n_trig_1");
  assert.deepEqual(parseCanvasTriggerId(cid), { graphId: "g_alpha", nodeUid: "n_trig_1" });
  assert.equal(parseCanvasTriggerId("task_123"), undefined);

  const mkItem = (partial: Partial<WorkspaceTriggerItem> & Pick<WorkspaceTriggerItem, "id" | "name" | "source" | "kind" | "enabled" | "target">): WorkspaceTriggerItem => ({
    concurrencyPolicy: "skip",
    onFailure: "notify",
    unitType: "graph",
    unitId: "",
    unitName: "",
    runtime: { status: partial.enabled ? "armed" : "paused", activeFireCount: 0, queuedCount: 0, totalFireCount: 0, consecutiveFailures: 0 },
    ...partial,
  });

  const items: WorkspaceTriggerItem[] = [
    mkItem({
      id: "task_alpha_nightly",
      name: "夜间巡检任务",
      source: "standalone",
      kind: "schedule",
      enabled: true,
      target: { kind: "graph_run", graphId: "g_alpha" },
    }),
    mkItem({
      id: cid,
      name: "画布定时入口",
      source: "canvas_node",
      graphId: "g_alpha",
      nodeUid: "n_trig_1",
      kind: "schedule",
      enabled: true,
      target: { kind: "graph_run", graphId: "g_alpha", entryNodeUid: "n_trig_1" },
    }),
    mkItem({
      id: "task_ai_brief",
      name: "助手晨报",
      source: "standalone",
      kind: "schedule",
      enabled: true,
      target: { kind: "assistant_message", promptTemplate: "汇报进展" },
    }),
    mkItem({
      id: "task_gov_audit",
      name: "每周治理审计",
      source: "standalone",
      kind: "schedule",
      enabled: false,
      target: { kind: "governance_start", objectiveTemplate: "审计仓库" },
    }),
    mkItem({
      id: "task_orphan",
      name: "旧图遗留任务",
      source: "standalone",
      kind: "webhook",
      enabled: false,
      target: { kind: "graph_run", graphId: "g_deleted" },
    }),
  ];

  const folders = groupTriggersByUnit(items, [
    { graphId: "g_alpha", name: "研发主流水线" },
    { graphId: "g_beta", name: "文档产线" },
  ]);

  assert.equal(folders.length, 3);
  assert.equal(folders[0]!.unitType, "graph");
  assert.equal(folders[0]!.unitId, "g_alpha");
  assert.equal(folders[0]!.unitName, "研发主流水线");
  assert.equal(folders[0]!.totalCount, 2);
  assert.equal(folders[0]!.enabledCount, 2);
  // 同文件夹内画布节点排在独立任务之前
  assert.equal(folders[0]!.items[0]!.source, "canvas_node");
  assert.equal(folders[0]!.items[1]!.source, "standalone");

  assert.equal(folders[1]!.unitType, "assistant");
  assert.equal(folders[1]!.totalCount, 2);
  assert.equal(folders[1]!.enabledCount, 1);

  assert.equal(folders[2]!.unitType, "orphan");
  assert.equal(folders[2]!.totalCount, 1);
});
