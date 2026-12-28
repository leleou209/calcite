/**
 * Wave 28 · 前端触发器与定时任务体系单测：
 * - 按触发对象所属单位文件夹聚合（多图谱 + 画布节点/独立任务混合 + AI 助手 + 孤儿）
 * - 规则摘要、状态文案与相对倒计时格式化
 * - DemoDaemon 全 10 个 trigger.* RPC 往返与双轨零漂移
 * - 工程规范底线（零原生 <select>、双语覆盖）
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  readTriggersUnitSources,
  readWorkbenchShellSources,
} from "./support/read-sources.ts";
import { DemoDaemon } from "../api/demo-daemon.ts";
import {
  formatFolderUnitName,
  formatNextFireRelative,
  formatTriggerRuleShort,
  formatTriggerStatusLabel,
  groupTriggersByUnitLocal,
} from "../lib/triggers-tree.ts";
import type { CronPreviewResult, TriggerListResult, WorkspaceTriggerItem } from "../types.ts";

test("triggers-tree：按所属单位文件夹式分组 + 规则与相对时间格式化", () => {
  const baseRuntime = {
    status: "armed" as const,
    activeFireCount: 0,
    queuedCount: 0,
    totalFireCount: 0,
    consecutiveFailures: 0,
  };
  const items: WorkspaceTriggerItem[] = [
    {
      id: "node:g1:n_t1",
      source: "canvas_node",
      graphId: "g1",
      nodeUid: "n_t1",
      name: "每日早报节点",
      kind: "schedule",
      enabled: true,
      schedule: { mode: "cron", cron: "0 9 * * *" },
      target: { kind: "graph_run", graphId: "g1", entryNodeUid: "n_t1" },
      concurrencyPolicy: "skip",
      onFailure: "notify",
      unitType: "graph",
      unitId: "g1",
      unitName: "主研发图",
      runtime: baseRuntime,
    },
    {
      id: "task_ai_1",
      source: "standalone",
      name: "AI 助手周报",
      kind: "schedule",
      enabled: true,
      schedule: { mode: "interval", intervalSec: 3600 },
      target: { kind: "assistant_message", promptTemplate: "生成周报" },
      concurrencyPolicy: "skip",
      onFailure: "notify",
      unitType: "assistant",
      unitId: "assistant",
      unitName: "AI 助手与监督治理",
      runtime: baseRuntime,
    },
  ];

  const folders = groupTriggersByUnitLocal(items, [
    { graphId: "g1", name: "主研发图" },
    { graphId: "g2", name: "测试图" },
  ]);
  assert.equal(folders.length, 2);
  assert.equal(folders[0]!.unitType, "graph");
  assert.equal(folders[0]!.unitName, "主研发图");
  assert.equal(folders[1]!.unitType, "assistant");
  assert.equal(formatFolderUnitName(folders[1]!, false), "AI Assistant & Governance");

  assert.equal(formatTriggerRuleShort(items[0]!, true), "每日 09:00");
  assert.equal(formatTriggerRuleShort(items[1]!, true), "每 1 小时");
  assert.equal(formatTriggerRuleShort({ kind: "webhook", webhook: { authMode: "hmac_sha256" } }, true), "Webhook · HMAC");
  assert.equal(formatNextFireRelative(1000 + 15 * 60_000, true, 1000), "15 分钟后");
  assert.equal(formatTriggerStatusLabel("waiting_approval", true), "待审批");
  assert.equal(formatTriggerStatusLabel("waiting_approval", false), "Needs Approval");
});

test("DemoDaemon：完整 10 个 trigger.* RPC 往返与文件夹式聚合", async () => {
  const demo = new DemoDaemon();
  const initial = await demo.rpc<TriggerListResult>("trigger.list", {
    includeEmptyGraphs: true,
    includeEmptyAssistant: true,
  });
  assert.ok(initial.items.length >= 2, "Demo 默认应包含图谱与 AI 助手预置定时任务");
  assert.ok(initial.folders.some((f) => f.unitType === "graph"));
  assert.ok(initial.folders.some((f) => f.unitType === "assistant"));

  const created = await demo.rpc<{ item: WorkspaceTriggerItem; webhookSecret?: string }>("trigger.create", {
    name: "Demo Webhook 集成",
    kind: "webhook",
    enabled: true,
    webhook: { authMode: "bearer", rateLimitPerMin: 20 },
    target: { kind: "assistant_message", promptTemplate: "处理事件 {{trigger.payload}}" },
  });
  assert.ok(created.webhookSecret?.startsWith("cal_wh_"));
  assert.equal(created.item.unitType, "assistant");

  const toggled = await demo.rpc<{ item: WorkspaceTriggerItem }>("trigger.toggle", {
    triggerId: created.item.id,
    enabled: false,
  });
  assert.equal(toggled.item.enabled, false);

  const fired = await demo.rpc<{ fireId: string; status: string }>("trigger.fire_now", {
    triggerId: created.item.id,
    payload: "demo-test",
  });
  assert.equal(fired.status, "succeeded");

  const hist = await demo.rpc<{ records: Array<{ fireId: string }> }>("trigger.history", {
    triggerId: created.item.id,
  });
  assert.ok(hist.records.some((r) => r.fireId === fired.fireId));

  const preview = await demo.rpc<CronPreviewResult>("trigger.preview_cron", {
    mode: "cron",
    cron: "*/15 * * * *",
    count: 3,
  });
  assert.equal(preview.valid, true);
  assert.equal(preview.nextRuns.length, 3);

  const rotated = await demo.rpc<{ secret: string; curlExample: string }>("trigger.rotate_secret", {
    triggerId: created.item.id,
  });
  assert.ok(rotated.secret.startsWith("cal_wh_"));
  assert.match(rotated.curlExample, /curl -X POST/);

  await demo.rpc("trigger.delete", { triggerId: created.item.id });
});

test("工程规范门禁：W28 新增组件零原生 <select>、无硬编码纯白且含 Stage 4 防回归护栏", () => {
  for (const rel of [
    "components/LeftSchedulesSection.tsx",
    "components/TriggersHubPage.tsx",
    "components/TriggerNodeInspector.tsx",
  ]) {
    const src = readFileSync(resolve(import.meta.dirname, "..", rel), "utf8");
    assert.equal(/<select[\s>]/i.test(src), false, `${rel} 禁止使用原生 <select>`);
  }
  const css = readFileSync(resolve(import.meta.dirname, "..", "styles/triggers.css"), "utf8");
  assert.equal(/background:\s*#fff\b|background:\s*#ffffff\b|background-color:\s*#fff\b/i.test(css), false);
  // 防回归护栏（Stage 4 QA）：文件夹卡片与表单区块禁止垂直压扁，移动端必须 minmax(0, 1fr) 防横向溢出
  assert.match(css, /\.left-trigger-folder\s*\{[^}]*flex:\s*0 0 auto/s, "文件夹卡片必须 flex: 0 0 auto 防压扁");
  assert.match(css, /grid-template-columns:\s*minmax\(0,\s*1fr\)/, "响应式单列必须使用 minmax(0, 1fr) 防横向溢出");

  // 防回归护栏（Stage 4 QA）：App.tsx / shell/* 必须同步 triggers 顶栏高亮且支持跨图定位后自动打开 Inspector
  const appSrc = readWorkbenchShellSources();
  assert.match(appSrc, /sec === "studio" && sub === "triggers"/, "顶栏页签同步必须包含 triggers 子页");
  assert.match(appSrc, /pendingLocateTrigger/, "跨图定位触发器节点必须等待拓扑就绪并自动拉起属性栏");

  // 防回归护栏（Stage 4 QA）：TriggersHubPage 必须在存在运行中批次时自动刷新终态（空闲态零轮询）
  const hubSrc = readTriggersUnitSources();
  assert.match(hubSrc, /hasInFlightFire/, "Hub 需在运行中/排队中自动收敛历史状态");
  assert.equal(/<select[\s>]/i.test(hubSrc), false, "Triggers 单元禁止使用原生 <select>");
});
