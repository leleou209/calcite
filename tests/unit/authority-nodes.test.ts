/**
 * 指挥官 / AI 助手节点 v0：
 * - authority 配置与专属 skills 注入；
 * - AI 助手是秘书/总协调，不是辖区指挥官；
 * - 指挥官只有编号 + 层级，没有“直属/子指挥”固定角色名；
 * - 未注册 skill 必须显式诊断，不能静默臆造。
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { BUILTIN_PREFABS } from "@calcite/prefab";
import {
  BUILTIN_AUTHORITY_SKILLS,
  buildAuthorityPrompt,
  buildCommanderGovernancePrompt,
  composePersonaWithAuthority,
  resolveAuthoritySkills,
} from "@calcite/node-agent";

test("内置 AI 助手 / 指挥官预制件存在且带正确 authority 默认值", () => {
  const byId = new Map(BUILTIN_PREFABS.map((prefab) => [prefab.id, prefab]));
  const assistant = byId.get("builtin:ai-assistant");
  const commander = byId.get("builtin:commander");
  assert.ok(assistant, "builtin:ai-assistant 必须存在");
  assert.ok(commander, "builtin:commander 必须存在");
  assert.equal(assistant.defaults.authority?.role, "assistant");
  assert.equal(assistant.defaults.authority?.supervision, "global");
  assert.ok(assistant.defaults.authority?.skills?.some((skill) => skill.skillId === "global-supervision"));
  assert.equal(commander.defaults.authority?.role, "commander");
  assert.equal(commander.defaults.authority?.commanderId, "C-01");
  assert.equal(commander.defaults.authority?.level, 1);
  assert.ok(commander.defaults.authority?.skills?.some((skill) => skill.skillId === "dev-loop-basic"));
  assert.ok(commander.defaults.authority?.skills?.some((skill) => skill.skillId === "layout-composition"));
});

test("AI 助手 prompt：全局监督、不可成为芯片成员、共享节点 LCA", () => {
  const prompt = buildAuthorityPrompt({
    role: "assistant",
    supervision: "global",
    skills: [{ skillId: "global-supervision" }, { skillId: "layout-composition" }],
  });
  assert.match(prompt, /AI 助手节点/);
  assert.match(prompt, /不是辖区指挥官/);
  assert.match(prompt, /不能成为芯片成员/);
  assert.match(prompt, /共同上级|LCA/);
  assert.match(prompt, /排版艺术/);
});

test("指挥官 prompt：编号+层级、辖区主动性、不能创建芯片、只能引用", () => {
  const prompt = buildAuthorityPrompt({
    role: "commander",
    commanderId: "C-07",
    level: 3,
    parentCommanderId: "C-02",
    color: "#22C55E",
    supervision: "scope",
    skills: [{ skillId: "dev-loop-basic" }, { skillId: "layout-composition" }],
  });
  assert.match(prompt, /C-07/);
  assert.match(prompt, /L3/);
  assert.match(prompt, /上级：C-02/);
  assert.match(prompt, /辖区/);
  assert.match(prompt, /不能创建芯片/);
  assert.match(prompt, /只能引用/);
  assert.match(prompt, /经典开发循环/);
  assert.match(prompt, /排版艺术/);
  assert.doesNotMatch(prompt, /直属子指挥|直属指挥官/);
});

test("指挥官治理提示：当前任务、一次写入、旧写入口隔离与报告纪律；不注入固定动作序列", () => {
  const prompt = buildCommanderGovernancePrompt({
    objective: "审查仓库并交付报告",
    criteria: [{ id: "C1", text: "报告含文件路径与行号" }],
    goals: [{ id: "g1", title: "检查", status: "active" }],
    steps: [{ id: "s1", status: "ready", expected: "可核验报告" }],
    messages: [{ id: "m1", kind: "run" }],
    artifacts: [
      {
        runId: "run-1",
        status: "completed",
        digest: "0".repeat(64),
        path: ".calcite/artifacts/run-1.md",
      },
    ],
  });

  // 渐进披露：当前任务（目标/标准/计划/消息/产物摘要）+ 常用工具 + 可展开入口。
  assert.match(prompt, /当前任务/);
  assert.match(prompt, /审查仓库并交付报告/);
  assert.match(prompt, /C1 报告含文件路径与行号/);
  assert.match(prompt, /g1\[active\] 检查/);
  assert.match(prompt, /s1\[ready\] → 可核验报告/);
  assert.match(prompt, /未消费消息（1）：m1\(run\)/);
  assert.match(prompt, /产物摘要（1）：run-1\[completed\]/);
  assert.match(prompt, /可展开入口/);
  assert.match(prompt, /常用工具/);
  assert.match(prompt, /inspectScope/);
  assert.match(prompt, /listCapabilities/);

  // 保留的安全与语义规则。
  assert.match(prompt, /身份与回合字段[^\n]*宿主注入/);
  assert.match(prompt, /每回合最多一次写入/);
  assert.match(prompt, /旧写入口隔离/);
  assert.match(prompt, /organizeScope/);
  assert.match(prompt, /不得伪造回执、证据或编号/);
  assert.match(prompt, /报告纪律/);
  assert.match(prompt, /final 报告要求步骤已验收或从计划中显式移除/);
  assert.doesNotMatch(prompt, /收敛守卫|覆盖且无最终报告|拒绝扩步/);

  // 删除重复工具清单、固定动作序列与组织/交付教程。
  assert.doesNotMatch(prompt, /### 可用工具/);
  assert.doesNotMatch(prompt, /next mandatory|mandatory next|固定动作/);
  assert.doesNotMatch(prompt, /先调用 inspectScope|先 inspect|再决定写入/);
  assert.doesNotMatch(prompt, /复用优先|先建工作节点|祖先链上递归扩散/);
  assert.doesNotMatch(prompt, /每个治理回合都是全新会话：先/);
  assert.doesNotMatch(prompt, /builtin:/, "不得预填预制件或节点名单");
});

test("指挥官治理提示：未提供 brief 时不生成当前任务，也不预填计划或下级数量", () => {
  const prompt = buildCommanderGovernancePrompt();
  assert.doesNotMatch(prompt, /### 当前任务/);
  assert.doesNotMatch(prompt, /subordinateCount|workerCount|下级数量：/);
  assert.doesNotMatch(prompt, /"goals"|"steps"/);
  assert.match(prompt, /没有预填计划、节点名单或下级数量/);
});

test("治理回合只保留方法引用，不注入整份 skill 正文", () => {
  const prompt = buildAuthorityPrompt(
    {
      role: "commander",
      commanderId: "C-01",
      level: 1,
      skills: [{ skillId: "layout-composition" }],
    },
    undefined,
    { governance: true },
  );
  assert.match(prompt, /已启用方法引用/);
  assert.match(prompt, /layout-composition/);
  assert.doesNotMatch(prompt, /生成或修改节点架构时必须同时满足/);
  assert.doesNotMatch(prompt, /列距 ≥64 flow/);
});

test("legacy 指挥官不再宣称 GraphOp-ready spec 由执行端落图（M1 不支持，指向 organizeScope）", () => {
  const prompt = buildAuthorityPrompt({
    role: "commander",
    commanderId: "C-01",
    level: 1,
    skills: [{ skillId: "dev-loop-basic" }],
  });
  assert.match(prompt, /M1 不支持/);
  assert.match(prompt, /organizeScope/);
  assert.doesNotMatch(prompt, /GraphOp-ready spec/);
  assert.match(prompt, /实验用，M1 不落图/);
});

test("未注册 skill 显式诊断且不进入 prompt", () => {
  const resolved = resolveAuthoritySkills({
    role: "commander",
    skills: [{ skillId: "dev-loop-basic" }, { skillId: "not-a-skill" }],
  });
  assert.equal(resolved.skills.length, 1);
  assert.deepEqual(resolved.unknown, ["not-a-skill"]);
  const prompt = buildAuthorityPrompt({
    role: "commander",
    skills: [{ skillId: "not-a-skill" }],
  });
  assert.match(prompt, /未注册/);
  assert.match(prompt, /not-a-skill/);
});

test("composePersonaWithAuthority 保留 persona 并追加治理 prompt", () => {
  const text = composePersonaWithAuthority({
    persona: "原有指令",
    authority: { role: "commander", commanderId: "C-09", level: 1, skills: [{ skillId: "layout-composition" }] },
  });
  assert.ok(text.startsWith("原有指令"));
  assert.match(text, /C-09/);
  assert.match(text, /排版艺术/);
});

test("内置 skill 目录 id 唯一且均带 prompt", () => {
  const ids = BUILTIN_AUTHORITY_SKILLS.map((skill) => skill.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const skill of BUILTIN_AUTHORITY_SKILLS) {
    assert.ok(skill.prompt.trim().length > 40, `${skill.id} prompt 不能为空`);
  }
});

test("督工/验收位（inspector）只读且没有生成/写图工具", () => {
  const inspector = BUILTIN_PREFABS.find((prefab) => prefab.id === "builtin:inspector");
  assert.ok(inspector, "builtin:inspector 必须存在");
  assert.equal(inspector!.defaults.toolMode, "readonly");
  const tools = inspector!.defaults.tools ?? [];
  assert.ok(tools.includes("judge_decision"));
  assert.ok(tools.includes("ask_human"));
  for (const forbidden of ["spawn_agent", "write", "edit", "bash", "powershell", "graph.apply"]) {
    assert.ok(!tools.includes(forbidden), `督工不得拥有 ${forbidden}`);
  }
  assert.deepEqual(inspector!.defaults.authority, { role: "supervisor" }, "督工属于验收体系，使用 supervisor 角色");
  assert.match(
    buildAuthorityPrompt(inspector!.defaults.authority),
    /不属指挥体系|没有指挥权/,
  );
});