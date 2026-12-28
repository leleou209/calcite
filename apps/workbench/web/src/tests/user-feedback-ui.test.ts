/**
 * 用户反馈 UI 升级回归测试（Items ⑤ / ⑥ / ⑦ UI）：
 * - Item ⑥：RunHistory 从 server.runSummaries 同步冷启，无 1 秒空态闪现、无 N+1 run.view 瀑布；
 * - Item ⑦ UI：RunKind（正式运行 / 测试试跑 / 子流程试跑）在 RunHistory 与 Artifacts 双端分类筛选与胶囊标识；
 * - Item ⑤：画布右键「问 AI 助手 / 打开 AI 助手」+ 助手侧栏自定义视口防裁切右键菜单。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  readAssistantUnitSources,
  readCanvasUnitSources,
  readWorkbenchStylesBundle,
} from "./support/read-sources.ts";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { normalizeRunSummary } from "../lib/graph-ops.ts";
import { normalizeRunSummary as normalizeRunSummaryFromTransport } from "../api/transport.ts";
import { inferRunKind, RUN_KIND_META } from "../lib/ui-labels.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webSrc = resolve(__dirname, "..");
const read = (rel: string): string => readFileSync(resolve(webSrc, rel), "utf8");

test("Item ⑦：inferRunKind 与 RUN_KIND_META 精确区分正式运行 / 测试试跑 / 子流程试跑（兼容新旧数据）", () => {
  assert.deepEqual(RUN_KIND_META.production, { label: "正式运行", short: "正式", tone: "prod" });
  assert.deepEqual(RUN_KIND_META.trial, { label: "测试试跑", short: "试跑", tone: "trial" });
  assert.deepEqual(RUN_KIND_META.chamber_test, { label: "子流程试跑", short: "子试跑", tone: "chamber" });

  // 显式 runKind 字段优先
  assert.equal(inferRunKind({ runKind: "production" }), "production");
  assert.equal(inferRunKind({ runKind: "trial" }), "trial");
  assert.equal(inferRunKind({ runKind: "chamber_test" }), "chamber_test");

  // 子流程试跑多信号兜底（含旧版 __ch_ 命名与子流程内部 parentRun）
  assert.equal(inferRunKind({ chamberTest: true }), "chamber_test");
  assert.equal(inferRunKind({ chamberPath: ["n_chamber_1"] }), "chamber_test");
  assert.equal(inferRunKind({ parentRun: { runId: "run_parent", nodeUid: "n_chamber_1" } }), "chamber_test");
  assert.equal(inferRunKind({ graphId: "g_main__ch_n_chamber_1" }), "chamber_test");
  assert.equal(inferRunKind({ runId: "run__ch_inner_1" }), "chamber_test");

  // 测试试跑：targetMode 或 target.mode !== "full"
  assert.equal(inferRunKind({ targetMode: "single" }), "trial");
  assert.equal(inferRunKind({ targetMode: "downstream" }), "trial");
  assert.equal(inferRunKind({ target: { mode: "from_node" } }), "trial");

  // 正式运行：full 或无局部/室标记
  assert.equal(inferRunKind({ targetMode: "full", graphId: "g_main", runId: "run_100" }), "production");
  assert.equal(inferRunKind({ target: { mode: "full" } }), "production");
  assert.equal(inferRunKind({}), "production");
});

test("Item ⑦：normalizeRunSummary 完整透传 runKind / targetMode / chamberPath / chamberTest / parentRun / rootGraphId", () => {
  assert.equal(normalizeRunSummary, normalizeRunSummaryFromTransport);

  const normalized = normalizeRunSummary({
    runId: "run_ch_1",
    graphId: "g_main__ch_sub",
    goal: { text: "室节点单测" },
    status: "completed",
    costUsd: 0.042,
    createdAt: 1000,
    updatedAt: 2000,
    runKind: "chamber_test",
    targetMode: "single",
    chamberPath: ["n_ch_outer", "n_ch_inner"],
    chamberGraphId: "g_main__ch_sub",
    chamberTest: true,
    parentRun: { runId: "run_parent_1", nodeUid: "n_ch_outer" },
    rootGraphId: "g_main",
  });

  assert.equal(normalized.runId, "run_ch_1");
  assert.equal(normalized.goal, "室节点单测");
  assert.equal(normalized.costUsd, 0.042);
  assert.equal(normalized.runKind, "chamber_test");
  assert.equal(normalized.targetMode, "single");
  assert.deepEqual(normalized.chamberPath, ["n_ch_outer", "n_ch_inner"]);
  assert.equal(normalized.chamberGraphId, "g_main__ch_sub");
  assert.equal(normalized.chamberTest, true);
  assert.deepEqual(normalized.parentRun, { runId: "run_parent_1", nodeUid: "n_ch_outer" });
  assert.equal(normalized.rootGraphId, "g_main");

  // 兼容旧版嵌套 target.mode
  const legacyTrial = normalizeRunSummary({
    runId: "run_trial_legacy",
    graphId: "g_main",
    status: "completed",
    target: { mode: "single" },
    updatedAt: 3000,
  });
  assert.equal(legacyTrial.targetMode, "single");
  assert.equal(inferRunKind(legacyTrial), "trial");
});

test("Item ⑥ + ⑦：RunHistory 同步预置 server.runSummaries、零 N+1 run.view 瀑布、保留缓存并渲染类型筛选与徽章", () => {
  const runHistoryBlock = read("features/runs/tabs/RunHistoryTab.tsx");
  assert.ok(runHistoryBlock.length > 200, "应定位到 RunHistory 组件源码");

  // 同步由 props.server.runSummaries 初始化，避免 1 秒空态闪现
  assert.match(runHistoryBlock, /useState<RunSummary\[\]>\(\(\) => sortRunSummariesDesc\(props\.server\.runSummaries\)\)/);
  assert.doesNotMatch(runHistoryBlock, /useState<Array<ReturnType<typeof normalizeRunSummary>>>\(\[\]\)/);

  // run.list 副作用内严禁再出现 N+1 的 run.view 瀑布或 catch 清空为 []
  const listEffectMatch = runHistoryBlock.match(/rpc<unknown\[\]>\("run\.list"[\s\S]*?\}\);/);
  assert.ok(listEffectMatch, "RunHistory 应调用单次 run.list");
  assert.doesNotMatch(listEffectMatch[0], /run\.view/, "run.list 拉取阶段严禁 N+1 逐条调用 run.view");
  assert.doesNotMatch(listEffectMatch[0], /setRuns\(\[\]\)/, "瞬时异常严禁清空已有运行记录缓存");

  // 加载态与空态区分 + 分类筛选条 + 类型列胶囊
  assert.match(runHistoryBlock, /正在加载运行记录…/);
  assert.match(runHistoryBlock, /!loading && filteredRuns\.length === 0/);
  assert.match(runHistoryBlock, /data-testid="history-kind-filter"/);
  assert.match(runHistoryBlock, /<th>类型<\/th>/);
  assert.match(runHistoryBlock, /className=\{`run-kind-pill \$\{meta\.tone\}`\}/);
  assert.match(runHistoryBlock, /室内部/);
});

test("Item ⑦：Artifacts 具备左侧类型筛选条、分类前缀选项、自动对齐选中项与 RunKind 胶囊", () => {
  const artifactsBlock = [
    read("features/runs/tabs/RunArtifactsTab.tsx"),
    read("features/runs/tabs/RunArtifactPreview.tsx"),
  ].join("\n");
  assert.ok(artifactsBlock.length > 200, "应定位到 Artifacts 组件源码");

  assert.match(artifactsBlock, /data-testid="artifacts-kind-filter"/);
  assert.match(artifactsBlock, /data-testid="artifact-header-kind-pill"/);
  assert.match(artifactsBlock, /data-testid="artifact-run-info-bar"/);
  assert.match(artifactsBlock, /testId="artifact-run-select"/);
  assert.match(artifactsBlock, /`\[\$\{kindLabel\}\] \$\{formatRunDisplayName/);
  assert.match(artifactsBlock, /className=\{`run-kind-pill \$\{selectedRunKindMeta\.tone\}`\}/);
  assert.match(artifactsBlock, /filteredRuns\.some\(\(run\) => run\.runId === selectedRunId\)/);
});

test("Item ⑤：CanvasContextMenu 与 FlowCanvas 接入问 AI 助手入口；AssistantDrawer 接入自定义视口防裁切右键菜单", () => {
  const ctxMenuSrc = read("components/CanvasContextMenu.tsx");
  assert.match(ctxMenuSrc, /onAskAssistant\?:\s*\(nodeUid\?: string\) => void/);
  assert.match(ctxMenuSrc, /data-testid="ctx-ask-assistant"/);
  assert.match(ctxMenuSrc, /<UiIcon name="sparkles" size=\{11\} \/> 问 AI 助手（分析\/调优）/);
  assert.match(ctxMenuSrc, /data-testid="ctx-open-assistant"/);
  assert.match(ctxMenuSrc, /<UiIcon name="sparkles" size=\{11\} \/> 打开 AI 助手/);

  const flowCanvasSrc = readCanvasUnitSources();
  assert.match(flowCanvasSrc, /onAskAssistant=\{\(nodeUid\) => \{/);
  assert.match(flowCanvasSrc, /open\(`@\$\{label\} `\)/);

  const drawerSrc = readAssistantUnitSources();
  assert.match(drawerSrc, /useLayoutEffect/);
  assert.match(drawerSrc, /data-testid="assistant-context-menu"/);
  assert.match(drawerSrc, /role="menu"/);
  // 消息操作
  assert.match(drawerSrc, /复制文本/);
  assert.match(drawerSrc, /复制 Markdown/);
  assert.match(drawerSrc, /引用到输入框/);
  assert.match(drawerSrc, /重新发送/);
  assert.match(drawerSrc, /基于此继续追问/);
  // 提案卡操作
  assert.match(drawerSrc, /复制提案摘要/);
  assert.match(drawerSrc, /关闭画布预览[\s\S]*画布预览 Diff/);
  assert.match(drawerSrc, /data-testid="assistant-ctx-apply-proposal"/);
  // 侧栏空白/顶栏操作
  assert.match(drawerSrc, /新建对话/);
  assert.match(drawerSrc, /复制当前对话全文/);
  assert.match(drawerSrc, /关闭助手侧栏/);

  // 暖纸样式规则齐全
  const css = readWorkbenchStylesBundle();
  assert.match(css, /\.run-kind-filter\s*\{/);
  assert.match(css, /\.run-kind-pill\.prod\s*\{/);
  assert.match(css, /\.run-kind-pill\.trial\s*\{/);
  assert.match(css, /\.run-kind-pill\.chamber\s*\{/);
  assert.match(css, /\.assistant-ctx-menu\s*\{/);
});
