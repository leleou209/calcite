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

const loader: ResourceLoader = {
  getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
  getSkills: () => ({ skills: [], diagnostics: [] }),
  getPrompts: () => ({ prompts: [], diagnostics: [] }),
  getThemes: () => ({ themes: [], diagnostics: [] }),
  getAgentsFiles: () => ({ agentsFiles: [] }),
  getSystemPrompt: () => "你是测试代理，按指令回答。",
  getSystemPromptSource: () => undefined,
  getAppendSystemPrompt: () => [],
  getAppendSystemPromptSources: () => [],
  extendResources: () => {},
  reload: async () => {},
};

async function main() {
  const runtime = await ModelRuntime.create({
    authPath: join(AGENT_DIR, "auth.json"),
    modelsPath: join(AGENT_DIR, "models.json"),
  });
  const model = runtime.getModel("cc-switch-longcat", "LongCat-2.5")!;
  const { session } = await createAgentSession({
    cwd: join(WORK, "diag"), agentDir: AGENT_DIR, modelRuntime: runtime, model,
    thinkingLevel: "off", resourceLoader: loader, sessionManager: SessionManager.create(join(WORK, "diag")), tools: [],
  });

  session.subscribe((e) => {
    const extra = e.type === "message_end" ? ` role=${e.message.role}` : "";
    console.log("  [event]", e.type, "aborted=", (e as any).aborted ?? "", extra);
  });

  console.log("== prompt 1 ==");
  await session.prompt("说一句你好");
  console.log("last1:", session.getLastAssistantText());
  console.log("stats:", JSON.stringify(session.getSessionStats()));

  console.log("== followUp ==");
  const r = await session.followUp("现在说一句关于春天的话");
  console.log("followUp returned:", r);
  await session.waitForIdle();
  console.log("last2:", session.getLastAssistantText());
  console.log("stats:", JSON.stringify(session.getSessionStats()));
  session.dispose();
}
main().catch((e) => { console.error(e); process.exit(1); });
