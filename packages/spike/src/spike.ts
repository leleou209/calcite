/**
 * 最小闭环 spike：engineer → inspector，PASS/REJECT 回流
 *
 * 验证点：
 *   1. 一个节点 = 一个 pi AgentSession（persona 注入干净）
 *   2. 工具白名单生效（engineer 只有 read；inspector 只有自定义判定工具）
 *   3. inspector 用结构化工具 inspector_verdict 提交判定（不解析文本）
 *   4. REJECT 用同一会话 followUp 回流，节点记忆保留
 *   5. 会话持久化落盘；重置 = 新开会话
 */
import { existsSync, readdirSync } from "node:fs";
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
const MAX_LOOP = 3;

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

  // ── inspector 结构化判定工具 ──
  const verdictState: { verdict?: string; reason?: string } = {};
  const inspectorVerdict = defineTool({
    name: "inspector_verdict",
    label: "提交验收判定",
    description: "你必须调用此工具提交验收判定。verdict 只能是 PASS 或 REJECT，reason 用中文说明依据。",
    parameters: Type.Object({
      verdict: Type.Union([Type.Literal("PASS"), Type.Literal("REJECT")]),
      reason: Type.String(),
    }),
    async execute(_id, params) {
      verdictState.verdict = params.verdict;
      verdictState.reason = params.reason;
      return { content: [{ type: "text", text: `已记录判定：${params.verdict}` }], details: {} };
    },
  });

  const engineerLoader = makeLoader(
    "你是一名工程师。任务：根据要求写一段中文短文（80 字以内）。只输出正文，不要提问，不要调用工具。",
  );
  const inspectorLoader = makeLoader(
    "你是一名验收员。任务：判断工程师的产出是否满足要求。你必须调用 inspector_verdict 工具提交判定，" +
      "verdict 为 PASS 或 REJECT，reason 用中文说明。不要输出多余内容。",
  );

  const engMgr = SessionManager.create(join(WORK, "engineer"));
  const insMgr = SessionManager.create(join(WORK, "inspector"));

  const { session: engineer } = await createAgentSession({
    cwd: WORK,
    agentDir: AGENT_DIR,
    modelRuntime: runtime,
    model,
    thinkingLevel: "off",
    resourceLoader: engineerLoader,
    sessionManager: engMgr,
    tools: ["read"],
  });
  const { session: inspector } = await createAgentSession({
    cwd: WORK,
    agentDir: AGENT_DIR,
    modelRuntime: runtime,
    model,
    thinkingLevel: "off",
    resourceLoader: inspectorLoader,
    sessionManager: insMgr,
    noTools: "builtin",
    customTools: [inspectorVerdict],
  });

  console.log("[工具] engineer:", engineer.getActiveToolNames().join(","));
  console.log("[工具] inspector:", inspector.getActiveToolNames().join(","));

  const task = "写一段关于「清晨的菜市场」的短文，要求有烟火气。";

  // ── 第 1 轮：engineer 产出 ──
  await engineer.prompt(task);
  let content = engineer.getLastAssistantText() ?? "";
  console.log("\n=== 轮 1 · engineer ===\n" + content);

  let final = "FAILED";
  for (let round = 1; round <= MAX_LOOP; round++) {
    // ── inspector 验收 ──
    verdictState.verdict = undefined;
    verdictState.reason = undefined;
    await inspector.prompt(`请验收以下产出（第 ${round} 轮）：\n${content}`);
    const toolVerdict = verdictState.verdict;
    const text = inspector.getLastAssistantText() ?? "";
    // 兜底：模型没调工具时解析文本（spike 里仅作观测）
    const parsed = /PASS|REJECT/.exec(text)?.[0];
    const verdict = toolVerdict ?? parsed ?? "REJECT";
    const reason = verdictState.reason ?? "(未给出)";
    console.log(`\n=== 轮 ${round} · inspector ===`);
    console.log("  工具判定:", toolVerdict ?? "(未调用)");
    console.log("  文本兜底:", parsed ?? "(无)");
    console.log("  采用:", verdict, "| 理由:", reason);

    if (verdict === "PASS") {
      final = "PASS";
      break;
    }
    if (round === MAX_LOOP) {
      final = "FAILED";
      break;
    }
    // ── REJECT 回流：同一 engineer 会话 followUp，记忆保留 ──
    await engineer.followUp(`验收未通过，理由：${reason}\n请据此修改你的产出。`);
    content = engineer.getLastAssistantText() ?? content;
    console.log(`\n=== 轮 ${round + 1} · engineer（回流后）===\n` + content);
  }

  console.log("\n[结果]", final);

  // ── 持久化验证 ──
  const sessDir = join(WORK, "engineer");
  console.log("[持久化] engineer 会话目录存在:", existsSync(sessDir));
  if (existsSync(sessDir)) {
    console.log("[持久化] 文件:", readdirSync(sessDir).slice(0, 5).join(", "));
  }

  engineer.dispose();
  inspector.dispose();

  // ── 重置验证：新开会话（新记忆）──
  const freshMgr = SessionManager.create(join(WORK, "engineer"));
  const { session: fresh } = await createAgentSession({
    cwd: WORK,
    agentDir: AGENT_DIR,
    modelRuntime: runtime,
    model,
    thinkingLevel: "off",
    resourceLoader: engineerLoader,
    sessionManager: freshMgr,
    tools: ["read"],
  });
  await fresh.prompt("用一句话自我介绍。");
  console.log("[重置] 新会话reply:", (fresh.getLastAssistantText() ?? "").slice(0, 60));
  fresh.dispose();
}

main().catch((err) => {
  console.error("SPIKE FAILED:", err);
  process.exit(1);
});
