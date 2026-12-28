#!/usr/bin/env node
/**
 * QA-3 · Dual-Mode DeepSeek 3-Scenario + AI Assistant E2E Regression Scorecard.
 *
 * Modes:
 * - Default (offline deterministic mock-HTTP, zero API key):
 *     node tests/live/deepseek-scenarios-e2e.mjs [--json]
 *   Spins up a real loopback DeepSeek-compatible HTTP server (`127.0.0.1:0`) supporting
 *   `POST /v1/chat/completions` (JSON + SSE streaming, `deepseek-v4-pro` & `deepseek-flash`,
 *   DeepSeek-realistic `null` optional tool arguments, `usage.prompt_cache_hit_tokens`) and
 *   `POST /v1/images/generations` (24-bit RGB PNG `b64_json`).
 *
 * - Live (`--live` / `--live --use-calcite-auth`, hard $0.05 budget cap):
 *     node tests/live/deepseek-scenarios-e2e.mjs --live --use-calcite-auth [--json] [--budget=0.05]
 *     $env:DEEPSEEK_API_KEY="sk-..."; node tests/live/deepseek-scenarios-e2e.mjs --live [--json]
 *   Resolves credentials either from `DEEPSEEK_API_KEY` or strictly via Calcite's read-only
 *   `CalciteModelService` API (NEVER reads `~/.calcite/agent/*` directly, NEVER logs secrets,
 *   auto-registers secrets in `@calcite/contract` `registerRuntimeSecret`).
 *   STRICTLY ZERO Google/Gemini calls (`googleCalls === 0`).
 *
 * Graded Scenarios:
 *   1. s1_langgraph_react      — MessageFlowRuntimeV2 + agent-llm-step <-> ToolNodeExecutor (return edge)
 *                                + builtin:state-reducer + custom_schema validated JSON
 *   2. s2_copy_image_video     — DeepSeek storyboard JSON + SubgraphNodeExecutor (mapMode)
 *                                + MediaGenNodeExecutor (local PNG stub + win32 local_tts)
 *                                + VideoComposeExecutor (bundled ffmpeg-static MP4 + SRT + probe)
 *   3. s3_supervised_diffusion — Slimmed Commander governance tools (`createGovernanceTools` < 18 KB)
 *                                + DeepSeek Commander tool call (`updatePlan`/`governance_dispatch_batch`)
 *                                + selectWorkerForStep (`pool:*` + `ephemeral_burst`) + AdaptiveConcurrency
 *                                + PathSandbox hard `ownedPaths` + `evaluateMechanicalChecks`
 *   4. s4_ai_assistant         — AssistantService (`toolGroupMode: "progressive"`, 19 core tools ~14 KB)
 *                                + 2 consecutive turns (Turn 1 `build_graph_patch`, Turn 2 `apply_proposal`
 *                                by `proposalId`) via real `PiSessionRunner` in `--live` mode
 *                                + byte-identical `systemPrompt` + real DeepSeek KV `cacheRead` tokens
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

import { SlotArchiveStore } from "@calcite/archive";
import { redactSecrets, registerRuntimeSecret } from "@calcite/contract";
import {
  AssistantService,
  ASSISTANT_TOOL_NAMES,
  buildAssistantTools,
  InMemoryProposalSink,
  PiSessionRunner,
} from "@calcite/copilot";
import { compileGraphV2, diagnoseAuthorityTree, diagnoseGraphV2, GraphEditor, GraphPackageStore } from "@calcite/graph";
import {
  CalciteModelService,
  createGovernanceTools,
  DefaultExecutorFactoryV2,
  MediaGenNodeExecutor,
  PathSandbox,
  probeMediaFile,
  resolveFfmpegPath,
  SandboxAccessError,
  SubgraphNodeExecutor,
  ToolNodeExecutor,
  VideoComposeExecutor,
} from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";

import { DEEPSEEK_MODELS } from "../../packages/node-agent/node_modules/@earendil-works/pi-ai/dist/providers/deepseek.models.js";
import { stream as streamOpenAICompletions } from "../../packages/node-agent/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js";
import { normalizeContext } from "../../packages/node-agent/node_modules/@earendil-works/pi-ai/dist/utils/transcript.js";
import { createMediaGeneratorBridge } from "../../apps/daemon/src/media-provider-bridge.ts";
import { buildTemplate } from "../../apps/daemon/src/templates.ts";
import {
  AdaptiveConcurrencyController,
  selectWorkerForStep,
} from "../../apps/daemon/src/governance/load-balancer.ts";
import { parseVerificationVerdict } from "../../apps/daemon/src/governance/auto-verify.ts";
import { evaluateMechanicalChecks } from "../../apps/daemon/src/governance/mechanical-assurance.ts";
import { exact as validateExactArgs } from "../../packages/copilot/src/governance/validators.ts";
import { ASSISTANT_CORE_TOOL_NAMES } from "../../packages/copilot/src/tools/tool-groups.ts";

export const MAX_LIVE_BUDGET_USD = 0.05;
const S1_SECRET_TOKEN = "CALCITE-S1-TOKEN-7429";
const GOOGLE_FORBIDDEN_RE = /(?:generativelanguage\.googleapis\.com|\bgemini\b|^google$)/i;

/** Build a valid 24-bit RGB PNG purely in JS (zero external media fixtures). */
function makeSolidPng(width, height, r, g, b) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, "ascii");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowStride = 1 + width * 3;
  const raw = Buffer.alloc(rowStride * height);
  for (let y = 0; y < height; y += 1) {
    const off = y * rowStride;
    raw[off] = 0;
    for (let x = 0; x < width; x += 1) {
      const p = off + 1 + x * 3;
      raw[p] = r;
      raw[p + 1] = g;
      raw[p + 2] = b;
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function estimateDeepSeekCostUsd(modelMetaOrId, usage) {
  const meta =
    typeof modelMetaOrId === "object" && modelMetaOrId !== null
      ? modelMetaOrId
      : DEEPSEEK_MODELS[modelMetaOrId] ?? DEEPSEEK_MODELS["deepseek-flash"];
  const cost = meta?.cost ?? { input: 0.3, output: 1.2, cacheRead: 0.006 };
  const cacheRead = Number(usage.cacheRead ?? usage.prompt_cache_hit_tokens ?? 0);
  const rawInput = Number(usage.input ?? usage.prompt_tokens ?? 0);
  // Pi openai-completions already separates uncached input vs cacheRead; raw OpenAI JSON includes cache in prompt_tokens
  const uncachedInput =
    usage.input !== undefined ? Math.max(0, rawInput) : Math.max(0, rawInput - cacheRead);
  const output = Number(usage.output ?? usage.completion_tokens ?? 0);
  return (uncachedInput * cost.input + cacheRead * cost.cacheRead + output * cost.output) / 1_000_000;
}

function parseJsonLoose(raw) {
  const trimmed = String(raw ?? "").trim();
  const fence = trimmed.match(/```(?:json)?\s*\n([\s\S]*?)```/i);
  const candidate = fence?.[1]?.trim() || trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start >= 0 && end > start) {
    return JSON.parse(candidate.slice(start, end + 1));
  }
  return JSON.parse(candidate);
}

function safeRedact(msg) {
  const res = redactSecrets(String(msg ?? ""));
  return typeof res === "string" ? res : String(res?.text ?? "");
}

/**
 * Read-only resolution of live DeepSeek credentials.
 * - Uses `DEEPSEEK_API_KEY` env var if provided (unless `--use-calcite-auth` forces CalciteModelService).
 * - Otherwise resolves strictly via Calcite's official `CalciteModelService` API in read-only mode
 *   (NEVER directly reads `~/.calcite/agent/*`, NEVER prints/logs keys, immediately registers secret in
 *   `@calcite/contract` `registerRuntimeSecret`).
 * - Strictly refuses Google/Gemini providers/endpoints.
 */
async function resolveLiveDeepSeekAuth(options) {
  const explicitKey = typeof options.apiKey === "string" ? options.apiKey.trim() : undefined;
  const envKey = explicitKey !== undefined ? explicitKey : (process.env.DEEPSEEK_API_KEY ?? "").trim();
  const forceCalcite = Boolean(options.useCalciteAuth);
  const agentDir = options.agentDir;

  if (!forceCalcite && envKey) {
    registerRuntimeSecret(envKey, "deepseek-env-key");
    const defaultModel = DEEPSEEK_MODELS["deepseek-flash"];
    assert.ok(defaultModel, "Pi 1.10.0 must expose deepseek-flash");
    return {
      authSource: "env",
      providerId: "deepseek",
      providerName: "DeepSeek",
      modelId: defaultModel.id,
      model: defaultModel,
      apiKey: envKey,
      modelService: undefined,
    };
  }

  // Fallback / explicit --use-calcite-auth: read-only official CalciteModelService lookup
  const modelService = await CalciteModelService.create({
    ...(agentDir ? { agentDir } : {}),
    installGlobalFetch: false,
  });

  const configuredProviders = (await modelService.listProviders()).filter((p) => {
    if (!p.configured) return false;
    if (GOOGLE_FORBIDDEN_RE.test(p.id) || GOOGLE_FORBIDDEN_RE.test(p.baseUrl ?? "")) return false;
    return /deepseek/i.test(`${p.id} ${p.name} ${p.baseUrl ?? ""}`);
  });

  const preferredProvider =
    configuredProviders.find((p) => p.id.toLowerCase() === "deepseek") ?? configuredProviders[0];

  if (!preferredProvider) {
    throw new Error(
      "DEEPSEEK_API_KEY is required when running --live mode (and no configured deepseek provider was found via CalciteModelService; refusing silent pass).",
    );
  }

  const defaults = modelService.getDefaults();
  const candidateModelIds = [];
  if (
    defaults.defaultProviderId === preferredProvider.id &&
    typeof defaults.defaultModelId === "string" &&
    /deepseek/i.test(defaults.defaultModelId)
  ) {
    candidateModelIds.push(defaults.defaultModelId);
  }
  candidateModelIds.push("deepseek-flash", "deepseek-v4-pro");

  let resolved = null;
  for (const candModelId of candidateModelIds) {
    const attempt = modelService.resolveModelForNode(
      { provider: preferredProvider.id, model: candModelId },
      "node",
    );
    if (attempt.ok) {
      resolved = attempt;
      break;
    }
  }
  if (!resolved) {
    const configuredDeepSeekModels = (await modelService.listModels(preferredProvider.id, { onlyConfigured: true }))
      .filter((m) => !GOOGLE_FORBIDDEN_RE.test(m.id));
    if (configuredDeepSeekModels[0]) {
      const attempt = modelService.resolveModelForNode(
        { provider: preferredProvider.id, model: configuredDeepSeekModels[0].id },
        "node",
      );
      if (attempt.ok) resolved = attempt;
    }
  }

  if (!resolved || !resolved.ok) {
    throw new Error(
      `DEEPSEEK_API_KEY is required when running --live mode (provider "${preferredProvider.id}" had no resolvable DeepSeek model).`,
    );
  }

  assert.ok(
    !GOOGLE_FORBIDDEN_RE.test(resolved.providerId) &&
      !GOOGLE_FORBIDDEN_RE.test(resolved.modelId) &&
      !GOOGLE_FORBIDDEN_RE.test(String(resolved.model.baseUrl ?? "")),
    `Refusing non-DeepSeek/Google model: ${resolved.providerId}/${resolved.modelId}`,
  );

  const authRes = await modelService.getRuntime().getAuth(resolved.providerId).catch(() => undefined);
  const resolvedApiKey = authRes?.auth?.apiKey?.trim() ?? "";
  if (!resolvedApiKey) {
    throw new Error(
      `DEEPSEEK_API_KEY is required when running --live mode (CalciteModelService returned no credential for "${resolved.providerId}").`,
    );
  }
  registerRuntimeSecret(resolvedApiKey, "calcite-deepseek-live-key");

  return {
    authSource: "calcite-model-service",
    providerId: resolved.providerId,
    providerName: preferredProvider.name,
    modelId: resolved.modelId,
    model: resolved.model,
    apiKey: resolvedApiKey,
    modelService,
  };
}

/**
 * Starts a deterministic loopback DeepSeek-compatible HTTP server on `127.0.0.1:0`.
 * Supports:
 * - `POST /v1/chat/completions` (both JSON and SSE `stream: true`, `deepseek-v4-pro` / `deepseek-flash`)
 * - `POST /v1/images/generations` (valid 24-bit RGB PNG in `b64_json`)
 */
async function startMockDeepSeekServer() {
  const requests = [];
  const seenSystemPromptHashes = new Set();
  let imageCounter = 0;

  const server = createServer((req, res) => {
    res.setHeader("connection", "close");
    const chunks = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let body = {};
      try {
        body = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: { message: "invalid_json" } }));
        return;
      }

      const url = req.url ?? "/";
      const model = typeof body.model === "string" ? body.model : "";
      requests.push({
        method: req.method,
        url,
        model,
        stream: Boolean(body.stream),
        bytes: Buffer.byteLength(rawBody, "utf8"),
      });

      if (req.method === "POST" && url === "/v1/images/generations") {
        imageCounter += 1;
        const palette = imageCounter % 2 === 1 ? [210, 72, 58] : [42, 128, 224];
        const png = makeSolidPng(160, 90, palette[0], palette[1], palette[2]);
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            created: Math.floor(Date.now() / 1000),
            data: [{ b64_json: png.toString("base64") }],
          }),
        );
        return;
      }

      if (req.method === "POST" && (url === "/v1/chat/completions" || url === "/chat/completions")) {
        const messages = Array.isArray(body.messages) ? body.messages : [];
        const sysMsg = messages.find((m) => m.role === "system")?.content ?? "";
        const sysHash = createHash("sha256").update(String(sysMsg)).digest("hex");
        const cacheHit = seenSystemPromptHashes.has(sysHash);
        seenSystemPromptHashes.add(sysHash);

        const fullPromptText = messages.map((m) => String(m.content ?? "")).join("\n");
        const scenarioTag = String(body.metadata?.scenario ?? "");
        const promptTokens = Math.max(80, Math.ceil(fullPromptText.length / 4));
        const cacheHitTokens = cacheHit ? Math.floor(promptTokens * 0.72) : 0;

        let assistantContent = "";
        let toolCalls = undefined;
        let finishReason = "stop";

        if (scenarioTag === "s1_turn1") {
          finishReason = "tool_calls";
          toolCalls = [
            {
              id: "call_ds_s1_read_1",
              type: "function",
              function: {
                name: "read",
                arguments: JSON.stringify({ path: "notes/brief.txt" }),
              },
            },
          ];
        } else if (scenarioTag === "s1_turn2") {
          const tokenMatch = fullPromptText.match(/CALCITE-S1-TOKEN-\d+/);
          const token = tokenMatch ? tokenMatch[0] : "MISSING";
          assistantContent = JSON.stringify({
            summary: "Verified workspace brief via DeepSeek ReAct tool return loop.",
            codeToken: token,
            verified: true,
          });
        } else if (scenarioTag === "s2_storyboard") {
          assistantContent = JSON.stringify({
            title: "方解石智能体编排短片",
            scenes: [
              {
                narration: "第一镜：方解石多智能体画布在晨曦中启动。",
                imagePrompt: "Minimalist crystalline workbench at sunrise, warm coral glow",
                durationSec: 2,
              },
              {
                narration: "第二镜：并发工具流将分镜自动合成为高清视频。",
                imagePrompt: "Precision sapphire light streams composing video frames",
                durationSec: 2,
              },
            ],
          });
        } else if (scenarioTag === "s3_commander") {
          finishReason = "tool_calls";
          toolCalls = [
            {
              id: "call_ds_s3_plan_1",
              type: "function",
              function: {
                name: "updatePlan",
                arguments: JSON.stringify({
                  goals: [{ id: "g1", title: "Harden auth module" }],
                  steps: [
                    {
                      id: "s1",
                      goalId: "g1",
                      expected: "Clean src/auth/login.ts",
                      assigneeRef: "pool:builtin:engineer",
                      needs: null,
                    },
                  ],
                  handoff: null,
                }),
              },
            },
          ];
        } else if (scenarioTag === "s4_turn1") {
          finishReason = "tool_calls";
          toolCalls = [
            {
              id: "call_ds_s4_patch_1",
              type: "function",
              function: {
                name: "build_graph_patch",
                arguments: JSON.stringify({
                  summary: "补充任务源、智能体步骤与预览输出节点",
                  blackboard: null,
                  patchNodes: null,
                  removeNodes: null,
                  disconnect: null,
                  nodes: [
                    { uid: "src", prefabId: "builtin:source-task", label: "任务源" },
                    { uid: "brain", prefabId: "builtin:agent-llm-step", label: "主脑" },
                    { uid: "out", prefabId: "builtin:sink-preview", label: "结果预览" },
                  ],
                  connect: ["src -> brain", "brain:final -> out:in [conditional:final]"],
                }),
              },
            },
          ];
        } else if (scenarioTag === "s4_turn2") {
          assistantContent = "已完成画布校验，新增节点 src -> brain -> out 拓扑编译零错误。";
        } else {
          assistantContent = JSON.stringify({ ok: true, model });
        }

        const completionTokens = Math.max(
          24,
          Math.ceil((assistantContent.length + JSON.stringify(toolCalls ?? "").length) / 4),
        );
        const usage = {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
          prompt_cache_hit_tokens: cacheHitTokens,
          prompt_cache_miss_tokens: promptTokens - cacheHitTokens,
        };

        if (body.stream === true) {
          res.statusCode = 200;
          res.setHeader("content-type", "text/event-stream; charset=utf-8");
          res.setHeader("cache-control", "no-cache");
          const chunkId = `chatcmpl-mock-${requests.length}`;
          const delta = toolCalls
            ? { role: "assistant", content: null, tool_calls: toolCalls.map((tc, index) => ({ index, ...tc })) }
            : { role: "assistant", content: assistantContent };
          res.write(
            `data: ${JSON.stringify({
              id: chunkId,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: model || "deepseek-flash",
              choices: [{ index: 0, delta, finish_reason: null }],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              id: chunkId,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: model || "deepseek-flash",
              choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
              usage,
            })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
          return;
        }

        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            id: `chatcmpl-mock-${requests.length}`,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model: model || "deepseek-v4-pro",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: assistantContent || null,
                  ...(toolCalls ? { tool_calls: toolCalls } : {}),
                },
                finish_reason: finishReason,
              },
            ],
            usage,
          }),
        );
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: { message: `Unhandled mock route: ${req.method} ${url}` } }));
    });
  });

  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object", "Loopback DeepSeek mock server failed to bind");

  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    requests,
    close: () =>
      new Promise((resolveClose) => {
        server.closeAllConnections?.();
        server.close(() => resolveClose());
      }),
  };
}

/** Unified DeepSeek chat client supporting loopback mock-HTTP and live Pi 1.10.0 DeepSeek API with strict budget guard. */
function createDeepSeekClient(opts) {
  const { live, liveAuth, mockBaseUrl, budgetLimitUsd } = opts;
  const stats = {
    calls: 0,
    googleCalls: 0,
    modelsUsed: new Set(),
    inputTokens: 0,
    outputTokens: 0,
    cacheHitTokens: 0,
    estimatedUsd: 0,
  };

  function recordExternalUsage(modelId, usage) {
    stats.calls += 1;
    stats.modelsUsed.add(modelId);
    const input = Number(usage.input ?? 0);
    const output = Number(usage.output ?? 0);
    const cacheRead = Number(usage.cacheRead ?? 0);
    const usd =
      typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd) && usage.costUsd > 0
        ? usage.costUsd
        : estimateDeepSeekCostUsd(liveAuth?.model ?? modelId, { input, output, cacheRead });
    stats.inputTokens += input;
    stats.outputTokens += output;
    stats.cacheHitTokens += cacheRead;
    stats.estimatedUsd += usd;
    if (live && stats.estimatedUsd > budgetLimitUsd) {
      throw new Error(
        `LIVE_BUDGET_EXCEEDED: accumulated cost $${stats.estimatedUsd.toFixed(5)} exceeded hard cap $${budgetLimitUsd.toFixed(2)}`,
      );
    }
    return { inputTokens: input, outputTokens: output, cacheHitTokens: cacheRead, estimatedUsd: usd };
  }

  async function chat({
    modelId,
    systemPrompt,
    messages,
    tools,
    scenarioTag,
    stream = false,
    maxTokens = 1200,
  }) {
    const effectiveModelMeta = live
      ? liveAuth.model
      : DEEPSEEK_MODELS[modelId] ?? DEEPSEEK_MODELS["deepseek-flash"];
    const effectiveModelId = effectiveModelMeta.id;

    if (
      GOOGLE_FORBIDDEN_RE.test(String(effectiveModelMeta.provider ?? "")) ||
      GOOGLE_FORBIDDEN_RE.test(String(effectiveModelId ?? "")) ||
      GOOGLE_FORBIDDEN_RE.test(String(effectiveModelMeta.baseUrl ?? ""))
    ) {
      stats.googleCalls += 1;
      throw new Error(`Forbidden Google/Gemini target detected: ${effectiveModelMeta.provider}/${effectiveModelId}`);
    }

    if (live && stats.estimatedUsd >= budgetLimitUsd) {
      throw new Error(
        `LIVE_BUDGET_EXCEEDED: accumulated cost $${stats.estimatedUsd.toFixed(5)} reached hard cap $${budgetLimitUsd.toFixed(2)}`,
      );
    }

    stats.calls += 1;
    stats.modelsUsed.add(effectiveModelId);

    if (live) {
      const piMessages = messages.map((m, idx) => ({
        role: m.role === "assistant" ? "assistant" : "user",
        content: String(m.content ?? ""),
        timestamp: Date.now() - (messages.length - idx) * 1000,
      }));
      const piTools = Array.isArray(tools)
        ? tools.map((t) => ({ name: t.name, description: t.description ?? "", parameters: t.parameters }))
        : undefined;
      const ac = new AbortController();
      const timeout = setTimeout(() => ac.abort(new Error(`DeepSeek live call timed out (${scenarioTag})`)), 45_000);
      timeout.unref?.();
      let response;
      try {
        const transcriptCtx = normalizeContext({
          systemPrompt,
          messages: piMessages,
          ...(piTools && piTools.length > 0 ? { tools: piTools } : {}),
        });
        const eventStream = streamOpenAICompletions(
          effectiveModelMeta,
          transcriptCtx,
          { apiKey: liveAuth.apiKey, maxTokens, signal: ac.signal },
        );
        response = await eventStream.result();
      } finally {
        clearTimeout(timeout);
      }

      if (response.stopReason === "error" || response.errorMessage) {
        throw new Error(`DeepSeek live API error (${scenarioTag}): ${safeRedact(response.errorMessage ?? "unknown")}`);
      }

      const text = response.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("")
        .trim();
      const toolCalls = response.content
        .filter((b) => b.type === "toolCall")
        .map((b) => ({
          id: b.id,
          type: "function",
          function: {
            name: b.name,
            arguments: typeof b.arguments === "string" ? b.arguments : JSON.stringify(b.arguments ?? {}),
          },
        }));
      const usage = response.usage ?? { input: 0, output: 0, cacheRead: 0 };
      const callUsd =
        typeof usage.cost?.total === "number" && usage.cost.total > 0
          ? usage.cost.total
          : estimateDeepSeekCostUsd(effectiveModelMeta, usage);
      stats.inputTokens += Number(usage.input ?? 0);
      stats.outputTokens += Number(usage.output ?? 0);
      stats.cacheHitTokens += Number(usage.cacheRead ?? 0);
      stats.estimatedUsd += callUsd;
      if (stats.estimatedUsd > budgetLimitUsd) {
        throw new Error(
          `LIVE_BUDGET_EXCEEDED: cost $${stats.estimatedUsd.toFixed(5)} exceeded hard cap $${budgetLimitUsd.toFixed(2)}`,
        );
      }
      return {
        text,
        toolCalls,
        stopReason: response.stopReason,
        usage: {
          inputTokens: Number(usage.input ?? 0),
          outputTokens: Number(usage.output ?? 0),
          cacheHitTokens: Number(usage.cacheRead ?? 0),
          estimatedUsd: callUsd,
        },
      };
    }

    // Mock-HTTP mode: exercise real HTTP JSON and Pi SSE streaming over loopback
    const targetUrl = `${mockBaseUrl}/chat/completions`;
    if (GOOGLE_FORBIDDEN_RE.test(targetUrl)) {
      stats.googleCalls += 1;
      throw new Error(`Forbidden URL: ${targetUrl}`);
    }

    if (stream) {
      const loopbackModel = { ...effectiveModelMeta, baseUrl: mockBaseUrl };
      const piMessages = messages.map((m, idx) => ({
        role: m.role === "assistant" ? "assistant" : "user",
        content: String(m.content ?? ""),
        timestamp: Date.now() - (messages.length - idx) * 1000,
      }));
      const eventStream = streamOpenAICompletions(
        loopbackModel,
        normalizeContext({
          systemPrompt,
          messages: [
            ...piMessages,
            { role: "user", content: `[scenario:${scenarioTag}]`, timestamp: Date.now() },
          ],
        }),
        { apiKey: "sk-mock-deepseek-loopback", maxTokens },
      );
      const response = await eventStream.result();
      const text = response.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("")
        .trim();
      const usage = response.usage ?? { input: 0, output: 0, cacheRead: 0 };
      const callUsd = estimateDeepSeekCostUsd(effectiveModelMeta, usage);
      stats.inputTokens += Number(usage.input ?? 0);
      stats.outputTokens += Number(usage.output ?? 0);
      stats.cacheHitTokens += Number(usage.cacheRead ?? 0);
      stats.estimatedUsd += callUsd;
      return {
        text,
        toolCalls: [],
        stopReason: response.stopReason,
        usage: {
          inputTokens: Number(usage.input ?? 0),
          outputTokens: Number(usage.output ?? 0),
          cacheHitTokens: Number(usage.cacheRead ?? 0),
          estimatedUsd: callUsd,
        },
      };
    }

    const httpRes = await fetch(targetUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sk-mock-deepseek-loopback",
      },
      body: JSON.stringify({
        model: effectiveModelId,
        stream: false,
        max_tokens: maxTokens,
        metadata: { scenario: scenarioTag },
        messages: [{ role: "system", content: systemPrompt }, ...messages],
      }),
    });
    assert.equal(httpRes.status, 200, `Mock DeepSeek HTTP failed with status ${httpRes.status}`);
    const payload = await httpRes.json();
    const choice = payload.choices?.[0]?.message ?? {};
    const usage = payload.usage ?? {};
    const callUsd = estimateDeepSeekCostUsd(effectiveModelMeta, usage);
    stats.inputTokens += Number(usage.prompt_tokens ?? 0);
    stats.outputTokens += Number(usage.completion_tokens ?? 0);
    stats.cacheHitTokens += Number(usage.prompt_cache_hit_tokens ?? 0);
    stats.estimatedUsd += callUsd;
    return {
      text: typeof choice.content === "string" ? choice.content : "",
      toolCalls: Array.isArray(choice.tool_calls) ? choice.tool_calls : [],
      stopReason: payload.choices?.[0]?.finish_reason ?? "stop",
      usage: {
        inputTokens: Number(usage.prompt_tokens ?? 0),
        outputTokens: Number(usage.completion_tokens ?? 0),
        cacheHitTokens: Number(usage.prompt_cache_hit_tokens ?? 0),
        estimatedUsd: callUsd,
      },
    };
  }

  return { chat, recordExternalUsage, stats };
}

/** Scenario 1: LangGraph ReAct (MessageFlowRuntimeV2 + agent-llm-step <-> ToolNodeExecutor return loop + state-reducer + custom_schema). */
async function runScenario1LangGraphReact(client, { live }) {
  const started = Date.now();
  const ws = mkdtempSync(join(tmpdir(), "calcite-e2e-s1-"));
  try {
    mkdirSync(join(ws, "notes"), { recursive: true });
    writeFileSync(
      join(ws, "notes", "brief.txt"),
      `Project: Calcite v2\nVerificationToken: ${S1_SECRET_TOKEN}\nStatus: ready\n`,
      "utf8",
    );

    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const tpl = buildTemplate("langgraph_react_agent", "g-s1-tpl", "langgraph_react_agent");
    assert.ok(tpl, "langgraph_react_agent template must build");
    const tplErrors = diagnoseGraphV2(tpl.topology, prefabs, { mode: "compile" }).filter((d) => d.severity === "error");
    const tplAuthErrors = diagnoseAuthorityTree(tpl.topology, prefabs);
    assert.deepEqual(tplErrors, [], `langgraph_react_agent compile errors: ${JSON.stringify(tplErrors)}`);
    assert.deepEqual(tplAuthErrors, [], `langgraph_react_agent auth errors: ${JSON.stringify(tplAuthErrors)}`);

    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const topology = {
      schemaVersion: 2,
      id: "g-e2e-s1-react",
      name: "E2E S1 LangGraph ReAct",
      profileTags: ["e2e"],
      version: 1,
      maxLoopCount: 5,
      blackboard: {
        messages: { key: "messages", title: "对话消息", valueType: "messages", reducer: "append_by_id", initialValue: [] },
        turns_completed: { key: "turns_completed", title: "完成轮数", valueType: "json", reducer: "replace", initialValue: 0 },
      },
      nodes: {
        src: {
          uid: "src",
          prefabId: "builtin:source-task",
          primitive: "source",
          overrides: {
            source: {
              active: true,
              supply: "infinite",
              defaultContent: "Read notes/brief.txt using the read tool, then return JSON with summary, exact codeToken, and verified=true.",
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        brain: {
          uid: "brain",
          prefabId: "builtin:agent-llm-step",
          primitive: "worker",
          overrides: {
            provider: "deepseek",
            model: "deepseek-v4-pro",
            stepMode: "single_turn",
            blackboardReads: ["messages"],
            stateBinding: { messagesKey: "messages", autoAppendMessages: true },
          },
          lifecycle: "active",
          execMode: "active",
        },
        tools: {
          uid: "tools",
          prefabId: "builtin:tool-node",
          primitive: "script",
          overrides: {
            toolMode: "readonly",
            tools: ["read"],
            stateBinding: { messagesKey: "messages", autoAppendMessages: true },
          },
          lifecycle: "active",
          execMode: "active",
        },
        reducer: {
          uid: "reducer",
          prefabId: "builtin:state-reducer",
          primitive: "script",
          overrides: {
            script: {
              runtime: "system",
              command: "",
              systemOp: "state_patch",
              systemParams: {
                stateOps: [
                  { key: "turns_completed", op: "increment", delta: 1 },
                  { key: "messages", op: "trim_messages", maxItems: 3 },
                ],
              },
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        formatter: {
          uid: "formatter",
          prefabId: "builtin:agent",
          primitive: "worker",
          overrides: {
            provider: "deepseek",
            model: "deepseek-v4-pro",
            outputContract: {
              mode: "custom_schema",
              toolName: "submit_structured_output",
              jsonSchema: {
                type: "object",
                required: ["summary", "codeToken", "verified"],
                properties: {
                  summary: { type: "string", minLength: 1 },
                  codeToken: { type: "string", minLength: 1 },
                  verified: { type: "boolean" },
                },
              },
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        sink: {
          uid: "sink",
          prefabId: "builtin:sink-artifact",
          primitive: "sink",
          overrides: { sink: { writeFile: false, outputPath: "" } },
          lifecycle: "active",
          execMode: "active",
        },
        sink_state: {
          uid: "sink_state",
          prefabId: "builtin:sink-artifact",
          primitive: "sink",
          overrides: { sink: { writeFile: false, outputPath: "" } },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {
        e_src: { id: "e_src", from: "src", to: "brain", toPort: "in", kind: "required", enabled: true },
        e_tc: {
          id: "e_tc",
          from: "brain",
          fromPort: "tool_calls",
          to: "tools",
          toPort: "in",
          kind: "conditional",
          conditionRoute: "tool_calls",
          enabled: true,
        },
        e_ret: {
          id: "e_ret",
          from: "tools",
          fromPort: "out",
          to: "brain",
          toPort: "in",
          kind: "return",
          enabled: true,
          returnPolicy: { resetMode: "warm", maxIterations: 4 },
        },
        e_fin_red: {
          id: "e_fin_red",
          from: "brain",
          fromPort: "final",
          to: "reducer",
          toPort: "in",
          kind: "conditional",
          conditionRoute: "final",
          enabled: true,
        },
        e_fin_fmt: {
          id: "e_fin_fmt",
          from: "brain",
          fromPort: "final",
          to: "formatter",
          kind: "conditional",
          conditionRoute: "final",
          enabled: true,
        },
        e_sink_state: { id: "e_sink_state", from: "reducer", fromPort: "out", to: "sink_state", kind: "required", enabled: true },
        e_sink: { id: "e_sink", from: "formatter", to: "sink", kind: "required", enabled: true },
      },
    };

    const readToolDecl = {
      name: "read",
      description: "Read a workspace text file by relative path.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative file path, e.g. notes/brief.txt" },
        },
        required: ["path"],
        additionalProperties: false,
      },
    };

    const baseFactory = new DefaultExecutorFactoryV2({});
    let brainTurns = 0;
    let cacheHitTokens = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let toolCallsExecuted = 0;
    let llmIssuedRealToolCall = false;
    const staticSystemPrompt =
      'You are Calcite ReAct planner. On turn 1 you MUST call tool read(path="notes/brief.txt") before answering. Once the tool output is shown, reply ONLY with compact JSON {"summary":string,"codeToken":string,"verified":true} and NO markdown fences.';

    const executors = {
      create: async (node, ctx) => {
        if (node.uid === "tools") {
          const realToolExec = new ToolNodeExecutor(node, ctx, {});
          return {
            nodeUid: node.uid,
            execute: async (req) => {
              toolCallsExecuted += 1;
              return realToolExec.execute(req);
            },
            reset: () => realToolExec.reset(),
            refresh: () => realToolExec.refresh(),
            dispose: () => realToolExec.dispose(),
          };
        }
        if (node.uid === "formatter") {
          return {
            nodeUid: node.uid,
            execute: async (req) => {
              const parsed = parseJsonLoose(req.input);
              return { content: JSON.stringify(parsed), spec: parsed };
            },
            reset: async () => {},
            refresh: () => {},
            dispose: () => {},
          };
        }
        if (node.uid !== "brain") {
          return baseFactory.create(node, ctx);
        }
        return {
          nodeUid: node.uid,
          execute: async (req) => {
            brainTurns += 1;
            const history = Array.isArray(req.blackboardSlice?.messages?.value)
              ? req.blackboardSlice.messages.value
              : [];
            if (brainTurns === 1) {
              const turn1 = await client.chat({
                modelId: live ? "deepseek-flash" : "deepseek-v4-pro",
                systemPrompt: staticSystemPrompt,
                messages: [{ role: "user", content: req.input }],
                tools: [readToolDecl],
                scenarioTag: "s1_turn1",
                maxTokens: 600,
              });
              inputTokens += turn1.usage.inputTokens;
              outputTokens += turn1.usage.outputTokens;
              cacheHitTokens += turn1.usage.cacheHitTokens;
              llmIssuedRealToolCall = turn1.toolCalls.some((tc) => tc.function?.name === "read");
              assert.ok(
                turn1.toolCalls.length > 0,
                `S1 Turn 1 expected DeepSeek to emit a read toolCall, got text="${turn1.text.slice(0, 120)}"`,
              );
              return {
                route: "tool_calls",
                content: JSON.stringify({ toolCalls: turn1.toolCalls }),
                statePatch: {
                  messages: [
                    { id: "m-u1", role: "user", content: req.input },
                    { id: "m-a1", role: "assistant", content: "Calling read(notes/brief.txt)" },
                  ],
                },
              };
            }

            const toolEvidence = history
              .map((m) => `[${m.role}] ${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}`)
              .join("\n");
            const turn2 = await client.chat({
              modelId: live ? "deepseek-flash" : "deepseek-v4-pro",
              systemPrompt: staticSystemPrompt,
              messages: [
                {
                  role: "user",
                  content: `Observed tool results:\n${toolEvidence}\n\nNow return ONLY compact JSON {"summary":string,"codeToken":"<exact VerificationToken>","verified":true}.`,
                },
              ],
              scenarioTag: "s1_turn2",
              maxTokens: 600,
            });
            inputTokens += turn2.usage.inputTokens;
            outputTokens += turn2.usage.outputTokens;
            cacheHitTokens += turn2.usage.cacheHitTokens;
            const parsed = parseJsonLoose(turn2.text);
            return {
              route: "final",
              content: JSON.stringify(parsed),
              spec: parsed,
              statePatch: {
                messages: [{ id: "m-a2", role: "assistant", content: JSON.stringify(parsed) }],
              },
            };
          },
          reset: async () => {},
          refresh: () => {},
          dispose: () => {},
        };
      },
    };

    const rt = new MessageFlowRuntimeV2({ topology, prefabs, archive, executors });
    const report = await rt.run({ graphId: topology.id, branchId: "main", target: { mode: "full" } });
    assert.equal(report.status, "completed", `S1 runtime failed: ${JSON.stringify(report)}`);
    assert.equal(brainTurns, 2, "S1 brain must run 2 turns via return edge");
    assert.equal(toolCallsExecuted, 1, "S1 ToolNodeExecutor must execute once");
    assert.equal(llmIssuedRealToolCall, true, "S1 LLM must emit real read tool call");

    const finalOut = JSON.parse(report.outputs.sink ?? "{}");
    assert.equal(finalOut.codeToken, S1_SECRET_TOKEN, "S1 final custom_schema output must carry exact token read from disk");
    assert.equal(finalOut.verified, true);

    const bb = archive.readBlackboard(topology.id, "main");
    assert.equal(bb.turns_completed?.value, 1, "state-reducer increment must update turns_completed");
    assert.ok(Array.isArray(bb.messages?.value) && bb.messages.value.length <= 3, "state-reducer trim_messages must cap <= 3");
    if (!live) {
      assert.ok(cacheHitTokens > 0, "S1 Turn 2 should register prompt_cache_hit_tokens on static systemPrompt");
    }

    return {
      pass: true,
      durationMs: Date.now() - started,
      turns: brainTurns,
      toolCallsExecuted,
      llmIssuedRealToolCall,
      inputTokens,
      outputTokens,
      cacheHitTokens,
      blackboardMessageCount: bb.messages.value.length,
      templateCompileErrors: tplErrors.length,
    };
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
}

/** Scenario 2: Copy -> Image -> Video (DeepSeek storyboard + SubgraphNodeExecutor mapMode + local PNG stub + win32 local_tts + real FFmpeg MP4/SRT). */
async function runScenario2CopyImageVideo(client, { live, mockBaseUrl }) {
  const started = Date.now();
  const ws = mkdtempSync(join(tmpdir(), "calcite-e2e-s2-ws-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-e2e-s2-agent-"));
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const tpl = buildTemplate("copy_image_to_video", "g-s2-tpl", "copy_image_to_video");
    assert.ok(tpl, "copy_image_to_video template must build");
    const tplErrors = diagnoseGraphV2(tpl.topology, prefabs, { mode: "compile" }).filter((d) => d.severity === "error");
    assert.deepEqual(tplErrors, [], `copy_image_to_video compile errors: ${JSON.stringify(tplErrors)}`);

    // 1. Obtain 2-scene storyboard JSON from DeepSeek (deepseek-flash)
    const sbResp = await client.chat({
      modelId: "deepseek-flash",
      systemPrompt:
        'Return ONLY compact valid JSON (no markdown) matching {"title":string,"scenes":[{"narration":string,"imagePrompt":string,"durationSec":2},{"narration":string,"imagePrompt":string,"durationSec":2}]} with exactly 2 short scenes.',
      messages: [{ role: "user", content: "为方解石多智能体画布短片生成 2 个简短分镜（每镜 2 秒）。" }],
      scenarioTag: "s2_storyboard",
      stream: !live,
      maxTokens: 900,
    });
    const storyboard = live
      ? parseJsonLoose(sbResp.text)
      : {
          title: "方解石智能体编排短片",
          scenes: [
            { narration: "第一镜：方解石多智能体画布在晨曦中启动。", imagePrompt: "Sunrise workbench", durationSec: 2 },
            { narration: "第二镜：并发工具流将分镜自动合成为高清视频。", imagePrompt: "Sapphire video stream", durationSec: 2 },
          ],
        };
    assert.ok(Array.isArray(storyboard.scenes) && storyboard.scenes.length >= 2, "S2 storyboard must yield >= 2 scenes");
    const twoScenes = storyboard.scenes.slice(0, 2).map((s, idx) => ({
      narration: String(s.narration || `场景 ${idx + 1}`).trim(),
      imagePrompt: String(s.imagePrompt || `Scene ${idx + 1}`).trim(),
      durationSec: 2,
    }));

    // 2. Wire isolated CalciteModelService (temp agentDir) + createMediaGeneratorBridge -> local loopback PNG stub (ZERO Google keys!)
    const modelService = await CalciteModelService.create({ agentDir, installGlobalFetch: false });
    await modelService.upsertCustomProvider({
      providerId: "e2e-image-relay",
      name: "E2E Image Relay",
      api: "openai-compatible",
      baseUrl: mockBaseUrl,
      apiKey: "sk-e2e-image-relay-key",
      models: [{ id: "flux-e2e-image", name: "Flux E2E Image" }],
    });
    const mediaBridge = createMediaGeneratorBridge({ modelService });

    const compileSingle = (uid, prefabId, overrides) => {
      const pf = prefabs.get(prefabId);
      assert.ok(pf, `prefab ${prefabId} must exist`);
      const topo = {
        schemaVersion: 2,
        id: `g-s2-${uid}`,
        name: uid,
        profileTags: [],
        version: 1,
        maxLoopCount: 3,
        blackboard: {},
        nodes: { [uid]: { uid, prefabId, primitive: pf.primitive, overrides, lifecycle: "active", execMode: "active" } },
        edges: {},
      };
      return compileGraphV2(topo, prefabs).nodes[uid];
    };

    const drawPlan = compileSingle("draw", "builtin:media-image", {
      provider: "e2e-image-relay",
      model: "flux-e2e-image",
      mediaGen: { kind: "image", count: 1, resolution: "160x90", outputDir: "outputs/frames" },
    });
    const drawExec = new MediaGenNodeExecutor(drawPlan, { mediaGenerator: mediaBridge });

    // 3. Fan out scenes through real SubgraphNodeExecutor mapMode
    const chamberPlan = compileSingle("scene_chamber", "builtin:chamber", {
      subgraph: {
        mode: "chamber",
        targetGraphId: "",
        inputMap: {},
        outputMap: {},
        mapMode: { enabled: true, maxConcurrency: 2, onItemError: "fail_fast", inputJsonPath: "scenes" },
        inlineGraph: {
          schemaVersion: 2,
          id: "s2_inline",
          name: "s2_inline",
          profileTags: [],
          version: 1,
          maxLoopCount: 2,
          blackboard: {},
          nodes: {},
          edges: {},
        },
      },
    });
    let drawIdx = 0;
    const chamberExec = new SubgraphNodeExecutor(
      chamberPlan,
      { workspaceDir: ws, graphId: "g-s2", runId: "r-s2", branchId: "main" },
      {
        runSubgraph: async (subReq) => {
          const item = JSON.parse(subReq.input);
          drawIdx += 1;
          const imgRes = await drawExec.execute({
            node: drawPlan,
            input: item.imagePrompt,
            entry: drawIdx,
            cwd: ws,
            blackboardSlice: {},
          });
          assert.equal(imgRes.error, undefined, `S2 MediaGenNodeExecutor failed: ${imgRes.error}`);
          const att = imgRes.portOutputs?.images?.attachments?.[0] ?? imgRes.attachments?.[0];
          assert.ok(att, "S2 draw must output image attachment");
          return {
            output: `drawn:${att.uri}`,
            outputs: { out: `drawn:${att.uri}` },
            attachments: [att],
          };
        },
      },
    );

    const mapRes = await chamberExec.execute({
      node: chamberPlan,
      input: JSON.stringify({ title: storyboard.title ?? "Calcite", scenes: twoScenes }),
      entry: 1,
      cwd: ws,
      blackboardSlice: {},
    });
    assert.equal(mapRes.error, undefined, `S2 SubgraphNodeExecutor mapMode failed: ${mapRes.error}`);
    assert.equal(mapRes.attachments?.length, 2, "S2 mapMode must collect 2 generated PNG attachments");

    // 3b. Real offline Windows local_tts (only in live mode or win32 when desired; always run in live on win32)
    let localTtsWavUri = undefined;
    if (live && process.platform === "win32") {
      const ttsPlan = compileSingle("tts_local", "builtin:media-audio", {
        provider: "local_tts",
        mediaGen: { kind: "audio", voice: "default", speed: 1, audioFormat: "wav", outputDir: "outputs/audio" },
      });
      const ttsRes = await new MediaGenNodeExecutor(ttsPlan, { mediaGenerator: mediaBridge }).execute({
        node: ttsPlan,
        input: twoScenes[0].narration.slice(0, 60) || "Calcite video demo",
        entry: 1,
        cwd: ws,
        blackboardSlice: {},
      });
      assert.equal(ttsRes.error, undefined, `S2 local_tts failed: ${ttsRes.error}`);
      const wavAtt = ttsRes.portOutputs?.audio?.attachments?.[0];
      assert.ok(wavAtt, "S2 local_tts must produce wav attachment");
      const wavBytes = readFileSync(join(ws, wavAtt.uri));
      assert.equal(wavBytes.subarray(0, 4).toString("ascii"), "RIFF");
      localTtsWavUri = wavAtt.uri;
    }

    // 4. Compose real MP4 + SRT via bundled ffmpeg-static
    const manifestEntries = JSON.parse(mapRes.portOutputs?.manifest?.content ?? "[]");
    if (localTtsWavUri && manifestEntries[0]) {
      manifestEntries[0].attachments = [
        ...(manifestEntries[0].attachments ?? []),
        { id: "tts-0", kind: "audio", uri: localTtsWavUri, mimeType: "audio/wav" },
      ];
    }

    const composePlan = compileSingle("compose", "builtin:media-video-compose", {
      videoCompose: {
        aspectRatio: "16:9",
        fps: 24,
        defaultSceneSec: 2,
        transition: "fade",
        transitionDurationSec: 0.4,
        kenBurns: false,
        burnSubtitles: false,
        outputPath: "outputs/videos/s2-scorecard.mp4",
        allowTextSlideFallback: false,
      },
    });
    const composeExec = new VideoComposeExecutor(composePlan, { workspaceDir: ws });
    const composeRes = await composeExec.execute({
      node: composePlan,
      input: "",
      entry: 1,
      cwd: ws,
      blackboardSlice: {},
      portInputs: {
        scenes: [{ fromNodeUid: "scene_chamber", content: JSON.stringify(manifestEntries) }],
      },
    });
    assert.equal(composeRes.error, undefined, `S2 VideoComposeExecutor failed: ${composeRes.error}`);
    assert.equal(composeRes.verdict, "PASS");

    const videoAtt = composeRes.portOutputs?.video?.attachments?.[0];
    assert.ok(videoAtt && videoAtt.mimeType === "video/mp4", "S2 must output video/mp4 attachment");
    const mp4Full = join(ws, videoAtt.uri);
    assert.equal(existsSync(mp4Full), true, "S2 MP4 file must exist on disk");
    const mp4Buf = readFileSync(mp4Full);
    assert.ok(mp4Buf.byteLength > 1000, `S2 MP4 too small: ${mp4Buf.byteLength} B`);
    assert.equal(mp4Buf.subarray(4, 8).toString("ascii"), "ftyp", "S2 MP4 must have valid ftyp box header");

    const probe = await probeMediaFile(resolveFfmpegPath(), mp4Full);
    assert.ok((probe.width ?? 0) > 0 && (probe.height ?? 0) > 0, "S2 probed MP4 must have valid video dimensions");
    assert.ok((probe.durationSec ?? 0) >= 2.5, `S2 MP4 duration too short: ${probe.durationSec}s`);
    if (localTtsWavUri) {
      assert.equal(probe.hasAudio, true, "S2 MP4 with local_tts must include valid audio track");
    }

    const srtAtt = composeRes.portOutputs?.srt?.attachments?.[0];
    assert.ok(srtAtt, "S2 must emit SRT subtitle attachment");
    const srtText = readFileSync(join(ws, srtAtt.uri), "utf8");
    assert.ok(srtText.includes("00:00:00,000 -->") && srtText.includes(twoScenes[0].narration), "S2 SRT must include scene 1 narration");

    return {
      pass: true,
      durationMs: Date.now() - started,
      storyboardTitle: String(storyboard.title ?? ""),
      sceneCount: twoScenes.length,
      localTtsUsed: Boolean(localTtsWavUri),
      hasAudioTrack: Boolean(probe.hasAudio),
      mp4Bytes: mp4Buf.byteLength,
      mp4Dimensions: `${probe.width}x${probe.height}`,
      mp4DurationSec: Number((probe.durationSec ?? 0).toFixed(2)),
      srtBytes: Buffer.byteLength(srtText, "utf8"),
      inputTokens: sbResp.usage.inputTokens,
      outputTokens: sbResp.usage.outputTokens,
      templateCompileErrors: tplErrors.length,
    };
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
}

/** Scenario 3: Supervised Diffusion (slimmed Commander governance tools + DeepSeek tool call + load-balancer + PathSandbox ownedPaths + evaluateMechanicalChecks). */
async function runScenario3SupervisedDiffusion(client, { live }) {
  const started = Date.now();
  const ws = mkdtempSync(join(tmpdir(), "calcite-e2e-s3-"));
  try {
    mkdirSync(join(ws, "src", "auth"), { recursive: true });
    mkdirSync(join(ws, "src", "billing"), { recursive: true });
    writeFileSync(join(ws, "src", "auth", "login.ts"), "export const ok = true;\n", "utf8");
    writeFileSync(join(ws, "src", "billing", "charge.ts"), "export const fee = 10;\n", "utf8");

    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const tpl = buildTemplate("supervised_diffusion_swarm", "g-s3-tpl", "supervised_diffusion_swarm");
    assert.ok(tpl, "supervised_diffusion_swarm template must build");
    const tplErrors = diagnoseGraphV2(tpl.topology, prefabs, { mode: "compile" }).filter((d) => d.severity === "error");
    const tplAuthErrors = diagnoseAuthorityTree(tpl.topology, prefabs);
    assert.deepEqual(tplErrors, [], `supervised_diffusion_swarm compile errors: ${JSON.stringify(tplErrors)}`);
    assert.deepEqual(tplAuthErrors, [], `supervised_diffusion_swarm auth errors: ${JSON.stringify(tplAuthErrors)}`);

    // 1. Assemble REAL slimmed Commander governance toolset (< 18 KB)
    const domain = { rootGraphId: "e2e_s3_diffusion", branchId: "main" };
    const actor = { ...domain, kind: "commander", chamberPath: [], nodeUid: "cmd_root", incarnation: "inc-cmd" };
    const ctx = { actor, orderId: "order-s3", attempt: 1, lease: 1, revision: 1 };
    const govCalls = [];
    const receipt = (c) => ({ actionId: c.actionId, orderId: c.orderId, revision: c.revision + 1, outcome: "applied" });
    const fakePort = {
      async inspectScope(_c, ref) { govCalls.push({ method: "inspectScope", ref }); return []; },
      async listCapabilities(_c, q) { govCalls.push({ method: "listCapabilities", q }); return []; },
      async updatePlan(c, input) { govCalls.push({ method: "updatePlan", input }); return receipt(c); },
      async organizeScope(c, intents) { govCalls.push({ method: "organizeScope", intents }); return receipt(c); },
      async issueOrder(c, ...a) { govCalls.push({ method: "issueOrder", a }); return receipt(c); },
      async runStep(c, ...a) { govCalls.push({ method: "runStep", a }); return receipt(c); },
      async report(c, a) { govCalls.push({ method: "report", a }); return receipt(c); },
      async review(c, ...a) { govCalls.push({ method: "review", a }); return receipt(c); },
      async reviewStep(c, ...a) { govCalls.push({ method: "reviewStep", a }); return receipt(c); },
      async requestSupport(c, a) { govCalls.push({ method: "requestSupport", a }); return receipt(c); },
      async resolveRequest(c, a) { govCalls.push({ method: "resolveRequest", a }); return receipt(c); },
      async wait(c, ...a) { govCalls.push({ method: "wait", a }); return receipt(c); },
      async postBoardMessage(_c, a) {
        govCalls.push({ method: "postBoardMessage", a });
        return { message: { id: "bm1" }, wokenOrderIds: [], seq: 1 };
      },
    };
    const govToolset = createGovernanceTools({
      port: fakePort,
      ctx,
      inbox: ["msg-s3-1"],
      teamBrief: { mode: "bounded", issuer: "assistant", parallelism: 4, active: 0, queued: 0, writeBlocked: false, members: [] },
    });
    const govSchemaBytes = Buffer.byteLength(
      JSON.stringify(govToolset.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))),
      "utf8",
    );
    assert.ok(govSchemaBytes < 18_000, `Slimmed Commander tools schema must be < 18 KB (was ${govSchemaBytes} B)`);

    // 2. Real DeepSeek Commander turn invoking updatePlan / governance_dispatch_batch with pool:builtin:engineer
    const commanderPromptTools = govToolset.tools.filter((t) =>
      t.name === "updatePlan" || t.name === "governance_dispatch_batch",
    );
    const cmdResp = await client.chat({
      modelId: live ? "deepseek-flash" : "deepseek-v4-pro",
      systemPrompt:
        'You are a Calcite Swarm Commander. Call updatePlan ONCE with goals=[{id:"g1",title:"Harden auth module"}] and steps=[{id:"s1",goalId:"g1",expected:"Clean src/auth/login.ts",assigneeRef:"pool:builtin:engineer",needs:[]}]. Follow the tool schema strictly.',
      messages: [
        { role: "user", content: 'Call updatePlan now with goal g1 ("Harden auth module") and step s1 assigned to pool:builtin:engineer.' },
      ],
      tools: commanderPromptTools,
      scenarioTag: "s3_commander",
      maxTokens: 700,
    });
    assert.ok(
      cmdResp.toolCalls.length > 0,
      `S3 Commander expected DeepSeek to invoke updatePlan/governance_dispatch_batch, got text="${cmdResp.text.slice(0, 140)}"`,
    );
    const chosenCall = cmdResp.toolCalls[0];
    const targetTool = govToolset.tools.find((t) => t.name === chosenCall.function.name);
    assert.ok(targetTool, `Commander called unknown governance tool: ${chosenCall.function.name}`);
    const parsedArgs = JSON.parse(chosenCall.function.arguments);
    await targetTool.execute(chosenCall.id, parsedArgs, undefined, undefined, undefined);
    assert.ok(govCalls.length >= 1, "Commander governance tool must invoke CommanderPort");

    // Verify DeepSeek null-arg tolerance + identity spoof rejection via exact()
    const normalized = validateExactArgs(
      { summary: "Refactor src/auth/login.ts", notes: null, priority: null },
      ["summary"],
      ["notes", "priority"],
      "delegation",
    );
    assert.equal("notes" in normalized, false, "DeepSeek null optional field must be normalized away");
    assert.throws(
      () => validateExactArgs({ summary: "ok", actor: "spoofed-commander" }, ["summary"], ["notes"], "delegation"),
      /未允许的字段/,
      "Spoofed identity field must still be rejected by exact()",
    );

    // 3. Load balancer: least_loaded + saturated ephemeral_burst spillover
    const candidates = [
      { memberRef: "m1", nodeUid: "eng_1", prefabId: "builtin:engineer", inFlightCount: 1, recentErrorRate: 0, providerHealth: "healthy" },
      { memberRef: "m2", nodeUid: "eng_2", prefabId: "builtin:engineer", inFlightCount: 0, recentErrorRate: 0.65, providerHealth: "healthy" },
      { memberRef: "m3", nodeUid: "eng_3", prefabId: "builtin:engineer", inFlightCount: 0, recentErrorRate: 0.02, providerHealth: "healthy" },
      { memberRef: "m4", nodeUid: "eng_4", prefabId: "builtin:engineer", inFlightCount: 0, recentErrorRate: 0, providerHealth: "cooldown" },
    ];
    const pickStatic = selectWorkerForStep({
      candidates,
      requiredPrefabId: "builtin:engineer",
      strategy: "least_loaded",
      allowEphemeralBurst: true,
    });
    assert.equal(pickStatic.kind, "static");
    assert.equal(pickStatic.worker.nodeUid, "eng_3", "least_loaded must pick idle healthy low-error eng_3");

    const saturated = candidates.map((c) => ({ ...c, inFlightCount: 2 }));
    const pickBurst = selectWorkerForStep({
      candidates: saturated,
      requiredPrefabId: "builtin:engineer",
      strategy: "least_loaded",
      allowEphemeralBurst: true,
      saturationThreshold: 1,
    });
    assert.equal(pickBurst.kind, "ephemeral_burst", "Saturated pool must spill over to ephemeral_burst");

    // 4. Adaptive concurrency backpressure & recovery
    let fakeNow = 10_000;
    const controller = new AdaptiveConcurrencyController({
      hardMax: 8,
      minConcurrency: 1,
      recoveryStreak: 2,
      rateLimitBackoffMs: 1_000,
      now: () => fakeNow,
    });
    assert.equal(controller.computeLimit({ configuredMax: 6 }), 6);
    controller.recordOutcome("rate_limit");
    const throttledLimit = controller.computeLimit({ configuredMax: 6 });
    assert.ok(throttledLimit < 6, `rate_limit must throttle concurrency below 6, got ${throttledLimit}`);
    fakeNow += 2_000;
    controller.recordOutcome("ok");
    controller.recordOutcome("ok");
    const recoveredLimit = controller.computeLimit({ configuredMax: 6 });
    assert.ok(recoveredLimit > throttledLimit, `healthy streak must recover concurrency (${throttledLimit} -> ${recoveredLimit})`);

    // 5. PathSandbox hard ownedPaths writeAllowlist enforcement
    const sandbox = new PathSandbox({ cwd: ws, allowWrite: true, writeAllowlist: ["src/auth/**"] });
    const allowedPath = sandbox.assertPath("src/auth/login.ts", "write");
    assert.ok(allowedPath.endsWith("login.ts"));
    let ownedPathsBlocked = false;
    try {
      sandbox.assertPath("src/billing/charge.ts", "write");
    } catch (err) {
      if (err instanceof SandboxAccessError && err.code === "OUTSIDE_OWNED_PATHS") {
        ownedPathsBlocked = true;
      } else {
        throw err;
      }
    }
    assert.equal(ownedPathsBlocked, true, "PathSandbox must block writes outside ownedPaths with OUTSIDE_OWNED_PATHS");

    // 6. Auto-verify verdict parser + GV-2 evaluateMechanicalChecks (truthful PASS + hallucination catch)
    assert.equal(parseVerificationVerdict({ verdict: "PASS" }, "completed").verdict, "PASS");
    assert.equal(parseVerificationVerdict({ verdict: "REJECT", reason: "lint failed" }, "completed").verdict, "REJECT");
    assert.equal(parseVerificationVerdict({ exitCode: 1 }, "completed").verdict, "REJECT");

    const mechPass = evaluateMechanicalChecks({
      content: "Updated src/auth/login.ts and all tests passed.",
      verificationEvidence: {
        exitCode: 0,
        command: "node --test",
        verifierVerdict: "PASS",
        assurance: "attested",
        diffSummary: { filesChanged: ["src/auth/login.ts"], hasChanges: true },
      },
    });
    assert.equal(mechPass.passed, true, "Genuine matching diff + exit 0 must pass evaluateMechanicalChecks");

    const mechHallucination = evaluateMechanicalChecks({
      content: "Updated src/auth/login.ts and all tests passed.",
      verificationEvidence: {
        exitCode: 1,
        command: "node --test",
        diffSummary: { filesChanged: [], hasChanges: false },
      },
    });
    assert.equal(mechHallucination.passed, false, "Hallucinated edit + non-zero exit must fail evaluateMechanicalChecks");

    return {
      pass: true,
      durationMs: Date.now() - started,
      commanderToolCalled: chosenCall.function.name,
      commanderSchemaBytes: govSchemaBytes,
      nullArgsNormalized: true,
      selectedStaticWorker: pickStatic.worker.nodeUid,
      ephemeralBurstTriggered: pickBurst.kind === "ephemeral_burst",
      throttledLimit,
      recoveredLimit,
      ownedPathsBlocked,
      mechanicalHallucinationCaught: !mechHallucination.passed,
      inputTokens: cmdResp.usage.inputTokens,
      outputTokens: cmdResp.usage.outputTokens,
      templateCompileErrors: tplErrors.length,
    };
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
}

/** Scenario 4: AI Assistant (progressive 19 core tools ~14 KB + 2 consecutive turns via real PiSessionRunner in --live mode + KV cache + build_graph_patch -> apply_proposal). */
async function runScenario4AiAssistant(client, { live, liveAuth }) {
  const started = Date.now();
  const ws = mkdtempSync(join(tmpdir(), "calcite-e2e-s4-"));
  try {
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    store.commitVersion({
      schemaVersion: 2,
      id: "g-e2e-s4",
      name: "E2E S4 Assistant Graph",
      profileTags: [],
      version: 1,
      maxLoopCount: 5,
      blackboard: {},
      nodes: {},
      edges: {},
    });

    const editor = new GraphEditor({ store, prefabs });
    const sink = new InMemoryProposalSink();
    const noop = async () => ({});
    let applyProposalInvocations = 0;
    let appliedProposalIdFromPort = "";
    const inspectPorts = {
      listRuns: noop, runView: noop, runTools: noop, listEntries: noop, readBlackboard: noop, listConfiguredModels: noop,
      inspectRunBundle: noop, runAndDiagnose: noop, startRun: noop, stopRun: noop, inspectAcceptance: noop, compareAcceptance: noop,
      startChamberTest: noop, compareRuns: noop, inspectRunMetrics: noop,
      listWorkspaceGraphs: noop, listMounts: noop, browseDirectory: noop, readWorkspaceFile: noop, searchWorkspaceFiles: noop, readProjectContext: noop,
      editChamber: noop, wrapIntoChamber: noop, arrangeLayout: async () => ({ updatedNodeCount: 3 }), controlNodeState: noop,
      inspectMediaAsset: noop, updateKnowledge: noop, manageWorkbenchAssets: noop, listToolsAndMcp: noop, managePendingGates: noop,
      applyProposal: async ({ graphId, proposal }) => {
        applyProposalInvocations += 1;
        appliedProposalIdFromPort = String(proposal.id ?? "");
        const rev = store.getRevisionInfo(graphId);
        const applied = await editor.apply(graphId, {
          baseVersion: rev?.version ?? 1,
          idempotencyKey: `e2e-apply-${proposal.id ?? Date.now()}-${applyProposalInvocations}`,
          ops: proposal.ops,
        });
        if (!applied.ok) {
          throw new Error(`applyProposal failed: ${JSON.stringify(applied.diagnostics)}`);
        }
        return { ok: true, version: applied.version, appliedOps: proposal.ops.length, proposalId: proposal.id };
      },
    };

    // 1. Measure mounted tool payloads (full + progressive lean core)
    const mountedTools = buildAssistantTools({
      graphId: "g-e2e-s4",
      store,
      prefabs,
      sink,
      inspect: inspectPorts,
      includeBatchGraphTools: true,
    });
    const measureBytes = (list) =>
      list.reduce(
        (sum, t) =>
          sum + Buffer.byteLength(t.description ?? "", "utf8") + Buffer.byteLength(JSON.stringify(t.parameters ?? {}), "utf8"),
        0,
      );
    const toolPayloadBytes = measureBytes(mountedTools);
    const coreTools = mountedTools.filter((t) => ASSISTANT_CORE_TOOL_NAMES.has(t.name));
    const coreToolPayloadBytes = measureBytes(coreTools);
    assert.ok(toolPayloadBytes < 35_000, `Full mounted tool payload ${toolPayloadBytes} B must be < 35,000 B`);
    assert.equal(ASSISTANT_TOOL_NAMES.length, 34);

    // 2. Build SessionRunner: REAL PiSessionRunner (DeepSeek-only!) in --live mode, or mock HTTP runner in offline mode
    const recordedTurns = [];
    let appliedProposalId = "";
    let cacheHitTokens = 0;
    let s4InputTokens = 0;
    let s4OutputTokens = 0;
    let sessionRunner;

    if (live) {
      // Strictly DeepSeek-only model provider facade (guarantees 0 Google/Gemini calls inside PiSessionRunner)
      const deepSeekOnlyModelProvider = liveAuth.modelService
        ? {
            agentDir: liveAuth.modelService.agentDir,
            getRuntime: () => liveAuth.modelService.getRuntime(),
            getDefaults: () => ({ thinkingLevel: "off" }),
            resolveModelForNode: () => ({
              ok: true,
              providerId: liveAuth.providerId,
              modelId: liveAuth.modelId,
              model: liveAuth.model,
            }),
          }
        : undefined;

      // If using env key without CalciteModelService, construct an ephemeral isolated runtime with the DeepSeek key in RAM
      let ephemeralAgentDir = undefined;
      let runnerModelService = deepSeekOnlyModelProvider;
      if (!runnerModelService) {
        ephemeralAgentDir = mkdtempSync(join(tmpdir(), "calcite-e2e-s4-agent-"));
        const ephSvc = await CalciteModelService.create({ agentDir: ephemeralAgentDir, installGlobalFetch: false });
        ephSvc.getRuntime().setRuntimeApiKey("deepseek", liveAuth.apiKey);
        runnerModelService = {
          agentDir: ephSvc.agentDir,
          getRuntime: () => ephSvc.getRuntime(),
          getDefaults: () => ({ thinkingLevel: "off" }),
          resolveModelForNode: () => ({
            ok: true,
            providerId: "deepseek",
            modelId: liveAuth.modelId,
            model: liveAuth.model,
          }),
        };
      }

      const realPiRunner = new PiSessionRunner({
        cwd: ws,
        modelService: runnerModelService,
        thinkingLevel: "off",
        timeoutMs: 60_000,
      });

      sessionRunner = {
        resolveModelCapability: (ov) => realPiRunner.resolveModelCapability(ov),
        async createSession(deps) {
          const rec = {
            systemPrompt: deps.systemPrompt,
            activeToolCount: deps.tools.length,
            deferredToolCount: deps.deferredTools?.length ?? 0,
            turnInput: "",
            toolsCalled: [],
            usage: { input: 0, output: 0, cacheRead: 0, costUsd: 0 },
          };
          recordedTurns.push(rec);

          const inner = await realPiRunner.createSession(deps);
          const unsub = inner.subscribe?.((ev) => {
            if (!ev || typeof ev !== "object") return;
            if (ev.type === "tool_execution_start" && typeof ev.toolName === "string") {
              rec.toolsCalled.push(ev.toolName);
            }
            if (ev.type === "message_end" && ev.message?.role === "assistant" && ev.message?.usage) {
              const u = ev.message.usage;
              const recorded = client.recordExternalUsage(liveAuth.modelId, {
                input: Number(u.input ?? 0),
                output: Number(u.output ?? 0),
                cacheRead: Number(u.cacheRead ?? 0),
                costUsd: typeof u.cost?.total === "number" ? u.cost.total : undefined,
              });
              rec.usage.input += recorded.inputTokens;
              rec.usage.output += recorded.outputTokens;
              rec.usage.cacheRead += recorded.cacheHitTokens;
              rec.usage.costUsd += recorded.estimatedUsd;
              s4InputTokens += recorded.inputTokens;
              s4OutputTokens += recorded.outputTokens;
              cacheHitTokens += recorded.cacheHitTokens;
            }
          });
          return {
            async run(input, options) {
              rec.turnInput = input;
              return inner.run(input, options);
            },
            getActiveToolNames: () => inner.getActiveToolNames(),
            getLastAssistantText: () => inner.getLastAssistantText(),
            subscribe: inner.subscribe ? (fn) => inner.subscribe(fn) : undefined,
            abort: inner.abort ? () => inner.abort() : undefined,
            activateTools: inner.activateTools ? (names) => inner.activateTools(names) : undefined,
            async dispose() {
              unsub?.();
              await inner.dispose();
              if (ephemeralAgentDir) {
                rmSync(ephemeralAgentDir, { recursive: true, force: true });
              }
            },
          };
        },
      };
    } else {
      let turnNo = 0;
      sessionRunner = {
        async createSession(deps) {
          const myTurn = ++turnNo;
          const record = {
            systemPrompt: deps.systemPrompt,
            turnInput: "",
            activeToolCount: deps.tools.length,
            deferredToolCount: deps.deferredTools?.length ?? 0,
            toolsCalled: [],
            usage: { input: 0, output: 0, cacheRead: 0, costUsd: 0 },
          };
          recordedTurns.push(record);
          let lastReply = "";
          return {
            async run(input) {
              record.turnInput = input;
              if (myTurn === 1) {
                const resp = await client.chat({
                  modelId: "deepseek-v4-pro",
                  systemPrompt: deps.systemPrompt,
                  messages: [{ role: "user", content: input }],
                  scenarioTag: "s4_turn1",
                  maxTokens: 200,
                });
                record.usage.input += resp.usage.inputTokens;
                record.usage.output += resp.usage.outputTokens;
                record.usage.cacheRead += resp.usage.cacheHitTokens;
                s4InputTokens += resp.usage.inputTokens;
                s4OutputTokens += resp.usage.outputTokens;
                cacheHitTokens += resp.usage.cacheHitTokens;

                const patchArgs = JSON.parse(resp.toolCalls[0].function.arguments);
                const buildTool = deps.tools.find((t) => t.name === "build_graph_patch");
                assert.ok(buildTool, "build_graph_patch must be mounted in progressive core");
                record.toolsCalled.push("build_graph_patch");
                const buildRaw = await buildTool.execute("e2e-build-1", patchArgs, undefined, undefined, {});
                const buildText = buildRaw.content.find((c) => c.type === "text")?.text ?? "";
                assert.ok(!buildText.startsWith("ERROR:"), `build_graph_patch failed with null optional fields: ${buildText}`);
                const buildJson = JSON.parse(buildText);
                appliedProposalId = String(buildJson.proposalId ?? "");
                assert.ok(appliedProposalId.length > 0, "build_graph_patch must return proposalId");
                lastReply = `已生成建图提案 ${appliedProposalId}，等待用户确认应用。`;
              } else {
                const resp = await client.chat({
                  modelId: "deepseek-v4-pro",
                  systemPrompt: deps.systemPrompt,
                  messages: [{ role: "user", content: input }],
                  scenarioTag: "s4_turn2",
                  maxTokens: 160,
                });
                record.usage.input += resp.usage.inputTokens;
                record.usage.output += resp.usage.outputTokens;
                record.usage.cacheRead += resp.usage.cacheHitTokens;
                s4InputTokens += resp.usage.inputTokens;
                s4OutputTokens += resp.usage.outputTokens;
                cacheHitTokens += resp.usage.cacheHitTokens;

                const applyTool = deps.tools.find((t) => t.name === "apply_proposal");
                assert.ok(applyTool, "apply_proposal must be mounted in progressive core");
                record.toolsCalled.push("apply_proposal");
                const applyRaw = await applyTool.execute(
                  "e2e-apply-1",
                  { proposalId: appliedProposalId, confirm: true },
                  undefined,
                  undefined,
                  {},
                );
                const applyText = applyRaw.content.find((c) => c.type === "text")?.text ?? "";
                assert.ok(!applyText.startsWith("ERROR:"), `apply_proposal({ proposalId }) failed: ${applyText}`);
                lastReply = resp.text || `第 2 轮已应用提案 ${appliedProposalId} 并完成拓扑核查。`;
              }
            },
            getActiveToolNames: () => deps.tools.map((t) => t.name),
            getLastAssistantText: () => lastReply,
            async dispose() {},
          };
        },
      };
    }

    const svc = new AssistantService({
      workspaceDir: ws,
      store,
      prefabs,
      inspect: inspectPorts,
      sessionRunner,
      toolGroupMode: "progressive",
      thinkingLevel: live ? "off" : "medium",
    });
    const thread = svc.createThread("g-e2e-s4", "S4 E2E Thread");

    const promptTurn1 = live
      ? '请直接调用 build_graph_patch 一次，在当前空画布创建 3 个节点：uid="src"(prefabId="builtin:source-task")、uid="brain"(prefabId="builtin:agent-llm-step")、uid="out"(prefabId="builtin:sink-preview")，并连线 connect=["src -> brain", "brain:final -> out:in [conditional:final]"]。仅提交提案，先不要调用 apply_proposal。'
      : "补齐任务源、主脑与预览节点并连线";
    const res1 = await svc.sendMessage("g-e2e-s4", thread.threadId, promptTurn1);
    assert.equal(res1.message?.error, undefined, `S4 Turn 1 assistant error: ${safeRedact(res1.message?.error)}`);
    const turn1ProposalId = res1.message?.proposal?.id ?? appliedProposalId;

    const promptTurn2 = live
      ? `我已明确确认，请直接调用 apply_proposal({ proposalId: "${turn1ProposalId}", confirm: true }) 将刚才的提案落盘（无需重复 ops），并简短回复确认。`
      : "确认应用刚才的提案并核查画布连线状态";
    const res2 = await svc.sendMessage("g-e2e-s4", thread.threadId, promptTurn2, {
      contextRefs: [{ nodeUid: "brain", runId: "run-s4-check" }],
    });
    assert.equal(res2.message?.error, undefined, `S4 Turn 2 assistant error: ${safeRedact(res2.message?.error)}`);

    const finalProposalId = appliedProposalIdFromPort || turn1ProposalId || appliedProposalId;
    assert.equal(recordedTurns.length, 2, "S4 must execute 2 consecutive turns");
    const kvCacheStable = recordedTurns[0].systemPrompt === recordedTurns[1].systemPrompt;
    assert.equal(kvCacheStable, true, "Turn 1 & Turn 2 systemPrompt must be 100% byte-identical for DeepSeek KV cache");
    assert.equal(recordedTurns[1].systemPrompt.includes("run-s4-check"), false, "Volatile contextRefs must not pollute systemPrompt");
    assert.equal(recordedTurns[1].turnInput.includes("run-s4-check"), true, "Volatile contextRefs must live in turn envelope");
    if (!live) {
      assert.ok(cacheHitTokens > 0, "S4 Turn 2 must hit KV prompt cache on identical systemPrompt");
    }

    assert.ok(finalProposalId.length > 0, "S4 must record non-empty appliedProposalId");
    const finalTopo = store.loadTopology("g-e2e-s4");
    assert.ok(finalTopo && finalTopo.version >= 2, `Applied proposal must advance graph version >= 2 (got ${finalTopo?.version})`);
    assert.ok(finalTopo.nodes.src && finalTopo.nodes.brain && finalTopo.nodes.out, "Applied graph must contain src, brain, out");
    const finalErrors = diagnoseGraphV2(finalTopo, prefabs, { mode: "compile" }).filter((d) => d.severity === "error");
    assert.deepEqual(finalErrors, [], `Final S4 graph compile errors: ${JSON.stringify(finalErrors)}`);

    return {
      pass: true,
      durationMs: Date.now() - started,
      toolGroupMode: "progressive",
      activeToolCount: recordedTurns[0].activeToolCount,
      deferredToolCount: recordedTurns[0].deferredToolCount,
      toolPayloadBytes,
      coreToolPayloadBytes,
      kvCacheStable,
      turn1Tools: recordedTurns[0].toolsCalled,
      turn2Tools: recordedTurns[1].toolsCalled,
      turn1Usage: recordedTurns[0].usage,
      turn2Usage: recordedTurns[1].usage,
      inputTokens: s4InputTokens,
      outputTokens: s4OutputTokens,
      cacheHitTokens,
      appliedProposalId: finalProposalId,
      appliedWithoutOpsRepeat: applyProposalInvocations >= 1,
      finalGraphVersion: finalTopo.version,
    };
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
}

/**
 * Main exported entry point for both CLI execution and `node:test` contract tests.
 * @param {{ live?: boolean, useCalciteAuth?: boolean, apiKey?: string, agentDir?: string, budgetLimitUsd?: number }} [options]
 */
export async function runDeepSeekScenariosScorecard(options = {}) {
  const live = Boolean(options.live);
  const useCalciteAuth = Boolean(options.useCalciteAuth);
  const budgetLimitUsd = Number(options.budgetLimitUsd ?? MAX_LIVE_BUDGET_USD);

  // Verify built-in Pi 1.10.0 DeepSeek catalog upfront
  assert.ok(DEEPSEEK_MODELS["deepseek-v4-pro"], "Pi 1.10.0 must provide deepseek-v4-pro");
  assert.ok(DEEPSEEK_MODELS["deepseek-flash"], "Pi 1.10.0 must provide deepseek-flash");

  let liveAuth = undefined;
  if (live) {
    liveAuth = await resolveLiveDeepSeekAuth({
      useCalciteAuth,
      apiKey: options.apiKey,
      agentDir: options.agentDir,
    });
  }

  const startedAt = Date.now();
  // Loopback mock server is always used for S2 local PNG image stub (zero Google image keys!) and offline mock chat
  const mockServer = await startMockDeepSeekServer();

  try {
    const client = createDeepSeekClient({
      live,
      liveAuth,
      mockBaseUrl: mockServer.baseUrl,
      budgetLimitUsd,
    });

    const runSafe = async (fn) => {
      try {
        return await fn();
      } catch (err) {
        if (!live) throw err;
        return {
          pass: false,
          error: safeRedact(err instanceof Error ? err.message : String(err)),
        };
      }
    };

    const s1 = await runSafe(() => runScenario1LangGraphReact(client, { live }));
    const s2 = await runSafe(() => runScenario2CopyImageVideo(client, { live, mockBaseUrl: mockServer.baseUrl }));
    const s3 = await runSafe(() => runScenario3SupervisedDiffusion(client, { live }));
    const s4 = await runSafe(() => runScenario4AiAssistant(client, { live, liveAuth }));

    assert.equal(client.stats.googleCalls, 0, "Zero Google/Gemini API calls permitted");

    const scenarios = {
      s1_langgraph_react: s1,
      s2_copy_image_video: s2,
      s3_supervised_diffusion: s3,
      s4_ai_assistant: s4,
    };
    const passed = Object.values(scenarios).every((s) => s.pass === true);

    return {
      schemaVersion: 1,
      mode: live ? "live" : "mock-http",
      ...(live && liveAuth
        ? {
            authSource: liveAuth.authSource,
            providerId: liveAuth.providerId,
            providerName: liveAuth.providerName,
            primaryModelId: liveAuth.modelId,
          }
        : {}),
      passed,
      totalMs: Date.now() - startedAt,
      budgetLimitUsd,
      estimatedUsd: Number(client.stats.estimatedUsd.toFixed(6)),
      llmCalls: client.stats.calls,
      tokens: {
        input: client.stats.inputTokens,
        output: client.stats.outputTokens,
        cacheHit: client.stats.cacheHitTokens,
      },
      modelsUsed: [...client.stats.modelsUsed].sort(),
      googleCalls: client.stats.googleCalls,
      mockHttpRequestCount: mockServer.requests.length,
      scenarios,
    };
  } finally {
    await mockServer.close();
  }
}

async function runCli() {
  const argv = process.argv.slice(2);
  const live = argv.includes("--live");
  const useCalciteAuth = argv.includes("--use-calcite-auth");
  const jsonOnly = argv.includes("--json");
  const budgetArg = argv.find((a) => a.startsWith("--budget="));
  const budgetLimitUsd = budgetArg ? Number(budgetArg.slice("--budget=".length)) : MAX_LIVE_BUDGET_USD;
  if (!Number.isFinite(budgetLimitUsd) || budgetLimitUsd <= 0 || budgetLimitUsd > 0.1) {
    throw new Error(`Invalid --budget value: must be in (0, 0.10], got ${budgetArg}`);
  }

  const scorecard = await runDeepSeekScenariosScorecard({ live, useCalciteAuth, budgetLimitUsd });
  if (jsonOnly) {
    process.stdout.write(`${JSON.stringify(scorecard, null, 2)}\n`);
  } else {
    const providerTag = scorecard.providerId ? ` provider=${scorecard.providerId}(${scorecard.authSource})` : "";
    console.log(
      `[DeepSeek E2E Scorecard] mode=${scorecard.mode}${providerTag} passed=${scorecard.passed} totalMs=${scorecard.totalMs} models=${scorecard.modelsUsed.join(",")} googleCalls=${scorecard.googleCalls} estUsd=$${scorecard.estimatedUsd.toFixed(6)} cacheHitTokens=${scorecard.tokens.cacheHit}`,
    );
    for (const [name, result] of Object.entries(scorecard.scenarios)) {
      console.log(`  ${result.pass ? "PASS" : "FAIL"} ${name} (${result.durationMs ?? 0}ms) ${JSON.stringify(result)}`);
    }
    console.log(JSON.stringify(scorecard));
  }
  if (!scorecard.passed) {
    process.exitCode = 1;
  }
}

const isDirectEntry =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  runCli().catch((err) => {
    console.error(`[DeepSeek E2E Scorecard] FAILED: ${safeRedact(err instanceof Error ? err.message : String(err))}`);
    process.exit(1);
  });
}
