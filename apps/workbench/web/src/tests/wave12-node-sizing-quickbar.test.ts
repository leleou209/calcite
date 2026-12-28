/** Wave 12 · 语义化节点初始尺寸、照片异形比例自适应与按角色重构悬浮快捷栏测试。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readNodeUnitSources } from "./support/read-sources.ts";
import {
  MEDIA_FOOTER_H,
  MEDIA_NODE_MAX_H,
  MEDIA_NODE_MAX_W,
  MEDIA_NODE_MIN_H,
  MEDIA_NODE_MIN_W,
  computeMediaAspectSize,
  defaultSizeForNode,
  resolveNodeSize,
} from "../lib/canvas-constants.ts";
import { isExecutablePrimitive, quickbarActionsForNode } from "../lib/flow-graph.ts";

const webRoot = resolve(import.meta.dirname, "..");
const read = (rel: string): string => readFileSync(resolve(webRoot, rel), "utf8");

test("W12-1 语义化节点初始尺寸：不同原语尺寸有区分且严格封顶", () => {
  const ai = defaultSizeForNode({ primitive: "worker", shape: "card" });
  const script = defaultSizeForNode({ primitive: "script", shape: "card" });
  const gate = defaultSizeForNode({ primitive: "gate", shape: "card" });
  const board = defaultSizeForNode({ primitive: "source", prefabId: "builtin:source-board", shape: "media" });
  const textSrc = defaultSizeForNode({ primitive: "source", shape: "card" });

  assert.notEqual(gate.width, ai.width);
  assert.ok(gate.height < textSrc.height && textSrc.height < script.height && script.height < ai.height);
  assert.ok(board.height > ai.height && board.width <= 320);

  // 未自定义旧 268×152 自动升级到对应语义默认尺寸且保持 customSized=false
  assert.deepEqual(resolveNodeSize({ w: 268, h: 152 }, gate), {
    width: gate.width,
    height: gate.height,
    customSized: false,
  });
});

test("W12-2 照片/视频异形比例适配：竖图变竖卡、横图变横卡、严格有界绝不撑爆画布", () => {
  // 竖屏截图 600×1000 → 竖卡（高 > 宽），且宽/高都在有界区间内
  const portrait = computeMediaAspectSize(600, 1000);
  assert.ok(portrait.height > portrait.width, `竖图应适配为竖卡: ${JSON.stringify(portrait)}`);
  assert.ok(portrait.width >= MEDIA_NODE_MIN_W && portrait.width <= MEDIA_NODE_MAX_W);
  assert.ok(portrait.height >= MEDIA_NODE_MIN_H && portrait.height <= MEDIA_NODE_MAX_H + MEDIA_FOOTER_H);

  // 16:9 横图 1920×1080 → 横卡（宽 > 高），严格封顶
  const landscape = computeMediaAspectSize(1920, 1080);
  assert.ok(landscape.width > landscape.height, `横图应适配为横卡: ${JSON.stringify(landscape)}`);
  assert.ok(landscape.width <= MEDIA_NODE_MAX_W);
  assert.ok(landscape.height <= MEDIA_NODE_MAX_H + MEDIA_FOOTER_H);

  // 超长手机截图 400×2400 → 宽度不低于下限、高度不超过上限
  const ultraTall = computeMediaAspectSize(400, 2400);
  assert.equal(ultraTall.width, MEDIA_NODE_MIN_W);
  assert.ok(ultraTall.height <= MEDIA_NODE_MAX_H + MEDIA_FOOTER_H);

  // 方图 1000×1000 → 近似方形
  const square = computeMediaAspectSize(1000, 1000);
  assert.ok(Math.abs(square.width - (square.height - MEDIA_FOOTER_H)) <= 16);
});

test("W12-3 节点顶部悬浮菜单按角色分化：照片/画板/文本/闸门/交付绝不出现「单跑」或「Pin」", () => {
  assert.equal(isExecutablePrimitive("source"), false);
  assert.equal(isExecutablePrimitive("gate"), false);
  assert.equal(isExecutablePrimitive("sink"), false);
  assert.equal(isExecutablePrimitive("worker"), true);
  assert.equal(isExecutablePrimitive("script"), true);

  const photoActions = quickbarActionsForNode({
    primitive: "source",
    shape: "media",
    mediaPreviewKind: "image",
    canFitAspect: true,
  });
  const photoIds = photoActions.map((a) => a.id);
  assert.deepEqual(photoIds, ["annotate", "edit", "fit_aspect", "settings"]);
  assert.equal(photoIds.includes("run"), false, "照片节点绝不能出现单跑");
  assert.equal(photoIds.includes("pin"), false, "照片节点绝不能出现 Pin");
  assert.equal(photoIds.includes("rotate"), false, "旋转已移入节点菜单，不占上方悬浮条");

  const boardActions = quickbarActionsForNode({
    primitive: "source",
    shape: "media",
    isBoardNode: true,
    canFitAspect: false,
  });
  assert.deepEqual(boardActions.map((a) => a.id), ["edit", "settings"]);

  const aiActions = quickbarActionsForNode({
    primitive: "worker",
    shape: "card",
  });
  assert.deepEqual(aiActions.map((a) => a.id), ["run", "edit", "settings", "pin"]);

  const assistantMgmt = quickbarActionsForNode({
    primitive: "worker",
    shape: "ellipse",
    nodeClass: "agent",
    authorityRole: "assistant",
  });
  assert.deepEqual(assistantMgmt.map((a) => a.id), ["spawn_child", "connect", "session", "settings"]);
  const commanderMgmt = quickbarActionsForNode({
    primitive: "worker",
    shape: "circle",
    nodeClass: "agent",
    authorityRole: "commander",
  });
  assert.deepEqual(commanderMgmt.map((a) => a.id), ["connect", "spawn_child", "spawn_worker", "run", "settings"]);

  const gateActions = quickbarActionsForNode({
    primitive: "gate",
    shape: "card",
  });
  assert.deepEqual(gateActions.map((a) => a.id), ["settings"]);

  // 静态接线确认：图片画框采用 object-fit: contain 且无写死旧 5 按钮数组
  const nodeSrc = readNodeUnitSources();
  assert.match(nodeSrc, /objectFit:\s*"contain"/);
  assert.match(nodeSrc, /quickbarActionsForNode/);
  assert.match(nodeSrc, /onAutoFitMediaSize/);

  const ctxSrc = read("components/CanvasContextMenu.tsx");
  assert.match(ctxSrc, /target\.isExecutable !== false/);
  assert.match(ctxSrc, /onAnnotateNodeImage/);
});
