import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyParentOrder,
  commanderReportPayload,
  commanderRuntimeContract,
  extractParentOrder,
  mergeCommanderState,
  parseCommanderState,
  readCommanderState,
  resolveCommanderStartState,
  settleCommanderState,
  writeCommanderState,
} from "../../packages/node-agent/src/commander-runtime.ts";

test("parseCommanderState 解析 <commander_state> 标签并归一化 goal", () => {
  const parsed = parseCommanderState(
    [
      "已完成拆解。",
      "<commander_state>",
      JSON.stringify({
        currentOrder: "搭建验收流水线",
        goals: [
          { id: "G1", title: "定稿验收标准", status: "active" },
          { id: "G2", title: "实现自动验收", status: "未知" },
          { title: "缺 id 也能补" },
          "字符串目标也要收",
        ],
        plan: "先标准后实现",
        report: "",
        status: "planning",
        memory: "验收先写失败用例",
        mistakeBook: "不要跳过人工闸门",
      }),
      "</commander_state>",
    ].join("\n"),
  );
  assert.ok(parsed);
  assert.equal(parsed.currentOrder, "搭建验收流水线");
  assert.equal(parsed.status, "planning");
  assert.deepEqual(parsed.goals, [
    { id: "G1", title: "定稿验收标准", status: "active" },
    { id: "G2", title: "实现自动验收", status: "pending" },
    { id: "G3", title: "缺 id 也能补", status: "pending" },
    { id: "G4", title: "字符串目标也要收", status: "pending" },
  ]);
  assert.equal(parsed.memory, "验收先写失败用例");
  assert.equal(parsed.mistakeBook, "不要跳过人工闸门");
});

test("parseCommanderState 兼容 ```json 包裹与 commander_state 字段", () => {
  const parsed = parseCommanderState(
    [
      "```json",
      JSON.stringify({
        commander_state: {
          currentOrder: "修复视频预览",
          goals: [{ id: "G1", title: "复现", status: "done" }],
          status: "done",
          report: "已修复并实机验证",
        },
      }),
      "```",
    ].join("\n"),
  );
  assert.ok(parsed);
  assert.equal(parsed.currentOrder, "修复视频预览");
  assert.equal(parsed.status, "done");
  assert.equal(parsed.report, "已修复并实机验证");
});

test("parseCommanderState 忽略无关 JSON 与损坏状态块", () => {
  assert.equal(parseCommanderState("```json\n{\"foo\":1}\n```"), undefined);
  assert.equal(parseCommanderState("<commander_state>{bad json}</commander_state>"), undefined);
  assert.equal(parseCommanderState("普通输出"), undefined);
});

test("新 order 会清空上一轮 goals/plan/report，但保留经验与错题本", () => {
  const persisted = {
    currentOrder: "旧任务",
    goals: [{ id: "G1", title: "旧目标" }],
    plan: "旧计划",
    report: "旧报告",
    memory: "经验 A",
    mistakeBook: "错题 A",
    status: "done" as const,
  };
  const next = resolveCommanderStartState(persisted, {
    currentOrder: "新任务",
    memory: "经验 A\n经验 B",
  });
  assert.equal(next.currentOrder, "新任务");
  assert.deepEqual(next.goals, []);
  assert.equal(next.plan, "");
  assert.equal(next.report, "");
  assert.equal(next.status, "parsing_order");
  assert.equal(next.memory, "经验 A\n经验 B");
  assert.equal(next.mistakeBook, "错题 A");
});

test("同一 order 恢复持久状态，UI 空字段不覆盖历史", () => {
  const persisted = {
    currentOrder: "同一任务",
    goals: [{ id: "G1", title: "目标", status: "active" as const }],
    plan: "计划进行中",
    report: "",
    status: "executing" as const,
  };
  const next = resolveCommanderStartState(persisted, {
    currentOrder: "同一任务",
    plan: "",
    status: "idle",
  });
  assert.deepEqual(next.goals, persisted.goals);
  assert.equal(next.plan, "计划进行中");
  assert.equal(next.status, "executing");
});

test("settleCommanderState：有 report 自动 done，rework 不被覆盖", () => {
  assert.equal(
    settleCommanderState({ report: "完成报告", status: "executing" }, undefined).status,
    "done",
  );
  assert.equal(
    settleCommanderState({ report: "打回报告", status: "rework" }, { status: "rework" }).status,
    "rework",
  );
  assert.equal(
    settleCommanderState({ plan: "只做了计划" }, { status: "planning" }).status,
    "planning",
  );
});

test("有 report 但仍有未完成 goal 时不得自动 done", () => {
  const unfinished = settleCommanderState(
    {
      report: "已完成一部分",
      status: "executing",
      goals: [
        { id: "G1", title: "已完成", status: "done" },
        { id: "G2", title: "还没做", status: "active" },
      ],
    },
    undefined,
  );
  assert.equal(unfinished.status, "executing");

  const finished = settleCommanderState(
    {
      report: "全部完成",
      status: "reporting",
      goals: [{ id: "G1", title: "已完成", status: "done" }],
    },
    undefined,
  );
  assert.equal(finished.status, "done");
});

test("上级新 order 注入会重开 goal/plan/report，但保留经验与错题本", () => {
  const state = {
    currentOrder: "旧 order",
    goals: [{ id: "G1", title: "旧目标", status: "done" as const }],
    plan: "旧计划",
    report: "旧报告",
    status: "done" as const,
    memory: "经验 A",
    mistakeBook: "错题 A",
  };
  const next = applyParentOrder(state, "上级新 order");
  assert.equal(next.currentOrder, "上级新 order");
  assert.deepEqual(next.goals, []);
  assert.equal(next.plan, "");
  assert.equal(next.report, "");
  assert.equal(next.status, "parsing_order");
  assert.equal(next.memory, "经验 A");
  assert.equal(next.mistakeBook, "错题 A");

  const same = applyParentOrder(next, "上级新 order");
  assert.equal(same, next, "同一 order 必须保持原状态对象，支持续跑");
});

test("指挥官汇报载荷只向上级输出 report，且带状态与 goals", () => {
  assert.equal(commanderReportPayload({ report: "完成" }, undefined), undefined);
  assert.equal(commanderReportPayload({ report: "" }, "C-01"), undefined);
  const payload = commanderReportPayload(
    {
      currentOrder: "搭建流水线",
      report: "已完成并验证",
      status: "done",
      goals: [{ id: "G1", title: "验收", status: "done" }],
    },
    "C-01",
  );
  assert.deepEqual(payload, {
    parentCommanderId: "C-01",
    currentOrder: "搭建流水线",
    report: "已完成并验证",
    status: "done",
    goals: [{ id: "G1", title: "验收", status: "done" }],
  });
});

test("只从显式 <order> 或 order JSON 提取上级命令，普通数据边内容不误判", () => {
  assert.equal(extractParentOrder("普通产物文本"), undefined);
  assert.equal(extractParentOrder("<order>  搭建辖区验收流水线  </order>"), "搭建辖区验收流水线");
  assert.equal(
    extractParentOrder('```json\n{"order":"先修芯片代理，再做压力测试"}\n```'),
    "先修芯片代理，再做压力测试",
  );
  assert.equal(
    extractParentOrder('```json\n{"currentOrder":"下级返工"}\n```'),
    "下级返工",
  );
});

test("指挥官状态文件跨进程读写 roundtrip", () => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-commander-"));
  try {
    assert.equal(readCommanderState(dir), undefined);
    const state = {
      currentOrder: "持久化任务",
      goals: [{ id: "G1", title: "目标", status: "active" as const }],
      plan: "计划",
      status: "executing" as const,
      memory: "经验",
    };
    writeCommanderState(dir, state);
    const loaded = readCommanderState(dir);
    assert.equal(loaded?.currentOrder, "持久化任务");
    assert.equal(loaded?.status, "executing");
    assert.deepEqual(loaded?.goals, state.goals);
    assert.equal(loaded?.memory, "经验");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("运行时契约要求状态块且不覆盖已持久状态", () => {
  const state = {
    currentOrder: "任务 A",
    goals: [{ id: "G1", title: "目标 A", status: "active" as const }],
    plan: "计划 A",
    status: "executing" as const,
  };
  const contract = commanderRuntimeContract(state);
  assert.match(contract, /order → goal → plan → execute → report/);
  assert.match(contract, /<commander_state>/);
  assert.match(contract, /"currentOrder": "任务 A"/);
  assert.match(contract, /"title": "目标 A"/);
  assert.match(contract, /没有 report 不得标记 done/);
  const merged = mergeCommanderState(state, { report: "完成" });
  assert.equal(merged.plan, "计划 A");
  assert.equal(merged.report, "完成");
});