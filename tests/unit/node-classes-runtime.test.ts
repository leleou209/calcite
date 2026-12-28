/**
 * 独立节点大类执行器与运行时能力单元测试：
 * - Sink 真实交付（writeFile / format / writeMode: overwrite|append|timestamped / exportAttachments 安全导出）
 * - BundleOpsNodeExecutor（pack collection|packet / unpack by_type|by_field / switch 规则分流与兜底）
 * - KnowledgeNodeExecutor（rag 关键词 Top-K / mistake_book 持久回写与检索 / workspace_dir 索引 / 沙箱阻断 .git 与 agentDir）
 * - CompareJudgeExecutor（多候选 askGate 择优仅放行胜出者内容与附件 / REJECT 回流路径）
 * - RuntimeV2 verifier.quotaLoop（累计达标 N 份前自动 REJECT 回流补产，凑齐后合包 bundleItems 放行下游）
 * - MediaGenNodeExecutor（提示词 + 连线 mount:// 参考图免 mountGrants 单文件最小权限核验 + 注入回调/无回调结构化规格）
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveNodeClass,
  type ArtifactResult,
  type ArtifactStore,
  type ArtifactWrite,
  type CompiledNodePlan,
  type EdgeDefV2,
  type ExecutorCreateContextV2,
  type ExecutorFactoryV2,
  type GateDecision,
  type GateRequest,
  type GraphTopologyDef,
  type MediaAttachment,
  type NodeConfig,
  type NodeExecutorV2,
  type NodeInstanceDef,
  type NodeRequestV2,
  type NodeResultV2,
} from "@calcite/contract";
import { SlotArchiveStore } from "@calcite/archive";
import { compileGraphV2 } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import { MessageFlowRuntimeV2, type RuntimeV2Supervisor } from "@calcite/runtime";
import {
  BundleOpsNodeExecutor,
  COMPARE_REJECT_OPTION,
  CompareJudgeExecutor,
  DefaultExecutorFactoryV2,
  KnowledgeNodeExecutor,
  MediaGenNodeExecutor,
  type MediaGenInvocation,
} from "@calcite/node-agent";

function mkTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

class MemoryArtifactStore implements ArtifactStore {
  readonly files = new Map<string, { content: string; version: number }>();

  async write(w: ArtifactWrite): Promise<ArtifactResult> {
    const prev = this.files.get(w.path);
    const version = (prev?.version ?? 0) + 1;
    this.files.set(w.path, { content: w.content, version });
    return { ok: true, path: w.path, version };
  }

  async read(path: string): Promise<string | undefined> {
    return this.files.get(path)?.content;
  }
}

function makeTopology(
  id: string,
  nodes: Record<string, NodeInstanceDef>,
  edges: Record<string, EdgeDefV2>,
  maxLoopCount = 5,
): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id,
    name: id,
    profileTags: [],
    version: 1,
    maxLoopCount,
    blackboard: {},
    nodes,
    edges,
  };
}

function makeCompiledNode(
  ws: string,
  uid: string,
  prefabId: string,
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
  if (prefab.primitive === "judge") {
    nodes.__dummy_src = {
      uid: "__dummy_src",
      prefabId: "builtin:source-task",
      primitive: "source",
      overrides: {},
      lifecycle: "active",
      execMode: "active",
    };
    edges.__dummy_e = {
      id: "__dummy_e",
      from: "__dummy_src",
      to: uid,
      kind: "required",
      enabled: true,
    };
  }
  const topo = makeTopology(`g-${uid}`, nodes, edges);
  const plan = compileGraphV2(topo, prefabs);
  const compiled = plan.nodes[uid];
  assert.ok(compiled, `compiled node ${uid} must exist`);
  return compiled;
}

// ─────────────────────────────────────────────────────────────
// 1. Sink 交付增强：writeFile / format / writeMode / exportAttachments
// ─────────────────────────────────────────────────────────────

test("RuntimeV2 Sink：writeFile=false 不落盘、format=json 格式化、append/timestamped 模式与安全附件导出", async () => {
  const ws = mkTempDir("calcite-sink-test-");
  try {
    // 准备真实工作区图片与受保护内部文件
    mkdirSync(join(ws, "inputs"), { recursive: true });
    writeFileSync(join(ws, "inputs", "hero.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
    mkdirSync(join(ws, ".git"), { recursive: true });
    writeFileSync(join(ws, ".git", "HEAD"), "ref: refs/heads/main\n");

    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const factory = new DefaultExecutorFactoryV2();
    const fixedNow = new Date(2026, 11, 8, 9, 5, 7).getTime(); // 20261208-090507

    const runSingleSink = async (
      graphId: string,
      sourceContent: string,
      sinkOverrides: Partial<NodeConfig>,
      artifacts: MemoryArtifactStore,
      attachments?: MediaAttachment[],
    ) => {
      const topo = makeTopology(
        graphId,
        {
          src: {
            uid: "src",
            prefabId: "builtin:source-task",
            primitive: "source",
            overrides: {
              source: {
                active: true,
                defaultContent: sourceContent,
                ...(attachments ? { attachments } : {}),
              },
            },
            lifecycle: "active",
            execMode: "active",
          },
          out: {
            uid: "out",
            prefabId: "builtin:sink-artifact",
            primitive: "sink",
            overrides: sinkOverrides,
            lifecycle: "active",
            execMode: "active",
          },
        },
        {
          e1: { id: "e1", from: "src", to: "out", kind: "required", enabled: true },
        },
      );
      const rt = new MessageFlowRuntimeV2({
        topology: topo,
        prefabs,
        archive,
        executors: factory,
        artifacts,
        now: () => fixedNow,
      });
      return rt.run({ graphId, branchId: "main", target: { mode: "full" } });
    };

    // 1a. writeFile: false -> 仅画布预览，不落盘
    const storeNoWrite = new MemoryArtifactStore();
    const rNoWrite = await runSingleSink(
      "g-sink-nowrite",
      "preview only",
      { sink: { outputPath: "out/preview.md", writeFile: false } },
      storeNoWrite,
    );
    assert.equal(rNoWrite.status, "completed");
    assert.equal(rNoWrite.outputs.out, "preview only");
    assert.equal(storeNoWrite.files.size, 0);

    // 1b. format: "json"（非 JSON 文本自动信封序列化）
    const storeJsonEnv = new MemoryArtifactStore();
    const rJsonEnv = await runSingleSink(
      "g-sink-json-env",
      "hello markdown",
      { sink: { outputPath: "out/result.json", writeFile: true, format: "json" } },
      storeJsonEnv,
    );
    assert.equal(rJsonEnv.status, "completed");
    const envRaw = storeJsonEnv.files.get("out/result.json")?.content;
    assert.ok(envRaw);
    const envParsed = JSON.parse(envRaw);
    assert.equal(envParsed.content, "hello markdown");
    assert.equal(envParsed.producedAt, new Date(fixedNow).toISOString());

    // 1c. format: "json"（已是合法 JSON 时美化缩进）
    const storeJsonPretty = new MemoryArtifactStore();
    await runSingleSink(
      "g-sink-json-pretty",
      `{"a":1,"b":[2,3]}`,
      { sink: { outputPath: "out/pretty.json", writeFile: true, format: "json" } },
      storeJsonPretty,
    );
    assert.equal(
      storeJsonPretty.files.get("out/pretty.json")?.content,
      JSON.stringify({ a: 1, b: [2, 3] }, null, 2),
    );

    // 1d. writeMode: "append"
    const storeAppend = new MemoryArtifactStore();
    await storeAppend.write({ path: "out/log.md", content: "first section" });
    await runSingleSink(
      "g-sink-append",
      "second section",
      { sink: { outputPath: "out/log.md", writeFile: true, writeMode: "append" } },
      storeAppend,
    );
    assert.equal(
      storeAppend.files.get("out/log.md")?.content,
      "first section\n\n---\n\nsecond section",
    );

    // 1e. writeMode: "timestamped" + exportAttachments: true（安全拷贝工作区图片，拦截穿越/.git/虚路径）
    const storeTs = new MemoryArtifactStore();
    const rTs = await runSingleSink(
      "g-sink-ts",
      "# 带图交付报告",
      {
        sink: {
          outputPath: "deliverables/report.md",
          writeFile: true,
          writeMode: "timestamped",
          exportAttachments: true,
        },
      },
      storeTs,
      [
        { id: "a1", kind: "image", uri: "inputs/hero.png", mimeType: "image/png", name: "hero.png" },
        { id: "a2", kind: "file", uri: ".git/HEAD", mimeType: "text/plain", name: "HEAD" },
        { id: "a3", kind: "file", uri: "../../etc/passwd", mimeType: "text/plain", name: "passwd" },
        { id: "a4", kind: "image", uri: "mount://virtual/missing.png", mimeType: "image/png" },
      ],
    );
    assert.equal(rTs.status, "completed");
    assert.ok(storeTs.files.has("deliverables/report-20261208-090507.md"));
    assert.equal(existsSync(join(ws, "deliverables", "assets", "hero.png")), true);
    assert.equal(existsSync(join(ws, "deliverables", "assets", "HEAD")), false);
    assert.equal(existsSync(join(ws, "deliverables", "assets", "passwd")), false);
    const writtenEvt = rTs.events.find((e) => e.type === "artifact_written");
    assert.ok(writtenEvt);
    assert.deepEqual(writtenEvt.data?.exportedAttachments, ["deliverables/assets/hero.png"]);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────
// 2. BundleOpsNodeExecutor：pack / unpack / switch
// ─────────────────────────────────────────────────────────────

test("BundleOpsNodeExecutor：pack(packet/collection)、unpack(by_type/by_field) 与 switch 条件分流", async () => {
  const ws = mkTempDir("calcite-bundle-test-");
  try {
    const factory = new DefaultExecutorFactoryV2();
    const ctx: ExecutorCreateContextV2 = {
      workspaceDir: ws,
      graphId: "g-bundle",
      runId: "r-bundle",
      branchId: "main",
    };

    // 2a. pack (packet)
    const packPlan = makeCompiledNode(ws, "pack1", "builtin:bundle-pack", {
      bundleOps: { mode: "pack", packStrategy: "packet" },
    });
    assert.equal(resolveNodeClass(packPlan.primitive, packPlan.config), "bundle_ops");
    const packExec = await factory.create(packPlan, ctx);
    assert.ok(packExec instanceof BundleOpsNodeExecutor);

    const imgAtt: MediaAttachment = {
      id: "img1",
      kind: "image",
      uri: "inputs/pic.png",
      mimeType: "image/png",
      name: "pic.png",
    };
    const packRes = await packExec.execute({
      node: packPlan,
      input: "文案内容",
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
      attachments: [imgAtt],
      portInputs: {
        item_1: [{ fromNodeUid: "n1", content: "文案内容", dataType: "text" }],
        item_2: [{ fromNodeUid: "n2", content: "配图说明", dataType: "image", attachments: [imgAtt] }],
      },
    });
    assert.equal(packRes.error, undefined);
    assert.equal(packRes.bundleItems?.length, 2);
    assert.equal(packRes.attachments?.length, 1);
    assert.equal(packRes.portOutputs?.bundle?.dataType, "bundle");
    assert.equal(packRes.portOutputs?.bundle?.bundleItems?.length, 2);

    // 2b. pack (collection)
    const colPlan = makeCompiledNode(ws, "pack2", "builtin:bundle-pack", {
      bundleOps: { mode: "pack", packStrategy: "collection" },
    });
    const colExec = new BundleOpsNodeExecutor(colPlan);
    const colRes = await colExec.execute({
      node: colPlan,
      input: "a\nb",
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
      portInputs: {
        item_1: [
          { fromNodeUid: "n1", content: "段落 1", dataType: "text" },
          { fromNodeUid: "n2", content: "段落 2", dataType: "text" },
        ],
      },
    });
    assert.equal(colRes.bundleItems?.length, 2);
    assert.equal(colRes.portOutputs?.bundle?.dataType, "text");

    // 2c. unpack (by_type)
    const unpackTypePlan = makeCompiledNode(ws, "unpack1", "builtin:bundle-unpack", {
      bundleOps: { mode: "unpack", unpackStrategy: "by_type" },
    });
    const unpackTypeExec = await factory.create(unpackTypePlan, ctx);
    const docAtt: MediaAttachment = {
      id: "doc1",
      kind: "file",
      uri: "docs/spec.pdf",
      mimeType: "application/pdf",
      name: "spec.pdf",
    };
    const unpackTypeRes = await unpackTypeExec.execute({
      node: unpackTypePlan,
      input: "",
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
      bundleItems: [
        ...(packRes.bundleItems ?? []),
        { id: "f1", label: "规格书", dataType: "document", content: "PDF 正文", attachments: [docAtt] },
      ],
    });
    assert.equal(unpackTypeRes.error, undefined);
    assert.match(unpackTypeRes.portOutputs?.text?.content ?? "", /文案内容/);
    assert.equal(unpackTypeRes.portOutputs?.image?.attachments?.[0]?.uri, "inputs/pic.png");
    assert.equal(unpackTypeRes.portOutputs?.file?.attachments?.[0]?.uri, "docs/spec.pdf");

    // 2d. unpack (by_field)
    const unpackFieldPlan = makeCompiledNode(ws, "unpack2", "builtin:bundle-unpack", {
      bundleOps: { mode: "unpack", unpackStrategy: "by_field", unpackFields: ["title", "meta.score"] },
    });
    const unpackFieldExec = new BundleOpsNodeExecutor(unpackFieldPlan);
    const unpackFieldRes = await unpackFieldExec.execute({
      node: unpackFieldPlan,
      input: JSON.stringify({ title: "方解石报告", meta: { score: 98 } }),
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
    });
    assert.equal(unpackFieldRes.error, undefined);
    assert.equal(unpackFieldRes.portOutputs?.title?.content, "方解石报告");
    assert.equal(unpackFieldRes.portOutputs?.["meta.score"]?.content, "98");

    // 2e. switch（关键词 + data_type + default 兜底）
    const switchPlan = makeCompiledNode(ws, "sw1", "builtin:bundle-switch", {
      bundleOps: {
        mode: "switch",
        defaultPortId: "default",
        rules: [
          { id: "r1", label: "紧急关键词", portId: "branch_a", matchType: "contains", value: "URGENT" },
          { id: "r2", label: "图像模态", portId: "branch_b", matchType: "data_type", value: "image" },
        ],
      },
    });
    const switchExec = await factory.create(switchPlan, ctx);

    const sw1 = await switchExec.execute({
      node: switchPlan,
      input: "URGENT: fix pipeline",
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
    });
    assert.equal(sw1.route, "branch_a");
    assert.deepEqual(Object.keys(sw1.portOutputs ?? {}), ["branch_a"]);

    const sw2 = await switchExec.execute({
      node: switchPlan,
      input: "render frame",
      entry: 2,
      blackboardSlice: {},
      cwd: ws,
      attachments: [imgAtt],
    });
    assert.equal(sw2.route, "branch_b");
    assert.deepEqual(Object.keys(sw2.portOutputs ?? {}), ["branch_b"]);

    const sw3 = await switchExec.execute({
      node: switchPlan,
      input: "ordinary message",
      entry: 3,
      blackboardSlice: {},
      cwd: ws,
    });
    assert.equal(sw3.route, "default");
    assert.deepEqual(Object.keys(sw3.portOutputs ?? {}), ["default"]);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────
// 3. KnowledgeNodeExecutor：RAG / 错题本回写 / 目录索引 / 沙箱阻断
// ─────────────────────────────────────────────────────────────

test("KnowledgeNodeExecutor：RAG Top-K、错题本持久回写与检索、目录索引及沙箱拦截 .git/agentDir", async () => {
  const ws = mkTempDir("calcite-knowledge-ws-");
  const fakeAgentDir = mkTempDir("calcite-knowledge-agent-");
  try {
    mkdirSync(join(ws, "docs"), { recursive: true });
    writeFileSync(join(ws, "docs", "deploy.md"), "# 部署手册\n使用 pnpm build 和 docker compose 部署方解石。\n");
    writeFileSync(join(ws, "docs", "billing.md"), "# 计费说明\nToken 成本估算与预算熔断规则。\n");
    writeFileSync(join(ws, "docs", "ui.md"), "# 画布交互\n节点连线与多端口配色方案。\n");
    mkdirSync(join(ws, ".git"), { recursive: true });
    writeFileSync(join(ws, ".git", "config"), "[core]\n");
    writeFileSync(join(fakeAgentDir, "auth.json"), `{"secret":"do-not-read"}`);

    const factory = new DefaultExecutorFactoryV2({ agentDir: fakeAgentDir });
    const ctx: ExecutorCreateContextV2 = {
      workspaceDir: ws,
      graphId: "g-kb",
      runId: "r-kb",
      branchId: "main",
    };

    // 3a. RAG 关键词 Top-K 检索
    const ragPlan = makeCompiledNode(ws, "kb_rag", "builtin:knowledge-rag", {
      knowledge: {
        storeKind: "rag",
        sourceDirs: ["docs"],
        topK: 1,
        retrievalMode: "keyword",
        allowWriteBack: false,
      },
    });
    const ragExec = await factory.create(ragPlan, ctx);
    assert.ok(ragExec instanceof KnowledgeNodeExecutor);
    const ragRes = await ragExec.execute({
      node: ragPlan,
      input: "docker 部署",
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
    });
    assert.equal(ragRes.error, undefined);
    assert.match(ragRes.content, /deploy\.md/);
    assert.doesNotMatch(ragRes.content, /billing\.md/);

    // 3b. mistake_book 持久回写 + 下次检索命中
    const mbPlan = makeCompiledNode(ws, "kb_mb", "builtin:knowledge-memory", {
      knowledge: {
        storeKind: "mistake_book",
        storagePath: ".calcite/knowledge/mistakes.json",
        topK: 5,
        retrievalMode: "keyword",
        allowWriteBack: true,
      },
    });
    const mbExec = await factory.create(mbPlan, ctx);
    const writeRes = await mbExec.execute({
      node: mbPlan,
      input: "Windows 路径分隔符错题\n避坑规则：统一使用 path.join 与规范化正斜杠比较",
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
    });
    assert.equal(writeRes.error, undefined);
    assert.equal(existsSync(join(ws, ".calcite", "knowledge", "mistakes.json")), true);
    assert.match(writeRes.content, /避坑规则：统一使用 path\.join/);

    // 新实例只读检索刚落盘的错题
    const mbReadPlan = makeCompiledNode(ws, "kb_mb_read", "builtin:knowledge-memory", {
      knowledge: {
        storeKind: "mistake_book",
        storagePath: ".calcite/knowledge/mistakes.json",
        topK: 5,
        retrievalMode: "keyword",
        allowWriteBack: false,
      },
    });
    const mbReadRes = await new KnowledgeNodeExecutor(mbReadPlan, { agentDir: fakeAgentDir }).execute({
      node: mbReadPlan,
      input: "Windows 路径",
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
    });
    assert.equal(mbReadRes.error, undefined);
    assert.match(mbReadRes.content, /Windows 路径分隔符错题/);

    // 3c. workspace_dir 目录索引（自动跳过 .git / .calcite）
    const dirPlan = makeCompiledNode(ws, "kb_dir", "builtin:knowledge-dir", {
      knowledge: { storeKind: "workspace_dir", sourceDirs: ["."], topK: 20 },
    });
    const dirRes = await (await factory.create(dirPlan, ctx)).execute({
      node: dirPlan,
      input: "",
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
    });
    assert.equal(dirRes.error, undefined);
    assert.match(dirRes.content, /docs\/deploy\.md/);
    assert.doesNotMatch(dirRes.content, /\.git/);
    assert.doesNotMatch(dirRes.content, /\.calcite/);

    // 3d. 沙箱强制阻断 .git 与 agentDir
    const gitBlockedPlan = makeCompiledNode(ws, "kb_git", "builtin:knowledge-rag", {
      knowledge: { storeKind: "rag", sourceDirs: [".git"] },
    });
    const gitBlocked = await (await factory.create(gitBlockedPlan, ctx)).execute({
      node: gitBlockedPlan,
      input: "core",
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
    });
    assert.ok(gitBlocked.error);
    assert.match(gitBlocked.error, /安全围栏拦截/);

    const agentBlockedPlan = makeCompiledNode(ws, "kb_agent", "builtin:knowledge-rag", {
      knowledge: { storeKind: "rag", sourceDirs: [fakeAgentDir] },
    });
    const agentBlocked = await (await factory.create(agentBlockedPlan, ctx)).execute({
      node: agentBlockedPlan,
      input: "secret",
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
    });
    assert.ok(agentBlocked.error);
    assert.match(agentBlocked.error, /安全围栏拦截/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(fakeAgentDir, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────
// 4. CompareJudgeExecutor：多候选择优（仅放行胜出者）+ REJECT 路径
// ─────────────────────────────────────────────────────────────

test("CompareJudgeExecutor：通过 askGate 仅放行胜出候选内容与附件，并支持全部重做 REJECT 回流", async () => {
  const ws = mkTempDir("calcite-compare-test-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const attA: MediaAttachment = { id: "a", kind: "image", uri: "out/a.png", mimeType: "image/png" };
    const attB: MediaAttachment = { id: "b", kind: "image", uri: "out/b.png", mimeType: "image/png" };

    // 4a. 通过 RuntimeV2 端到端验证：两个分支汇入 CompareJudge，人工选中方案 B，sink 仅收到方案 B 的内容与附件
    const receivedGates: GateRequest[] = [];
    const supervisor: RuntimeV2Supervisor = {
      ask: async () => "ok",
      askGate: async (req): Promise<GateDecision> => {
        receivedGates.push(req);
        return {
          requestId: req.id,
          action: "route",
          route: "方案 B",
          decidedAt: Date.now(),
        };
      },
    };

    const topo = makeTopology(
      "g-compare-pass",
      {
        srcA: {
          uid: "srcA",
          prefabId: "builtin:source-media",
          primitive: "source",
          overrides: { source: { active: true, defaultContent: "候选方案 A 内容", attachments: [attA] } },
          lifecycle: "active",
          execMode: "active",
        },
        srcB: {
          uid: "srcB",
          prefabId: "builtin:source-media",
          primitive: "source",
          overrides: { source: { active: true, defaultContent: "候选方案 B 胜出内容", attachments: [attB] } },
          lifecycle: "active",
          execMode: "active",
        },
        cmp: {
          uid: "cmp",
          prefabId: "builtin:judge-compare",
          primitive: "judge",
          overrides: {},
          lifecycle: "active",
          execMode: "active",
        },
        sink: {
          uid: "sink",
          prefabId: "builtin:sink-preview",
          primitive: "sink",
          overrides: { sink: { writeFile: false } },
          lifecycle: "active",
          execMode: "active",
        },
      },
      {
        eA: { id: "eA", from: "srcA", to: "cmp", toPort: "cand_a", kind: "required", enabled: true },
        eB: { id: "eB", from: "srcB", to: "cmp", toPort: "cand_b", kind: "required", enabled: true },
        eOut: { id: "eOut", from: "cmp", fromPort: "pass", to: "sink", kind: "required", enabled: true },
      },
    );

    const factory = new DefaultExecutorFactoryV2();
    const rt = new MessageFlowRuntimeV2({
      topology: topo,
      prefabs,
      archive,
      executors: factory,
      supervisor,
    });
    const report = await rt.run({ graphId: "g-compare-pass", branchId: "main", target: { mode: "full" } });
    assert.equal(report.status, "completed");
    assert.equal(receivedGates.length, 1);
    assert.deepEqual(receivedGates[0]!.options, ["方案 A", "方案 B", COMPARE_REJECT_OPTION]);
    // 关键断言：下游 sink 只拿到胜出方案 B，绝不混入方案 A
    assert.equal(report.outputs.sink, "候选方案 B 胜出内容");
    const sinkEntry = archive.getEntry("g-compare-pass", "main", "sink", 1);
    assert.deepEqual(
      sinkEntry?.output.attachments?.map((x) => x.uri),
      ["out/b.png"],
    );

    // 4b. REJECT 路径（直接选择 "全部重做 (REJECT)"）
    const cmpPlan = makeCompiledNode(ws, "cmp2", "builtin:judge-compare");
    const cmpExec = new CompareJudgeExecutor(cmpPlan, {
      workspaceDir: ws,
      graphId: "g-cmp-rej",
      runId: "r-cmp-rej",
      branchId: "main",
    });
    const rejRes = await cmpExec.execute({
      node: cmpPlan,
      input: "",
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
      portInputs: {
        cand_a: [{ fromNodeUid: "a", content: "草稿 A", attachments: [attA] }],
        cand_b: [{ fromNodeUid: "b", content: "草稿 B", attachments: [attB] }],
      },
      hooks: {
        askGate: async (req) => ({
          requestId: req.id,
          action: "route",
          route: COMPARE_REJECT_OPTION,
          reason: "风格均不符合品牌调性",
          decidedAt: Date.now(),
        }),
      },
    });
    assert.equal(rejRes.verdict, "REJECT");
    assert.equal(rejRes.route, "reject");
    assert.equal(rejRes.reason, "风格均不符合品牌调性");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────
// 5. RuntimeV2 verifier.quotaLoop：累计 3 份达标成果后合包放行
// ─────────────────────────────────────────────────────────────

test("RuntimeV2 verifier.quotaLoop：自动回流补产 3 轮，凑齐 targetCount=3 后以 bundleItems 交付下游", async () => {
  const ws = mkTempDir("calcite-quota-test-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    let produceCount = 0;

    const customFactory: ExecutorFactoryV2 = {
      async create(node: CompiledNodePlan): Promise<NodeExecutorV2> {
        if (node.uid === "producer") {
          return {
            nodeUid: node.uid,
            async execute(): Promise<NodeResultV2> {
              produceCount += 1;
              return {
                content: `合规海报方案 #${produceCount}`,
                attachments: [
                  {
                    id: `poster-${produceCount}`,
                    kind: "image",
                    uri: `outputs/poster-${produceCount}.png`,
                    mimeType: "image/png",
                  },
                ],
              };
            },
            async reset() {},
            refresh() {},
            dispose() {},
          };
        }
        if (node.uid === "judge") {
          return {
            nodeUid: node.uid,
            async execute(): Promise<NodeResultV2> {
              return {
                content: "审核通过",
                verdict: "PASS",
                route: "pass",
                reason: "满足全部质量标准",
              };
            },
            async reset() {},
            refresh() {},
            dispose() {},
          };
        }
        return new DefaultExecutorFactoryV2().create(node, {
          workspaceDir: ws,
          graphId: "g-quota",
          runId: "r-quota",
          branchId: "main",
        });
      },
    };

    const topo = makeTopology(
      "g-quota",
      {
        src: {
          uid: "src",
          prefabId: "builtin:source-task",
          primitive: "source",
          overrides: { source: { active: true, defaultContent: "产出 3 张品牌海报" } },
          lifecycle: "active",
          execMode: "active",
        },
        producer: {
          uid: "producer",
          prefabId: "builtin:engineer",
          primitive: "worker",
          overrides: { snapshotBeforeRun: false },
          lifecycle: "active",
          execMode: "active",
        },
        judge: {
          uid: "judge",
          prefabId: "builtin:inspector",
          primitive: "judge",
          overrides: {
            outputContract: { mode: "verdict" },
            verifier: {
              mode: "ai_verify",
              quotaLoop: {
                enabled: true,
                targetCount: 3,
                maxRounds: 5,
                refillPrompt: "请继续产出不重复的新海报",
              },
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        sink: {
          uid: "sink",
          prefabId: "builtin:sink-preview",
          primitive: "sink",
          overrides: { sink: { writeFile: false } },
          lifecycle: "active",
          execMode: "active",
        },
      },
      {
        e1: { id: "e1", from: "src", to: "producer", kind: "required", enabled: true },
        e2: { id: "e2", from: "producer", to: "judge", kind: "required", enabled: true },
        eRej: { id: "eRej", from: "judge", to: "producer", kind: "reject", enabled: true },
        ePass: { id: "ePass", from: "judge", to: "sink", kind: "required", enabled: true },
      },
    );

    const rt = new MessageFlowRuntimeV2({
      topology: topo,
      prefabs,
      archive,
      executors: customFactory,
    });
    const report = await rt.run({ graphId: "g-quota", branchId: "main", target: { mode: "full" } });
    assert.equal(report.status, "completed");
    assert.equal(produceCount, 3);
    assert.match(report.outputs.sink ?? "", /=== 达标成果 #1 ===/);
    assert.match(report.outputs.sink ?? "", /=== 达标成果 #2 ===/);
    assert.match(report.outputs.sink ?? "", /=== 达标成果 #3 ===/);

    const sinkEntry = archive.getEntry("g-quota", "main", "sink", 1);
    assert.equal(sinkEntry?.output.bundleItems?.length, 3);
    assert.deepEqual(
      sinkEntry?.output.attachments?.map((a) => a.uri),
      ["outputs/poster-1.png", "outputs/poster-2.png", "outputs/poster-3.png"],
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────
// 6. MediaGenNodeExecutor：连线 mount:// 参考图免 mountGrants + 注入回调/结构化降级
// ─────────────────────────────────────────────────────────────

test("MediaGenNodeExecutor：支持连线 mount:// 参考图免 mountGrants 校验，并支持注入生成回调与无回调结构化输出", async () => {
  const ws = mkTempDir("calcite-mediagen-ws-");
  const extMount = mkTempDir("calcite-mediagen-ext-");
  try {
    const refImgPath = join(extMount, "ref.png");
    writeFileSync(refImgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const resolveMountUri = (uri: string): string | undefined => {
      if (uri === "mount://photos/ref.png") return refImgPath;
      return undefined;
    };

    const captured: MediaGenInvocation[] = [];
    const factory = new DefaultExecutorFactoryV2({
      resolveMountUri,
      mediaGenerator: async (inv) => {
        captured.push(inv);
        return {
          summary: "成功生成 2 张赛博朋克概念图",
          attachments: [
            { id: "gen-1", kind: "image", uri: "outputs/images/cyber-1.png", mimeType: "image/png", name: "cyber-1.png" },
            { id: "gen-2", kind: "image", uri: "outputs/images/cyber-2.png", mimeType: "image/png", name: "cyber-2.png" },
          ],
        };
      },
    });

    const imgPlan = makeCompiledNode(ws, "draw1", "builtin:media-image", {
      mediaGen: {
        kind: "image",
        prompt: "赛博朋克霓虹雨夜",
        negativePrompt: "模糊, 水印",
        aspectRatio: "16:9",
        resolution: "1920x1080",
        count: 2,
        seed: 42,
        referenceRole: "style",
        outputDir: "outputs/images",
      },
    });
    assert.equal(resolveNodeClass(imgPlan.primitive, imgPlan.config), "media_image");

    const ctx: ExecutorCreateContextV2 = {
      workspaceDir: ws,
      graphId: "g-media",
      runId: "r-media",
      branchId: "main",
    };
    const exec = await factory.create(imgPlan, ctx);
    assert.ok(exec instanceof MediaGenNodeExecutor);

    // 注意：此处刻意不传 mountGrants，仅凭连线传入的 mount:// 附件走 allowedReadFiles 最小权限放行
    const res = await exec.execute({
      node: imgPlan,
      input: "镜头仰拍，电影级打光",
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
      portInputs: {
        prompt: [{ fromNodeUid: "p1", content: "镜头仰拍，电影级打光", dataType: "text" }],
        ref_image: [
          {
            fromNodeUid: "s1",
            content: "",
            dataType: "image",
            attachments: [
              { id: "r1", kind: "image", uri: "mount://photos/ref.png", mimeType: "image/png", name: "ref.png" },
            ],
          },
        ],
      },
    });
    assert.equal(res.error, undefined);
    assert.equal(captured.length, 1);
    assert.match(captured[0]!.prompt, /赛博朋克霓虹雨夜/);
    assert.match(captured[0]!.prompt, /镜头仰拍/);
    assert.equal(captured[0]!.negativePrompt, "模糊, 水印");
    assert.equal(captured[0]!.seed, 42);
    assert.equal(captured[0]!.references.length, 1);
    assert.equal(captured[0]!.references[0]!.uri, "mount://photos/ref.png");
    assert.equal(captured[0]!.references[0]!.role, "style");
    assert.equal(res.attachments?.length, 2);
    assert.match(res.content, /cyber-1\.png/);

    // 无 mediaGenerator 注入时，返回清晰的结构化创作规格且零崩溃
    const passiveFactory = new DefaultExecutorFactoryV2({ resolveMountUri });
    const passiveExec = await passiveFactory.create(imgPlan, ctx);
    const passiveRes = await passiveExec.execute({
      node: imgPlan,
      input: "静物写生",
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
    });
    assert.equal(passiveRes.error, undefined);
    assert.equal(passiveRes.verdict, "PASS");
    assert.match(passiveRes.content, /ready_for_media_provider/);
    assert.match(passiveRes.content, /静物写生/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(extMount, { recursive: true, force: true });
  }
});

test("MediaGenNodeExecutor：prompt 端口重复边/同文上游去重，不同上游与单边现状保持", async () => {
  const ws = mkTempDir("calcite-mediagen-dedup-ws-");
  try {
    const captured: string[] = [];
    const plan = makeCompiledNode(ws, "dedup_draw", "builtin:media-image", {
      mediaGen: { kind: "image", prompt: "统一画面描述", count: 1 },
    });
    const exec = new MediaGenNodeExecutor(plan, {
      mediaGenerator: async (inv) => {
        captured.push(inv.prompt);
        return { attachments: [] };
      },
    });
    const run = async (
      portInputs?: NonNullable<NodeRequestV2["portInputs"]>,
      input = "回退输入",
    ): Promise<void> => {
      const res = await exec.execute({
        node: plan,
        input,
        entry: 1,
        blackboardSlice: {},
        cwd: ws,
        ...(portInputs !== undefined ? { portInputs } : {}),
      });
      assert.equal(res.error, undefined);
    };

    // 1) 两条同源边（内容相同）：只保留节点自身 prompt 一次。
    await run({
      prompt: [
        { fromNodeUid: "src_prompt", fromPort: "required", content: "统一画面描述", dataType: "text" },
        { fromNodeUid: "src_prompt", content: " 统一画面描述 ", dataType: "text" },
      ],
    });
    assert.equal(captured.at(-1), "统一画面描述");

    // 2) 单边且上游与节点 prompt 相同：仍只发 1 份（现状保持）。
    await run({
      prompt: [{ fromNodeUid: "src_prompt", content: "统一画面描述", dataType: "text" }],
    });
    assert.equal(captured.at(-1), "统一画面描述");

    // 3) 两个不同上游 + 节点 prompt：三段不同文本各 1 份，顺序确定。
    await run({
      prompt: [
        { fromNodeUid: "p1", content: "上游 A", dataType: "text" },
        { fromNodeUid: "p2", content: "上游 B", dataType: "text" },
        { fromNodeUid: "p1", content: "上游 A", dataType: "text" },
      ],
    });
    assert.equal(captured.at(-1), "统一画面描述\n\n上游 A\n\n上游 B");

    // 4) 无 portInputs 时沿用 input 回退合并。
    await run(undefined, "回退输入");
    assert.equal(captured.at(-1), "统一画面描述\n\n回退输入");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
