/**
 * Track W3 · UX DoD 单元测试与防回归门禁：
 * - FlowCanvas: findNonOverlappingPoint 错峰防叠放、zoomOnDoubleClick={false}、室节点醒目返回按钮、删除确认与撤销提示
 * - ResourceDrawer: 跨目录 depth: 4 递归搜索、validateMkdirName 校验与内联报错、空筛选一键重置按钮
 * - Inspector: 「草稿已同步」诚实状态、输入框内 Ctrl+S 落草稿并触发 calcite:save-snapshot、纯中文 Unity 按钮、紧凑未配模型行
 * - AssistantDrawer: humanizeAssistantError 人话报错转译、重试发送与前往配置模型按钮、紧凑回到底部按钮
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import {
  readAssistantUnitSources,
  readCanvasUnitSources,
  readInspectorUnitSources,
  readKnowledgeAndResourcesUnitSources,
} from "./support/read-sources.ts";

const webRoot = resolve(import.meta.dirname, "..");
const readSrc = (rel: string): string => readFileSync(resolve(webRoot, rel), "utf8");

function transpileSlice<T>(source: string, startMarker: string, endMarker: string): T {
  const startIdx = source.indexOf(startMarker);
  const endIdx = source.indexOf(endMarker, startIdx);
  assert.ok(startIdx >= 0 && endIdx > startIdx, `无法定位代码段: ${startMarker} .. ${endMarker}`);
  const slice = source.slice(startIdx, endIdx);
  const transpiled = ts.transpileModule(slice, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      strict: true,
    },
  });
  const exportsObj: Record<string, unknown> = {};
  const fn = new Function("exports", transpiled.outputText);
  fn(exportsObj);
  return exportsObj as unknown as T;
}

const flowCanvasSource = readCanvasUnitSources();
const resourceDrawerSource = readKnowledgeAndResourcesUnitSources();
const inspectorSource = readInspectorUnitSources();
const assistantDrawerSource = readAssistantUnitSources();

const flowSelectionSource = readSrc("units/canvas/interaction/canvas-selection.ts");
const resourceTreeSource = readSrc("features/resources/resource-tree-state.ts");
const assistantFormattersSource = readSrc("features/assistant/assistant-formatters.ts");

const flowHelpers = transpileSlice<{
  findNonOverlappingPoint: (
    basePoint: { x: number; y: number },
    occupiedRects: Iterable<{ x: number; y: number; w?: number; h?: number }>,
    step?: number,
  ) => { x: number; y: number };
}>(
  flowSelectionSource,
  "export interface OccupiedRectLike",
  "/** 沿 `extendsPrefabId` 继承链合并预制件展示默认参数",
);

const drawerHelpers = transpileSlice<{
  validateMkdirName: (raw: string) => { ok: true; normalized: string } | { ok: false; error: string };
}>(
  resourceTreeSource,
  "const MKDIR_ILLEGAL_CHARS_RE",
  "export function aliasOfPath(",
);

const assistantHelpers = transpileSlice<{
  humanizeAssistantError: (
    raw: string,
    domainCode?: string,
  ) => { title: string; detail: string; suggestSettings: boolean };
}>(
  assistantFormattersSource,
  "export interface HumanizedAssistantError",
  "const IMAGE_EXT_RE",
);

// ═══════════════════════════════════════════════════════════════════════
// 1. FlowCanvas：findNonOverlappingPoint + zoomOnDoubleClick + 返回与删除
// ═══════════════════════════════════════════════════════════════════════

test("P1-1 findNonOverlappingPoint：空画布或无碰撞返回原坐标，连续放置右下错峰且每 6 步横向换行 +260", () => {
  const { findNonOverlappingPoint } = flowHelpers;

  // 空画布原位落点
  assert.deepEqual(findNonOverlappingPoint({ x: 100, y: 200 }, []), { x: 100, y: 200 });

  // 超过 36px 阈值不视为重叠
  assert.deepEqual(
    findNonOverlappingPoint({ x: 100, y: 200 }, [{ x: 136, y: 200 }, { x: 100, y: 236 }]),
    { x: 100, y: 200 },
  );

  // 同位冲突触发 (+40, +40) 错峰；若第 1 步仍落入 36px 碰撞区则继续顺延至安全位
  assert.deepEqual(
    findNonOverlappingPoint({ x: 100, y: 200 }, [{ x: 100, y: 200 }]),
    { x: 140, y: 240 },
  );
  assert.deepEqual(
    findNonOverlappingPoint({ x: 100, y: 200 }, [{ x: 110, y: 215 }]),
    { x: 180, y: 280 },
  );

  // 连续放 12 个节点：每次都与前面全部节点保持至少 36px 距离，且第 7 次（attempt=6）横向换行 +260
  const placed: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < 12; i++) {
    const pt = findNonOverlappingPoint({ x: 100, y: 100 }, placed, 40);
    for (const prev of placed) {
      assert.ok(
        Math.abs(prev.x - pt.x) >= 36 || Math.abs(prev.y - pt.y) >= 36,
        `第 ${i + 1} 次放置 (${pt.x}, ${pt.y}) 与既有节点 (${prev.x}, ${prev.y}) 重叠`,
      );
    }
    placed.push(pt);
  }
  assert.deepEqual(placed[0], { x: 100, y: 100 });
  assert.deepEqual(placed[1], { x: 140, y: 140 });
  assert.deepEqual(placed[5], { x: 300, y: 300 });
  assert.deepEqual(placed[6], { x: 360, y: 100 }, "第 6 步后应横向换行 +260px");
  assert.deepEqual(placed[7], { x: 400, y: 140 });
});

test("P1-1 / P1-14 / P2 FlowCanvas 接线：主画布与子流程均避让重叠、禁用双击缩放、醒目返回产线与一致删除确认", () => {
  assert.match(flowCanvasSource, /findNonOverlappingPoint\(baseTopLeft,\s*occupiedInChamber\)/);
  assert.match(flowCanvasSource, /findNonOverlappingPoint\(baseTopLeft,\s*activeRootOccupied\)/);
  assert.match(flowCanvasSource, /zoomOnDoubleClick=\{false\}/);
  assert.match(flowCanvasSource, /data-testid="chamber-back-btn"/);
  assert.match(flowCanvasSource, /<UiIcon name="chevron-left" size=\{11\} \/>/);
  assert.match(flowCanvasSource, /"返回产线"/);
  assert.match(flowCanvasSource, /"返回上一层"/);
  assert.match(flowCanvasSource, /（按 Ctrl\+Z 可撤销）/);
});

// ═══════════════════════════════════════════════════════════════════════
// 2. ResourceDrawer：递归搜索 depth: 4 + mkdir 校验 + 空筛选一键重置
// ═══════════════════════════════════════════════════════════════════════

test("P1-7 validateMkdirName：拦截空名、空白、路径穿越与系统非法字符，放行合法相对路径", () => {
  const { validateMkdirName } = drawerHelpers;

  assert.deepEqual(validateMkdirName(""), { ok: false, error: "文件夹名称不能为空" });
  assert.deepEqual(validateMkdirName("   "), { ok: false, error: "文件夹名称不能为空" });

  for (const bad of ["../escape", "docs/../a", "/abs", "\\win", "a:b", "a*b", "a?b", 'a"b', "a<b", "a>b", "a|b"]) {
    const res = validateMkdirName(bad);
    assert.equal(res.ok, false, `非法目录名 "${bad}" 必须被拦截`);
    if (!res.ok) {
      assert.match(res.error, /不能包含 \.\./);
    }
  }

  assert.deepEqual(validateMkdirName("  docs/reports  "), { ok: true, normalized: "docs/reports" });
  assert.deepEqual(validateMkdirName("assets/raw"), { ok: true, normalized: "assets/raw" });
});

test("P1-6 / P1-7 / P2 ResourceDrawer 接线：depth: 4 递归搜索、内联 mkdir 校验与一键重置筛选", () => {
  // 递归搜索：depth: 4 + 缓存键 + 180ms 防抖 + 搜索结果视图
  assert.match(resourceDrawerSource, /cacheKey\(root\.alias,\s*"",\s*4,\s*false\)/);
  assert.match(resourceDrawerSource, /loadTree\(root\.alias,\s*"",\s*\{\s*depth:\s*4,\s*mediaOnly:\s*false\s*\}\)/);
  assert.match(resourceDrawerSource, /data-testid="resource-search-results"/);
  assert.match(resourceDrawerSource, /setTimeout\([\s\S]*?,\s*180\)/);

  // mkdir 校验：Enter 与按钮共用 submitMkdir，按钮不再因空值被静默禁用，且渲染 resource-mkdir-error
  assert.match(resourceDrawerSource, /const submitMkdir = useCallback/);
  assert.match(resourceDrawerSource, /data-testid="resource-mkdir-error"/);
  assert.doesNotMatch(resourceDrawerSource, /disabled=\{!mkdirName\.trim\(\)\s*\|\|\s*mkdirBusy\}/);

  // 空筛选重置按钮
  assert.match(resourceDrawerSource, /data-testid="resource-reset-filter-btn"/);
  assert.match(resourceDrawerSource, /一键重置筛选/);
  assert.match(resourceDrawerSource, /没有匹配当前筛选条件的文件/);
});

// ═══════════════════════════════════════════════════════════════════════
// 3. Inspector：诚实草稿状态 + 输入框内 Ctrl+S + 纯中文 Unity 按钮 + 紧凑无模型行
// ═══════════════════════════════════════════════════════════════════════

test("P1-11 / P1-12 / P2-3 / P2-6 Inspector 接线：草稿已同步、Ctrl+S 派发 save-snapshot、预制件关联按钮与紧凑模型指引", () => {
  // 诚实草稿状态
  assert.match(inspectorSource, /草稿已同步/);
  assert.match(inspectorSource, /改动已自动写入草稿；按 Ctrl\+S 或点顶栏「保存版本」创建历史版本/);

  // 输入框内 Ctrl+S 立刻 flushPendingDraft 并触发 calcite:save-snapshot
  assert.match(inspectorSource, /onKeyDownCapture=\{\(event\) => \{/);
  assert.match(inspectorSource, /event\.key\.toLowerCase\(\) === "s"/);
  assert.match(inspectorSource, /flushPendingDraft\(\)/);
  assert.match(inspectorSource, /new CustomEvent\("calcite:save-snapshot"\)/);

  // 预制件关联按钮（纯中文，彻底退场 Unity 同步与英文括号后缀）
  assert.match(inspectorSource, /将本节点的修改同步回项目预制件/);
  assert.match(inspectorSource, /清除本节点覆写，恢复为预制件默认值/);
  assert.match(inspectorSource, /断开与预制件的关联，转为本产线独立节点/);
  assert.doesNotMatch(inspectorSource, /Unity 同步/);
  assert.doesNotMatch(inspectorSource, /应用到预制件 \(Apply\)/);
  assert.doesNotMatch(inspectorSource, /还原全部覆盖 \(Revert\)/);
  assert.doesNotMatch(inspectorSource, /解包为独立节点 \(Unpack\)/);

  // 紧凑未配置模型引导行
  assert.match(inspectorSource, /data-testid="inspector-go-load-models"/);
  assert.match(inspectorSource, /"去配置"/);
  assert.match(inspectorSource, /<UiIcon name="chevron-right" size=\{10\} \/>/);
});

// ═══════════════════════════════════════════════════════════════════════
// 4. AssistantDrawer：humanizeAssistantError + 重试 / 前往配置模型 + 紧凑回到底部
// ═══════════════════════════════════════════════════════════════════════

test("P1-10 humanizeAssistantError：精准转译网络、鉴权、未配模型与通用错误", () => {
  const { humanizeAssistantError } = assistantHelpers;

  for (const netErr of [
    "getaddrinfo ENOTFOUND api.openai.com",
    "connect ECONNREFUSED 127.0.0.1:11434",
    "request ETIMEDOUT after 30000ms",
    "TypeError: fetch failed",
    "Connection error while streaming",
  ]) {
    const out = humanizeAssistantError(netErr);
    assert.equal(out.title, "无法连接模型服务", `网络错误 "${netErr}" 应归类为无法连接模型服务`);
    assert.equal(out.suggestSettings, true);
    assert.match(out.detail, /设置 → 模型与路由/);
  }

  for (const authErr of [
    "HTTP 401 Unauthorized",
    "403 Forbidden: quota exceeded",
    "Invalid API key provided",
  ]) {
    const out = humanizeAssistantError(authErr);
    assert.equal(out.title, "模型服务鉴权失败", `鉴权错误 "${authErr}" 应归类为模型服务鉴权失败`);
    assert.equal(out.suggestSettings, true);
  }

  const missingModel = humanizeAssistantError("No model configured", "MODEL_NOT_CONFIGURED");
  assert.equal(missingModel.title, "尚未配置可用模型");
  assert.equal(missingModel.suggestSettings, true);

  const generic = humanizeAssistantError("Unexpected JSON token at position 42");
  assert.equal(generic.title, "助手暂时无法完成回复");
  assert.equal(generic.suggestSettings, false);
});

test("P1-10 / P2 AssistantDrawer 接线：错误卡片含重试、前往配置模型、折叠技术详情与紧凑回到底部按钮", () => {
  assert.match(assistantDrawerSource, /humanizeAssistantError\(live\.error,\s*live\.domainCode\)|humanizeAssistantError\(errorText,\s*live\.domainCode\)/);
  assert.match(assistantDrawerSource, /data-testid="assistant-error-retry-btn"/);
  assert.match(assistantDrawerSource, /重试发送/);
  assert.match(assistantDrawerSource, /data-testid="assistant-error-settings-btn"/);
  assert.match(assistantDrawerSource, /前往配置模型 →/);
  assert.match(assistantDrawerSource, /interactionStore\.setSection\("settings",\s*"connection"\)/);
  assert.match(assistantDrawerSource, /<summary[^>]*>\{locale === "en-US" \? "Technical Details" : "技术详情"\}<\/summary>|<summary[^>]*>技术详情<\/summary>/);
  assert.match(assistantDrawerSource, /data-testid="assistant-to-bottom-btn"[\s\S]*?padding:\s*"4px 10px"/);
});
