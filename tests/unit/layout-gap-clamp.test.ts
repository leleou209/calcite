/**
 * G1 实机反馈（2026-12-12）：7 列大图被压到列距 24 / 行距 16，卡片视觉贴边。
 * 回归点：视口不足时只允许收缩到可读下限，剩余交给画布平移/缩放。
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  LAYOUT_COL_GAP,
  LAYOUT_COL_GAP_MIN,
  LAYOUT_ROW_GAP,
  LAYOUT_ROW_GAP_MIN,
  clampLayoutGap,
} from "@calcite/prefab";

test("大图视口不足时列距/行距不得低于可读下限", () => {
  assert.equal(LAYOUT_COL_GAP_MIN, 64);
  assert.equal(LAYOUT_ROW_GAP_MIN, 40);
  // G1：7 列总宽 2148，可用宽 1256 → 旧实现 Math.max(24, floor(-892/6)) = 24。
  assert.equal(
    clampLayoutGap(1256 - 24 - 2148, 6, { min: LAYOUT_COL_GAP_MIN, max: LAYOUT_COL_GAP }),
    LAYOUT_COL_GAP_MIN,
  );
  // 第一列 3 行，可用高 592，最高行合计 664 → 旧实现 Math.max(16, floor(-72/2)) = 16。
  assert.equal(
    clampLayoutGap(592 - 664, 2, { min: LAYOUT_ROW_GAP_MIN, max: LAYOUT_ROW_GAP }),
    LAYOUT_ROW_GAP_MIN,
  );
});

test("空间充足时仍保留原上限，且单列/单行使用默认间距", () => {
  assert.equal(
    clampLayoutGap(2000, 6, { min: LAYOUT_COL_GAP_MIN, max: LAYOUT_COL_GAP }),
    LAYOUT_COL_GAP,
  );
  assert.equal(
    clampLayoutGap(1000, 2, { min: LAYOUT_ROW_GAP_MIN, max: LAYOUT_ROW_GAP }),
    LAYOUT_ROW_GAP,
  );
  assert.equal(
    clampLayoutGap(0, 0, { min: LAYOUT_COL_GAP_MIN, max: LAYOUT_COL_GAP }),
    LAYOUT_COL_GAP,
  );
});