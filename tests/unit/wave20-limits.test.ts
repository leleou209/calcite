/**
 * W20-7：并发上限解析回归。
 *
 * 产线自审发现 run-controller 把 maxConcurrent 写死 4，导致
 * `CALCITE_MAX_CONCURRENT` 与「0 = 不限」的文档承诺失效。
 * 本测试锁死纯解析语义；run-controller 的接线由集成测试与源码守卫共同约束。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolveExplicitLimits, resolveLimits } from "@calcite/runtime";

test("W20-7：未配置时 maxConcurrent=0（不限），env 显式值优先", () => {
  assert.equal(resolveLimits({}).maxConcurrent, 0);
  assert.equal(resolveLimits({ CALCITE_MAX_CONCURRENT: "1" }).maxConcurrent, 1);
  assert.equal(resolveLimits({ CALCITE_MAX_CONCURRENT: "8" }).maxConcurrent, 8);
  assert.equal(resolveLimits({ CALCITE_MAX_CONCURRENT: "-2" }).maxConcurrent, 0, "非法负数回默认 0");
  assert.equal(resolveLimits({ CALCITE_MAX_CONCURRENT: "1.5" }).maxConcurrent, 0, "非法小数回默认 0");
});

test("W20-7：resolveExplicitLimits 只返回显式且合法的值，图级声明可覆盖", () => {
  assert.deepEqual(resolveExplicitLimits({}), {});
  assert.equal(resolveExplicitLimits({ CALCITE_MAX_CONCURRENT: "2" }).maxConcurrent, 2);
  assert.equal(resolveExplicitLimits({ CALCITE_MAX_CONCURRENT: "abc" }).maxConcurrent, undefined);
  assert.equal(resolveExplicitLimits({}, { maxConcurrent: 3 }).maxConcurrent, 3);
  assert.equal(resolveExplicitLimits({ CALCITE_MAX_CONCURRENT: "0" }).maxConcurrent, 0, "0 是合法显式值");
});

test("W20-7：run-controller 不得再把 maxConcurrent 写死为 4", () => {
  const p = fileURLToPath(new URL("../../apps/daemon/src/run-controller.ts", import.meta.url));
  const source = readFileSync(p, "utf8");
  assert.equal(
    /maxConcurrent:\s*4\b/.test(source),
    false,
    "run-controller 仍有 maxConcurrent: 4 硬编码，W20-7 未接线",
  );
});
