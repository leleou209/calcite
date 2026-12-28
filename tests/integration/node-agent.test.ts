/** 节点执行器集成测试：工具白名单语义（reader 只读 / assistant 结构化需求），自包含零外部本机依赖。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NodePlan } from "@calcite/contract";
import { CalciteModelService, ModelRuntime, PiNodeExecutor } from "@calcite/node-agent";

const TEST_PROVIDER = "test-local-provider";
const TEST_MODEL = "test-local-model";

async function createTempRuntime(): Promise<{
  ws: string;
  agentDir: string;
  runtime: ModelRuntime;
  model: NonNullable<ReturnType<ModelRuntime["getModel"]>>;
  cleanup: () => void;
}> {
  const ws = mkdtempSync(join(tmpdir(), "calcite-na-ws-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-na-agent-"));
  try {
    const svc = await CalciteModelService.create({ agentDir });
    await svc.upsertCustomProvider({
      providerId: TEST_PROVIDER,
      name: "Local Test Provider",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      models: [{ id: TEST_MODEL, name: "Local Test Model" }],
    });
    const runtime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
    });
    const model = runtime.getModel(TEST_PROVIDER, TEST_MODEL);
    assert.ok(model, "自包含测试 agentDir 必须成功解析测试模型");
    return {
      ws,
      agentDir,
      runtime,
      model,
      cleanup: () => {
        rmSync(ws, { recursive: true, force: true });
        rmSync(agentDir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
    throw err;
  }
}

function plan(patch: Partial<NodePlan>): NodePlan {
  return {
    id: "n",
    name: "n",
    kind: "agent",
    persona: "",
    tools: [],
    incoming: [],
    outgoing: [],
    requiredIncoming: [],
    optionalIncoming: [],
    ...patch,
  };
}

test("reader 强制只读：声明里的写类工具被剥离", async () => {
  const env = await createTempRuntime();
  let ex: PiNodeExecutor | undefined;
  try {
    ex = await PiNodeExecutor.create({
      node: plan({ id: "r", kind: "reader", tools: ["read", "write", "bash", "edit"] }),
      cwd: env.ws,
      agentDir: env.agentDir,
      modelRuntime: env.runtime,
      model: env.model,
      workspace: env.ws,
    });
    const names = ex.getActiveToolNames();
    for (const bad of ["write", "bash", "edit"]) assert.ok(!names.includes(bad), `${bad} 不应出现`);
    assert.ok(names.includes("read"));
  } finally {
    ex?.dispose();
    env.cleanup();
  }
});

test("R1 inspector 未声明 tools 时不得拿到读写执行工具", async () => {
  const env = await createTempRuntime();
  let ex: PiNodeExecutor | undefined;
  try {
    ex = await PiNodeExecutor.create({
      node: plan({ id: "i", kind: "inspector" }),
      cwd: env.ws,
      agentDir: env.agentDir,
      modelRuntime: env.runtime,
      model: env.model,
      workspace: env.ws,
    });
    const names = ex.getActiveToolNames();
    for (const bad of ["read", "write", "bash", "edit"]) {
      assert.ok(!names.includes(bad), `${bad} 不应出现：${names.join(",")}`);
    }
    assert.ok(names.includes("inspector_verdict"));
  } finally {
    ex?.dispose();
    env.cleanup();
  }
});

test("R2 agent 缺省不挂 submit_spec（显式 opt-in）", async () => {
  const env = await createTempRuntime();
  let ex: PiNodeExecutor | undefined;
  try {
    ex = await PiNodeExecutor.create({
      node: plan({ id: "a", kind: "agent" }),
      cwd: env.ws,
      agentDir: env.agentDir,
      modelRuntime: env.runtime,
      model: env.model,
      workspace: env.ws,
    });
    assert.ok(!ex.getActiveToolNames().includes("submit_spec"), "未配置 assistant 不得挂载");
  } finally {
    ex?.dispose();
    env.cleanup();
  }
});

test("reader.tools 收窄到只读子集（不放大）", async () => {
  const env = await createTempRuntime();
  let ex: PiNodeExecutor | undefined;
  try {
    ex = await PiNodeExecutor.create({
      node: plan({ id: "r", kind: "reader", tools: ["read", "grep"] }),
      cwd: env.ws,
      agentDir: env.agentDir,
      modelRuntime: env.runtime,
      model: env.model,
      workspace: env.ws,
    });
    const names = ex.getActiveToolNames();
    assert.ok(names.includes("read") && names.includes("grep"));
    assert.ok(!names.includes("find") && !names.includes("ls"), `不应放大：${names.join(",")}`);
  } finally {
    ex?.dispose();
    env.cleanup();
  }
});

test("assistant 挂载 submit_spec 且在可见工具集里", async () => {
  const env = await createTempRuntime();
  let ex: PiNodeExecutor | undefined;
  try {
    ex = await PiNodeExecutor.create({
      node: plan({ id: "a", kind: "agent", tools: ["read", "submit_spec"], assistant: { tool: "submit_spec" } }),
      cwd: env.ws,
      agentDir: env.agentDir,
      modelRuntime: env.runtime,
      model: env.model,
      workspace: env.ws,
    });
    const names = ex.getActiveToolNames();
    assert.ok(names.includes("submit_spec"), `submit_spec 应可见，实际：${names.join(",")}`);
  } finally {
    ex?.dispose();
    env.cleanup();
  }
});

test("reset 新开会话：工具集不变、记忆清空由会话保证", async () => {
  const env = await createTempRuntime();
  let ex: PiNodeExecutor | undefined;
  try {
    ex = await PiNodeExecutor.create({
      node: plan({ id: "w", kind: "engineer", tools: ["read"] }),
      cwd: env.ws,
      agentDir: env.agentDir,
      modelRuntime: env.runtime,
      model: env.model,
      workspace: env.ws,
    });
    const before = ex.getActiveToolNames();
    await ex.reset();
    assert.deepEqual(ex.getActiveToolNames(), before);
  } finally {
    ex?.dispose();
    env.cleanup();
  }
});
