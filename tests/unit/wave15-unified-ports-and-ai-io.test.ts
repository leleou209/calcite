/**
 * Wave 15 单元测试：统一 Port-First 端口契约 + AI 节点（PiNodeExecutorV2）多输入/多输出真执行。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  checkPortTypeCompatibility,
  defaultPortsForPrimitive,
  edgeKindForOutputPort,
  type PortDef,
} from "@calcite/contract";
import {
  buildOutputPortsContractPrompt,
  buildSystemPrompt,
  formatMultiPortUserPrompt,
  parseAiPortOutputs,
} from "@calcite/node-agent";

test("W15-1 统一端口契约：reject/error/route 归属输出端口角色并自动推导 EdgeKind", () => {
  assert.equal(edgeKindForOutputPort({ id: "out_1", role: "normal" }), "required");
  assert.equal(edgeKindForOutputPort({ id: "rev_reject", role: "reject" }), "reject");
  assert.equal(edgeKindForOutputPort({ id: "fallback_err", role: "error" }), "error");
  assert.equal(edgeKindForOutputPort({ id: "fast_lane", role: "route" }), "conditional");
  assert.equal(edgeKindForOutputPort({ id: "pdf_out", role: "artifact" }), "required");
  // 兼容旧硬编码 id（无 role 字段）
  assert.equal(edgeKindForOutputPort({ id: "reject" }), "reject");
  assert.equal(edgeKindForOutputPort({ id: "error" }), "error");

  const judgePorts = defaultPortsForPrimitive("judge");
  assert.equal(judgePorts.inputs.length, 1);
  assert.equal(judgePorts.outputs.length, 3);
  assert.equal(judgePorts.outputs.find((p) => p.id === "reject")?.role, "reject");

  const boardPorts = defaultPortsForPrimitive("source", { isBoard: true });
  assert.equal(boardPorts.inputs.length, 0);
  assert.equal(boardPorts.outputs[0]?.dataType, "image");

  // 软兼容检查
  assert.equal(checkPortTypeCompatibility("text", "text").compatible, true);
  assert.equal(checkPortTypeCompatibility("document", "text").compatible, true);
  assert.match(checkPortTypeCompatibility("image", "text").softConvert ?? "", /跨模态/);
});

test("W15-2 PiNodeExecutorV2：多输入端口结构化格式化与多输出端口契约注入", () => {
  const inputs: PortDef[] = [
    { id: "spec", label: "需求文档", dataType: "document", role: "required" },
    { id: "ref_img", label: "视觉参考", dataType: "image", role: "context", optional: true },
  ];
  const formatted = formatMultiPortUserPrompt(
    "原始合并",
    {
      spec: [{ fromNodeUid: "n1", content: "实现登录页" }],
      ref_img: [{ fromNodeUid: "n2", content: "暖纸风格截图" }],
    },
    inputs,
  );
  assert.match(formatted, /输入端口: 需求文档 \(`spec`\)/);
  assert.match(formatted, /类型: document · 角色: 必需/);
  assert.match(formatted, /输入端口: 视觉参考 \(`ref_img`\)/);
  assert.match(formatted, /角色: 参考背景/);

  // 单默认口 in 保持原样字节不变（100% 兼容旧图）
  const legacy = formatMultiPortUserPrompt("hello", { in: [{ fromNodeUid: "n1", content: "hello" }] });
  assert.equal(legacy, "hello");

  // 多输出契约注入
  const outputs: PortDef[] = [
    { id: "report", label: "评审报告", dataType: "text", role: "normal", description: "通过后的总结" },
    { id: "reject_msg", label: "驳回意见", dataType: "text", role: "reject", description: "不通过时的修改清单" },
  ];
  const prompt = buildSystemPrompt({ persona: "你是质检员", references: [], ports: { inputs, outputs } });
  assert.match(prompt, /多输出端口契约/);
  assert.match(prompt, /<<<PORT:端口ID>>>/);
  assert.match(prompt, /`reject_msg`（驳回意见｜类型: text｜角色: 驳回打回）/);
  // 单默认口不注入冗余提示
  assert.equal(buildOutputPortsContractPrompt({ outputs: [{ id: "required", label: "输出", dataType: "text", role: "normal" }] }), "");
});

test("W15-3 parseAiPortOutputs：精准提取分口输出并自动推导 reject / route 语义", () => {
  const outputs: PortDef[] = [
    { id: "summary", label: "通过总结", dataType: "text", role: "normal" },
    { id: "reject_fix", label: "驳回修改项", dataType: "text", role: "reject" },
    { id: "fast", label: "快车道", dataType: "text", role: "route", routeKey: "fast_track" },
  ];

  const rejectReply = `
<<<PORT:reject_fix>>>
第 2 项边界条件未覆盖，请补充单测。
<<<END_PORT>>>
`;
  const parsedReject = parseAiPortOutputs(rejectReply, outputs);
  assert.equal(parsedReject.portOutputs?.reject_fix?.content, "第 2 项边界条件未覆盖，请补充单测。");
  assert.equal(parsedReject.inferredVerdict, "REJECT");
  assert.equal(parsedReject.inferredReason, "第 2 项边界条件未覆盖，请补充单测。");

  const routeReply = `
<<<PORT:summary>>>
已完成审核
<<<END_PORT>>>
<<<PORT:fast>>>
进入快速发布分支
<<<END_PORT>>>
`;
  const parsedRoute = parseAiPortOutputs(routeReply, outputs);
  assert.equal(parsedRoute.portOutputs?.summary?.content, "已完成审核");
  assert.equal(parsedRoute.portOutputs?.fast?.content, "进入快速发布分支");
  assert.equal(parsedRoute.inferredRoute, "fast_track");

  // JSON 输出形态也兼容
  const jsonReply = JSON.stringify({ summary: "JSON 格式输出" });
  const parsedJson = parseAiPortOutputs(jsonReply, outputs);
  assert.equal(parsedJson.portOutputs?.summary?.content, "JSON 格式输出");
});
