/**
 * 三大目标场景核心能力、互联升级、FFmpeg 本地自动成片、TTS 音频桥接与三模板编译诊断单元测试。
 *
 * 覆盖：
 * 1. custom_schema 结构化输出校验 + 1-shot contractRepair 自修复；
 * 2. agent-llm-step 多轮 threadId 用户消息追加 + System Prompt 排除 messagesKey（保 KV 缓存）与黑板截断；
 * 3. builtin:state-reducer (systemOp="state_patch") 对 append_by_id 槽位的 trim_messages / increment / set / merge；
 * 4. builtin:bundle-switch（blackboard 源 + gte/length_gte/json_truthy）与 builtin:bundle-unpack（通配路径）；
 * 5. KnowledgeNodeExecutor scopeMode="thread_state" / "namespace" 分支与命名空间隔离；
 * 6. FlowLoopExecutor + return 边透传 attachments/bundleItems，以及 diagnose-wave29 E16 豁免非持续媒体节点；
 * 7. SubgraphNodeExecutor mapMode 保留侧输入 portInputs、单条附件与 portOutputs.manifest；
 * 8. returnCounts 检查点落盘与 resumeFromCheckpoint 恢复；
 * 9. 真实 bundled ffmpeg-static 视频合成（PNG+SRT+转场+推拉动效、文字板兜底、缺图 fail-loud、路径穿越拦截）；
 * 10. builtin:media-audio + media-provider-bridge 云端 /audio/speech 与 Windows 离线 local_tts + 音视频混流；
 * 11. 三大场景模板（langgraph_react_agent / copy_image_to_video / supervised_diffusion_swarm）compile 模式零错误诊断。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import type {
  CompiledNodePlan,
  ExecutorCreateContextV2,
  ExecutorFactoryV2,
  GraphTopologyDef,
  MediaAttachment,
  NodeExecutorV2,
  NodeRequestV2,
  NodeResultV2,
  RuntimeStateSnapshot,
} from "@calcite/contract";
import { SlotArchiveStore } from "@calcite/archive";
import { compileGraphV2, diagnoseAuthorityTree, diagnoseGraphV2 } from "@calcite/graph";
import {
  BundleOpsNodeExecutor,
  CalciteModelService,
  FlowLoopExecutor,
  KnowledgeNodeExecutor,
  MediaGenNodeExecutor,
  PiNodeExecutorV2,
  SubgraphNodeExecutor,
  VideoComposeExecutor,
  DefaultExecutorFactoryV2,
  probeMediaFile,
  resolveFfmpegPath,
  type PiSessionLike,
} from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";
import { buildSystemPrompt } from "../../packages/node-agent/src/core/pi-prompt-builder.ts";
import { createMediaGeneratorBridge } from "../../apps/daemon/src/media-provider-bridge.ts";
import { buildTemplate } from "../../apps/daemon/src/templates.ts";

function mkTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** 纯 JS 构造合法的 24-bit RGB PNG（用于真实 FFmpeg 合成单测，零外部素材依赖）。 */
function makeSolidPng(width: number, height: number, r: number, g: number, b: number): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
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
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowStride = 1 + width * 3;
  const raw = Buffer.alloc(rowStride * height);
  for (let y = 0; y < height; y += 1) {
    const off = y * rowStride;
    raw[off] = 0; // filter None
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

function makeSimpleTopology(
  id: string,
  nodes: GraphTopologyDef["nodes"],
  edges: GraphTopologyDef["edges"],
  blackboard: GraphTopologyDef["blackboard"] = {},
): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id,
    name: id,
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard,
    nodes,
    edges,
  };
}

function compileSingleNode(
  ws: string,
  uid: string,
  prefabId: string,
  overrides: Record<string, unknown> = {},
  blackboard: GraphTopologyDef["blackboard"] = {},
): CompiledNodePlan {
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  const pf = prefabs.get(prefabId);
  assert.ok(pf, `prefab ${prefabId} must exist`);
  const topo = makeSimpleTopology(
    `g-${uid}`,
    {
      [uid]: {
        uid,
        prefabId,
        primitive: pf.primitive,
        overrides: overrides as never,
        lifecycle: "active",
        execMode: "active",
      },
    },
    {},
    blackboard,
  );
  const plan = compileGraphV2(topo, prefabs);
  return plan.nodes[uid]!;
}

test("1. custom_schema：校验 JSON Schema 并自动触发 1-shot contractRepair 修复", async () => {
  const ws = mkTempDir("calcite-schema-repair-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const topology = makeSimpleTopology(
      "g-custom-schema",
      {
        src: { uid: "src", prefabId: "builtin:source-task", primitive: "source", overrides: { source: { active: true, supply: "infinite", defaultContent: "写一个两镜头脚本" } }, lifecycle: "active", execMode: "active" },
        writer: {
          uid: "writer",
          prefabId: "builtin:agent",
          primitive: "worker",
          overrides: {
            outputContract: {
              mode: "custom_schema",
              toolName: "submit_structured_output",
              jsonSchema: {
                type: "object",
                required: ["title", "scenes"],
                properties: {
                  title: { type: "string", minLength: 1 },
                  scenes: {
                    type: "array",
                    minItems: 1,
                    items: {
                      type: "object",
                      required: ["narration"],
                      properties: { narration: { type: "string", minLength: 1 } },
                    },
                  },
                },
              },
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        sink: { uid: "sink", prefabId: "builtin:sink-artifact", primitive: "sink", overrides: { sink: { writeFile: false, outputPath: "" } }, lifecycle: "active", execMode: "active" },
      },
      {
        e1: { id: "e1", from: "src", to: "writer", kind: "required", enabled: true },
        e2: { id: "e2", from: "writer", to: "sink", kind: "required", enabled: true },
      },
    );

    let calls = 0;
    const seenInputs: string[] = [];
    const executors: ExecutorFactoryV2 = {
      create: async (node) => ({
        nodeUid: node.uid,
        execute: async (req: NodeRequestV2): Promise<NodeResultV2> => {
          calls += 1;
          seenInputs.push(req.input);
          if (calls === 1) {
            // 首次返回缺少 scenes 的非法对象 → 应触发 contractRepair
            return { content: JSON.stringify({ title: "缺场景" }) };
          }
          return {
            content: "",
            spec: { title: "方解石短片", scenes: [{ narration: "第一镜开场" }] },
          };
        },
        reset: async () => {},
        refresh: () => {},
        dispose: () => {},
      }),
    };

    const rt = new MessageFlowRuntimeV2({ topology, prefabs, archive, executors });
    const report = await rt.run({ graphId: topology.id, branchId: "main", target: { mode: "full" } });
    assert.equal(report.status, "completed");
    assert.equal(calls, 2, "应在 schema 违规后自动触发 1 次契约修复重试");
    assert.match(seenInputs[1] ?? "", /结构化 JSON 契约修复重试/);
    assert.match(seenInputs[1] ?? "", /submit_structured_output/);
    const parsedOut = JSON.parse(report.outputs.sink ?? "{}") as { title?: string; scenes?: unknown[] };
    assert.equal(parsedOut.title, "方解石短片");
    assert.equal(parsedOut.scenes?.length, 1);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("2. agent-llm-step：多轮 threadId 保留每轮用户消息 & System Prompt 排除 messagesKey 保 KV 缓存", async () => {
  const ws = mkTempDir("calcite-single-turn-");
  try {
    const plan = compileSingleNode(
      ws,
      "brain",
      "builtin:agent-llm-step",
      {
        blackboardReads: ["messages", "big_doc"],
        stateBinding: { messagesKey: "messages", autoAppendMessages: true },
      },
      {
        messages: { key: "messages", title: "对话", valueType: "messages", reducer: "append_by_id", initialValue: [] },
        big_doc: { key: "big_doc", title: "长文", valueType: "markdown", initialValue: "" },
      },
    );

    // 2a. System Prompt 不应把 messagesKey 注入静态段，且大黑板内容必须截断
    const sysPrompt = buildSystemPrompt(plan.config, {
      messages: { value: [{ id: "m1", role: "user", content: "DO_NOT_LEAK_INTO_SYSTEM" }], version: 1 },
      big_doc: { value: "A".repeat(25_000), version: 1 },
    });
    assert.equal(sysPrompt.includes("DO_NOT_LEAK_INTO_SYSTEM"), false, "messagesKey 不应重复注入 System Prompt");
    assert.ok(sysPrompt.includes("[truncated"), "超大黑板上下文应截断以防 prompt 膨胀");
    assert.ok(sysPrompt.length < 20_000, "截断后 System Prompt 应控制在合理长度内");

    // 2b. 第 2 轮（entry === 2）输入新的用户追问（黑板末尾为 assistant），应作为新 user 消息追加而非被丢弃
    const seenPrompts: string[] = [];
    const session: PiSessionLike = {
      subscribe: () => () => {},
      prompt: async (msg) => {
        seenPrompts.push(String(msg));
      },
      sendUserMessage: async (msg) => {
        seenPrompts.push(String(msg));
      },
      abort: async () => {},
      dispose: () => {},
      getLastAssistantText: () => "第二轮回复",
      getSessionStats: () => ({ tokens: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
    };

    const exec = new PiNodeExecutorV2({
      node: plan,
      ctx: { workspaceDir: ws, graphId: "g", runId: "r", branchId: "thread-1" },
      sessionFactory: async () => session,
    });
    const res = await exec.execute({
      node: plan,
      input: "用户第二轮追问：继续分析性能瓶颈",
      entry: 2,
      cwd: ws,
      blackboardSlice: {
        messages: {
          version: 2,
          value: [
            { id: "u1", role: "user", content: "第一轮提问" },
            { id: "a1", role: "assistant", content: "第一轮答复" },
          ],
        },
      },
    });
    exec.dispose();

    assert.equal(res.error, undefined);
    assert.equal(res.route, "final");
    assert.match(seenPrompts[0] ?? "", /用户第二轮追问：继续分析性能瓶颈/);
    const patchedMsgs = (res.statePatch?.messages ?? []) as Array<{ role?: string; content?: string }>;
    assert.ok(
      patchedMsgs.some((m) => m.role === "user" && m.content?.includes("用户第二轮追问")),
      "entry >= 2 的新用户输入必须写入 messages 状态槽",
    );
    assert.ok(
      patchedMsgs.some((m) => m.role === "assistant" && m.content === "第二轮回复"),
      "助手回复必须追加到 messages 状态槽",
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("3. builtin:state-reducer：在 append_by_id 槽位执行 trim_messages 及 increment/set/merge", async () => {
  const ws = mkTempDir("calcite-state-reducer-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const topology = makeSimpleTopology(
      "g-reducer",
      {
        src: { uid: "src", prefabId: "builtin:source-task", primitive: "source", overrides: { source: { active: true, supply: "infinite", defaultContent: '{"score": 95, "meta": {"ok": true}}' } }, lifecycle: "active", execMode: "active" },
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
                  { key: "counter", op: "increment", delta: 3 },
                  { key: "last_score", op: "set", value: "$json.score" },
                  { key: "meta", op: "merge", value: "$json.meta" },
                  { key: "messages", op: "trim_messages", maxItems: 2 },
                ],
              },
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        sink: { uid: "sink", prefabId: "builtin:sink-artifact", primitive: "sink", overrides: { sink: { writeFile: false, outputPath: "" } }, lifecycle: "active", execMode: "active" },
      },
      {
        e1: { id: "e1", from: "src", to: "reducer", kind: "required", enabled: true },
        e2: { id: "e2", from: "reducer", to: "sink", kind: "required", enabled: true },
      },
      {
        counter: { key: "counter", title: "计数", valueType: "json", reducer: "replace", initialValue: 2 },
        last_score: { key: "last_score", title: "分数", valueType: "json", reducer: "replace", initialValue: 0 },
        meta: { key: "meta", title: "元信息", valueType: "json", reducer: "replace", initialValue: { v: 1 } },
        messages: {
          key: "messages",
          title: "历史",
          valueType: "messages",
          reducer: "append_by_id",
          initialValue: [
            { id: "m1", role: "user", content: "1" },
            { id: "m2", role: "assistant", content: "2" },
            { id: "m3", role: "user", content: "3" },
            { id: "m4", role: "assistant", content: "4" },
          ],
        },
      },
    );

    const factory = new DefaultExecutorFactoryV2({});
    const rt = new MessageFlowRuntimeV2({ topology, prefabs, archive, executors: factory });
    const report = await rt.run({ graphId: topology.id, branchId: "main", target: { mode: "full" } });
    assert.equal(report.status, "completed");

    const bb = archive.readBlackboard(topology.id, "main");
    assert.equal(bb.counter?.value, 5);
    assert.equal(bb.last_score?.value, 95);
    assert.deepEqual(bb.meta?.value, { v: 1, ok: true });
    const trimmed = bb.messages?.value as Array<{ id: string }>;
    assert.equal(trimmed.length, 2, "append_by_id 槽位经 state-reducer trim_messages 后应真正裁剪为 2 条");
    assert.deepEqual(trimmed.map((m) => m.id), ["m3", "m4"]);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("4. bundle-switch 黑板数值/数组条件路由 & bundle-unpack 通配路径映射", async () => {
  const ws = mkTempDir("calcite-bundle-ops-");
  try {
    // 4a. bundle-switch: source="blackboard" + gte / length_gte / json_truthy
    const swNode = compileSingleNode(ws, "sw", "builtin:bundle-switch", {
      bundleOps: {
        mode: "switch",
        defaultPortId: "fallback",
        rules: [
          { id: "r1", label: "场景充足", portId: "enough_items", source: "blackboard", blackboardKey: "scenes", matchType: "length_gte", value: "3" },
          { id: "r2", label: "高分", portId: "high_score", source: "blackboard", blackboardKey: "score", matchType: "gte", value: "80" },
          { id: "r3", label: "就绪标记", portId: "flagged", source: "blackboard", blackboardKey: "ready", matchType: "json_truthy" },
        ],
      },
    });
    const swExec = new BundleOpsNodeExecutor(swNode);

    const r1 = await swExec.execute({
      node: swNode,
      input: "ignored",
      entry: 1,
      cwd: ws,
      blackboardSlice: { scenes: { value: [{ a: 1 }, { a: 2 }, { a: 3 }], version: 1 } },
    });
    assert.equal(r1.route, "enough_items");

    const r2 = await swExec.execute({
      node: swNode,
      input: "ignored",
      entry: 1,
      cwd: ws,
      blackboardSlice: { scenes: { value: [{ a: 1 }], version: 1 }, score: { value: 85, version: 1 } },
    });
    assert.equal(r2.route, "high_score");

    const r3 = await swExec.execute({
      node: swNode,
      input: "ignored",
      entry: 1,
      cwd: ws,
      blackboardSlice: { scenes: { value: [], version: 1 }, score: { value: 50, version: 1 }, ready: { value: true, version: 1 } },
    });
    assert.equal(r3.route, "flagged");

    // 4b. bundle-unpack: 通配路径 scenes[*].imagePrompt + 数组下标 scenes.0.narration
    const upNode = compileSingleNode(ws, "up", "builtin:bundle-unpack", {
      bundleOps: {
        mode: "unpack",
        unpackStrategy: "by_field",
        unpackFields: ["scenes[*].imagePrompt", "scenes.0.narration"],
      },
      ports: {
        inputs: [{ id: "in", label: "输入", dataType: "any", role: "required" }],
        outputs: [
          { id: "prompts", label: "画面词", dataType: "json", role: "normal" },
          { id: "first_narration", label: "首镜旁白", dataType: "text", role: "normal" },
        ],
      },
    });
    const upExec = new BundleOpsNodeExecutor(upNode);
    const upRes = await upExec.execute({
      node: upNode,
      input: JSON.stringify({
        scenes: [
          { imagePrompt: "cyberpunk skyline", narration: "开场镜头" },
          { imagePrompt: "neon workshop", narration: "第二镜头" },
        ],
      }),
      entry: 1,
      cwd: ws,
      blackboardSlice: {},
    });
    assert.equal(upRes.error, undefined);
    assert.deepEqual(JSON.parse(upRes.portOutputs?.prompts?.content ?? "[]"), [
      "cyberpunk skyline",
      "neon workshop",
    ]);
    assert.equal(upRes.portOutputs?.first_narration?.content, "开场镜头");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("5. KnowledgeNodeExecutor：thread_state 按 branchId 隔离 & namespace 支持黑板模板插值", async () => {
  const ws = mkTempDir("calcite-knowledge-scope-");
  try {
    const threadNode = compileSingleNode(ws, "mem_t", "builtin:knowledge-memory", {
      knowledge: {
        storeKind: "memory",
        storagePath: ".calcite/knowledge/notes.json",
        allowWriteBack: true,
        scopeMode: "thread_state",
      },
    });
    const execA = new KnowledgeNodeExecutor(threadNode, { branchId: "thread-alpha" });
    const execB = new KnowledgeNodeExecutor(threadNode, { branchId: "thread-beta" });
    await execA.execute({ node: threadNode, input: "alpha-secret", entry: 1, cwd: ws, blackboardSlice: {} });
    await execB.execute({ node: threadNode, input: "beta-secret", entry: 1, cwd: ws, blackboardSlice: {} });

    const readNode = compileSingleNode(ws, "mem_r", "builtin:knowledge-memory", {
      knowledge: {
        storeKind: "memory",
        storagePath: ".calcite/knowledge/notes.json",
        allowWriteBack: false,
        scopeMode: "thread_state",
      },
    });
    const readA = await new KnowledgeNodeExecutor(readNode, { branchId: "thread-alpha" }).execute({
      node: readNode,
      input: "alpha",
      entry: 1,
      cwd: ws,
      blackboardSlice: {},
    });
    const readB = await new KnowledgeNodeExecutor(readNode, { branchId: "thread-beta" }).execute({
      node: readNode,
      input: "beta",
      entry: 1,
      cwd: ws,
      blackboardSlice: {},
    });
    assert.match(readA.content, /alpha-secret/);
    assert.equal(readA.content.includes("beta-secret"), false);
    assert.match(readB.content, /beta-secret/);

    // namespace 插值
    const nsWriteNode = compileSingleNode(ws, "mem_ns", "builtin:knowledge-memory", {
      knowledge: {
        storeKind: "memory",
        storagePath: ".calcite/knowledge/prefs.json",
        allowWriteBack: true,
        scopeMode: "namespace",
        namespaceKey: "user_{{tenant}}",
      },
    });
    const nsRes = await new KnowledgeNodeExecutor(nsWriteNode, { branchId: "main" }).execute({
      node: nsWriteNode,
      input: "prefers dark theme",
      entry: 1,
      cwd: ws,
      blackboardSlice: { tenant: { value: "acme", version: 1 } },
    });
    assert.equal(nsRes.error, undefined);
    assert.equal(existsSync(join(ws, ".calcite/knowledge/namespaces/user_acme/prefs.json")), true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("6. FlowLoopExecutor 透传 attachments/bundleItems & diagnose-wave29 E16 豁免非持续媒体节点", async () => {
  const ws = mkTempDir("calcite-flow-loop-att-");
  try {
    const driverPlan = compileSingleNode(ws, "drv", "builtin:loop-driver", {
      flowLoop: { role: "driver", mode: "for_each", maxIterations: 5 },
    });
    const driver = new FlowLoopExecutor(driverPlan);
    const r1 = await driver.execute({
      node: driverPlan,
      input: JSON.stringify(["shot-1", "shot-2"]),
      entry: 1,
      cwd: ws,
      blackboardSlice: {},
    });
    assert.equal(r1.route, "body");
    assert.equal(r1.content, "shot-1");

    const att1: MediaAttachment = { id: "i1", kind: "image", uri: "frames/1.png", mimeType: "image/png" };
    const att2: MediaAttachment = { id: "i2", kind: "image", uri: "frames/2.png", mimeType: "image/png" };
    const r2 = await driver.execute({
      node: driverPlan,
      input: "done-1",
      entry: 2,
      cwd: ws,
      blackboardSlice: {},
      portInputs: { loop_back: [{ fromNodeUid: "draw", content: "done-1", attachments: [att1] }] },
    });
    assert.equal(r2.route, "body");
    assert.equal(r2.content, "shot-2");

    const r3 = await driver.execute({
      node: driverPlan,
      input: "done-2",
      entry: 3,
      cwd: ws,
      blackboardSlice: {},
      portInputs: { loop_back: [{ fromNodeUid: "draw", content: "done-2", attachments: [att2] }] },
    });
    assert.equal(r3.route, "done");
    assert.equal(r3.attachments?.length, 2, "for_each 循环结束时应汇总每轮 loop_back 产生的附件");
    assert.equal(r3.bundleItems?.length, 2);
    assert.equal(r3.bundleItems?.[0]?.attachments?.[0]?.uri, "frames/1.png");
    assert.equal(r3.bundleItems?.[1]?.attachments?.[0]?.uri, "frames/2.png");

    // E16 豁免非持续 media_image 节点
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const mediaLoopTopo = makeSimpleTopology(
      "g-media-loop",
      {
        src: { uid: "src", prefabId: "builtin:source-task", primitive: "source", overrides: {}, lifecycle: "active", execMode: "active" },
        draw: { uid: "draw", prefabId: "builtin:media-image", primitive: "worker", overrides: {}, lifecycle: "active", execMode: "active" },
        gb: { uid: "gb", prefabId: "builtin:loop-goback", primitive: "script", overrides: { flowLoop: { role: "go_back", mode: "count", maxIterations: 3 } }, lifecycle: "active", execMode: "active" },
        sink: { uid: "sink", prefabId: "builtin:sink-artifact", primitive: "sink", overrides: {}, lifecycle: "active", execMode: "active" },
      },
      {
        e1: { id: "e1", from: "src", to: "draw", toPort: "prompt", kind: "required", enabled: true },
        e2: { id: "e2", from: "draw", fromPort: "images", to: "gb", toPort: "in", kind: "required", enabled: true },
        e3: { id: "e3", from: "gb", fromPort: "return", to: "draw", toPort: "prompt", kind: "return", enabled: true, returnPolicy: { resetMode: "cold", maxIterations: 3 } },
        e4: { id: "e4", from: "gb", fromPort: "exit", to: "sink", toPort: "in", kind: "conditional", conditionRoute: "exit", enabled: true },
      },
    );
    const diags = diagnoseGraphV2(mediaLoopTopo, prefabs, { mode: "compile" });
    assert.equal(
      diags.some((d) => d.code === "E16_return_guard_and_agent"),
      false,
      "非持续 media_image 节点不应误报 E16_return_guard_and_agent",
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("7. SubgraphNodeExecutor mapMode：保留侧输入 portInputs、单条附件与 portOutputs.manifest", async () => {
  const ws = mkTempDir("calcite-subgraph-map-");
  try {
    const chamberPlan = compileSingleNode(ws, "ch", "builtin:chamber", {
      subgraph: {
        mode: "chamber",
        targetGraphId: "",
        inputMap: {},
        outputMap: {},
        mapMode: {
          enabled: true,
          maxConcurrency: 2,
          onItemError: "collect_partial",
          inputJsonPath: "scenes",
        },
        inlineGraph: makeSimpleTopology("ch_inline", {}, {}),
      },
    });

    const seenStyleHeaders: string[] = [];
    const exec = new SubgraphNodeExecutor(
      chamberPlan,
      { workspaceDir: ws, graphId: "g", runId: "r", branchId: "main" },
      {
        runSubgraph: async (subReq) => {
          seenStyleHeaders.push(subReq.portInputs?.style ?? "");
          const item = JSON.parse(subReq.input) as { id: number; prompt: string };
          const att: MediaAttachment = {
            id: `img-${item.id}`,
            kind: "image",
            uri: `outputs/shot-${item.id}.png`,
            mimeType: "image/png",
          };
          return {
            output: `rendered:${item.prompt}`,
            outputs: { out: `rendered:${item.prompt}` },
            attachments: [att],
          };
        },
      },
    );

    const res = await exec.execute({
      node: chamberPlan,
      input: JSON.stringify({
        title: "demo",
        scenes: [
          { id: 1, prompt: "sunrise" },
          { id: 2, prompt: "sunset" },
        ],
      }),
      entry: 1,
      cwd: ws,
      blackboardSlice: {},
      portInputs: {
        in: [
          {
            fromNodeUid: "writer",
            content: JSON.stringify({
              title: "demo",
              scenes: [
                { id: 1, prompt: "sunrise" },
                { id: 2, prompt: "sunset" },
              ],
            }),
          },
        ],
        style: [{ fromNodeUid: "style_src", content: "cinematic 35mm film" }],
      },
    });

    assert.equal(res.error, undefined);
    assert.deepEqual(seenStyleHeaders, ["cinematic 35mm film", "cinematic 35mm film"]);
    assert.deepEqual(JSON.parse(res.content), ["rendered:sunrise", "rendered:sunset"]);
    assert.equal(res.attachments?.length, 2);
    assert.equal(res.bundleItems?.length, 2);
    assert.equal(res.bundleItems?.[0]?.attachments?.[0]?.uri, "outputs/shot-1.png");
    const manifest = JSON.parse(res.portOutputs?.manifest?.content ?? "[]") as Array<{
      index: number;
      item: { prompt: string };
      attachments?: MediaAttachment[];
    }>;
    assert.equal(manifest.length, 2);
    assert.equal(manifest[1]?.item?.prompt, "sunset");
    assert.equal(manifest[1]?.attachments?.[0]?.uri, "outputs/shot-2.png");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("8. returnCounts 检查点持久化与 resumeFromCheckpoint 无损恢复", async () => {
  const ws = mkTempDir("calcite-return-counts-cp-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const topology = makeSimpleTopology(
      "g-ret-cp",
      {
        src: { uid: "src", prefabId: "builtin:source-task", primitive: "source", overrides: { source: { active: true, supply: "infinite", defaultContent: "go" } }, lifecycle: "active", execMode: "active" },
        step: { uid: "step", prefabId: "builtin:state-reducer", primitive: "script", overrides: { script: { runtime: "system", command: "" } }, lifecycle: "active", execMode: "active" },
        gb: { uid: "gb", prefabId: "builtin:loop-goback", primitive: "script", overrides: { flowLoop: { role: "go_back", mode: "count", maxIterations: 3 } }, lifecycle: "active", execMode: "active" },
        sink: { uid: "sink", prefabId: "builtin:sink-artifact", primitive: "sink", overrides: { sink: { writeFile: false, outputPath: "" } }, lifecycle: "active", execMode: "active" },
      },
      {
        e1: { id: "e1", from: "src", to: "step", kind: "required", enabled: true },
        e2: { id: "e2", from: "step", to: "gb", toPort: "in", kind: "required", enabled: true },
        e_ret: { id: "e_ret", from: "gb", fromPort: "return", to: "step", kind: "return", enabled: true, returnPolicy: { resetMode: "warm", maxIterations: 3 } },
        e3: { id: "e3", from: "gb", fromPort: "exit", to: "sink", kind: "conditional", conditionRoute: "exit", enabled: true },
      },
    );

    const checkpoints: RuntimeStateSnapshot[] = [];
    const factory: ExecutorFactoryV2 = {
      create: async (node): Promise<NodeExecutorV2> => {
        if (node.uid === "gb") return new FlowLoopExecutor(node);
        return {
          nodeUid: node.uid,
          execute: async (req) => ({ content: `step-${req.entry}` }),
          reset: async () => {},
          refresh: () => {},
          dispose: () => {},
        };
      },
    };

    const rt1 = new MessageFlowRuntimeV2({
      topology,
      prefabs,
      archive,
      executors: factory,
      onCheckpoint: (snap) => checkpoints.push(structuredClone(snap)),
    });
    const rep1 = await rt1.run({ graphId: topology.id, branchId: "main", target: { mode: "full" } });
    assert.equal(rep1.status, "completed");
    const lastCp = checkpoints[checkpoints.length - 1]!;
    assert.ok((lastCp.returnCounts?.e_ret ?? 0) >= 2, `检查点应记录 returnCounts.e_ret，实际：${JSON.stringify(lastCp.returnCounts)}`);

    // 从携带 returnCounts.e_ret = 3（已达上限）的检查点恢复：不得把循环计数清零重跑 3 次
    const seededCp: RuntimeStateSnapshot = {
      ...structuredClone(lastCp),
      status: "running",
      returnCounts: { e_ret: 3 },
      nodeState: {
        ...structuredClone(lastCp.nodeState),
        gb: { ...structuredClone(lastCp.nodeState.gb!), state: "idle", runtimeStatus: "idle", demanded: true, pending: { e2: "step-x" }, pendingPayloads: { e2: { fromNodeUid: "step", fromEntry: 3, edgeKind: "required", content: "step-x" } } },
        sink: { ...structuredClone(lastCp.nodeState.sink!), state: "idle", runtimeStatus: "idle", demanded: true, pending: {}, pendingPayloads: {} },
      },
    };
    const resumeEvents: string[] = [];
    const rt2 = new MessageFlowRuntimeV2({
      topology,
      prefabs,
      archive,
      executors: factory,
      onEvent: (e) => resumeEvents.push(e.type),
    });
    await rt2.resumeFromCheckpoint(
      { graphId: topology.id, branchId: "main", target: { mode: "full" } },
      seededCp,
    );
    assert.ok(
      resumeEvents.includes("return_limit_reached"),
      "恢复检查点后 returnCounts 已达 maxIterations=3，应立即触发 return_limit_reached",
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("9. VideoComposeExecutor：真实 bundled ffmpeg-static 合成可播放 MP4 + SRT + 文字兜底 + fail-loud", async () => {
  const ws = mkTempDir("calcite-video-compose-");
  try {
    mkdirSync(join(ws, "frames"), { recursive: true });
    writeFileSync(join(ws, "frames/s1.png"), makeSolidPng(160, 90, 220, 60, 60));
    writeFileSync(join(ws, "frames/s2.png"), makeSolidPng(160, 90, 40, 120, 230));

    // 9a. 真实 PNG + manifest + fade 转场 + Ken Burns + fps 字符串强转
    const plan = compileSingleNode(ws, "compose", "builtin:media-video-compose", {
      videoCompose: {
        aspectRatio: "16:9",
        fps: "24" as unknown as number,
        defaultSceneSec: 2,
        transition: "fade",
        transitionDurationSec: 0.4,
        kenBurns: true,
        burnSubtitles: false,
        outputPath: "outputs/videos/test-demo.mp4",
        allowTextSlideFallback: false,
      },
    });
    const exec = new VideoComposeExecutor(plan, { workspaceDir: ws });
    const manifestInput = JSON.stringify([
      {
        index: 0,
        item: { narration: "第一镜：红霞映照方解石画布", durationSec: 2 },
        output: "ok",
        attachments: [{ id: "a1", kind: "image", uri: "frames/s1.png", mimeType: "image/png" }],
      },
      {
        index: 1,
        item: { narration: "第二镜：蓝海驱动多智能体协同", durationSec: 2 },
        output: "ok",
        attachments: [{ id: "a2", kind: "image", uri: "frames/s2.png", mimeType: "image/png" }],
      },
    ]);

    const res = await exec.execute({
      node: plan,
      input: "",
      entry: 1,
      cwd: ws,
      blackboardSlice: {},
      portInputs: {
        scenes: [{ fromNodeUid: "chamber", content: manifestInput }],
      },
    });

    assert.equal(res.error, undefined, `FFmpeg 合成不应出错：${res.error}`);
    assert.equal(res.verdict, "PASS");
    const videoAtt = res.portOutputs?.video?.attachments?.[0];
    assert.ok(videoAtt, "必须产出 video 附件");
    assert.equal(videoAtt.kind, "video");
    assert.equal(videoAtt.mimeType, "video/mp4");
    assert.equal(videoAtt.uri, "outputs/videos/test-demo.mp4");

    const mp4Full = join(ws, videoAtt.uri);
    assert.equal(existsSync(mp4Full), true);
    const mp4Buf = readFileSync(mp4Full);
    assert.ok(mp4Buf.byteLength > 1000, "MP4 字节数应大于 1KB");
    assert.equal(mp4Buf.subarray(4, 8).toString("ascii"), "ftyp", "必须包含合法 MP4 ftyp 文件头");

    const probe = await probeMediaFile(resolveFfmpegPath(), mp4Full);
    assert.equal(probe.width, 1280);
    assert.equal(probe.height, 720);
    assert.ok((probe.durationSec ?? 0) >= 3.0, `总时长应约 3.6s（2+2-0.4），实际 ${probe.durationSec}`);

    const srtAtt = res.portOutputs?.srt?.attachments?.[0];
    assert.ok(srtAtt, "必须产出 SRT 字幕附件");
    const srtContent = readFileSync(join(ws, srtAtt.uri), "utf8");
    assert.match(srtContent, /00:00:00,000 --> 00:00:02,000/);
    assert.match(srtContent, /第一镜：红霞映照方解石画布/);
    assert.match(srtContent, /第二镜：蓝海驱动多智能体协同/);

    const outManifest = JSON.parse(res.portOutputs?.manifest?.content ?? "{}") as {
      scenes?: unknown[];
      video?: { uri?: string };
    };
    assert.equal(outManifest.video?.uri, "outputs/videos/test-demo.mp4");
    assert.equal(outManifest.scenes?.length, 2);

    // 9b. 缺图且 allowTextSlideFallback=false → 诚实 fail-loud
    const failRes = await exec.execute({
      node: plan,
      input: JSON.stringify({ scenes: [{ narration: "无图场景" }] }),
      entry: 2,
      cwd: ws,
      blackboardSlice: {},
    });
    assert.match(failRes.error ?? "", /video_compose_missing_images/);

    // 9c. allowTextSlideFallback=true → 纯分镜文案可生成有效纯色底图 MP4 + SRT
    const fallbackPlan = compileSingleNode(ws, "compose_fb", "builtin:media-video-compose", {
      videoCompose: {
        aspectRatio: "1:1",
        fps: 24,
        defaultSceneSec: 1.5,
        transition: "cut",
        kenBurns: false,
        outputPath: "outputs/videos/fallback-slide.mp4",
        allowTextSlideFallback: true,
      },
    });
    const fbRes = await new VideoComposeExecutor(fallbackPlan, { workspaceDir: ws }).execute({
      node: fallbackPlan,
      input: JSON.stringify({ title: "纯字幕演示", scenes: [{ narration: "仅文字兜底镜", durationSec: 1.5 }] }),
      entry: 1,
      cwd: ws,
      blackboardSlice: {},
    });
    assert.equal(fbRes.error, undefined, `文字兜底合成失败：${fbRes.error}`);
    assert.equal(existsSync(join(ws, "outputs/videos/fallback-slide.mp4")), true);

    // 9d. 恶意输出路径穿越拦截
    const evilPlan = compileSingleNode(ws, "compose_evil", "builtin:media-video-compose", {
      videoCompose: {
        outputPath: "../../outside-escape.mp4",
        allowTextSlideFallback: true,
      },
    });
    const evilRes = await new VideoComposeExecutor(evilPlan, { workspaceDir: ws }).execute({
      node: evilPlan,
      input: JSON.stringify({ scenes: [{ narration: "test" }] }),
      entry: 1,
      cwd: ws,
      blackboardSlice: {},
    });
    assert.match(evilRes.error ?? "", /SANDBOX_PATH_DENIED/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("10. builtin:media-audio + media-provider-bridge：云端 /audio/speech 与 Windows 离线 local_tts + 混流", async () => {
  const ws = mkTempDir("calcite-audio-tts-ws-");
  const agentDir = mkTempDir("calcite-audio-tts-agent-");
  const fakeMp3 = Buffer.concat([Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00"), Buffer.alloc(128, 0xaa)]);
  const seenBodies: Array<Record<string, unknown>> = [];

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/v1/audio/speech") {
        seenBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
        res.statusCode = 200;
        res.setHeader("content-type", "audio/mpeg");
        res.end(fakeMp3);
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  try {
    const modelService = await CalciteModelService.create({ agentDir });
    await modelService.upsertCustomProvider({
      providerId: "tts-relay",
      name: "TTS Relay",
      api: "openai-compatible",
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      apiKey: "sk-tts-secret-12345678",
      models: [{ id: "tts-1", name: "TTS 1" }],
    });
    const bridge = createMediaGeneratorBridge({ modelService });

    // 10a. 云端 OpenAI 兼容 /audio/speech
    const audioPlan = compileSingleNode(ws, "tts_cloud", "builtin:media-audio", {
      provider: "tts-relay",
      model: "tts-1",
      mediaGen: {
        kind: "audio",
        voice: "nova",
        speed: 1.2,
        audioFormat: "mp3",
        outputDir: "outputs/audio",
      },
    });
    const exec = new MediaGenNodeExecutor(audioPlan, { mediaGenerator: bridge });
    const res = await exec.execute({
      node: audioPlan,
      input: "",
      entry: 1,
      cwd: ws,
      blackboardSlice: {},
      portInputs: { text: [{ fromNodeUid: "writer", content: "欢迎来到方解石自动化画布" }] },
    });
    assert.equal(res.error, undefined);
    const att = res.portOutputs?.audio?.attachments?.[0];
    assert.ok(att);
    assert.equal(att.kind, "audio");
    assert.equal(att.mimeType, "audio/mpeg");
    assert.match(att.uri, /^outputs\/audio\/tts_cloud-\d+-0\.mp3$/);
    assert.equal(seenBodies[0]?.voice, "nova");
    assert.equal(seenBodies[0]?.speed, 1.2);
    assert.equal(seenBodies[0]?.input, "欢迎来到方解石自动化画布");

    // 10b. Windows 零密钥离线 local_tts → 真实音频 + 混流成带音轨 MP4
    if (process.platform === "win32") {
      const localPlan = compileSingleNode(ws, "tts_local", "builtin:media-audio", {
        provider: "local_tts",
        mediaGen: {
          kind: "audio",
          voice: "default",
          speed: 1,
          audioFormat: "wav",
          outputDir: "outputs/audio",
        },
      });
      const localRes = await new MediaGenNodeExecutor(localPlan, { mediaGenerator: bridge }).execute({
        node: localPlan,
        input: "Hello Calcite",
        entry: 1,
        cwd: ws,
        blackboardSlice: {},
      });
      assert.equal(localRes.error, undefined, `Windows local_tts 不应失败：${localRes.error}`);
      const wavAtt = localRes.portOutputs?.audio?.attachments?.[0];
      assert.ok(wavAtt);
      assert.equal(wavAtt.kind, "audio");
      const wavBytes = readFileSync(join(ws, wavAtt.uri));
      assert.equal(wavBytes.subarray(0, 4).toString("ascii"), "RIFF");
      assert.equal(wavBytes.subarray(8, 12).toString("ascii"), "WAVE");

      // 将真实 WAV 音轨与 PNG 图像合成带音轨 MP4
      mkdirSync(join(ws, "frames"), { recursive: true });
      writeFileSync(join(ws, "frames/cover.png"), makeSolidPng(160, 90, 30, 180, 120));
      const composePlan = compileSingleNode(ws, "compose_av", "builtin:media-video-compose", {
        videoCompose: {
          aspectRatio: "16:9",
          fps: 24,
          defaultSceneSec: 2,
          transition: "cut",
          kenBurns: false,
          outputPath: "outputs/videos/with-audio.mp4",
        },
      });
      const avRes = await new VideoComposeExecutor(composePlan, { workspaceDir: ws }).execute({
        node: composePlan,
        input: JSON.stringify({
          scenes: [{ narration: "Hello Calcite", imageUri: "frames/cover.png", audioUri: wavAtt.uri, durationSec: 2 }],
        }),
        entry: 1,
        cwd: ws,
        blackboardSlice: {},
      });
      assert.equal(avRes.error, undefined, `带音轨合成失败：${avRes.error}`);
      const avProbe = await probeMediaFile(resolveFfmpegPath(), join(ws, "outputs/videos/with-audio.mp4"));
      assert.equal(avProbe.hasAudio, true, "合成 MP4 必须包含有效音轨");
    }
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("11. 三大场景模板：compile 模式零错误、零未解析端口警告、权威树零错误且布局零重叠", () => {
  const ws = mkTempDir("calcite-templates-3s-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const names = [
      "langgraph_react_agent",
      "copy_image_to_video",
      "supervised_diffusion_swarm",
    ] as const;

    for (const tplName of names) {
      const built = buildTemplate(tplName, `g-${tplName}`, tplName);
      assert.ok(built, `模板 ${tplName} 必须可构造`);

      const diags = diagnoseGraphV2(built.topology, prefabs, { mode: "compile" });
      const errors = diags.filter((d) => d.severity === "error");
      assert.deepEqual(errors, [], `模板 ${tplName} compile 诊断不应有错误：${JSON.stringify(errors)}`);

      const portWarnings = diags.filter((d) => d.code === "W_port_unresolved");
      assert.deepEqual(portWarnings, [], `模板 ${tplName} 不应有未解析端口警告：${JSON.stringify(portWarnings)}`);

      const authDiags = diagnoseAuthorityTree(built.topology, prefabs);
      assert.deepEqual(authDiags, [], `模板 ${tplName} 权威树诊断不应有错误：${JSON.stringify(authDiags)}`);

      // 验证内联室子图同样 0 compile 错误
      for (const n of Object.values(built.topology.nodes)) {
        const inlineGraph = n.overrides.subgraph?.inlineGraph;
        if (!inlineGraph) continue;
        const innerDiags = diagnoseGraphV2(inlineGraph, prefabs, { mode: "compile" });
        const innerErrors = innerDiags.filter((d) => d.severity === "error");
        assert.deepEqual(innerErrors, [], `模板 ${tplName} 室节点 ${n.uid} 内联图不应有错误：${JSON.stringify(innerErrors)}`);
        const innerPortWarns = innerDiags.filter((d) => d.code === "W_port_unresolved");
        assert.deepEqual(innerPortWarns, [], `模板 ${tplName} 室节点 ${n.uid} 内联图不应有未解析端口警告：${JSON.stringify(innerPortWarns)}`);
      }

      // 布局零重叠检查
      const boxes = Object.entries(built.layout.nodes);
      for (let i = 0; i < boxes.length; i += 1) {
        for (let j = i + 1; j < boxes.length; j += 1) {
          const [idA, a] = boxes[i]!;
          const [idB, b] = boxes[j]!;
          const overlap =
            a.x < b.x + b.w &&
            a.x + a.w > b.x &&
            a.y < b.y + b.h &&
            a.y + a.h > b.y;
          assert.equal(overlap, false, `模板 ${tplName} 节点 ${idA} 与 ${idB} 布局发生重叠`);
        }
      }
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
