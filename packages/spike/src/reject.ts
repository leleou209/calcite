/**
 * spike 补强：强制 REJECT，验证「同一会话 followUp 回流 + 节点记忆保留」
 * 手法：inspector 要求正文必须出现「紫藤」二字，否则 REJECT；
 *       engineer 首轮不会写，回流后应带着记忆补上。
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import {
  createAgentSession,
  createExtensionRuntime,
  defineTool,
  ModelRuntime,
  SessionManager,
  type ResourceLoader,
} from "@earendil-works/pi-coding-agent";

const AGENT_DIR = process.env.PI_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const WORK = process.env.CALCITE_WORK ?? join(process.cwd(), ".work");

function makeLoader(persona: string): ResourceLoader {
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => persona,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

async function main() {
  const runtime = await ModelRuntime.create({
    authPath: join(AGENT_DIR, "auth.json"),
    modelsPath: join(AGENT_DIR, "models.json"),
  });
  const model = runtime.getModel("cc-switch-longcat", "LongCat-2.5");
  if (!model) throw new Error("model 未解析");

  const verdictState: { verdict?: string; reason?: string } = {};
  const inspectorVerdict = defineTool({
    name: "inspector_verdict",
    label: "提交验收判定",
    description: "你必须调用此工具提交判定。verdict 只能是 PASS 或 REJECT，reason 用中文说明。",
    parameters: Type.Object({
      verdict: Type.Union([Type.Literal("PASS"), Type.Literal("REJECT")]),
      reason: Type.String(),
    }),
    async execute(_id, params) {
      verdictState.verdict = params.verdict;
      verdictState.reason = params.reason;
      return { content: [{ type: "text", text: "ok" }], details: {} };
    },
  });

  const engMgr = SessionManager.create(join(WORK, "reject-engineer"));
  const insMgr = SessionManager.create(join(WORK, "reject-inspector"));
  const engLoader = makeLoader("你是工程师。按要求写一句中文，只输出正文。");
  const insLoader = makeLoader(
    "你是验收员。只有当产出中出现「紫藤」二字时才判 PASS，否则 REJECT。必须调用 inspector_verdict 工具。",
  );

  const { session: engineer } = await createAgentSession({
    cwd: WORK, agentDir: AGENT_DIR, modelRuntime: runtime, model, thinkingLevel: "off",
    resourceLoader: engLoader, sessionManager: engMgr, tools: [],
  });
  const { session: inspector } = await createAgentSession({
    cwd: WORK, agentDir: AGENT_DIR, modelRuntime: runtime, model, thinkingLevel: "off",
    resourceLoader: insLoader, sessionManager: insMgr, noTools: "builtin", customTools: [inspectorVerdict],
  });

  await engineer.prompt("写一句关于清晨的句子的。");
  let content = engineer.getLastAssistantText() ?? "";
  console.log("轮1 engineer:", content);
  console.log("轮1 含紫藤:", content.includes("紫藤"));

  let ok = false;
  for (let round = 1; round <= 3; round++) {
    verdictState.verdict = undefined;
    await inspector.prompt(`验收：\n${content}`);
    const v = verdictState.verdict ?? "REJECT";
    console.log(`轮${round} inspector:`, v, "|", verdictState.reason ?? "");
    if (v === "PASS") { ok = true; break; }
    if (round === 3) break;
    await engineer.sendUserMessage(`验收未通过：${verdictState.reason}。请修改，记得满足验收要求。`);
    content = engineer.getLastAssistantText() ?? content;
    console.log(`轮${round + 1} engineer（回流）:`, content);
    console.log(`轮${round + 1} 含紫藤:`, content.includes("紫藤"));
  }
  console.log("[结果]", ok ? "PASS（回流+记忆生效）" : "FAILED");
  engineer.dispose();
  inspector.dispose();
  if (!ok) process.exit(2);
}

main().catch((err) => { console.error("REJECT SPIKE FAILED:", err); process.exit(1); });
