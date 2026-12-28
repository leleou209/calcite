/**
 * Wave B 单元测试：
 * - RT-2：EdgeDefV2.transform 声明式载荷变换（jsonPath 点路径/下标/通配、template 插值、
 *   pickAttachments 过滤、fallback 回退）、param:<key> 槽位注入、custom_schema -> "json" 推导、
 *   以及 StalenessEngine 边变换哈希标脏与 dirty_only 上游零重跑缓存复用。
 * - QA-4：EventLog 稀疏字节偏移索引 + 尾部环形缓存 O(delta) 回放（5,000+ 含中文/Emoji 事件）、
 *   安全原子 compact(keepLastN)、以及 SSE 2 MiB 丢弃瞬时帧保持久事件 / 8 MiB 断开停滞连接背压保护。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createConnection } from "node:net";
import {
  evaluateEdgeTransform,
  type BundleItem,
  type ExecutorFactoryV2,
  type GraphTopologyDef,
  type MediaAttachment,
  type NodeInstanceDef,
  type NodeRequestV2,
  type RuntimeEvent,
} from "@calcite/contract";
import { SlotArchiveStore, StalenessEngine } from "@calcite/archive";
import { compileGraphV2 } from "@calcite/graph";
import { inferOutputDataType } from "../../packages/graph/src/port-types.ts";
import { PrefabRegistry } from "@calcite/prefab";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";
import { RpcRouterV2 } from "@calcite/rpc";
import { EventLog } from "@calcite/store";
import { CalciteDaemonServer } from "../../apps/daemon/src/server.ts";
import { DaemonEventHub } from "../../apps/daemon/src/event-hub.ts";
import {
  SSE_ABORT_STALLED_HIGH_WATER_BYTES,
  SSE_DROP_EPHEMERAL_HIGH_WATER_BYTES,
  createSseBackpressureWriter,
} from "../../apps/daemon/src/server-sse-backpressure.ts";

function tmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeAttachment(kind: MediaAttachment["kind"], uri: string, mimeType: string): MediaAttachment {
  return { id: uri, kind, uri, mimeType, name: uri };
}

// ═══════════════════════════════════════════════════════════
// RT-2 (1): Pure evaluateEdgeTransform unit coverage
// ═══════════════════════════════════════════════════════════

test("RT-2(1) evaluateEdgeTransform：jsonPath 点路径/正负下标/通配、fenced JSON、template、fallback 与 pickAttachments", () => {
  const sampleJson = JSON.stringify({
    title: "Episode 1",
    meta: { "scene.style": "cinematic", count: 0, draft: false },
    scenes: [
      { id: 1, imagePrompt: "golden desert dune", tags: ["wide", "warm"] },
      { id: 2, imagePrompt: "neon cyberpunk alley", tags: ["night", "rain"] },
    ],
  });

  // 1) 点路径 + 数组下标 + 模板插值（同时访问 {{value}} 与根字段 {{title}}）
  const r1 = evaluateEdgeTransform(sampleJson, undefined, {
    jsonPath: "$.scenes[0].imagePrompt",
    template: "[{{title}}] 4K shot: {{value}}",
  });
  assert.equal(r1.transformed, true);
  assert.equal(r1.content, "[Episode 1] 4K shot: golden desert dune");
  assert.equal(r1.dataType, "text");

  // 2) 负下标 + 引号键名 + 合法 falsy 值（0 / false 绝不误触发 fallback）
  const rNeg = evaluateEdgeTransform(sampleJson, undefined, {
    jsonPath: "scenes[-1].imagePrompt",
  });
  assert.equal(rNeg.content, "neon cyberpunk alley");

  const rQuoted = evaluateEdgeTransform(sampleJson, undefined, {
    jsonPath: 'meta["scene.style"]',
  });
  assert.equal(rQuoted.content, "cinematic");

  const rZero = evaluateEdgeTransform(sampleJson, undefined, {
    jsonPath: "meta.count",
    fallback: "99",
  });
  assert.equal(rZero.content, "0", "数值 0 是有效值，不得触发 fallback");

  const rFalse = evaluateEdgeTransform(sampleJson, undefined, {
    jsonPath: "meta.draft",
    fallback: "true",
  });
  assert.equal(rFalse.content, "false", "布尔 false 是有效值，不得触发 fallback");

  // 3) 通配 [*] 与嵌套通配
  const rWild = evaluateEdgeTransform(sampleJson, undefined, {
    jsonPath: "scenes[*].imagePrompt",
  });
  assert.deepEqual(JSON.parse(rWild.content), ["golden desert dune", "neon cyberpunk alley"]);
  assert.equal(rWild.dataType, "json");

  const rNestedWild = evaluateEdgeTransform(sampleJson, undefined, {
    jsonPath: "scenes[*].tags[*]",
  });
  assert.deepEqual(JSON.parse(rNestedWild.content), ["wide", "warm", "night", "rain"]);

  // 4) Markdown ```json 代码块自动剥壳
  const fenced = "Here is the storyboard:\n```json\n" + sampleJson + "\n```";
  const rFenced = evaluateEdgeTransform(fenced, undefined, {
    jsonPath: "scenes[1].imagePrompt",
  });
  assert.equal(rFenced.content, "neon cyberpunk alley");

  // 5) 缺失字段 / 非法 JSON / 原型链拦截 → fallback
  assert.equal(
    evaluateEdgeTransform(sampleJson, undefined, {
      jsonPath: "scenes[99].imagePrompt",
      fallback: "fallback-scene",
    }).content,
    "fallback-scene",
  );
  assert.equal(
    evaluateEdgeTransform("plain text not json", undefined, {
      jsonPath: "scenes[0].imagePrompt",
      fallback: "safe-default",
    }).content,
    "safe-default",
  );
  assert.equal(
    evaluateEdgeTransform(sampleJson, undefined, {
      jsonPath: "__proto__.polluted",
      fallback: "blocked",
    }).content,
    "blocked",
  );
  assert.equal(
    evaluateEdgeTransform("{}", undefined, {
      template: "Style: {{missingKey}}",
      fallback: "fallback-template",
    }).content,
    "fallback-template",
  );

  // 6) pickAttachments 过滤附件及 bundleItems 内嵌附件
  const atts: MediaAttachment[] = [
    makeAttachment("image", "assets/frame1.png", "image/png"),
    makeAttachment("video", "assets/clip1.mp4", "video/mp4"),
    makeAttachment("audio", "assets/voice1.wav", "audio/wav"),
    makeAttachment("file", "assets/poster.webp", "image/webp"), // 按 mimeType 前缀同样命中 image
  ];
  const bundles: BundleItem[] = [
    {
      id: "b1",
      label: "Scene 1",
      dataType: "bundle",
      fromNodeUid: "src",
      content: "scene",
      attachments: atts,
    },
  ];
  const rImg = evaluateEdgeTransform("ok", atts, { pickAttachments: "image" }, bundles);
  assert.deepEqual(
    rImg.attachments.map((a) => a.uri),
    ["assets/frame1.png", "assets/poster.webp"],
  );
  assert.deepEqual(
    rImg.bundleItems?.[0]?.attachments?.map((a) => a.uri),
    ["assets/frame1.png", "assets/poster.webp"],
  );

  const rVid = evaluateEdgeTransform("ok", atts, { pickAttachments: "video" });
  assert.deepEqual(rVid.attachments.map((a) => a.uri), ["assets/clip1.mp4"]);

  const rAud = evaluateEdgeTransform("ok", atts, { pickAttachments: "audio" });
  assert.deepEqual(rAud.attachments.map((a) => a.uri), ["assets/voice1.wav"]);

  const rNone = evaluateEdgeTransform("ok", atts, { pickAttachments: "none" }, bundles);
  assert.deepEqual(rNone.attachments, []);
  assert.equal(rNone.bundleItems?.[0]?.attachments, undefined);

  const rAll = evaluateEdgeTransform("ok", atts, { pickAttachments: "all" });
  assert.equal(rAll.attachments.length, 4);
});

// ═══════════════════════════════════════════════════════════
// RT-2 (2): custom_schema -> "json" & Runtime end-to-end transforms + param:*
// ═══════════════════════════════════════════════════════════

test("RT-2(2) custom_schema 推导 json + 运行时端到端边变换、附件过滤与 param:<key> 槽位注入", async () => {
  // custom_schema → "json"
  const schemaNode: NodeInstanceDef = {
    uid: "n_schema",
    primitive: "worker",
    overrides: {},
    lifecycle: "active",
    execMode: "active",
  };
  assert.equal(
    inferOutputDataType(schemaNode, {
      outputContract: { mode: "custom_schema", jsonSchema: { type: "object" } },
    }),
    "json",
    "outputContract.mode === custom_schema 必须推导为 json",
  );

  const ws = tmpDir("calcite-rt2-e2e-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const archive = new SlotArchiveStore({ workspaceDir: ws });

    const storyboard = {
      title: "火星日落",
      meta: { shotCount: 6, style: "noir", hd: true },
      scenes: [
        { imagePrompt: "red canyon sunrise" },
        { imagePrompt: "orbital station silhouette" },
      ],
    };
    const mixedAtts: MediaAttachment[] = [
      makeAttachment("image", "assets/keyframe.png", "image/png"),
      makeAttachment("video", "assets/preview.mp4", "video/mp4"),
      makeAttachment("audio", "assets/narration.wav", "audio/wav"),
    ];

    const topology: GraphTopologyDef = {
      schemaVersion: 2,
      id: "g-rt2-e2e",
      name: "RT-2 Edge Transform E2E",
      profileTags: [],
      version: 1,
      maxLoopCount: 2,
      blackboard: {},
      nodes: {
        producer: {
          uid: "producer",
          primitive: "worker",
          overrides: {
            label: "分镜 JSON 生成器",
            toolMode: "none",
            snapshotBeforeRun: false,
            outputContract: { mode: "custom_schema", jsonSchema: { type: "object" } },
          },
          lifecycle: "active",
          execMode: "active",
        },
        consumer_prompt: {
          uid: "consumer_prompt",
          prefabId: "builtin:engineer",
          primitive: "worker",
          overrides: {
            label: "生图执行器",
            toolMode: "none",
            snapshotBeforeRun: false,
            persona: "风格={{style}}, 数量={{count}}, 高清={{hd}}",
            socketizedParams: ["style", "count", "hd"],
            exposedControls: [
              { key: "style", label: "风格", type: "text", defaultValue: "plain", socketable: true },
              { key: "count", label: "数量", type: "number", defaultValue: 1, bindPath: "mediaGen.count", socketable: true },
              { key: "hd", label: "高清", type: "boolean", defaultValue: false, socketable: true },
            ],
            mediaGen: { kind: "image", count: 1 },
          },
          lifecycle: "active",
          execMode: "active",
        },
        consumer_wild: {
          uid: "consumer_wild",
          primitive: "worker",
          overrides: { label: "批量汇聚", toolMode: "none", snapshotBeforeRun: false },
          lifecycle: "active",
          execMode: "active",
        },
        consumer_fallback: {
          uid: "consumer_fallback",
          primitive: "worker",
          overrides: { label: "回退节点", toolMode: "none", snapshotBeforeRun: false },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {
        e_main: {
          id: "e_main",
          from: "producer",
          to: "consumer_prompt",
          toPort: "in",
          kind: "required",
          enabled: true,
          transform: {
            jsonPath: "scenes[0].imagePrompt",
            template: "[{{title}}] {{value}}",
            pickAttachments: "image",
          },
        },
        e_param_count: {
          id: "e_param_count",
          from: "producer",
          to: "consumer_prompt",
          toPort: "param:count",
          kind: "required",
          enabled: true,
          transform: { jsonPath: "meta.shotCount", pickAttachments: "none" },
        },
        e_param_style: {
          id: "e_param_style",
          from: "producer",
          to: "consumer_prompt",
          toPort: "param:style",
          kind: "required",
          enabled: true,
          transform: {
            jsonPath: "meta.style",
            template: "{{value}}-cinema",
            pickAttachments: "none",
          },
        },
        e_param_hd: {
          id: "e_param_hd",
          from: "producer",
          to: "consumer_prompt",
          toPort: "param:hd",
          kind: "required",
          enabled: true,
          transform: { jsonPath: "meta.hd", pickAttachments: "none" },
        },
        e_wild: {
          id: "e_wild",
          from: "producer",
          to: "consumer_wild",
          kind: "required",
          enabled: true,
          transform: { jsonPath: "scenes[*].imagePrompt", pickAttachments: "audio" },
        },
        e_fb: {
          id: "e_fb",
          from: "producer",
          to: "consumer_fallback",
          kind: "required",
          enabled: true,
          transform: {
            jsonPath: "scenes[8].imagePrompt",
            fallback: "studio default frame",
            pickAttachments: "none",
          },
        },
      },
    };

    const captured: Record<string, NodeRequestV2> = {};
    const factory: ExecutorFactoryV2 = {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute(req) {
            captured[node.uid] = req;
            if (node.uid === "producer") {
              return { content: JSON.stringify(storyboard), attachments: mixedAtts };
            }
            return { content: `done:${node.uid}` };
          },
          async reset() {},
          refresh() {},
          dispose() {},
        };
      },
    };

    const runtime = new MessageFlowRuntimeV2({ topology, prefabs, archive, executors: factory });
    const report = await runtime.run({ graphId: topology.id, branchId: "main", target: { mode: "full" } });
    assert.equal(report.status, "completed");

    const promptReq = captured.consumer_prompt!;
    assert.equal(promptReq.input, "[火星日落] red canyon sunrise");
    assert.equal(promptReq.node.config.paramValues?.count, 6);
    assert.equal(promptReq.node.config.mediaGen?.count, 6);
    assert.equal(promptReq.node.config.paramValues?.style, "noir-cinema");
    assert.equal(promptReq.node.config.paramValues?.hd, true);
    assert.equal(promptReq.node.config.persona, "风格=noir-cinema, 数量=6, 高清=true");
    assert.deepEqual(
      promptReq.attachments?.map((a) => a.uri),
      ["assets/keyframe.png"],
      "pickAttachments:'image' 必须只保留图片附件",
    );

    const wildReq = captured.consumer_wild!;
    assert.deepEqual(JSON.parse(wildReq.input), ["red canyon sunrise", "orbital station silhouette"]);
    assert.deepEqual(
      wildReq.attachments?.map((a) => a.uri),
      ["assets/narration.wav"],
      "pickAttachments:'audio' 必须只保留音频附件",
    );

    const fbReq = captured.consumer_fallback!;
    assert.equal(fbReq.input, "studio default frame");
    assert.equal(fbReq.attachments?.length ?? 0, 0, "pickAttachments:'none' 必须清空所有附件");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════
// RT-2 (3): StalenessEngine edge transform hash invalidation + dirty_only cache reuse
// ═══════════════════════════════════════════════════════════

test("RT-2(3) StalenessEngine：编辑 edge.transform 确定性标脏下游、dirty_only 零重跑上游且二次执行回 fresh", async () => {
  const ws = tmpDir("calcite-rt2-stale-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const workerVer = prefabs.get("builtin:engineer")?.version ?? 1;

    const makeTopo = (transform: GraphTopologyDef["edges"][string]["transform"]): GraphTopologyDef => ({
      schemaVersion: 2,
      id: "g-rt2-stale",
      name: "Edge Transform Staleness",
      profileTags: [],
      version: 1,
      maxLoopCount: 2,
      blackboard: {},
      nodes: {
        upstream: {
          uid: "upstream",
          prefabId: "builtin:engineer",
          syncedPrefabVersion: workerVer,
          primitive: "worker",
          overrides: { label: "Upstream", toolMode: "none", snapshotBeforeRun: false, outputContract: { mode: "text" } },
          lifecycle: "active",
          execMode: "active",
        },
        downstream: {
          uid: "downstream",
          prefabId: "builtin:engineer",
          syncedPrefabVersion: workerVer,
          primitive: "worker",
          overrides: { label: "Downstream", toolMode: "none", snapshotBeforeRun: false, outputContract: { mode: "text" } },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {
        e1: {
          id: "e1",
          from: "upstream",
          to: "downstream",
          kind: "required",
          enabled: true,
          ...(transform ? { transform } : {}),
        },
      },
    });

    const runs: Record<string, number> = { upstream: 0, downstream: 0 };
    const seenInputs: string[] = [];
    const seenAttachmentCounts: number[] = [];
    const sampleAtts = [
      makeAttachment("image", "assets/a.png", "image/png"),
      makeAttachment("video", "assets/b.mp4", "video/mp4"),
    ];

    const factory: ExecutorFactoryV2 = {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute(req) {
            runs[node.uid] = (runs[node.uid] ?? 0) + 1;
            if (node.uid === "upstream") {
              return {
                content: JSON.stringify({ scenes: [{ prompt: "sunset" }, { prompt: "ocean" }] }),
                attachments: sampleAtts,
              };
            }
            seenInputs.push(req.input);
            seenAttachmentCounts.push(req.attachments?.length ?? 0);
            return { content: `rendered:${req.input}` };
          },
          async reset() {},
          refresh() {},
          dispose() {},
        };
      },
    };

    // Run 1: full with scenes[0].prompt + all attachments
    const topo1 = makeTopo({ jsonPath: "scenes[0].prompt", pickAttachments: "all" });
    const rep1 = await new MessageFlowRuntimeV2({
      topology: topo1,
      prefabs,
      archive,
      executors: factory,
      runId: "r1",
    }).run({ graphId: topo1.id, branchId: "main", target: { mode: "full" } });
    assert.equal(rep1.status, "completed");
    assert.deepEqual(runs, { upstream: 1, downstream: 1 });
    assert.deepEqual(seenInputs, ["sunset"]);
    assert.deepEqual(seenAttachmentCounts, [2]);

    // Unchanged evaluation → both fresh
    const eval1 = StalenessEngine.evaluate(compileGraphV2(topo1, prefabs), archive, topo1.id, "main");
    assert.equal(eval1.upstream?.status, "fresh");
    assert.equal(eval1.downstream?.status, "fresh");

    // Edit edge.transform → jsonPath changes to scenes[1].prompt + template
    const topo2 = makeTopo({ jsonPath: "scenes[1].prompt", template: "HDR: {{value}}", pickAttachments: "all" });
    const eval2 = StalenessEngine.evaluate(compileGraphV2(topo2, prefabs), archive, topo2.id, "main");
    assert.equal(eval2.upstream?.status, "fresh", "修改边变换不得无谓标脏上游 LLM");
    assert.equal(eval2.downstream?.status, "stale", "修改 edge.transform 必须确定性标脏下游");
    assert.ok(eval2.downstream?.reasons.some((r) => r.code === "upstream_output_changed"));

    // Run 2 (dirty_only): upstream reused at $0, downstream re-runs with new transformed payload!
    const rep2 = await new MessageFlowRuntimeV2({
      topology: topo2,
      prefabs,
      archive,
      executors: factory,
      runId: "r2",
    }).run({ graphId: topo2.id, branchId: "main", target: { mode: "dirty_only" } });
    assert.equal(rep2.status, "completed");
    assert.deepEqual(runs, { upstream: 1, downstream: 2 }, "dirty_only 必须复用上游缓存且仅重跑下游");
    assert.deepEqual(seenInputs, ["sunset", "HDR: ocean"]);

    // Run 3 (dirty_only unchanged): 0 executions (both fresh!)
    const eval3 = StalenessEngine.evaluate(compileGraphV2(topo2, prefabs), archive, topo2.id, "main");
    assert.equal(eval3.upstream?.status, "fresh");
    assert.equal(eval3.downstream?.status, "fresh");
    const rep3 = await new MessageFlowRuntimeV2({
      topology: topo2,
      prefabs,
      archive,
      executors: factory,
      runId: "r3",
    }).run({ graphId: topo2.id, branchId: "main", target: { mode: "dirty_only" } });
    assert.equal(rep3.status, "completed");
    assert.deepEqual(runs, { upstream: 1, downstream: 2 }, "未改动时应 100% 命中缓存");

    // Edit ONLY pickAttachments ("all" → "image") → invalidates downstream & updates attachments!
    const topo4 = makeTopo({ jsonPath: "scenes[1].prompt", template: "HDR: {{value}}", pickAttachments: "image" });
    const eval4 = StalenessEngine.evaluate(compileGraphV2(topo4, prefabs), archive, topo4.id, "main");
    assert.equal(eval4.upstream?.status, "fresh");
    assert.equal(eval4.downstream?.status, "stale", "修改 pickAttachments 必须标脏下游");

    const rep4 = await new MessageFlowRuntimeV2({
      topology: topo4,
      prefabs,
      archive,
      executors: factory,
      runId: "r4",
    }).run({ graphId: topo4.id, branchId: "main", target: { mode: "dirty_only" } });
    assert.equal(rep4.status, "completed");
    assert.deepEqual(runs, { upstream: 1, downstream: 3 });
    assert.deepEqual(seenAttachmentCounts, [2, 2, 1]);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════
// QA-4 (1): EventLog sparse index, O(delta) speed on 6,000 events, compact()
// ═══════════════════════════════════════════════════════════

test("QA-4(1) EventLog：6,000 条含中文/Emoji 事件稀疏字节偏移索引 O(delta) 加速与原子 compact()", () => {
  const dir = tmpDir("calcite-qa4-eventlog-");
  try {
    const file = join(dir, "events.jsonl");
    const preWrittenCount = 5500;
    const liveAppendCount = 500;
    const totalEvents = preWrittenCount + liveAppendCount;

    // 先批量写入 5,500 条含多字节 UTF-8（中文 + Emoji）事件，再通过 live append() 追加 500 条跨多个稀疏锚点
    const seedLines: string[] = [];
    for (let i = 1; i <= preWrittenCount; i++) {
      seedLines.push(
        JSON.stringify({
          seq: i,
          type: i % 10 === 0 ? "node_completed" : "node_started",
          nodeId: `node_${i % 12}`,
          timestamp: 1_700_000_000_000 + i,
          data: {
            step: i,
            note: `分镜进度#${i} 🎬`,
            payload: "x".repeat(80),
          },
        }),
      );
    }
    writeFileSync(file, seedLines.join("\n") + "\n", "utf8");

    const log = new EventLog(file);
    assert.equal(log.size, preWrittenCount);
    for (let j = 1; j <= liveAppendCount; j++) {
      const i = preWrittenCount + j;
      log.append({
        type: i % 10 === 0 ? "node_completed" : "node_started",
        nodeId: `node_${i % 12}`,
        timestamp: 1_700_000_000_000 + i,
        data: {
          step: i,
          note: `分镜进度#${i} 🎬`,
          payload: "x".repeat(80),
        },
      });
    }

    assert.equal(log.size, totalEvents);
    assert.ok(log.indexStats.sparseEntries >= 60, `期望 >=60 个稀疏锚点，实际=${log.indexStats.sparseEntries}`);

    // 冷重启新实例验证启动扫描重建 UTF-8 精确字节偏移索引
    const reopened = new EventLog(file);
    assert.equal(reopened.size, totalEvents);
    assert.equal(reopened.indexStats.sparseEntries, log.indexStats.sparseEntries);

    const all = reopened.readAll();
    assert.equal(all.length, totalEvents);

    // 多边界游标严格一致性检验（覆盖稀疏边界 99/100/101、中段、尾部环形缓存与越界）
    for (const cursor of [0, 1, 99, 100, 101, 2500, 4999, 5500, 5743, 5744, 5950, 6000, 9999]) {
      const got = reopened.readAfter(cursor);
      const expected = all.filter((e) => e.seq > cursor);
      assert.equal(got.length, expected.length, `cursor=${cursor} 数量必须精确一致`);
      if (got.length > 0) {
        assert.equal(got[0]!.seq, expected[0]!.seq, `cursor=${cursor} 首条 seq 必须一致`);
        assert.equal(got[got.length - 1]!.seq, expected[expected.length - 1]!.seq, `cursor=${cursor} 末条 seq 必须一致`);
      }
    }
    assert.deepEqual(
      reopened.readAfter(5995, { limit: 3 }).map((e) => e.seq),
      [5996, 5997, 5998],
    );

    // 基准对比：readAll() vs 尾部环形命中 readAfter(5950) vs 稀疏磁盘 seek readAfter(5000)
    const tAll0 = performance.now();
    for (let r = 0; r < 5; r++) reopened.readAll();
    const readAllAvgMs = (performance.now() - tAll0) / 5;

    const tRing0 = performance.now();
    for (let r = 0; r < 20; r++) {
      const delta = reopened.readAfter(5950);
      assert.equal(delta.length, 50);
    }
    const ringAvgMs = (performance.now() - tRing0) / 20;

    // cursor=5500 超出 256 条尾环形缓存，强制走稀疏字节偏移 openSync/readSync 磁盘 seek（仅读末 500 条）
    const tSeek0 = performance.now();
    for (let r = 0; r < 5; r++) {
      const delta = reopened.readAfter(5500);
      assert.equal(delta.length, 500);
    }
    const seekAvgMs = (performance.now() - tSeek0) / 5;

    console.log(
      `[QA-4 EventLog 6000 events] readAll=${readAllAvgMs.toFixed(2)}ms | sparseSeek(delta=500)=${seekAvgMs.toFixed(2)}ms | tailRing(delta=50)=${ringAvgMs.toFixed(3)}ms`,
    );

    assert.ok(ringAvgMs < 5, `尾环形缓存 O(delta) 应 <5ms，实际=${ringAvgMs.toFixed(3)}ms`);
    assert.ok(
      seekAvgMs < readAllAvgMs,
      `稀疏索引磁盘 seek（${seekAvgMs.toFixed(2)}ms）应快于全量 readAll（${readAllAvgMs.toFixed(2)}ms）`,
    );

    // compact(200)：原子保留最后 200 条且严格保持 seq 单调不撞号
    const compacted = reopened.compact(200);
    assert.deepEqual(compacted, { kept: 200, dropped: 5800, minSeq: 5801, maxSeq: 6000 });
    assert.equal(reopened.readAll().length, 200);
    assert.equal(reopened.size, 6000);

    const next = reopened.append({ type: "after_compact", timestamp: 2_000_000_000_000 });
    assert.equal(next.seq, 6001, "compact 后追加事件必须保持 seq 单调递增不回退");

    const afterReopen = new EventLog(file);
    assert.equal(afterReopen.size, 6001);
    assert.deepEqual(
      afterReopen.readAfter(5998).map((e) => e.seq),
      [5999, 6000, 6001],
    );

    // compact(0) 仍保留 seq，非法参数抛 RangeError
    const emptyCompact = afterReopen.compact(0);
    assert.equal(emptyCompact.kept, 0);
    assert.equal(afterReopen.append({ type: "post_zero", timestamp: 2_000_000_000_001 }).seq, 6002);
    assert.throws(() => afterReopen.compact(-1), RangeError);

    // 损坏日志禁止静默 compact
    const corruptFile = join(dir, "corrupt.jsonl");
    writeFileSync(corruptFile, '{"seq":1,"type":"ok","timestamp":1}\n{bad-json}\n', "utf8");
    const freshForCorrupt = new EventLog(join(dir, "placeholder.jsonl"));
    void freshForCorrupt;
    assert.throws(() => new EventLog(corruptFile));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════
// QA-4 (2): SSE Outbound Backpressure (2 MiB drop ephemeral / 8 MiB abort stalled)
// ═══════════════════════════════════════════════════════════

test("QA-4(2) SSE 背压守卫：>2 MiB 丢弃瞬时帧保持久事件、恢复发合并注释、>8 MiB 断开停滞连接（含 socket.writableLength）", () => {
  const chunks: string[] = [];
  let stalledCalls = 0;
  let writableLength = 0;
  let socketWritableLength = 0;
  let destroyed = false;

  const mockRes = {
    get writableLength() {
      return writableLength;
    },
    get destroyed() {
      return destroyed;
    },
    writableEnded: false,
    socket: {
      get writableLength() {
        return socketWritableLength;
      },
    },
    write(chunk: string) {
      chunks.push(chunk);
      return true;
    },
    destroy() {
      destroyed = true;
    },
  };

  const writer = createSseBackpressureWriter(mockRes, () => {
    stalledCalls += 1;
  });

  // 1) 正常水位（<= 2 MiB）：瞬时帧、持久事件、心跳全放行
  assert.equal(
    writer.writeFrame({ seq: 0, type: "node_stream_delta", timestamp: 1, ephemeral: true }),
    true,
  );
  assert.equal(writer.writeFrame({ seq: 1, type: "node_started", timestamp: 2 }), true);
  assert.equal(writer.writePing(), true);
  assert.equal(writer.stats.writtenFrames, 2);
  assert.equal(writer.stats.droppedEphemeralFrames, 0);

  // 2) 软水位（> 2 MiB 且 <= 8 MiB）：丢弃 ephemeral:true 与心跳，完整保留持久事件
  writableLength = SSE_DROP_EPHEMERAL_HIGH_WATER_BYTES + 1024;
  assert.equal(
    writer.writeFrame({ seq: 0, type: "node_stream_delta", timestamp: 3, ephemeral: true }),
    false,
  );
  assert.equal(
    writer.writeFrame({ seq: 0, type: "tool_call_started", timestamp: 4, ephemeral: true }),
    false,
  );
  assert.equal(writer.writePing(), false, "软背压水位下应跳过瞬时心跳");
  assert.equal(
    writer.writeFrame({ seq: 2, type: "node_completed", timestamp: 5 }),
    true,
    "持久生命周期事件绝不得在软水位被丢弃",
  );
  assert.equal(writer.stats.droppedEphemeralFrames, 2);
  assert.equal(stalledCalls, 0);
  assert.equal(destroyed, false);

  // 3) 水位回落至 <= 2 MiB：下次写入携带合并注释且瞬时帧恢复
  writableLength = 0;
  assert.equal(
    writer.writeFrame({ seq: 0, type: "node_stream_delta", timestamp: 6, ephemeral: true }),
    true,
  );
  assert.equal(writer.stats.coalescedNoticesSent, 1);
  assert.ok(
    chunks.some((c) => c.startsWith(": backpressure-dropped-ephemeral=2\n\n")),
    "水位回落后应通过 SSE 注释报告合并丢弃数量",
  );

  // 4) 硬水位（> 8 MiB，经 res.socket.writableLength 模拟真实 Node.js TCP 阻塞）：立即断开停滞连接
  socketWritableLength = SSE_ABORT_STALLED_HIGH_WATER_BYTES + 1;
  assert.equal(writer.writeFrame({ seq: 3, type: "run_completed", timestamp: 7 }), false);
  assert.equal(writer.stats.abortedStalled, true);
  assert.equal(stalledCalls, 1);
  assert.equal(destroyed, true);
  // 断开后后续写入全部静默返回 false 且不重复触发 cleanup
  assert.equal(writer.writeFrame({ seq: 4, type: "run_completed", timestamp: 8 }), false);
  assert.equal(stalledCalls, 1);
});

test("QA-4(3) CalciteDaemonServer 实测：慢消费者触发 >8 MiB 硬背压断开、零订阅泄漏且客户端可按 afterSeq 无损重连", async () => {
  const ws = tmpDir("calcite-qa4-sse-srv-");
  const hub = new DaemonEventHub();
  const eventLog = new EventLog(join(ws, "events.jsonl"));
  const router = new RpcRouterV2({ workspace: ws });
  const server = new CalciteDaemonServer({
    workspace: ws,
    router,
    hub,
    token: "test-token-qa4",
    heartbeatMs: 60_000,
    eventsAfter: (_runId, afterSeq) => eventLog.readAfter(afterSeq, { toleratePartialTail: true }),
  });

  try {
    const { host, port, token } = await server.start();

    // 写入 2 条初始持久事件
    const ev1 = eventLog.append({ type: "run_started", timestamp: 1 });
    const ev2 = eventLog.append({ type: "node_started", nodeId: "w1", timestamp: 2 });

    // 使用原始 TCP socket 连接 SSE 并在收到首包后 pause() 模拟客户端完全停滞不读
    const stalledSocket = createConnection({ host, port });
    const closedPromise = new Promise<void>((resolve) => {
      stalledSocket.once("close", () => resolve());
      stalledSocket.once("end", () => resolve());
    });

    await new Promise<void>((resolve, reject) => {
      stalledSocket.once("error", reject);
      stalledSocket.once("connect", () => {
        stalledSocket.write(
          `GET /events/stream?runId=r-stall&afterSeq=0 HTTP/1.1\r\n` +
            `Host: ${host}:${port}\r\n` +
            `Authorization: Bearer ${token}\r\n` +
            `Connection: keep-alive\r\n\r\n`,
        );
      });
      stalledSocket.once("data", () => {
        stalledSocket.pause();
        resolve();
      });
    });

    assert.equal(hub.runSubscriptionCount(), 1, "停滞客户端已成功订阅 run 事件流");

    // 连续推送大量大载荷持久事件把内核/Node 出站缓冲顶破 8 MiB（并写入 EventLog 供断线重连）
    const bigPad = "P".repeat(256 * 1024);
    for (let i = 0; i < 60 && hub.runSubscriptionCount() > 0; i++) {
      const durable = eventLog.append({
        type: "node_output_chunk",
        nodeId: "w1",
        timestamp: 100 + i,
        data: { seqIdx: i, pad: bigPad },
      });
      hub.publishRunEvent("r-stall", durable);
      hub.publishEphemeral("r-stall", {
        type: "node_stream_delta",
        nodeId: "w1",
        timestamp: 100 + i,
        data: { delta: "D".repeat(128 * 1024) },
      });
      // 让事件循环有机会处理背压断开与 close 事件
      await new Promise((r) => setTimeout(r, 2));
    }

    // 恢复读取让客户端观察到服务端已主动断开（FIN/RST）
    stalledSocket.resume();
    await Promise.race([
      closedPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("停滞 SSE 连接未在超时内被服务端断开")), 5000),
      ),
    ]);

    // 等待服务端 close cleanup 完成
    for (let w = 0; w < 50 && hub.runSubscriptionCount() > 0; w++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(hub.runSubscriptionCount(), 0, "停滞连接断开后必须零订阅泄漏");

    // 显式确保磁盘 EventLog 体积严格 >10 MiB（>=42 条 × 256 KiB），压测健康客户端大日志按 drain 节流回放
    while (eventLog.size < 44) {
      eventLog.append({
        type: "node_output_chunk",
        nodeId: "w1",
        timestamp: 200 + eventLog.size,
        data: { seqIdx: eventLog.size, pad: bigPad },
      });
    }

    // 模拟健康客户端按 afterSeq=2 无损重连，验证 >10 MiB 历史持久事件 + 回放期间新增实时事件严格保序无损送达
    const replayed: RuntimeEvent[] = [];
    const controller = new AbortController();
    const res = await fetch(`http://${host}:${port}/events/stream?runId=r-stall&afterSeq=${ev2.seq}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    const liveTail = eventLog.append({
      type: "run_completed",
      timestamp: 999,
      data: { done: true },
    });
    hub.publishRunEvent("r-stall", liveTail);

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const expectedCount = eventLog.size - ev2.seq;
    while (replayed.length < expectedCount) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let sep: number;
      while ((sep = buf.indexOf("\n\n")) !== -1) {
        const block = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        if (block.startsWith("data: ")) {
          replayed.push(JSON.parse(block.slice(6)) as RuntimeEvent);
        }
      }
    }
    controller.abort();
    assert.equal(ev1.seq, 1);
    assert.equal(replayed.length, expectedCount, "重连后必须精确补全 >10 MiB 历史持久事件与实时尾事件");
    assert.equal(replayed[0]!.seq, ev2.seq + 1);
    assert.equal(replayed[replayed.length - 1]!.seq, liveTail.seq);
    for (let i = 1; i < replayed.length; i++) {
      assert.equal(replayed[i]!.seq, replayed[i - 1]!.seq + 1, "回放与实时衔接必须严格单调无跳号无重复");
    }
  } finally {
    await server.close();
    rmSync(ws, { recursive: true, force: true });
  }
});
