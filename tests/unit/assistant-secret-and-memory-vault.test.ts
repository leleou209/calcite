import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import {
  ASSISTANT_TOOL_NAMES,
  VAULT_ASSISTANT_TOOL_NAMES,
  AssistantMemoryStore,
  AssistantSecretVaultStore,
  AssistantService,
  InMemoryProposalSink,
  buildAssistantTools,
  detectAndAnnotateSecrets,
  maskSecret,
  replaceDetectedSecretsWithRefs,
  type AssistantInspectPorts,
  type AssistantStreamEvent,
  type SessionRunner,
} from "@calcite/copilot";
import { RPC_V2_METHODS } from "@calcite/rpc";
import { createAssistantVaultRpcHandlers } from "../../apps/daemon/src/modules/assistant/memory-secrets-rpc.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeMinimalInspectPorts(
  secretVault: AssistantSecretVaultStore,
  assistantMemory: AssistantMemoryStore,
): AssistantInspectPorts {
  return {
    listRuns: () => [],
    runView: () => {
      throw new Error("not used");
    },
    runTools: () => [],
    listEntries: () => [],
    readBlackboard: () => ({}),
    listConfiguredModels: () => [],
    secretVault,
    assistantMemory,
  };
}

describe("Secret Detector — 自动识别、标注与占位符防误报", () => {
  it("recognizes multi-provider API keys and auto-annotates name/provider/tags", () => {
    const fakeOpenAi = "sk-proj-TestKeyAlphaBetaGammaDelta1234567890ABCD";
    const fakeGithub = "ghp_1234567890abcdefghijklmnopqrstuvWX99";
    const fakeGemini = "AIzaSyD9876543210abcdefghijklmnopqrstuv";
    const text = [
      `生产环境 OpenAI Key: ${fakeOpenAi}`,
      `仓库 Token: ${fakeGithub}`,
      `Gemini: ${fakeGemini}`,
    ].join("\n");

    const detected = detectAndAnnotateSecrets(text);
    assert.equal(detected.length, 3);

    const providers = detected.map((d) => d.provider);
    assert.deepEqual(providers, ["openai", "github", "google"]);
    assert.ok(detected[0]!.tags.includes("openai"));
    assert.ok(detected[0]!.tags.includes("prod"), "should extract env tag 'prod' from 生产环境");
    assert.ok(detected[1]!.tags.includes("github"));
    assert.ok(detected[2]!.tags.includes("google"));

    const redacted = replaceDetectedSecretsWithRefs(
      text,
      detected.map((d, idx) => ({
        start: d.start,
        end: d.end,
        annotation: {
          id: `sec_${idx}`,
          name: d.suggestedName,
          provider: d.provider,
          tags: d.tags,
          maskedValue: maskSecret(d.rawValue),
          fingerprint: d.fingerprint,
          created: true,
        },
      })),
    );
    assert.equal(redacted.includes(fakeOpenAi), false);
    assert.equal(redacted.includes(fakeGithub), false);
    assert.equal(redacted.includes(fakeGemini), false);
    assert.ok(redacted.includes("id=sec_0"));
    assert.ok(redacted.includes("id=sec_2"));
  });

  it("detects contextual Chinese/env-var secrets and ignores placeholders", () => {
    const fakeCustom = "ds_live_98a7b6c5d4e3f2a1b0c9d8e7f6a5";
    const text = [
      `我的 DeepSeek 密钥是 ${fakeCustom}`,
      "OPENAI_API_KEY=sk-xxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "API_KEY=your_api_key_here_placeholder",
    ].join("\n");

    const detected = detectAndAnnotateSecrets(text);
    assert.equal(detected.length, 1);
    assert.equal(detected[0]!.rawValue, fakeCustom);
    assert.equal(detected[0]!.provider, "deepseek");
  });
});

describe("AssistantSecretVaultStore — AES-256-GCM 加密存储、指纹去重与自动脱敏", () => {
  it("encrypts secrets at rest with zero plaintext on disk and deduplicates by fingerprint", () => {
    const dir = makeTempDir("calcite-secret-vault-");
    try {
      const vault = new AssistantSecretVaultStore(dir);
      const rawKey = "sk-ant-api03-SuperSecretValueForUnitTest9876543210XYZ";

      const first = vault.upsert({
        secret: rawKey,
        name: "Anthropic 生产主 Key",
        provider: "anthropic",
        tags: ["anthropic", "prod"],
        note: "用于主力模型",
        source: "manual",
      });
      assert.equal(first.created, true);
      assert.equal(first.entry.provider, "anthropic");
      assert.ok(first.entry.maskedValue.includes("****"));
      assert.equal(first.entry.maskedValue.includes("SuperSecretValue"), false);

      // Verify disk file is encrypted and contains NO plaintext secret
      const rawDisk = readFileSync(vault.filePath, "utf8");
      assert.equal(rawDisk.includes(rawKey), false, "vault JSON on disk MUST NOT contain plaintext secret");
      assert.equal(rawDisk.includes("SuperSecretValue"), false);

      // Re-upsert same secret deduplicates and merges tags
      const second = vault.upsert({
        secret: rawKey,
        tags: ["claude", "prod"],
        source: "auto_detected",
      });
      assert.equal(second.created, false);
      assert.equal(second.entry.id, first.entry.id);
      assert.ok(second.entry.tags.includes("claude"));
      assert.ok(second.entry.tags.includes("anthropic"));

      // Reload from fresh store instance and reveal
      const reloaded = new AssistantSecretVaultStore(dir);
      assert.equal(reloaded.list().length, 1);
      const revealed = reloaded.reveal(first.entry.id);
      assert.equal(revealed.secret, rawKey);

      // Update metadata & delete
      const updated = reloaded.updateMeta(first.entry.id, { name: "Claude 专用 Key", tags: ["claude"] });
      assert.equal(updated.name, "Claude 专用 Key");
      assert.deepEqual(updated.tags, ["claude"]);

      const del = reloaded.delete(first.entry.id);
      assert.equal(del.deleted, true);
      assert.equal(reloaded.list().length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("honors autoCaptureSecrets setting toggle and fails loud on corrupted JSON", () => {
    const dir = makeTempDir("calcite-secret-vault-cfg-");
    try {
      const vault = new AssistantSecretVaultStore(dir);
      const sampleKey = "ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";

      vault.updateSettings({ autoCaptureSecrets: false });
      const skipped = vault.captureAndRedactMessage(`token: ${sampleKey}`);
      assert.equal(skipped.captured.length, 0);
      assert.equal(skipped.redactedText, `token: ${sampleKey}`);

      vault.updateSettings({ autoCaptureSecrets: true });
      const captured = vault.captureAndRedactMessage(`token: ${sampleKey}`);
      assert.equal(captured.captured.length, 1);
      assert.equal(captured.redactedText.includes(sampleKey), false);

      writeFileSync(vault.filePath, "{broken json", "utf8");
      const broken = new AssistantSecretVaultStore(dir);
      assert.throws(() => broken.list(), /损坏/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("AssistantMemoryStore — 跨项目助手记忆库与提示词摘要注入", () => {
  it("supports CRUD, search with hitCount, and pinned digest injection", () => {
    const dir = makeTempDir("calcite-memory-vault-");
    try {
      const store = new AssistantMemoryStore(dir);
      const m1 = store.save({
        title: "回复风格偏好",
        content: "回答保持精简，先给结论再给步骤。",
        category: "preference",
        tags: ["style", "concise"],
        pinned: true,
      });
      const m2 = store.save({
        title: "发版前必须跑 typecheck",
        content: "每次改完代码先执行 pnpm typecheck 与单元测试。",
        category: "rule",
        tags: ["release", "qa"],
        pinned: true,
      });
      store.save({
        title: "普通背景事实",
        content: "工作区在 Windows PowerShell 5.1 环境下运行。",
        category: "fact",
        tags: ["windows", "shell"],
        pinned: false,
      });

      assert.equal(m1.created, true);
      assert.equal(m2.created, true);

      const hits = store.search("PowerShell Windows", { recordHits: true });
      assert.equal(hits.length, 1);
      assert.equal(hits[0]!.hitCount, 1);

      const digest = store.buildPromptDigest();
      assert.ok(digest);
      assert.ok(digest!.includes("回复风格偏好"));
      assert.ok(digest!.includes("发版前必须跑 typecheck"));
      assert.ok(digest!.includes("assistant_memory_search"), "should hint about remaining unpinned memories");

      // Disable m2 -> should disappear from digest
      store.update(m2.item.id, { enabled: false });
      const digest2 = store.buildPromptDigest();
      assert.ok(digest2);
      assert.equal(digest2!.includes("发版前必须跑 typecheck"), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("AssistantService + Tools + Daemon Extension RPC 端到端集成", () => {
  it("auto-captures & redacts secrets on user turn, injects memory/vault context, and keeps invariants intact", async () => {
    const workspaceDir = makeTempDir("calcite-assistant-vault-ws-");
    const agentDir = makeTempDir("calcite-assistant-vault-agent-");
    try {
      // Invariant checks
      assert.equal(ASSISTANT_TOOL_NAMES.length, 34);
      for (const toolName of [
        "secret_vault_list",
        "secret_vault_store",
        "secret_vault_tag",
        "secret_vault_delete",
        "assistant_memory_list",
        "assistant_memory_search",
        "assistant_memory_save",
        "assistant_memory_delete",
      ]) {
        assert.ok(VAULT_ASSISTANT_TOOL_NAMES.has(toolName), `missing vault tool ${toolName}`);
      }
      assert.equal(RPC_V2_METHODS.length, 253);

      const graphStore = new GraphPackageStore(workspaceDir);
      const prefabs = new PrefabRegistry({ workspaceDir });
      prefabs.loadAll();
      const secretVault = new AssistantSecretVaultStore(agentDir);
      const assistantMemory = new AssistantMemoryStore(agentDir);
      const inspect = makeMinimalInspectPorts(secretVault, assistantMemory);

      assistantMemory.save({
        title: "默认中文精简沟通",
        content: "除非用户要求英文，否则全程中文精简回复。",
        category: "preference",
        pinned: true,
      });

      let capturedSystemPrompt = "";
      let capturedPrompt = "";
      const events: AssistantStreamEvent[] = [];

      const sessionRunner: SessionRunner = {
        async createSession(deps) {
          capturedSystemPrompt = deps.systemPrompt;
          const listeners = new Set<(event: unknown) => void>();
          let text = "";
          return {
            subscribe(listener: (event: unknown) => void) {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
            getActiveToolNames() {
              return deps.tools.map((t) => t.name);
            },
            getLastAssistantText() {
              return text;
            },
            async run(input: string) {
              capturedPrompt = input;
              text = "已收到并安全归档密钥引用。";
              for (const l of listeners) {
                l({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });
              }
            },
            async dispose() {},
          } as never;
        },
      };

      const service = new AssistantService({
        workspaceDir,
        store: graphStore,
        prefabs,
        inspect,
        secretVault,
        assistantMemory,
        sessionRunner,
        publish: (_threadId, ev) => {
          events.push(ev);
        },
      });

      const thread = service.createThread("graph-vault-test", "密钥测试会话");
      const rawSecret = "sk-proj-LiveSecretShouldNeverLeakToHistory9876543210";

      await service.sendMessage(
        "graph-vault-test",
        thread.threadId,
        `帮我记住这个生产 OpenAI 密钥：${rawSecret}`,
      );

      // 1. Prompt sent to LLM MUST NOT contain plaintext secret, and MUST include pinned memory + vault summary
      assert.equal(capturedPrompt.includes(rawSecret), false, "LLM prompt must be redacted");
      assert.ok(capturedSystemPrompt.includes("默认中文精简沟通"), "systemPrompt must include pinned memory digest");
      assert.ok(capturedSystemPrompt.includes("全局密钥库"), "systemPrompt must include secret vault summary");

      // 2. Persisted thread message MUST NOT contain plaintext secret, and MUST carry capturedSecrets annotation
      const detail = service.getThread("graph-vault-test", thread.threadId);
      assert.ok(detail);
      const userMsg = detail!.messages.find((m) => m.role === "user");
      assert.ok(userMsg);
      assert.equal(userMsg!.content.includes(rawSecret), false);
      assert.equal(userMsg!.capturedSecrets?.length, 1);
      assert.equal(userMsg!.capturedSecrets![0]!.provider, "openai");
      assert.equal(userMsg!.capturedSecrets![0]!.created, true);

      // 3. NO file anywhere inside workspaceDir (including messages.jsonl) may contain plaintext secret
      const walkFiles = (root: string): string[] => {
        const res: string[] = [];
        for (const name of readdirSync(root)) {
          const full = join(root, name);
          if (statSync(full).isDirectory()) res.push(...walkFiles(full));
          else res.push(full);
        }
        return res;
      };
      const wsFiles = walkFiles(workspaceDir);
      assert.ok(wsFiles.some((f) => f.endsWith("messages.jsonl")), "thread messages file should exist");
      for (const file of wsFiles) {
        const text = readFileSync(file, "utf8");
        assert.equal(text.includes(rawSecret), false, `workspace file must never store plaintext secret: ${file}`);
      }

      // 4. Event assistant_secrets_captured must have fired
      assert.ok(events.some((e) => e.type === "assistant_secrets_captured"));

      // 5. Verify tools mount & permission gating & zero plaintext exposure
      const readonlyTools = buildAssistantTools({
        graphId: "graph-vault-test",
        store: graphStore,
        prefabs,
        sink: new InMemoryProposalSink(),
        inspect,
        permissionTier: "readonly",
      });
      const readonlyNames = readonlyTools.map((t) => t.name);
      assert.ok(readonlyNames.includes("secret_vault_list"));
      assert.ok(readonlyNames.includes("assistant_memory_list"));
      assert.ok(readonlyNames.includes("assistant_memory_search"));
      assert.equal(readonlyNames.includes("secret_vault_delete"), false, "readonly must not mount delete tool");
      assert.equal(readonlyNames.includes("assistant_memory_save"), false, "readonly must not mount memory save");

      const listTool = readonlyTools.find((t) => t.name === "secret_vault_list")!;
      const listRes = await listTool.execute("tc-1", {}, undefined, undefined, {} as never);
      const listText = listRes.content.map((c) => ("text" in c ? c.text : "")).join("");
      assert.equal(listText.includes(rawSecret), false, "LLM tool output must NEVER contain plaintext secret");
      assert.ok(listText.includes("openai"));

      // 6. Verify Daemon extension RPC handlers roundtrip
      const handlers = createAssistantVaultRpcHandlers(secretVault, assistantMemory);
      const rpcSecrets = (await handlers["assistant.secret_list"]!.run({})) as {
        entries: Array<{ id: string; provider: string }>;
        settings: { autoCaptureSecrets: boolean };
      };
      assert.equal(rpcSecrets.entries.length, 1);
      assert.equal(rpcSecrets.settings.autoCaptureSecrets, true);

      const rpcReveal = (await handlers["assistant.secret_reveal"]!.run({
        id: rpcSecrets.entries[0]!.id,
      })) as { secret: string };
      assert.equal(rpcReveal.secret, rawSecret);

      const rpcMemSaved = (await handlers["assistant.memory_save"]!.run({
        title: "RPC 新增记忆",
        content: "测试通过 RPC 写入全局记忆库",
        category: "workflow",
        pinned: false,
      })) as { created: boolean; item: { id: string } };
      assert.equal(rpcMemSaved.created, true);

      const rpcMemList = (await handlers["assistant.memory_list"]!.run({})) as {
        items: Array<{ id: string }>;
      };
      assert.equal(rpcMemList.items.length, 2);
    } finally {
      rmSync(workspaceDir, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
    }
  });
});
