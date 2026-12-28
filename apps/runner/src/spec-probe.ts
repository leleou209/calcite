/** 聚焦探针：确认 assistant 节点会调用 submit_spec（不跑整图）。 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { NodePlan } from "@calcite/contract";
import { ModelRuntime, PiNodeExecutor } from "@calcite/node-agent";

const AGENT_DIR = process.env.PI_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const WORK = resolve(process.env.CALCITE_WORK ?? join(process.cwd(), ".work"));

async function main() {
  const runtime = await ModelRuntime.create({
    authPath: join(AGENT_DIR, "auth.json"),
    modelsPath: join(AGENT_DIR, "models.json"),
  });
  const model = runtime.getModel(process.env.PI_PROVIDER ?? "cc-switch-longcat", process.env.PI_MODEL ?? "LongCat-2.5");
  if (!model) throw new Error("model 未解析");

  const node: NodePlan = {
    id: "assistant",
    name: "assistant",
    kind: "agent",
    persona:
      "你是方解石的 AI 助手。你的唯一职责：把用户主题变成一个具体、可验收的小项目需求。" +
      "你必须调用 submit_spec 工具提交（name/language/description/features/acceptance），" +
      "不要在正文里重复需求，不要使用其他工具。",
    tools: ["read", "submit_spec"],
    assistant: { tool: "submit_spec" },
    incoming: [],
    outgoing: [],
    requiredIncoming: [],
    optionalIncoming: [],
  };

  const ex = await PiNodeExecutor.create({ node, cwd: WORK, agentDir: AGENT_DIR, modelRuntime: runtime, model, workspace: WORK });
  console.log("active tools:", ex.getActiveToolNames?.() ?? "(n/a)");
  const r = await ex.execute({
    node,
    input: "主题：做一个小而有用的开发者命令行工具（CLI），语言限 Python（标准库即可）。要求能真实运行、可自动验收。",
    entry: 1,
  });
  console.log("spec:", JSON.stringify(r.spec, null, 2));
  console.log("content head:", (r.content ?? "").slice(0, 120).replace(/\n/g, " "));
  ex.dispose();
  if (!r.spec) process.exit(2);
}

main().catch((e) => { console.error(e); process.exit(1); });
