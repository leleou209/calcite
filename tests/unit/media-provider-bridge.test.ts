/**
 * Track E2：真实图像/视频媒体生成 Provider 桥接单元测试。
 *
 * 覆盖：
 * 1. OpenAI 兼容 `/images/generations`（`b64_json` + `url` 有界下载）与 401 密钥脱敏；
 * 2. Google Gemini 原生 `:generateContent` 图像模态（含参考图 inlineData）与 Imagen `:predict`；
 * 3. 未配置模型提供商（以及视频节点缺少视频模型）诚实 fail-loud `MEDIA_PROVIDER_NOT_CONFIGURED`，
 *    并经 `classifyRuntimeError` 校验 `code === "MEDIA_PROVIDER_NOT_CONFIGURED"` 与 `recovery.action === "open_settings_model"`；
 * 4. 恶意 `outputDir: "../../outside"` 路径穿越拦截；
 * 5. `MediaGenNodeExecutor` 透传 `node.config.provider` / `node.config.model` 与错误捕获脱敏。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyRuntimeError,
  type CompiledNodePlan,
  type EdgeDefV2,
  type GraphTopologyDef,
  type NodeConfig,
  type NodeInstanceDef,
} from "@calcite/contract";
import { compileGraphV2 } from "@calcite/graph";
import {
  CalciteModelService,
  MediaGenNodeExecutor,
  type MediaGenInvocation,
} from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { createMediaGeneratorBridge } from "../../apps/daemon/src/media-provider-bridge.ts";

/** 最小合法 1x1 透明 PNG 字节流。 */
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const TINY_PNG_SHA256 = createHash("sha256").update(TINY_PNG).digest("hex");

function mkTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

async function startMockServer(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

function makeMediaCompiledNode(
  ws: string,
  uid: string,
  prefabId: "builtin:media-image" | "builtin:media-video",
  overrides: Partial<NodeConfig> = {},
): CompiledNodePlan {
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  const prefab = prefabs.get(prefabId);
  assert.ok(prefab, `prefab ${prefabId} must exist`);
  const nodes: Record<string, NodeInstanceDef> = {
    [uid]: {
      uid,
      prefabId,
      primitive: prefab.primitive,
      overrides,
      lifecycle: "active",
      execMode: "active",
    },
  };
  const edges: Record<string, EdgeDefV2> = {};
  const topo: GraphTopologyDef = {
    schemaVersion: 2,
    id: `g-${uid}`,
    name: `g-${uid}`,
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes,
    edges,
  };
  const plan = compileGraphV2(topo, prefabs);
  const compiled = plan.nodes[uid];
  assert.ok(compiled);
  return compiled;
}

test("media-provider-bridge：OpenAI 兼容 /images/generations（b64_json 与 url 下载）落盘工作区且 401 脱敏", async () => {
  const ws = mkTempDir("calcite-media-oai-ws-");
  const agentDir = mkTempDir("calcite-media-oai-agent-");
  const secretKey = "sk-live-secret-token-999988887777";
  let mode: "b64" | "url" | "auth_error" = "b64";
  const seenRequests: Array<{ url: string; auth?: string; body: Record<string, unknown> }> = [];

  const mock = await startMockServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/assets/generated.png") {
      res.statusCode = 200;
      res.setHeader("content-type", "image/png");
      res.setHeader("content-length", String(TINY_PNG.byteLength));
      res.end(TINY_PNG);
      return;
    }
    if (req.method === "POST" && req.url === "/v1/images/generations") {
      const body = await readJsonBody(req);
      seenRequests.push({
        url: req.url,
        auth: req.headers.authorization,
        body,
      });
      if (mode === "auth_error") {
        res.statusCode = 401;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            error: {
              message: `Incorrect API key provided: ${secretKey}. Bearer ${secretKey}`,
            },
          }),
        );
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      if (mode === "b64") {
        res.end(
          JSON.stringify({
            data: [{ b64_json: TINY_PNG.toString("base64"), revised_prompt: "Neon rain alley" }],
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          data: [{ url: `${mock.url}/assets/generated.png` }],
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });

  try {
    const modelService = await CalciteModelService.create({ agentDir });
    await modelService.upsertCustomProvider({
      providerId: "oai-relay",
      name: "OpenAI Relay",
      api: "openai-compatible",
      baseUrl: `${mock.url}/v1`,
      apiKey: secretKey,
      models: [{ id: "gpt-image-1", name: "GPT Image 1" }],
    });

    const bridge = createMediaGeneratorBridge({ modelService });

    // 1a. b64_json 路径
    mode = "b64";
    const resB64 = await bridge({
      nodeUid: "draw_poster",
      kind: "image",
      prompt: "赛博朋克海报",
      aspectRatio: "16:9",
      count: 1,
      cwd: ws,
      references: [],
    });
    assert.equal(resB64.attachments.length, 1);
    const att1 = resB64.attachments[0]!;
    assert.equal(att1.kind, "image");
    assert.equal(att1.mimeType, "image/png");
    assert.match(att1.uri, /^\.calcite\/media-gen\/draw_poster-\d+-0\.png$/);
    assert.equal(att1.sha256, TINY_PNG_SHA256);
    assert.equal(att1.sizeBytes, TINY_PNG.byteLength);
    const disk1 = join(ws, att1.uri);
    assert.equal(existsSync(disk1), true);
    assert.deepEqual(readFileSync(disk1), TINY_PNG);
    assert.equal(seenRequests[0]?.auth, `Bearer ${secretKey}`);
    assert.equal(seenRequests[0]?.body.model, "gpt-image-1");
    assert.equal(seenRequests[0]?.body.size, "1536x1024");
    assert.equal(seenRequests[0]?.body.response_format, "b64_json");

    // 1b. url 下载路径
    mode = "url";
    const resUrl = await bridge({
      nodeUid: "draw_url",
      kind: "image",
      prompt: "水墨山水画",
      resolution: "1024x1024",
      count: 1,
      cwd: ws,
      references: [],
    });
    assert.equal(resUrl.attachments.length, 1);
    const att2 = resUrl.attachments[0]!;
    assert.equal(att2.mimeType, "image/png");
    assert.equal(att2.sha256, TINY_PNG_SHA256);
    assert.equal(existsSync(join(ws, att2.uri)), true);
    assert.deepEqual(readFileSync(join(ws, att2.uri)), TINY_PNG);

    // 1c. 401 错误密钥脱敏（直调 + 通过 MediaGenNodeExecutor）
    mode = "auth_error";
    let caughtMsg = "";
    await assert.rejects(
      () =>
        bridge({
          nodeUid: "draw_err",
          kind: "image",
          prompt: "test 401",
          count: 1,
          cwd: ws,
          references: [],
        }),
      (err: Error) => {
        caughtMsg = err.message;
        return /401/.test(err.message);
      },
    );
    assert.equal(caughtMsg.includes(secretKey), false, "API Key 必须彻底脱敏，绝不出现在错误消息中");
    const classified401 = classifyRuntimeError(caughtMsg, { nodeUid: "draw_err", nodeLabel: "概念绘图" });
    assert.equal(classified401.code, "PROVIDER_AUTH_FAILED");

    const plan = makeMediaCompiledNode(ws, "draw_exec_err", "builtin:media-image", {
      provider: "oai-relay",
      model: "gpt-image-1",
      mediaGen: { kind: "image", prompt: "test executor catch" },
    });
    const executor = new MediaGenNodeExecutor(plan, { mediaGenerator: bridge });
    const execRes = await executor.execute({
      node: plan,
      input: "",
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
    });
    assert.ok(execRes.error);
    assert.match(execRes.error, /401/);
    assert.equal(execRes.error.includes(secretKey), false, "执行器返回的 error 也绝不能含明文 Key");
  } finally {
    await mock.close();
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("media-provider-bridge：Google Gemini generateContent 图像模态（含参考图 inlineData）与 Imagen predict", async () => {
  const ws = mkTempDir("calcite-media-gem-ws-");
  const agentDir = mkTempDir("calcite-media-gem-agent-");
  const geminiKey = "AIzaSyMockGeminiKey1234567890abcdef";
  const seenCalls: Array<{ path: string; apiKey?: string; body: Record<string, unknown> }> = [];

  const mock = await startMockServer(async (req, res) => {
    const body = await readJsonBody(req);
    seenCalls.push({
      path: req.url ?? "",
      apiKey: typeof req.headers["x-goog-api-key"] === "string" ? req.headers["x-goog-api-key"] : undefined,
      body,
    });

    if (req.method === "POST" && req.url === "/v1beta/models/gemini-2.5-flash-image:generateContent") {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: "Generated stylized concept art." },
                  {
                    inlineData: {
                      mimeType: "image/png",
                      data: TINY_PNG.toString("base64"),
                    },
                  },
                ],
              },
            },
          ],
        }),
      );
      return;
    }

    if (req.method === "POST" && req.url === "/v1beta/models/imagen-3.0-generate-002:predict") {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          predictions: [
            {
              bytesBase64Encoded: TINY_PNG.toString("base64"),
              mimeType: "image/png",
            },
          ],
        }),
      );
      return;
    }

    res.statusCode = 404;
    res.end("not found");
  });

  try {
    mkdirSync(join(ws, "refs"), { recursive: true });
    const refFile = join(ws, "refs", "sketch.png");
    writeFileSync(refFile, TINY_PNG);

    const modelService = await CalciteModelService.create({ agentDir });
    await modelService.upsertCustomProvider({
      providerId: "gemini-mock",
      name: "Gemini Mock",
      api: "google-generative-ai",
      baseUrl: `${mock.url}/v1beta`,
      apiKey: geminiKey,
      models: [
        { id: "gemini-2.5-flash-image", name: "Gemini 2.5 Flash Image" },
        { id: "imagen-3.0-generate-002", name: "Imagen 3" },
      ],
    });

    const bridge = createMediaGeneratorBridge({ modelService });

    // 2a. 通过 MediaGenNodeExecutor 端到端测试 Gemini generateContent（验证 provider/model 透传 + 参考图 inlineData）
    const plan = makeMediaCompiledNode(ws, "gem_draw", "builtin:media-image", {
      provider: "gemini-mock",
      model: "gemini-2.5-flash-image",
      mediaGen: {
        kind: "image",
        prompt: "晶石质感图标",
        count: 1,
        outputDir: "outputs/posters",
      },
    });
    const executor = new MediaGenNodeExecutor(plan, { mediaGenerator: bridge });
    const execRes = await executor.execute({
      node: plan,
      input: "柔光摄影",
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
      attachments: [
        { id: "ref1", kind: "image", uri: "refs/sketch.png", mimeType: "image/png", name: "sketch.png" },
      ],
    });

    assert.equal(execRes.error, undefined);
    assert.equal(execRes.verdict, "PASS");
    assert.equal(execRes.attachments?.length, 1);
    const att = execRes.attachments![0]!;
    assert.match(att.uri, /^outputs\/posters\/gem_draw-\d+-0\.png$/);
    assert.equal(att.sha256, TINY_PNG_SHA256);
    assert.deepEqual(readFileSync(join(ws, att.uri)), TINY_PNG);

    assert.equal(seenCalls[0]?.path, "/v1beta/models/gemini-2.5-flash-image:generateContent");
    assert.equal(seenCalls[0]?.apiKey, geminiKey);
    const genCfg = seenCalls[0]?.body.generationConfig as { responseModalities?: string[] };
    assert.deepEqual(genCfg?.responseModalities, ["IMAGE", "TEXT"]);
    const contents = seenCalls[0]?.body.contents as Array<{ parts?: Array<Record<string, unknown>> }>;
    assert.equal(contents?.[0]?.parts?.length, 2, "应携带文本提示词与参考图 inlineData 两部分");
    assert.equal(
      (contents?.[0]?.parts?.[1]?.inlineData as { data?: string })?.data,
      TINY_PNG.toString("base64"),
    );

    // 2b. Imagen :predict 路径
    const imagenRes = await bridge({
      nodeUid: "imagen_draw",
      kind: "image",
      provider: "gemini-mock",
      model: "imagen-3.0-generate-002",
      prompt: "极简建筑摄影",
      aspectRatio: "4:3",
      count: 1,
      cwd: ws,
      references: [],
    });
    assert.equal(imagenRes.attachments.length, 1);
    assert.equal(seenCalls[1]?.path, "/v1beta/models/imagen-3.0-generate-002:predict");
    assert.equal(seenCalls[1]?.apiKey, geminiKey);
    assert.equal(existsSync(join(ws, imagenRes.attachments[0]!.uri)), true);
  } finally {
    await mock.close();
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("media-provider-bridge：未配置 Provider 与不支持视频生成时 fail-loud MEDIA_PROVIDER_NOT_CONFIGURED", async () => {
  const ws = mkTempDir("calcite-media-unconf-ws-");
  const agentDir = mkTempDir("calcite-media-unconf-agent-");
  try {
    const modelService = await CalciteModelService.create({ agentDir });
    const bridge = createMediaGeneratorBridge({ modelService });

    // 3a. 无任何已配置 Provider
    let errMsg = "";
    await assert.rejects(
      () =>
        bridge({
          nodeUid: "unconf_img",
          kind: "image",
          prompt: "山谷日出",
          count: 1,
          cwd: ws,
          references: [],
        }),
      (err: Error) => {
        errMsg = err.message;
        return err.message.startsWith("MEDIA_PROVIDER_NOT_CONFIGURED:");
      },
    );
    const classified = classifyRuntimeError(errMsg, { nodeUid: "unconf_img", nodeLabel: "概念绘图" });
    assert.equal(classified.code, "MEDIA_PROVIDER_NOT_CONFIGURED");
    assert.equal(classified.recovery?.action, "open_settings_model");

    // 3b. 仅配置了图像/文本 Provider 时请求 video → 诚实报错，绝不伪造文本充当视频
    await modelService.upsertCustomProvider({
      providerId: "img-only",
      name: "Image Only",
      api: "openai-compatible",
      baseUrl: "http://127.0.0.1:9999/v1",
      apiKey: "sk-img-only-12345678",
      models: [{ id: "gpt-image-1", name: "GPT Image 1" }],
    });
    const videoPlan = makeMediaCompiledNode(ws, "vid_node", "builtin:media-video", {
      mediaGen: { kind: "video", prompt: "延时摄影云海" },
    });
    const videoExec = new MediaGenNodeExecutor(videoPlan, { mediaGenerator: bridge });
    const videoRes = await videoExec.execute({
      node: videoPlan,
      input: "",
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
    });
    assert.ok(videoRes.error);
    assert.match(videoRes.error, /^MEDIA_PROVIDER_NOT_CONFIGURED:/);
    const classifiedVideo = classifyRuntimeError(videoRes.error, { nodeUid: "vid_node", nodeLabel: "视频生成" });
    assert.equal(classifiedVideo.code, "MEDIA_PROVIDER_NOT_CONFIGURED");
    assert.equal(classifiedVideo.recovery?.action, "open_settings_model");
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("media-provider-bridge：拒绝恶意 outputDir 路径穿越（../../outside）", async () => {
  const parent = mkTempDir("calcite-media-trav-");
  const ws = join(parent, "ws");
  const agentDir = join(parent, "agent");
  mkdirSync(ws, { recursive: true });
  mkdirSync(agentDir, { recursive: true });

  try {
    const modelService = await CalciteModelService.create({ agentDir });
    await modelService.upsertCustomProvider({
      providerId: "oai-dummy",
      name: "Dummy",
      api: "openai-compatible",
      baseUrl: "http://127.0.0.1:9999/v1",
      apiKey: "sk-dummy-12345678",
      models: [{ id: "gpt-image-1" }],
    });
    let fetchCalled = false;
    const bridge = createMediaGeneratorBridge({
      modelService,
      fetchImpl: (async () => {
        fetchCalled = true;
        throw new Error("should not call fetch on invalid outputDir");
      }) as unknown as typeof fetch,
    });

    let traversalErr = "";
    await assert.rejects(
      () =>
        bridge({
          nodeUid: "evil",
          kind: "image",
          prompt: "escape workspace",
          count: 1,
          outputDir: "../../outside",
          cwd: ws,
          references: [],
        }),
      (err: Error) => {
        traversalErr = err.message;
        return /SANDBOX_PATH_DENIED|路径穿越/.test(err.message);
      },
    );
    assert.equal(fetchCalled, false, "路径穿越应在发起外部网络请求前即刻拦截");
    assert.equal(classifyRuntimeError(traversalErr).code, "SANDBOX_PATH_DENIED");
    assert.equal(existsSync(join(parent, "outside")), false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("media-provider-bridge：SiliconFlow 图像接口走 image_size/batch_size/images[].url，并透传 400 错误 message", async () => {
  const ws = mkTempDir("calcite-media-sf-ws-");
  const agentDir = mkTempDir("calcite-media-sf-agent-");
  const sfKey = "sk-siliconflow-secret-key-8421";
  let mode: "ok" | "bad_request" = "ok";
  const seenRequests: Array<{ url: string; auth?: string; body: Record<string, unknown> }> = [];

  const mock = await startMockServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/assets/sf-generated.png") {
      res.statusCode = 200;
      res.setHeader("content-type", "image/png");
      res.setHeader("content-length", String(TINY_PNG.byteLength));
      res.end(TINY_PNG);
      return;
    }
    if (req.method === "POST" && req.url === "/v1/images/generations") {
      const body = await readJsonBody(req);
      seenRequests.push({
        url: req.url,
        auth: req.headers.authorization,
        body,
      });
      if (mode === "bad_request") {
        res.statusCode = 400;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            code: 20015,
            message: "image_size 1536x1024 is not supported by this model",
          }),
        );
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          images: [{ url: `${mock.url}/assets/sf-generated.png` }],
          timings: { inference: 1.2 },
          seed: 12345,
          shared_id: "0",
          // 真实 SiliconFlow 响应同时附带 OpenAI 兼容 data[]（同一 url）。
          data: [{ url: `${mock.url}/assets/sf-generated.png` }],
          created: 1796991576,
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });

  try {
    const modelService = await CalciteModelService.create({ agentDir });
    await modelService.upsertCustomProvider({
      providerId: "siliconflow",
      name: "SiliconFlow",
      api: "openai-completions",
      baseUrl: `${mock.url}/v1`,
      apiKey: sfKey,
      models: [
        { id: "Kwai-Kolors/Kolors", name: "Kolors" },
        { id: "OpenMOSS-Team/MOSS-Image", name: "MOSS Image" },
      ],
    });

    const bridge = createMediaGeneratorBridge({ modelService });

    // 1) 200：images[].url 有界下载为有效图像文件
    const resOk = await bridge({
      nodeUid: "sf_draw",
      kind: "image",
      provider: "siliconflow",
      model: "Kwai-Kolors/Kolors",
      prompt: "青花瓷质感海报",
      negativePrompt: "低清、水印、畸变",
      aspectRatio: "16:9",
      count: 2,
      seed: 777,
      cwd: ws,
      references: [],
    });
    assert.equal(resOk.attachments.length, 1, "images[] 与 data[] 指向同一 URL 时不得重复落盘");
    const sfAtt = resOk.attachments[0]!;
    assert.equal(sfAtt.kind, "image");
    assert.equal(sfAtt.mimeType, "image/png");
    assert.equal(sfAtt.sha256, TINY_PNG_SHA256);
    assert.equal(existsSync(join(ws, sfAtt.uri)), true);
    assert.deepEqual(readFileSync(join(ws, sfAtt.uri)), TINY_PNG);

    assert.equal(seenRequests[0]?.url, "/v1/images/generations");
    assert.equal(seenRequests[0]?.auth, `Bearer ${sfKey}`);
    assert.equal(seenRequests[0]?.body.model, "Kwai-Kolors/Kolors");
    assert.equal(seenRequests[0]?.body.image_size, "1536x1024");
    assert.equal(seenRequests[0]?.body.batch_size, 2);
    assert.equal(seenRequests[0]?.body.negative_prompt, "低清、水印、畸变");
    assert.equal(seenRequests[0]?.body.seed, 777);
    assert.equal(seenRequests[0]?.body.size, undefined, "SiliconFlow 不得发送 OpenAI 兼容 size 字段");
    assert.equal(seenRequests[0]?.body.n, undefined, "SiliconFlow 不得发送 OpenAI 兼容 n 字段");
    assert.equal(seenRequests[0]?.body.response_format, undefined, "SiliconFlow 不得发送 response_format");
    assert.equal(
      String(seenRequests[0]?.body.prompt).includes("Avoid:"),
      false,
      "negative_prompt 应独立发送，不再拼入 prompt",
    );
    assert.match(String(seenRequests[0]?.body.prompt), /青花瓷质感海报/);

    // C-P2-01：MOSS-Image 单次仅支持 1 张——请求 3 张时桥接按能力上限截断 batch_size，
    // 并在摘要（前 2 条 notes，seed 之前）明确说明「请求 N / 上限 M / 实际 X」。
    const resMoss = await bridge({
      nodeUid: "sf_moss",
      kind: "image",
      provider: "siliconflow",
      model: "OpenMOSS-Team/MOSS-Image",
      prompt: "月下竹林",
      aspectRatio: "1:1",
      count: 3,
      cwd: ws,
      references: [],
    });
    assert.equal(resMoss.attachments.length, 1, "SiliconFlow 只回 1 个 URL 时仅落 1 份");
    assert.equal(seenRequests[1]?.body.model, "OpenMOSS-Team/MOSS-Image");
    assert.equal(seenRequests[1]?.body.batch_size, 1, "MOSS-Image 的 batch_size 必须截断为 1");
    assert.match(
      resMoss.summary ?? "",
      /请求 3 张；该模型单次仅支持 1 张，实际生成 1 张/,
      "摘要必须明确说明请求数、模型上限与实际产出数",
    );
    assert.match(resMoss.summary ?? "", /SiliconFlow seed: 12345/, "seed note 仍须保留");
    assert.equal(
      String(resOk.summary).includes("单次仅支持"),
      false,
      "未知上限的模型不得出现能力上限说明",
    );

    // 2) 400：把 SiliconFlow 具体错误 message 透传到既有错误文案
    mode = "bad_request";
    let badMsg = "";
    await assert.rejects(
      () =>
        bridge({
          nodeUid: "sf_draw_bad",
          kind: "image",
          provider: "siliconflow",
          model: "Kwai-Kolors/Kolors",
          prompt: "尺寸错误测试",
          aspectRatio: "16:9",
          count: 1,
          cwd: ws,
          references: [],
        }),
      (err: Error) => {
        badMsg = err.message;
        return /HTTP 400/.test(err.message) && /image_size 1536x1024 is not supported by this model/.test(err.message);
      },
    );
    assert.equal(badMsg.includes(sfKey), false, "错误透传时 API Key 仍须脱敏");
  } finally {
    await mock.close();
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("media-provider-bridge：baseUrl 含 siliconflow.cn 的自定义 Provider 也走 SiliconFlow 适配", async () => {
  const ws = mkTempDir("calcite-media-sf-url-ws-");
  const agentDir = mkTempDir("calcite-media-sf-url-agent-");
  const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchImpl = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === "https://api.siliconflow.cn/v1/images/generations") {
      captured.push({
        url,
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({ images: [{ url: "https://cdn.siliconflow.cn/assets/generated.png" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === "https://cdn.siliconflow.cn/assets/generated.png") {
      return new Response(TINY_PNG, { status: 200, headers: { "content-type": "image/png" } });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    const modelService = await CalciteModelService.create({ agentDir });
    await modelService.upsertCustomProvider({
      providerId: "sf-via-url",
      name: "SiliconFlow Direct",
      api: "openai-completions",
      baseUrl: "https://api.siliconflow.cn/v1",
      apiKey: "sk-sf-direct-12345678",
      models: [{ id: "Kwai-Kolors/Kolors", name: "Kolors" }],
    });

    const bridge = createMediaGeneratorBridge({ modelService, fetchImpl });
    const res = await bridge({
      nodeUid: "sf_url_draw",
      kind: "image",
      provider: "sf-via-url",
      model: "Kwai-Kolors/Kolors",
      prompt: "海岸线航拍",
      count: 1,
      cwd: ws,
      references: [],
    });

    assert.equal(captured.length, 1);
    assert.equal(captured[0]?.body.image_size, "1024x1024");
    assert.equal(captured[0]?.body.batch_size, 1);
    assert.equal(captured[0]?.body.size, undefined);
    assert.equal(captured[0]?.body.n, undefined);
    assert.equal(captured[0]?.body.response_format, undefined);
    assert.equal(res.attachments.length, 1);
    assert.equal(res.attachments[0]?.sha256, TINY_PNG_SHA256);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("media-provider-bridge：真实 SiliconFlow 响应 fixture 在通用 OpenAI 兼容路径仍可由 data[].url 解析", async () => {
  // 2026-12-11 直连 https://api.siliconflow.cn/v1/images/generations 的真实响应形状：
  // 同时含 images[].url 与 OpenAI 兼容 data[].url；证明既有 OpenAI 兼容解析未回归。
  const ws = mkTempDir("calcite-media-sf-fixture-ws-");
  const agentDir = mkTempDir("calcite-media-sf-fixture-agent-");
  const seenBodies: Array<Record<string, unknown>> = [];

  const mock = await startMockServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/assets/sf-real.png") {
      res.statusCode = 200;
      res.setHeader("content-type", "image/png");
      res.setHeader("content-length", String(TINY_PNG.byteLength));
      res.end(TINY_PNG);
      return;
    }
    if (req.method === "POST" && req.url === "/v1/images/generations") {
      seenBodies.push(await readJsonBody(req));
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          images: [{ url: `${mock.url}/assets/sf-real.png` }],
          timings: { inference: 13.156 },
          seed: 1666342433,
          shared_id: "0",
          data: [{ url: `${mock.url}/assets/sf-real.png` }],
          created: 1796991576,
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });

  try {
    const modelService = await CalciteModelService.create({ agentDir });
    // 非 "siliconflow" 且 baseUrl 不含 siliconflow.cn → 走既有 OpenAI 兼容路径。
    await modelService.upsertCustomProvider({
      providerId: "sf-legacy-relay",
      name: "Legacy Relay",
      api: "openai-completions",
      baseUrl: `${mock.url}/v1`,
      apiKey: "sk-sf-legacy-12345678",
      models: [{ id: "OpenMOSS-Team/MOSS-Image", name: "MOSS Image" }],
    });

    const bridge = createMediaGeneratorBridge({ modelService });
    const res = await bridge({
      nodeUid: "legacy_draw",
      kind: "image",
      provider: "sf-legacy-relay",
      model: "OpenMOSS-Team/MOSS-Image",
      prompt: "anime style adult woman, ordinary blue coat and jeans, plain background",
      count: 1,
      cwd: ws,
      references: [],
    });

    assert.equal(res.attachments.length, 1);
    assert.equal(res.attachments[0]?.sha256, TINY_PNG_SHA256);
    assert.equal(existsSync(join(ws, res.attachments[0]!.uri)), true);
    // 既有 OpenAI 兼容请求形状保持不变（回归护栏）。
    assert.equal(seenBodies[0]?.model, "OpenMOSS-Team/MOSS-Image");
    assert.equal(seenBodies[0]?.n, 1);
    assert.equal(seenBodies[0]?.size, "1024x1024");
    assert.equal(seenBodies[0]?.response_format, "b64_json");
  } finally {
    await mock.close();
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("MediaGenNodeExecutor：向 mediaGenerator 透传 node.config.provider 与 model", async () => {
  const ws = mkTempDir("calcite-media-fwd-ws-");
  try {
    const captured: MediaGenInvocation[] = [];
    const plan = makeMediaCompiledNode(ws, "fwd_img", "builtin:media-image", {
      provider: "google",
      model: "gemini-2.5-flash-image",
      mediaGen: { kind: "image", prompt: "晶石标志" },
    });
    const exec = new MediaGenNodeExecutor(plan, {
      mediaGenerator: async (inv) => {
        captured.push(inv);
        return { attachments: [] };
      },
    });
    const res = await exec.execute({
      node: plan,
      input: "",
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
    });
    assert.equal(res.error, undefined);
    assert.equal(captured.length, 1);
    assert.equal(captured[0]?.provider, "google");
    assert.equal(captured[0]?.model, "gemini-2.5-flash-image");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
