/**
 * W20：planner 专用 submit_spec 工具回归。
 *
 * 目标：一次工具调用同时完成「载体落盘」与「plan 登记」，
 * 从根上消除 n_plan 的 plan 与 spec 载体双源漂移。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { specCarrierTool } from "@calcite/tools";

test("submit_spec：落盘载体与登记 plan 在同一次调用内完成", async () => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-spec-carrier-"));
  try {
    const file = join(dir, "wave-20-spec.md");
    const sink: { tasks?: string[] } = {};
    const tool = specCarrierTool(sink, (spec) => {
      // 与执行器一致：由调用方提供原子写；测试用同步写即可。
      writeFileSync(file, spec, "utf8");
    });

    const spec = "# Wave 20 详案\n\n### W20-1 知识基线\n\n### W20-2 终态一致性\n";
    const exec = tool.execute as unknown as (
      id: string,
      params: unknown,
    ) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
    const res = await exec("call-1", { spec, tasks: ["W20-1", "W20-2"] });

    assert.equal(res.isError, undefined);
    assert.equal(readFileSync(file, "utf8"), spec, "载体内容必须与入参 spec 逐字一致");
    assert.deepEqual(sink.tasks, ["W20-1", "W20-2"], "plan task 必须与同一调用登记");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("submit_spec：写盘失败返回 isError 且不登记 plan", async () => {
  const sink: { tasks?: string[] } = {};
  const tool = specCarrierTool(sink, () => {
    throw new Error("disk full");
  });
  const exec = tool.execute as unknown as (
    id: string,
    params: unknown,
  ) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
  const res = await exec("call-2", { spec: "# x", tasks: ["W20-1"] });
  assert.equal(res.isError, true);
  assert.equal(sink.tasks, undefined, "落盘失败不得留下 plan");
  assert.match(res.content[0]!.text, /载体落盘失败/);
});
