/**
 * 粘贴图片端到端单元测试：
 * 1. MountRegistry.importLocalAsset 支持 dataBase64 图片落盘、魔数校验与非法格式拦截；
 * 2. createLoadImageAttachmentPort 安全读取图内 assets 图片为 base64；
 * 3. AssistantService.sendMessage 持久化 userMsg.attachments，并在模型支持视觉时直传 images，不支持视觉时优雅降级不报错。
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  AssistantService,
  type CopilotSession,
  type CopilotSessionRunOptions,
  type SessionRunner,
} from "@calcite/copilot";
import { GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import { MountRegistry } from "../../apps/daemon/src/mount-registry.ts";
import { createLoadImageAttachmentPort } from "../../apps/daemon/src/modules/assistant/media-selection-port.ts";

// 合法 1x1 透明 PNG
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

test("MountRegistry.importLocalAsset: saves pasted PNG base64 safely and rejects fake non-image bytes", () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-paste-img-"));
  try {
    const mounts = new MountRegistry(ws);
    const imported = mounts.importLocalAsset({
      graphId: "g-img-test",
      dataBase64: TINY_PNG_BASE64,
      name: "screenshot.png",
      mimeType: "image/png",
    });

    assert.equal(imported.kind, "image");
    assert.equal(imported.mimeType, "image/png");
    assert.match(imported.uri, /^assets\/[a-f0-9]{12}-screenshot\.png$/);
    const savedPath = join(ws, ".calcite", "graphs", "g-img-test", imported.uri);
    assert.equal(existsSync(savedPath), true);

    const loader = createLoadImageAttachmentPort(ws, mounts);
    const loaded = loader({ graphId: "g-img-test", uri: imported.uri, mimeType: imported.mimeType });
    assert.ok(loaded);
    assert.equal(loaded.mimeType, "image/png");
    assert.equal(loaded.data, TINY_PNG_BASE64);

    // 伪造文本伪装成 PNG 必须被魔数校验拒绝
    assert.throws(
      () =>
        mounts.importLocalAsset({
          graphId: "g-img-test",
          dataBase64: Buffer.from("<svg><script>alert(1)</script></svg>").toString("base64"),
          name: "evil.png",
          mimeType: "image/png",
        }),
      /仅支持 PNG \/ JPEG \/ WebP \/ GIF/,
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("AssistantService persists attachments and forwards images to vision-capable models only", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-assistant-img-"));
  try {
    const graphId = "g-img-paste";
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const mounts = new MountRegistry(ws);
    const imported = mounts.importLocalAsset({
      graphId,
      dataBase64: TINY_PNG_BASE64,
      name: "bug-screen.png",
      mimeType: "image/png",
    });

    const receivedCalls: Array<{ input: string; options?: CopilotSessionRunOptions }> = [];
    let supportsImage = true;

    const fakeRunner: SessionRunner = {
      resolveModelCapability: () => ({ ok: true, supportsImage }),
      createSession: async (deps): Promise<CopilotSession> => ({
        run: async (input, options) => {
          receivedCalls.push({ input, options });
        },
        getActiveToolNames: () => deps.tools.map((t) => t.name),
        getLastAssistantText: () => "已看到截图内容。",
        dispose: async () => undefined,
      }),
    };

    const service = new AssistantService({
      workspaceDir: ws,
      store,
      prefabs,
      sessionRunner: fakeRunner,
      inspect: {
        listRuns: () => [],
        runView: () => null,
        runTools: () => [],
        listEntries: () => [],
        readBlackboard: () => ({}),
        listConfiguredModels: () => [],
        loadImageAttachment: createLoadImageAttachmentPort(ws, mounts),
      },
    });

    const thread = service.createThread(graphId, "图片测试");
    const att = { uri: imported.uri, name: imported.name, mimeType: imported.mimeType };

    // 1. 支持视觉的模型应收到 base64 images
    await service.sendMessage(graphId, thread.threadId, "帮我看下这张截图", {
      attachments: [att],
    });
    assert.equal(receivedCalls.length, 1);
    assert.equal(receivedCalls[0]!.options?.images?.length, 1);
    assert.equal(receivedCalls[0]!.options?.images?.[0]?.mimeType, "image/png");
    assert.equal(receivedCalls[0]!.options?.images?.[0]?.data, TINY_PNG_BASE64);

    // 持久化消息应包含 attachments
    const saved = service.getThread(graphId, thread.threadId);
    const userMsg = saved?.messages.find((m) => m.role === "user");
    assert.equal(userMsg?.attachments?.length, 1);
    assert.equal(userMsg?.attachments?.[0]?.uri, imported.uri);

    // 2. 纯文本模型（supportsImage=false）应跳过裸图直传，不报错
    supportsImage = false;
    await service.sendMessage(graphId, thread.threadId, "再看一遍", {
      attachments: [att],
    });
    assert.equal(receivedCalls.length, 2);
    assert.equal(receivedCalls[1]!.options, undefined);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
