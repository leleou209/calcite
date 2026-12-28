/** @calcite/tools v2 工具红队单测：judgeDecisionTool / blackboard*Tool。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  blackboardReadTool,
  blackboardWriteTool,
  judgeDecisionTool,
  type JudgeDecisionSink,
} from "@calcite/tools";

interface ToolLike {
  name: string;
  execute: (...args: any[]) => Promise<any>;
}

interface ToolResultLike {
  content: Array<{ type: string; text: string }>;
  details?: unknown;
  isError?: boolean;
}

async function runTool(tool: ToolLike, params: unknown): Promise<ToolResultLike> {
  return (await tool.execute("call-1", params, undefined, undefined, {})) as ToolResultLike;
}

test("judgeDecisionTool：PASS + conditions 记录", async () => {
  const sink: JudgeDecisionSink = {};
  const tool = judgeDecisionTool(sink);
  assert.equal(tool.name, "judge_decision");

  const res = await runTool(tool, {
    verdict: "PASS",
    reason: "测试通过",
    conditions: [
      { criterion: "必须实现登录功能", met: true, evidenceRef: "t1" },
      { criterion: "必须有测试", met: "unverifiable" },
    ],
  });
  assert.equal(res.isError, undefined);
  assert.equal(sink.verdict, "PASS");
  assert.equal(sink.reason, "测试通过");
  assert.equal(sink.conditions?.length, 2);
  assert.equal(sink.conditions?.[0]?.criterion, "必须实现登录功能");
  assert.equal(sink.conditions?.[0]?.met, true);
  assert.equal(sink.conditions?.[1]?.met, "unverifiable");
});

test("judgeDecisionTool：REJECT", async () => {
  const sink: JudgeDecisionSink = {};
  const res = await runTool(judgeDecisionTool(sink), { verdict: "REJECT", reason: "不满足" });
  assert.equal(res.isError, undefined);
  assert.equal(sink.verdict, "REJECT");
  assert.equal(sink.reason, "不满足");
});

test("judgeDecisionTool：合法 route 白名单放行", async () => {
  const sink: JudgeDecisionSink = {};
  const tool = judgeDecisionTool(sink, { routes: ["pass", "fail"] });
  const res = await runTool(tool, { verdict: "PASS", route: "pass", reason: "ok" });
  assert.equal(res.isError, undefined);
  assert.equal(sink.route, "pass");
});

test("judgeDecisionTool：非法 route 直接 isError，不写入 sink", async () => {
  const sink: JudgeDecisionSink = {};
  const tool = judgeDecisionTool(sink, { routes: ["pass", "fail"] });
  const res = await runTool(tool, { verdict: "PASS", route: "bypass", reason: "ok" });
  assert.equal(res.isError, true);
  assert.match(res.content[0]!.text, /非法路由/);
  assert.equal(sink.route, undefined, "非法 route 不得落 sink");
  assert.equal(sink.verdict, undefined, "被拒绝的调用不得写任何判定字段");
});

test("judgeDecisionTool：requireConditions 强制非空", async () => {
  const sink: JudgeDecisionSink = {};
  const tool = judgeDecisionTool(sink, { requireConditions: true });
  const res = await runTool(tool, { verdict: "PASS", reason: "ok" });
  assert.equal(res.isError, true);
  assert.equal(sink.conditions, undefined);
});

test("judgeDecisionTool：自定义工具名", () => {
  assert.equal(judgeDecisionTool({}, { name: "my_judge" }).name, "my_judge");
});

test("blackboardWriteTool：白名单键放行并返回 version", async () => {
  const calls: Array<{ key: string; value: unknown }> = [];
  const tool = blackboardWriteTool({
    allowedKeys: ["spec", "rules"],
    write: (key, value) => {
      calls.push({ key, value });
      return { version: 7 };
    },
  });
  const res = await runTool(tool, { key: "spec", value: { a: 1 } });
  assert.equal(res.isError, undefined);
  assert.deepEqual(calls, [{ key: "spec", value: { a: 1 } }]);
  assert.match(res.content[0]!.text, /version 7/);
});

test("blackboardWriteTool：越权 key 立即 isError，绝不调用 write", async () => {
  let called = false;
  const tool = blackboardWriteTool({
    allowedKeys: ["spec"],
    write: () => {
      called = true;
      return { version: 1 };
    },
  });
  const res = await runTool(tool, { key: "secret", value: "x" });
  assert.equal(res.isError, true);
  assert.match(res.content[0]!.text, /越权/);
  assert.equal(called, false, "越权写不得触达 write 回调");
});

test("blackboardReadTool：只读白名单键；越权 key 拒绝", async () => {
  const tool = blackboardReadTool({
    allowedKeys: ["spec"],
    read: () => ({ spec: { a: 1 }, secret: "hidden" }),
  });
  const ok = await runTool(tool, { key: "spec" });
  assert.equal(ok.isError, undefined);
  assert.deepEqual(JSON.parse(ok.content[0]!.text), { a: 1 });

  const denied = await runTool(tool, { key: "secret" });
  assert.equal(denied.isError, true);

  const all = await runTool(tool, {});
  const entries = JSON.parse(all.content[0]!.text) as Record<string, unknown>;
  assert.deepEqual(Object.keys(entries), ["spec"], "只返回白名单键");
  assert.equal("secret" in entries, false);
});
