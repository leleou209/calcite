/**
 * Wave C (RT-3 + RT-4) 单元测试与端到端集成测试：
 * - RT-3：Content-Addressed BlobStore 去重、血缘、引用计数 GC、Sink 导出接入与 StalenessEngine 本地附件惰性 SHA-256 标脏；
 * - RT-4：结构化 `onProgress` / `node_progress` 实时进度流（mapMode / VideoCompose / ToolNode / FlowLoop）、
 *   `FlowLoopExecutor` 无损状态快照与跨崩溃 `resumeFromCheckpoint` 续跑、`SlotArchiveStore.forkBranch` 原子克隆线程知识库。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  NodeInstanceDef,
  NodeProgressEvent,
  NodeRequestV2,
  NodeResultV2,
  RuntimeEvent,
  RuntimeStateSnapshot,
} from "@calcite/contract";
import { SlotArchiveStore, StalenessEngine } from "@calcite/archive";
import { BlobStore, FileArtifactStore } from "@calcite/artifacts";
import { compileGraphV2 } from "@calcite/graph";
import {
  FlowLoopExecutor,
  KnowledgeNodeExecutor,
  SubgraphNodeExecutor,
  ToolNodeExecutor,
  VideoComposeExecutor,
  type FlowLoopExecutorSnapshot,
  type ToolNodeExecutorOptions,
} from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";

function tmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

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

function countFilesRecursive(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) total += countFilesRecursive(abs);
    else if (entry.isFile()) total += 1;
  }
  return total;
}

function makeNode(
  prefabs: PrefabRegistry,
  uid: string,
  prefabId: string,
  overrides: Record<string, unknown> = {},
): NodeInstanceDef {
  const pf = prefabs.get(prefabId);
  assert.ok(pf, `prefab ${prefabId} must exist`);
  return {
    uid,
    prefabId,
    primitive: pf.primitive,
    overrides: overrides as NodeInstanceDef["overrides"],
    lifecycle: "active",
    execMode: "active",
  };
}

function makeTopology(
  id: string,
  nodes: GraphTopologyDef["nodes"],
  edges: GraphTopologyDef["edges"],
): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id,
    name: id,
    profileTags: [],
    version: 1,
    maxLoopCount: 10,
    blackboard: {},
    nodes,
    edges,
  };
}

// ── RT-3(1)：BlobStore 去重、血缘与引用计数 GC ────────────────────────

test("RT-3(1) BlobStore：内容寻址去重零重复副本、血缘查询与引用计数 GC（保护固定哈希 + keepLastNRuns）", () => {
  const ws = tmpDir("calcite-rt3-blob-");
  try {
    let clock = 1_000;
    const store = new BlobStore(ws, { now: () => (clock += 10) });

    // 构造 1.5 MiB 模拟多 MB PNG 二进制
    const bigPng = Buffer.concat([makeSolidPng(32, 32, 12, 120, 240), Buffer.alloc(1536 * 1024, 0x5a)]);
    const srcFile = join(ws, "inputs", "hero.png");
    mkdirSync(join(ws, "inputs"), { recursive: true });
    writeFileSync(srcFile, bigPng);

    // 1) 首次 putBuffer + 二次相同字节 putFile → 严格去重，磁盘仅存 1 份
    const p1 = store.putBuffer(bigPng, {
      mimeType: "image/png",
      producerNodeUid: "gen_img",
      runId: "run-1",
      branchId: "main",
      entry: 1,
      sourceName: "hero.png",
    });
    assert.equal(p1.deduplicated, false);
    assert.equal(p1.ext, "png");
    assert.equal(p1.sizeBytes, bigPng.byteLength);
    assert.equal(p1.blobUri, `.calcite/blobs/sha256/${p1.blobHash.slice(0, 2)}/${p1.blobHash}.png`);
    assert.equal(existsSync(p1.blobPath), true);

    const p2 = store.putFile(srcFile, {
      producerNodeUid: "sink_1",
      runId: "run-1",
      branchId: "main",
      entry: 2,
    });
    assert.equal(p2.deduplicated, true);
    assert.equal(p2.blobHash, p1.blobHash);
    assert.equal(p2.blobPath, p1.blobPath);
    assert.equal(countFilesRecursive(join(ws, ".calcite", "blobs", "sha256")), 1, "相同二进制绝不写重复副本");

    const lineage = store.getLineage(p1.blobHash);
    assert.ok(lineage);
    assert.equal(lineage.refs.length, 2);
    assert.deepEqual(
      lineage.refs.map((r) => r.producerNodeUid),
      ["gen_img", "sink_1"],
    );

    // 2) 写入 run-2 音频、run-3 视频、以及 1 个无引用孤儿 blob
    const wavBuf = Buffer.from("RIFF-WAV-PAYLOAD-RUN2");
    const mp4Buf = Buffer.from("FTYP-MP4-PAYLOAD-RUN3");
    const orphanBuf = Buffer.from("ORPHAN-UNREFERENCED-BYTES");

    const bWav = store.putBuffer(wavBuf, {
      mimeType: "audio/wav",
      producerNodeUid: "tts",
      runId: "run-2",
      branchId: "main",
      entry: 1,
    });
    const bMp4 = store.putBuffer(mp4Buf, {
      mimeType: "video/mp4",
      producerNodeUid: "compose",
      runId: "run-3",
      branchId: "main",
      entry: 1,
    });
    const bOrphan = store.putBuffer(orphanBuf, { ext: "bin" });

    assert.equal(store.listBlobs({ mimeType: "image/" }).length, 1);
    assert.equal(store.listBlobs({ runId: "run-3" }).length, 1);
    assert.equal(store.listBlobs({ producerNodeUid: "tts" }).length, 1);
    assert.equal(store.listBlobs().length, 4);

    // 3) dryRun 不删除磁盘文件
    const dry = store.gc({ protectedHashes: [p1.blobHash], keepLastNRuns: 1, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.deletedHashes, [bOrphan.blobHash, bWav.blobHash].sort());
    assert.equal(dry.reclaimedBytes, wavBuf.byteLength + orphanBuf.byteLength);
    assert.equal(existsSync(bWav.blobPath), true);

    // 4) 正式 GC：保护 p1（pinned）+ keepLastNRuns=1（保 run-3），精准回收 run-2 与孤儿
    const gcRes = store.gc({ protectedHashes: [p1.blobHash], keepLastNRuns: 1 });
    assert.equal(gcRes.scannedCount, 4);
    assert.equal(gcRes.keptCount, 2);
    assert.deepEqual(gcRes.deletedHashes, [bOrphan.blobHash, bWav.blobHash].sort());
    assert.equal(gcRes.reclaimedBytes, wavBuf.byteLength + orphanBuf.byteLength);

    assert.equal(existsSync(p1.blobPath), true, "受保护哈希绝不可被 GC 删除");
    assert.equal(existsSync(bMp4.blobPath), true, "最近 N 次运行引用的 blob 必须保留");
    assert.equal(existsSync(bWav.blobPath), false, "超出窗口的旧 run blob 必须已从磁盘删除");
    assert.equal(existsSync(bOrphan.blobPath), false, "零引用孤儿 blob 必须已从磁盘删除");
    assert.equal(store.getLineage(bWav.blobHash), undefined);
    assert.ok(store.readBuffer(bMp4.blobHash)?.equals(mp4Buf));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ── RT-3(2)：Sink exportAttachments 集成 BlobStore + StalenessEngine 惰性磁盘哈希 ──

test("RT-3(2) exportSinkAttachments 接入 BlobStore 去重 + StalenessEngine 本地图片省略 sha256 惰性标脏", async () => {
  const ws = tmpDir("calcite-rt3-stale-");
  try {
    mkdirSync(join(ws, "inputs"), { recursive: true });
    const imgPath = join(ws, "inputs", "frame.png");
    const pngV1 = makeSolidPng(16, 16, 200, 10, 10);
    const pngV2 = makeSolidPng(16, 16, 10, 200, 10); // 同尺寸不同像素
    writeFileSync(imgPath, pngV1);

    // 1) computeInputHash 惰性磁盘 SHA-256：不传 workspaceDir 保持旧语义；传 workspaceDir 检测磁盘修改
    const attNoSha: MediaAttachment = {
      id: "att-frame",
      kind: "image",
      uri: "inputs/frame.png",
      mimeType: "image/png",
      name: "frame.png",
    };
    const legacyNoSha = StalenessEngine.computeInputHash({ e1: "hello" }, {}, [attNoSha]);
    const legacyEmptySha = StalenessEngine.computeInputHash({ e1: "hello" }, {}, [{ ...attNoSha, sha256: "" }]);
    assert.equal(legacyNoSha, legacyEmptySha, "未传 workspaceDir 时保持旧版字节级兼容");

    const lazyHashV1 = StalenessEngine.computeInputHash({ e1: "hello" }, {}, [attNoSha], {
      workspaceDir: ws,
    });
    assert.notEqual(lazyHashV1, legacyNoSha, "提供 workspaceDir 时应纳入真实磁盘 SHA-256");

    // 2) 端到端运行：source-media(无 sha256) -> worker -> sink(exportAttachments + BlobStore)
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const artifacts = new FileArtifactStore(ws);
    const blobStore = new BlobStore(ws);

    const topo = makeTopology(
      "g-rt3",
      {
        src: makeNode(prefabs, "src", "builtin:source-media", {
          source: { mode: "media", defaultContent: "scene prompt", attachments: [attNoSha] },
        }),
        w1: makeNode(prefabs, "w1", "builtin:engineer"),
        out: makeNode(prefabs, "out", "builtin:sink-artifact", {
          sink: {
            outputPath: "outputs/report.md",
            writeFile: true,
            exportAttachments: true,
          },
        }),
      },
      {
        e1: { id: "e1", from: "src", to: "w1", kind: "required", enabled: true },
        e2: { id: "e2", from: "w1", to: "out", kind: "required", enabled: true },
      },
    );

    const factory: ExecutorFactoryV2 = {
      async create(node: CompiledNodePlan): Promise<NodeExecutorV2> {
        return {
          nodeUid: node.uid,
          async execute(req: NodeRequestV2): Promise<NodeResultV2> {
            return {
              content: `analyzed:${req.input}`,
              ...(req.attachments ? { attachments: req.attachments } : {}),
            };
          },
          async reset() {},
          refresh() {},
          dispose() {},
        };
      },
    };

    const events1: RuntimeEvent[] = [];
    const rt1 = new MessageFlowRuntimeV2({
      topology: topo,
      prefabs,
      archive,
      artifacts,
      blobStore,
      executors: factory,
      runId: "run-media-1",
      onEvent: (ev) => events1.push(ev),
    });
    const rep1 = await rt1.run({ graphId: "g-rt3", branchId: "main", target: { mode: "full" } });
    assert.equal(rep1.status, "completed");
    assert.equal(existsSync(join(ws, "outputs", "assets", "frame.png")), true);

    const artEv1 = events1.find((e) => e.type === "artifact_written");
    const hashes1 = artEv1?.data?.blobHashes as string[] | undefined;
    assert.ok(Array.isArray(hashes1) && hashes1.length === 1);
    assert.equal(countFilesRecursive(join(ws, ".calcite", "blobs", "sha256")), 1);

    // 二次运行相同图像：BlobStore 去重零新增磁盘文件，血缘 refs 记录 2 次运行
    const rt1b = new MessageFlowRuntimeV2({
      topology: topo,
      prefabs,
      archive,
      artifacts,
      blobStore,
      executors: factory,
      runId: "run-media-2",
    });
    const rep1b = await rt1b.run({ graphId: "g-rt3", branchId: "main", target: { mode: "full" } });
    assert.equal(rep1b.status, "completed");
    assert.equal(countFilesRecursive(join(ws, ".calcite", "blobs", "sha256")), 1);
    const lineage = blobStore.getLineage(hashes1[0]!);
    assert.ok(lineage && lineage.refs.length === 2);

    // 3) 磁盘未改前：StalenessEngine.evaluate 全部 fresh
    const plan = compileGraphV2(topo, prefabs);
    const staleBefore = StalenessEngine.evaluate(plan, archive, "g-rt3", "main");
    assert.equal(staleBefore.src?.status, "fresh");
    assert.equal(staleBefore.w1?.status, "fresh");
    assert.equal(staleBefore.out?.status, "fresh");

    // 4) 原地覆盖磁盘图片字节（att.sha256 仍为空）：computeInputHash 变化且 evaluate 确定性标脏
    writeFileSync(imgPath, pngV2);
    const lazyHashV2 = StalenessEngine.computeInputHash({ e1: "hello" }, {}, [attNoSha], {
      workspaceDir: ws,
    });
    assert.notEqual(lazyHashV2, lazyHashV1);

    const staleAfter = StalenessEngine.evaluate(plan, archive, "g-rt3", "main");
    assert.equal(staleAfter.src?.status, "stale", "磁盘图片原地变更必须使 source 节点标脏");
    assert.equal(staleAfter.w1?.status, "stale", "下游 worker 必须联动标脏");
    assert.equal(staleAfter.out?.status, "stale", "下游 sink 必须联动标脏");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ── RT-4(1)：onProgress 结构化进度流（mapMode / VideoCompose / ToolNode） ──

test("RT-4(1) onProgress：Subgraph.mapMode、VideoComposeExecutor 与 ToolNodeExecutor 实时上报结构化进度与部分附件", async () => {
  const ws = tmpDir("calcite-rt4-progress-");
  try {
    mkdirSync(join(ws, "scenes"), { recursive: true });
    const img1Path = join(ws, "scenes", "s1.png");
    const img2Path = join(ws, "scenes", "s2.png");
    writeFileSync(img1Path, makeSolidPng(160, 90, 220, 60, 60));
    writeFileSync(img2Path, makeSolidPng(160, 90, 60, 120, 220));

    const prefabs = new PrefabRegistry({ workspaceDir: ws });

    // (A) SubgraphNodeExecutor.mapMode 进度（含 partialAttachments 与二次命中缓存进度）
    const mapTopo = makeTopology(
      "g-map-prog",
      {
        m1: makeNode(prefabs, "m1", "builtin:chamber", {
          subgraph: {
            mode: "external",
            targetGraphId: "child-scene",
            inputMap: {},
            outputMap: {},
            mapMode: {
              enabled: true,
              maxConcurrency: 2,
              memoizeItems: true,
              retryFailedItemsOnly: true,
            },
          },
        }),
      },
      {},
    );
    const mapPlan = compileGraphV2(mapTopo, prefabs).nodes.m1!;
    const mapCtx: ExecutorCreateContextV2 = {
      workspaceDir: ws,
      graphId: "g-map-prog",
      runId: "r-map-1",
      branchId: "main",
    };
    const mapExec = new SubgraphNodeExecutor(mapPlan, mapCtx, {
      async runSubgraph(req) {
        const uri = req.mapItemIndex === 0 ? "scenes/s1.png" : "scenes/s2.png";
        return {
          output: `done:${req.input}`,
          outputs: { out: `done:${req.input}` },
          attachments: [
            {
              id: `img-${req.mapItemIndex}`,
              kind: "image",
              uri,
              mimeType: "image/png",
              name: `s${(req.mapItemIndex ?? 0) + 1}.png`,
            },
          ],
        };
      },
    });
    const mapProgress: NodeProgressEvent[] = [];
    const mapRes = await mapExec.execute({
      node: mapPlan,
      input: JSON.stringify(["shot-1", "shot-2"]),
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
      hooks: { onProgress: (ev) => mapProgress.push(ev) },
    });
    assert.equal(mapRes.error, undefined);
    assert.equal(mapProgress[0]?.phase, "map_start");
    const itemDone = mapProgress.filter((e) => e.phase === "map_item_done");
    assert.equal(itemDone.length, 2);
    assert.ok(itemDone.every((e) => (e.partialAttachments?.length ?? 0) === 1));
    assert.equal(mapProgress[mapProgress.length - 1]?.phase, "map_complete");
    assert.equal(mapProgress[mapProgress.length - 1]?.completed, 2);

    // 二次运行命中单项缓存 -> 报 map_item_cached
    const cachedProgress: NodeProgressEvent[] = [];
    await mapExec.execute({
      node: mapPlan,
      input: JSON.stringify(["shot-1", "shot-2"]),
      entry: 2,
      blackboardSlice: {},
      cwd: ws,
      hooks: { onProgress: (ev) => cachedProgress.push(ev) },
    });
    assert.equal(cachedProgress.filter((e) => e.phase === "map_item_cached").length, 2);

    // (B) VideoComposeExecutor 进度（scene_prep + subtitles_prep + ffmpeg_render）
    const vcTopo = makeTopology(
      "g-vc-prog",
      {
        vc: makeNode(prefabs, "vc", "builtin:media-video-compose", {
          videoCompose: {
            width: 160,
            height: 90,
            fps: 12,
            defaultSceneSec: 0.6,
            transition: "cut",
            kenBurns: false,
            outputPath: "outputs/prog-test.mp4",
          },
        }),
      },
      {},
    );
    const vcPlan = compileGraphV2(vcTopo, prefabs).nodes.vc!;
    const vcExec = new VideoComposeExecutor(vcPlan, { workspaceDir: ws });
    const vcProgress: NodeProgressEvent[] = [];
    const vcRes = await vcExec.execute({
      node: vcPlan,
      input: JSON.stringify({
        title: "Progress Demo",
        scenes: [
          { title: "开场", subtitle: "第一镜字幕", imageUri: "scenes/s1.png", durationSec: 0.6 },
          { title: "结尾", subtitle: "第二镜字幕", imageUri: "scenes/s2.png", durationSec: 0.6 },
        ],
      }),
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
      hooks: { onProgress: (ev) => vcProgress.push(ev) },
    });
    assert.equal(vcRes.error, undefined, `VideoCompose 失败：${vcRes.error}`);
    const prepEvents = vcProgress.filter((e) => e.phase === "scene_prep");
    assert.equal(prepEvents.length, 2);
    assert.equal(prepEvents[0]?.completed, 1);
    assert.equal(prepEvents[1]?.completed, 2);
    assert.ok(vcProgress.some((e) => e.phase === "subtitles_prep" && (e.partialAttachments?.length ?? 0) === 1));
    const renderEvents = vcProgress.filter((e) => e.phase === "ffmpeg_render");
    assert.equal(renderEvents.length, 2);
    assert.equal(renderEvents[0]?.completed, 0);
    assert.equal(renderEvents[1]?.completed, 1);
    assert.equal(renderEvents[1]?.partialAttachments?.[0]?.kind, "video");

    // (C) ToolNodeExecutor 进度（tool_batch_start + 逐个 tool_call_done）
    const tnTopo = makeTopology(
      "g-tn-prog",
      {
        tn: makeNode(prefabs, "tn", "builtin:tool-node", {
          toolNode: { enabled: true, parallel: false, maxConcurrency: 1 },
        }),
      },
      {},
    );
    const tnPlan = compileGraphV2(tnTopo, prefabs).nodes.tn!;
    const mockTools = [
      {
        name: "alpha_tool",
        label: "alpha_tool",
        description: "mock alpha",
        parameters: {} as never,
        async execute() {
          return { content: [{ type: "text", text: "alpha-ok" }] };
        },
      },
      {
        name: "beta_tool",
        label: "beta_tool",
        description: "mock beta",
        parameters: {} as never,
        async execute() {
          return { content: [{ type: "text", text: "beta-ok" }] };
        },
      },
    ] as unknown as NonNullable<ToolNodeExecutorOptions["extraTools"]>;
    const tnExec = new ToolNodeExecutor(
      tnPlan,
      { workspaceDir: ws, graphId: "g-tn-prog", runId: "r-tn", branchId: "main" },
      { extraTools: mockTools },
    );
    const tnProgress: NodeProgressEvent[] = [];
    const tnRes = await tnExec.execute({
      node: tnPlan,
      input: JSON.stringify([
        { id: "c1", name: "alpha_tool", args: {} },
        { id: "c2", name: "beta_tool", args: {} },
      ]),
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
      hooks: { onProgress: (ev) => tnProgress.push(ev) },
    });
    assert.equal(tnRes.error, undefined);
    assert.equal(tnProgress[0]?.phase, "tool_batch_start");
    const callDone = tnProgress.filter((e) => e.phase === "tool_call_done");
    assert.equal(callDone.length, 2);
    assert.deepEqual(
      callDone.map((e) => e.currentItem),
      ["alpha_tool", "beta_tool"],
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ── RT-4(2)：FlowLoopExecutor 状态快照 + 崩溃中断后 resumeFromCheckpoint 无损续跑 ──

test("RT-4(2) FlowLoopExecutor：getStateSnapshot/restoreStateSnapshot + 运行中途模拟崩溃经检查点无损续跑与 node_progress 事件", async () => {
  const ws = tmpDir("calcite-rt4-loop-resume-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const archive = new SlotArchiveStore({ workspaceDir: ws });

    const topo = makeTopology(
      "g-loop-crash",
      {
        src: makeNode(prefabs, "src", "builtin:source-text", {
          source: {
            mode: "text",
            defaultContent: JSON.stringify(["item-1", "item-2", "item-3", "item-4"]),
          },
        }),
        loop: makeNode(prefabs, "loop", "builtin:loop-driver", {
          flowLoop: {
            role: "driver",
            mode: "for_each",
            executionMode: "serial",
            collectMode: "array_json",
            maxIterations: 10,
          },
        }),
        worker: makeNode(prefabs, "worker", "builtin:script-js"),
        goback: makeNode(prefabs, "goback", "builtin:loop-goback", {
          flowLoop: {
            role: "go_back",
            condition: { kind: "always" },
            maxIterations: 10,
          },
        }),
        sink: makeNode(prefabs, "sink", "builtin:sink-artifact", {
          sink: { writeFile: false },
        }),
      },
      {
        e_in: { id: "e_in", from: "src", to: "loop", toPort: "in", kind: "required", enabled: true },
        e_body: {
          id: "e_body",
          from: "loop",
          fromPort: "body",
          to: "worker",
          kind: "conditional",
          conditionRoute: "body",
          enabled: true,
        },
        e_wb: { id: "e_wb", from: "worker", to: "goback", kind: "required", enabled: true },
        e_ret: {
          id: "e_ret",
          from: "goback",
          fromPort: "return",
          to: "loop",
          toPort: "loop_back",
          kind: "return",
          returnPolicy: { maxIterations: 10, resetMode: "warm" },
          enabled: true,
        },
        e_done: {
          id: "e_done",
          from: "loop",
          fromPort: "done",
          to: "sink",
          kind: "conditional",
          conditionRoute: "done",
          enabled: true,
        },
      },
    );

    // 1) 单测直接校验 FlowLoopExecutor.getStateSnapshot / restoreStateSnapshot 防御性拷贝与附件还原
    const loopPlan = compileGraphV2(topo, prefabs).nodes.loop!;
    const directExec1 = new FlowLoopExecutor(loopPlan);
    const r1 = await directExec1.execute({
      node: loopPlan,
      input: JSON.stringify(["a", "b"]),
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
    });
    assert.equal(r1.route, "body");
    assert.equal(r1.content, "a");
    const directSnap = directExec1.getStateSnapshot();
    assert.ok(directSnap);
    assert.equal(directSnap.initialized, true);
    assert.equal(directSnap.iteration, 1);
    assert.deepEqual(directSnap.forEachItems, ["a", "b"]);

    const directExec2 = new FlowLoopExecutor(loopPlan);
    directExec2.restoreStateSnapshot(directSnap);
    const r2 = await directExec2.execute({
      node: loopPlan,
      input: "done:a",
      portInputs: {
        loop_back: [
          {
            fromNodeUid: "goback",
            content: "done:a",
            attachments: [{ id: "a1", kind: "image", uri: "a.png", mimeType: "image/png" }],
          },
        ],
      },
      entry: 2,
      blackboardSlice: {},
      cwd: ws,
    });
    assert.equal(r2.route, "body");
    assert.equal(r2.content, "b");
    const snap2 = directExec2.getStateSnapshot();
    assert.ok(snap2);
    assert.deepEqual(snap2.collected, ["done:a"]);
    assert.equal(snap2.collectedAttachments.length, 1);

    // 2) 端到端中途模拟崩溃 → 检查点落盘 → 新 Runtime 实例 resumeFromCheckpoint 无损续跑
    const processedByRun1: string[] = [];
    const processedByRun2: string[] = [];
    const run1Events: RuntimeEvent[] = [];
    const run2Events: RuntimeEvent[] = [];
    let crashCheckpoint: RuntimeStateSnapshot | undefined;
    let runtime1Ref: MessageFlowRuntimeV2 | undefined;

    const makeFactory = (log: string[]): ExecutorFactoryV2 => ({
      async create(node: CompiledNodePlan): Promise<NodeExecutorV2> {
        if (node.uid === "loop" || node.uid === "goback") {
          return new FlowLoopExecutor(node);
        }
        return {
          nodeUid: node.uid,
          async execute(req: NodeRequestV2): Promise<NodeResultV2> {
            log.push(req.input);
            return { content: `ok:${req.input}` };
          },
          async reset() {},
          refresh() {},
          dispose() {},
        };
      },
    });

    const rt1 = new MessageFlowRuntimeV2({
      topology: topo,
      prefabs,
      archive,
      executors: makeFactory(processedByRun1),
      runId: "run-crash-1",
      onEvent: (ev) => run1Events.push(ev),
      onCheckpoint: (snap) => {
        const loopSnap = snap.nodeState.loop?.executorState as FlowLoopExecutorSnapshot | undefined;
        // 当第 2 轮已由 loop 派发完成且尚未取消时，捕获检查点并模拟进程瞬间崩溃
        if (!crashCheckpoint && loopSnap && loopSnap.iteration === 2 && loopSnap.collected.length === 1) {
          crashCheckpoint = structuredClone(snap);
          void runtime1Ref?.cancel("simulated_process_crash");
        }
      },
    });
    runtime1Ref = rt1;

    const rep1 = await rt1.run({ graphId: "g-loop-crash", branchId: "main", target: { mode: "full" } });
    assert.equal(rep1.status, "cancelled");
    assert.ok(crashCheckpoint, "必须在第 2 轮检查点捕获 loop.executorState");
    assert.ok(
      crashCheckpoint.nodeState.loop?.executorState !== undefined &&
        crashCheckpoint.executorStates?.loop !== undefined,
      "检查点必须同时在 nodeState[uid].executorState 与 executorStates[uid] 落盘",
    );
    assert.deepEqual(processedByRun1, ["item-1"], "崩溃前应仅处理完第 1 项");
    assert.ok(
      run1Events.some((e) => e.type === "node_progress" && e.nodeId === "loop" && e.data?.phase === "loop_iteration"),
      "运行时必须把 FlowLoop.onProgress 转发为 node_progress 事件",
    );

    // 模拟进程重启：全新 MessageFlowRuntimeV2 实例从 crashCheckpoint 无损续跑
    const rt2 = new MessageFlowRuntimeV2({
      topology: topo,
      prefabs,
      archive,
      executors: makeFactory(processedByRun2),
      runId: "run-crash-2",
      onEvent: (ev) => run2Events.push(ev),
    });
    const rep2 = await rt2.resumeFromCheckpoint(
      { graphId: "g-loop-crash", branchId: "main", target: { mode: "full" } },
      { ...crashCheckpoint, seq: run1Events.length },
    );
    assert.equal(rep2.status, "completed");
    assert.deepEqual(
      processedByRun2,
      ["item-2", "item-3", "item-4"],
      "恢复后严禁重跑已完成的 item-1，应无缝接续执行 item-2..4",
    );
    assert.deepEqual(
      JSON.parse(rep2.outputs.sink ?? "[]"),
      ["ok:item-1", "ok:item-2", "ok:item-3", "ok:item-4"],
      "最终 sink 收集结果必须完整包含崩溃前与恢复后的全部 4 项",
    );
    assert.ok(
      run2Events.some((e) => e.type === "node_progress" && e.nodeId === "loop" && e.data?.phase === "loop_done"),
      "恢复完成时应发出 loop_done 进度事件",
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ── RT-4(3)：SlotArchiveStore.forkBranch 原子克隆线程级知识目录 ────────

test("RT-4(3) SlotArchiveStore.forkBranch：原子克隆 .calcite/knowledge/threads/<fromBranchId>/ 且新旧分支严格隔离", async () => {
  const ws = tmpDir("calcite-rt4-fork-kb-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const topo = makeTopology(
      "g-fork-kb",
      {
        n1: makeNode(prefabs, "n1", "builtin:engineer"),
        n2: makeNode(prefabs, "n2", "builtin:engineer"),
      },
      {
        e1: { id: "e1", from: "n1", to: "n2", kind: "required", enabled: true },
      },
    );
    const plan = compileGraphV2(topo, prefabs);

    // 写入 n1 留档作为分叉锚点
    await archive.recordEntry("g-fork-kb", "main", {
      runId: "r-base",
      branchId: "main",
      nodeUid: "n1",
      timestamp: 100,
      status: "completed",
      inputsByEdge: {},
      blackboardReadVersions: {},
      inputHash: "h1",
      configHash: plan.nodes.n1!.configHash,
      output: { content: "anchor-output" },
      artifactRefs: [],
      toolTraceIds: [],
      assurance: "recorded",
    });

    // 1) 无线程知识目录时分叉：正常完成且不制造多余空目录
    const forkWithoutKb = archive.forkBranch("g-fork-kb", {
      fromBranchId: "main",
      atNodeUid: "n1",
      name: "no-kb-branch",
      plan,
    });
    assert.equal(existsSync(join(ws, ".calcite", "knowledge", "threads", forkWithoutKb.id)), false);

    // 2) 通过 KnowledgeNodeExecutor(scopeMode: "thread_state") 在 main 写入线程知识（并添加嵌套子文件）
    const kbTopo = makeTopology(
      "g-kb-node",
      {
        mem: makeNode(prefabs, "mem", "builtin:knowledge-memory", {
          knowledge: {
            storeKind: "memory",
            scopeMode: "thread_state",
            storagePath: ".calcite/knowledge/mem.json",
            allowWriteBack: true,
            retrievalMode: "all",
          },
        }),
      },
      {},
    );
    const kbPlan = compileGraphV2(kbTopo, prefabs).nodes.mem!;
    const kbMain = new KnowledgeNodeExecutor(kbPlan, { branchId: "main" });
    await kbMain.execute({
      node: kbPlan,
      input: JSON.stringify({ title: "用户偏好", content: "始终使用中文简洁回复" }),
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
    });
    const nestedFile = join(ws, ".calcite", "knowledge", "threads", "main", "notes", "extra.txt");
    mkdirSync(join(ws, ".calcite", "knowledge", "threads", "main", "notes"), { recursive: true });
    writeFileSync(nestedFile, "nested-thread-note", "utf8");

    // 3) 分叉 main -> forked：自动原子克隆整个 .calcite/knowledge/threads/main/ 目录
    const forked = archive.forkBranch("g-fork-kb", {
      fromBranchId: "main",
      atNodeUid: "n1",
      name: "with-kb-branch",
      plan,
    });
    const forkedMemFile = join(ws, ".calcite", "knowledge", "threads", forked.id, "mem.json");
    const forkedNestedFile = join(ws, ".calcite", "knowledge", "threads", forked.id, "notes", "extra.txt");
    assert.equal(existsSync(forkedMemFile), true, "分叉分支必须克隆线程知识文件");
    assert.equal(readFileSync(forkedNestedFile, "utf8"), "nested-thread-note", "嵌套目录文件必须完整克隆");

    // 4) 在新分支写入额外线程记忆 → 仅新分支可见，父分支 main 零污染
    const kbForked = new KnowledgeNodeExecutor(kbPlan, { branchId: forked.id });
    const forkWriteRes = await kbForked.execute({
      node: kbPlan,
      input: JSON.stringify({ title: "分支实验", content: "尝试激进构图方案" }),
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
    });
    assert.equal(forkWriteRes.error, undefined);

    const forkedRaw = JSON.parse(readFileSync(forkedMemFile, "utf8")) as { entries: Array<{ title: string }> };
    const mainRaw = JSON.parse(
      readFileSync(join(ws, ".calcite", "knowledge", "threads", "main", "mem.json"), "utf8"),
    ) as { entries: Array<{ title: string }> };
    assert.equal(forkedRaw.entries.length, 2, "分叉分支应同时保留继承记忆与新增记忆");
    assert.equal(mainRaw.entries.length, 1, "父分支线程知识严禁被分叉分支写入污染");
    assert.equal(mainRaw.entries[0]?.title, "用户偏好");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
