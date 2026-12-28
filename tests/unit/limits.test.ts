/** 上限单元测试。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveLimits, resolveExplicitLimits, DEFAULT_LIMITS } from "@calcite/runtime";

test("默认值", () => {
  assert.deepEqual(resolveLimits({}), DEFAULT_LIMITS);
});

test("环境变量覆盖", () => {
  const l = resolveLimits({ CALCITE_MAX_LOOP: "2", CALCITE_MAX_CONCURRENT: "7" });
  assert.equal(l.maxLoopCount, 2);
  assert.equal(l.maxConcurrent, 7);
});

test("显式传参优先级最高", () => {
  const l = resolveLimits({ CALCITE_MAX_LOOP: "2" }, { maxLoopCount: 9 });
  assert.equal(l.maxLoopCount, 9);
});

test("非法值回默认（不静默接受）", () => {
  const l = resolveLimits({ CALCITE_MAX_LOOP: "abc", CALCITE_MAX_CONCURRENT: "-5" });
  assert.equal(l.maxLoopCount, DEFAULT_LIMITS.maxLoopCount);
  assert.equal(l.maxConcurrent, DEFAULT_LIMITS.maxConcurrent);
});

test("小数不静默取整（计数类必须是整数）", () => {
  const l = resolveLimits({ CALCITE_MAX_LOOP: "0.5", CALCITE_MAX_CONCURRENT: "0.5" });
  assert.equal(l.maxLoopCount, DEFAULT_LIMITS.maxLoopCount);
  assert.equal(l.maxConcurrent, DEFAULT_LIMITS.maxConcurrent);
});

test("0 = 不限（maxLoopCount 除外）", () => {
  const l = resolveLimits({ CALCITE_MAX_CONCURRENT: "0" });
  assert.equal(l.maxConcurrent, 0);
});

test("resolveExplicitLimits：只返回显式给出的字段", () => {
  assert.deepEqual(resolveExplicitLimits({}), {});
  assert.deepEqual(resolveExplicitLimits({ CALCITE_MAX_LOOP: "3" }), { maxLoopCount: 3 });
  assert.deepEqual(resolveExplicitLimits({}, { maxConcurrent: 2 }), { maxConcurrent: 2 });
});
