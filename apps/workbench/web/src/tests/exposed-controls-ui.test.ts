import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  readCanvasUnitSources,
  readInspectorUnitSources,
  readNodeUnitSources,
} from "./support/read-sources.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webSrc = resolve(__dirname, "..");
const read = (rel: string): string => readFileSync(resolve(webSrc, rel), "utf8");

test("Track C-1 Guardrail：CalciteFlowNode / FlowCanvas / CanvasContextMenu / Inspector 零原生 <select>", () => {
  const stripComments = (src: string): string =>
    src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  for (const [label, src] of [
    ["units/node", readNodeUnitSources()],
    ["units/canvas", readCanvasUnitSources()],
    ["components/CanvasContextMenu.tsx", read("components/CanvasContextMenu.tsx")],
    ["units/inspector", readInspectorUnitSources()],
  ] as const) {
    assert.doesNotMatch(
      stripComments(src),
      /<select[\s>]/i,
      `${label} 严禁使用原生 <select>，必须统一使用 CalciteSelect`,
    );
  }
});

test("Track C-2 CalciteFlowNode.tsx：ComfyUI 风格内联调值区覆盖 7 类控件、防拖布与 IME 安全", () => {
  const src = readNodeUnitSources();

  // 1. FlowNodeData 扩展字段与 showOnCard / 折叠态过滤
  assert.match(src, /exposedControls\?:\s*ExposedControlDef\[\]/);
  assert.match(src, /paramValues\?:\s*Record<string,\s*ExposedControlValue>/);
  assert.match(src, /onUpdateExposedControl\?:\s*\(/);
  assert.match(src, /c\.showOnCard\s*!==\s*false/);

  // 2. 容器 testid + 防画布拖拽 / 缩放类 + onPointerDown 拦截
  assert.match(src, /data-testid=\{`node-exposed-controls-\$\{nodeUid\}`\}/);
  assert.match(src, /className="nodrag nopan nowheel calcite-inline-controls"/);
  assert.match(src, /onPointerDown=\{\(e\)\s*=>\s*e\.stopPropagation\(\)\}/);

  // 3. 全 7 类控件完整存在
  // slider
  assert.match(src, /control\.type\s*===\s*"slider"/);
  assert.match(src, /type="range"/);
  assert.match(src, /data-testid=\{`exposed-control-slider-\$\{control\.key\}`\}/);
  assert.match(src, /onPointerUp=/);
  // number stepper [ − ] [ value ] [ + ]
  assert.match(src, /control\.type\s*===\s*"number"/);
  assert.match(src, /data-testid=\{`exposed-control-number-\$\{control\.key\}`\}/);
  assert.match(src, /data-testid=\{`exposed-control-dec-\$\{control\.key\}`\}/);
  assert.match(src, /data-testid=\{`exposed-control-inc-\$\{control\.key\}`\}/);
  // seed + 随机骰子
  assert.match(src, /control\.type\s*===\s*"seed"/);
  assert.match(src, /data-testid=\{`exposed-control-seed-roll-\$\{control\.key\}`\}/);
  assert.match(src, /<UiIcon name="dice" size=\{12\} \/>/);
  assert.match(src, /generateRandomSeed/);
  // select -> CalciteSelect compact
  assert.match(src, /control\.type\s*===\s*"select"/);
  assert.match(src, /<CalciteSelect[\s\S]*?compact[\s\S]*?exposed-control-select-/);
  // boolean
  assert.match(src, /control\.type\s*===\s*"boolean"/);
  assert.match(src, /data-testid=\{`exposed-control-boolean-\$\{control\.key\}`\}/);
  assert.match(src, /type="checkbox"/);
  // text & textarea (IME-safe)
  assert.match(src, /data-testid=\{`exposed-control-textarea-\$\{control\.key\}`\}/);
  assert.match(src, /testId=\{`exposed-control-text-\$\{control\.key\}`\}/);
  assert.match(src, /onCompositionStart=/);
  assert.match(src, /onCompositionEnd=/);

  // 4. 外框随内联调值区自然增高（不裁切溢出）
  assert.match(src, /hasVisibleExposedControls/);
});

test("Track C-3 FlowCanvas.tsx：调值回调同步 paramValues + bindPath、pendingPlacePrefabId 自动落位与选区存包/存室进工厂", () => {
  const src = readCanvasUnitSources();

  // 1. 计算节点有效 exposedControls & paramValues 并传入 node.data
  assert.match(src, /resolveExposedControlValue\(/);
  assert.match(src, /exposedControls:\s*effectiveExposedControls/);
  assert.match(src, /paramValues:\s*effectiveParamValues/);
  assert.match(src, /onUpdateExposedControl:/);

  // 2. handleUpdateExposedControl 同步写 paramValues + bindPath（普通字段与 chamber: 内部路径）
  assert.match(src, /const handleUpdateExposedControl = useCallback\(/);
  assert.match(src, /buildExposedControlOverridesPatch\(/);
  assert.match(src, /bindPath\.startsWith\("chamber:"\)/);
  assert.match(src, /op:\s*"patch_node_overrides"/);

  // 3. 工厂 → 画布 pendingPlacePrefabId 自动居中落位并消费
  assert.match(src, /pendingPlacePrefabId\?:\s*string\s*\|\s*null/);
  assert.match(src, /onConsumePendingPlacePrefab\?:\s*\(\)\s*=>\s*void/);
  assert.match(src, /propsRef\.current\.onConsumePendingPlacePrefab\?\.\(\)/);
  assert.match(
    src,
    /propsRef\.current\.onConsumePendingPlacePrefab\?\.\(\);[\s\S]{0,220}?const placementSize = estimatePrefabPlacementSize\(prefab, prefabsByIdRef\.current\);[\s\S]{0,120}?viewportCenterPoint\(placementSize\)/,
  );

  // 4. 画布多选 → 工厂（存为节点包 / 存为子流程预制件）
  assert.match(src, /const saveSelectionAsPack = useCallback\(/);
  assert.match(src, /assetKind:\s*"pack"/);
  assert.match(src, /makeUniqueWorkspacePrefabId\([\s\S]*?"pack"/);
  assert.match(src, /const saveSelectionAsChamberPrefab = useCallback\(/);
  assert.match(src, /assetKind:\s*"chamber"/);
  assert.match(src, /primitive:\s*"subgraph"/);
  assert.match(src, /makeUniqueWorkspacePrefabId\([\s\S]*?"chamber"/);
  assert.match(src, /transport\.rpc<Prefab>\("prefab\.save",\s*\{\s*prefab\s*\}\)/);
  assert.match(src, /propsRef\.current\.onOpenInFactory\?\.\(saved\.id\)/);

  // 5. 右键菜单接线
  assert.match(src, /onSaveSelectionAsPack=\{\(nodeUid\)\s*=>\s*void saveSelectionAsPack\(nodeUid\)\}/);
  assert.match(src, /onSaveSelectionAsChamberPrefab=\{\(nodeUid\)\s*=>\s*void saveSelectionAsChamberPrefab\(nodeUid\)\}/);
});

test("Track C-4 CanvasContextMenu.tsx：暴露「存为节点包（进工厂）」与「存为子流程预制件（进工厂）」菜单项", () => {
  const src = read("components/CanvasContextMenu.tsx");

  assert.match(src, /onSaveSelectionAsPack\?:\s*\(nodeUid:\s*string\)\s*=>\s*void/);
  assert.match(src, /onSaveSelectionAsChamberPrefab\?:\s*\(nodeUid:\s*string\)\s*=>\s*void/);
  assert.match(src, /data-testid="ctx-save-as-pack"[\s\S]*?存为节点包（进工厂）/);
  assert.match(src, /data-testid="ctx-save-as-chamber-prefab"[\s\S]*?存为子流程预制件（进工厂）/);
});

test("Track C-5 Inspector.tsx：顶部「调值菜单」含 Unity 蓝条覆写、逐项重置、7 类控件与管理入口", () => {
  const src = readInspectorUnitSources();

  // 1. 专属调值区挂载于主配置页签顶部
  assert.match(src, /data-testid="inspector-exposed-controls"/);
  assert.match(src, /\{renderExposedControlsSection\(\)\}\s*<section className="insp-section clean-core">/);

  // 2. 管理调值菜单按钮（跳工厂或新增实例控件）
  assert.match(src, /data-testid="inspector-manage-exposed-controls-btn"/);
  assert.match(src, /管理调值菜单/);
  assert.match(src, /<IconPlus size=\{10\} \/>/);
  assert.match(src, /data-testid="inspector-add-exposed-control-form"/);

  // 3. Unity 蓝条覆写标记 + 逐项重置按钮
  assert.match(src, /data-overridden=\{isOverridden\s*\?\s*"true"\s*:\s*"false"\}/);
  assert.match(src, /#2563EB/);
  assert.match(src, /data-testid=\{`inspector-exposed-reset-\$\{control\.key\}`\}/);
  assert.match(src, /resetExposedControl\(control\)/);
  assert.match(src, /仅右侧/);

  // 4. 全 7 类控件 + paramValues / bindPath 联动写入
  assert.match(src, /data-testid=\{`inspector-exposed-slider-\$\{control\.key\}`\}/);
  assert.match(src, /data-testid=\{`inspector-exposed-number-\$\{control\.key\}`\}/);
  assert.match(src, /data-testid=\{`inspector-exposed-seed-roll-\$\{control\.key\}`\}/);
  assert.match(src, /testId=\{`inspector-exposed-select-\$\{control\.key\}`\}/);
  assert.match(src, /data-testid=\{`inspector-exposed-boolean-\$\{control\.key\}`\}/);
  assert.match(src, /data-testid=\{`inspector-exposed-text-\$\{control\.key\}`\}/);
  assert.match(src, /data-testid=\{`inspector-exposed-textarea-\$\{control\.key\}`\}/);
  assert.match(src, /const updateExposedControl = \(/);
  assert.match(src, /\["paramValues",\s*nextParamValues\]/);
  assert.match(src, /bindPath\.startsWith\("chamber:"\)/);
});
