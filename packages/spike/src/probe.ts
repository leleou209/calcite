/**
 * 探针 0：验证 pi 内核三件事
 *   1. getModel 能解析到 longcat 模型
 *   2. 无头会话（自定义 ResourceLoader，无发现、无 TUI）能起
 *   3. prompt 能拿到文本
 */
import { homedir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession,
  createExtensionRuntime,
  ModelRuntime,
  SessionManager,
  type ResourceLoader,
} from "@earendil-works/pi-coding-agent";

const AGENT_DIR = process.env.PI_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const WORK = process.env.CALCITE_WORK ?? join(process.cwd(), ".work");

async function main() {
  const runtime = await ModelRuntime.create({
    authPath: join(AGENT_DIR, "auth.json"),
    modelsPath: join(AGENT_DIR, "models.json"),
  });
  const model = runtime.getModel("cc-switch-longcat", "LongCat-2.5");
  if (!model) throw new Error("ModelRuntime 未解析到 cc-switch-longcat/LongCat-2.5");
  console.log("[1] model:", model.provider + "/" + model.id);

  const resourceLoader: ResourceLoader = {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => "你是一个极简测试代理。用一句中文短句回答。",
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };

  const sessionManager = SessionManager.create(WORK);
  const { session } = await createAgentSession({
    cwd: WORK,
    agentDir: AGENT_DIR,
    modelRuntime: runtime,
    model,
    thinkingLevel: "off",
    resourceLoader,
    sessionManager,
    tools: ["read"],
  });
  console.log("[2] session created:", session.getSessionId?.() ?? "(no id)");

  session.subscribe((event) => {
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      process.stdout.write(event.assistantMessageEvent.delta);
    }
  });

  await session.prompt("说一句你好");
  const text = session.getLastAssistantText();
  console.log("\n[3] reply length:", text.length);
  console.log("[3] reply head:", text.slice(0, 120).replace(/\n/g, " "));

  session.dispose();
}

main().catch((err) => {
  console.error("PROBE FAILED:", err);
  process.exit(1);
});
