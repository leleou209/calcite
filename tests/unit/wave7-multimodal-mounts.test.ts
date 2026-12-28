/**
 * Wave 7 · Track A：多模态契约、内置素材预制件与 Pi 图文注入（W7-1）。
 *
 * 覆盖任务单 6 项交付的验收：
 * - 3 个新内置预制件加载与默认配置；原 11 件 ID 不变；
 * - computeInputHash 无附件字节级不变 + 有附件变化标脏；
 * - runtime-v2 source → worker 附件透传 / 按 uri 去重 / mountGrants 透传；
 * - resolveImageAttachments 真实 PNG → base64、超限 / 非图片降级、路径穿越拦截；
 * - PiNodeExecutorV2 图片注入与不支持图片参数时的安全降级；
 * - model-service 透出 input 模态数组。
 *
 * —— 小P-A（Wave 7 Track A）
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type CompiledNodePlan,
  type EdgeDefV2,
  type ExecutorCreateContextV2,
  type ExecutorFactoryV2,
  type GraphTopologyDef,
  type MediaAttachment,
  type NodeExecutorV2,
  type NodeInstanceDef,
  type NodeRequestV2,
  type NodeResultV2,
  type RunInvocation,
} from "@calcite/contract";
import { BUILTIN_PREFABS, PrefabRegistry } from "@calcite/prefab";
import { SlotArchiveStore, StalenessEngine } from "@calcite/archive";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";
import {
  CalciteModelService,
  MAX_IMAGE_ATTACHMENT_BYTES,
  PiNodeExecutorV2,
  resolveImageAttachments,
  type PiSessionLike,
} from "@calcite/node-agent";

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** 1×1 PNG（真实magic bytes，可验证 base64 往返）。 */
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function attachment(partial: Partial<MediaAttachment> & { uri: string }): MediaAttachment {
  return {
    id: partial.uri,
    kind: "image",
    mimeType: "image/png",
    ...partial,
  };
}

// ═══════════════════════════════════════════════════════════
// 1. 内置多模态预制件
// ═══════════════════════════════════════════════════════════

test("W7-1：新增 3 个内置多模态预制件且默认配置精确，原 11 件 ID 不变", () => {
  const ws = tmp("calcite-w7-prefab-");
  try {
    const registry = new PrefabRegistry({ workspaceDir: ws });
    registry.loadAll();
    assert.ok(registry.list().length >= 14, `内置预制件数量不应少于 14，实得 ${registry.list().length}`);

    const media = registry.get("builtin:source-media")!;
    assert.equal(media.primitive, "source");
    assert.equal(media.category, "boundary");
    assert.equal(media.name, "参考图 / 媒体素材");
    assert.equal(media.icon, "image");
    assert.deepEqual(media.defaults, {
      label: "参考图素材",
      persona: "",
      toolMode: "none",
      tools: [],
      source: { active: true, mode: "media", attachments: [] },
    });

    const text = registry.get("builtin:source-text")!;
    assert.equal(text.primitive, "source");
    assert.equal(text.category, "boundary");
    assert.equal(text.name, "文本 / 片段素材");
    assert.equal(text.icon, "file-text");
    assert.deepEqual(text.defaults, {
      label: "文本素材",
      persona: "",
      toolMode: "none",
      tools: [],
      source: { active: true, mode: "text", defaultContent: "" },
    });

    const preview = registry.get("builtin:sink-preview")!;
    assert.equal(preview.primitive, "sink");
    assert.equal(preview.category, "boundary");
    assert.equal(preview.name, "画布预览卡");
    assert.equal(preview.icon, "eye");
    assert.deepEqual(preview.defaults, {
      label: "画布预览卡",
      persona: "",
      toolMode: "none",
      tools: [],
      sink: { previewMode: "markdown", writeFile: false, format: "markdown" },
    });

    // 原 11 个内置件 ID 与语义零变动。
    const expectedOriginal = [
      "builtin:source-task",
      "builtin:assistant-spec",
      "builtin:planner",
      "builtin:reader",
      "builtin:engineer",
      "builtin:inspector",
      "builtin:router",
      "builtin:script-test",
      "builtin:gate-approve",
      "builtin:sink-artifact",
      "builtin:agent",
    ];
    for (const id of expectedOriginal) {
      assert.ok(registry.get(id), `原内置件 ${id} 必须保留`);
    }
    assert.ok(BUILTIN_PREFABS.length >= 14, `内置预制件不应少于 14 件，实得 ${BUILTIN_PREFABS.length}`);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════
// 2. computeInputHash 附件敏感性
// ═══════════════════════════════════════════════════════════

test("W7-1：computeInputHash 无附件字节级不变，有附件变化标脏且规范化排序", () => {
  const inputs = {
    e1: { fromNodeUid: "a", fromEntry: 1, edgeKind: "required" as const, content: "hello" },
  };
  const bb = { spec: 2 };

  const baseline = StalenessEngine.computeInputHash(inputs, bb);
  const explicitEmpty = StalenessEngine.computeInputHash(inputs, bb, []);
  const explicitUndef = StalenessEngine.computeInputHash(inputs, bb, undefined);
  assert.equal(explicitEmpty, baseline, "空附件数组必须与旧版字节级一致");
  assert.equal(explicitUndef, baseline, "undefined 附件必须与旧版字节级一致");

  const withImage = StalenessEngine.computeInputHash(inputs, bb, [
    attachment({ id: "1", uri: "mount://m/a.png", sha256: "abc" }),
  ]);
  assert.notEqual(withImage, baseline, "有附件必须改变入边哈希（标脏）");

  // sha256 变化 → 哈希变化。
  const changedSha = StalenessEngine.computeInputHash(inputs, bb, [
    attachment({ id: "1", uri: "mount://m/a.png", sha256: "def" }),
  ]);
  assert.notEqual(changedSha, withImage);

  // 缺 sha256 规范化记空串。
  const noSha = StalenessEngine.computeInputHash(inputs, bb, [
    attachment({ id: "1", uri: "mount://m/a.png" }),
  ]);
  const emptySha = StalenessEngine.computeInputHash(inputs, bb, [
    attachment({ id: "1", uri: "mount://m/a.png", sha256: "" }),
  ]);
  assert.equal(noSha, emptySha);

  // 顺序无关：规范化按 uri 排序。
  const listA = [
    attachment({ id: "1", uri: "mount://m/a.png", sha256: "a" }),
    attachment({ id: "2", uri: "mount://m/b.png", sha256: "b" }),
  ];
  const listB = [listA[1], listA[0]];
  assert.equal(
    StalenessEngine.computeInputHash(inputs, bb, listA),
    StalenessEngine.computeInputHash(inputs, bb, listB),
  );
});

// ═══════════════════════════════════════════════════════════
// 3. runtime-v2 附件透传 / 去重 / mountGrants
// ═══════════════════════════════════════════════════════════

type Handler = (req: NodeRequestV2) => NodeResultV2 | Promise<NodeResultV2>;

class MockFactory implements ExecutorFactoryV2 {
  readonly handlers = new Map<string, Handler>();
  readonly requests = new Map<string, NodeRequestV2[]>();

  on(uid: string, handler: Handler): void {
    this.handlers.set(uid, handler);
  }

  requestsOf(uid: string): NodeRequestV2[] {
    return this.requests.get(uid) ?? [];
  }

  async create(node: CompiledNodePlan, _ctx: ExecutorCreateContextV2): Promise<NodeExecutorV2> {
    return {
      nodeUid: node.uid,
      execute: async (req: NodeRequestV2) => {
        this.requests.set(node.uid, [...(this.requests.get(node.uid) ?? []), req]);
        const handler = this.handlers.get(node.uid);
        if (!handler) throw new Error(`缺少 mock 执行器：${node.uid}`);
        return handler(req);
      },
      reset: async () => undefined,
      refresh: () => undefined,
      dispose: () => undefined,
    };
  }
}

const PRIMITIVE_OF = new Map(BUILTIN_PREFABS.map((def) => [def.id, def.primitive]));

function prefabNode(
  uid: string,
  prefabId: string,
  overrides: Partial<NodeInstanceDef["overrides"]> = {},
): NodeInstanceDef {
  return {
    uid,
    primitive: PRIMITIVE_OF.get(prefabId) ?? "worker",
    prefabId,
    syncedPrefabVersion: 1,
    overrides,
    lifecycle: "active",
    execMode: "active",
  };
}

function edge(
  id: string,
  from: string,
  to: string,
  kind: EdgeDefV2["kind"] = "required",
): EdgeDefV2 {
  return { id, from, to, kind, enabled: true };
}

function topologyOf(nodes: NodeInstanceDef[], edges: EdgeDefV2[]): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id: "g-w7",
    name: "g-w7",
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    nodes: Object.fromEntries(nodes.map((node) => [node.uid, node])),
    edges: Object.fromEntries(edges.map((item) => [item.id, item])),
  };
}

function invocation(target: RunInvocation["target"]): RunInvocation {
  return { graphId: "g-w7", branchId: "main", target };
}

interface RuntimeHarness {
  workspaceDir: string;
  prefabs: PrefabRegistry;
  archive: SlotArchiveStore;
  factory: MockFactory;
  makeRuntime(topology: GraphTopologyDef): MessageFlowRuntimeV2;
  cleanup(): void;
}

function makeHarness(): RuntimeHarness {
  const workspaceDir = tmp("calcite-w7-runtime-");
  const prefabs = new PrefabRegistry({ workspaceDir });
  prefabs.loadAll();
  const archive = new SlotArchiveStore({ workspaceDir });
  const factory = new MockFactory();
  return {
    workspaceDir,
    prefabs,
    archive,
    factory,
    makeRuntime(topology) {
      return new MessageFlowRuntimeV2({
        topology,
        prefabs,
        archive,
        executors: factory,
        now: () => 1_700_000_000_000,
      });
    },
    cleanup() {
      rmSync(workspaceDir, { recursive: true, force: true });
    },
  };
}

test("W7-1：runtime-v2 source→worker 附件透传、按 uri 去重并留档，mountGrants 透传", async () => {
  const h = makeHarness();
  try {
    const a = attachment({ id: "a", uri: "mount://m/a.png", sha256: "aaa" });
    const b = attachment({ id: "b", uri: "mount://m/b.png", sha256: "bbb" });
    const c = attachment({ id: "c", uri: "mount://m/c.png", sha256: "ccc" });

    const nodes = [
      prefabNode("s1", "builtin:source-media", {
        source: { active: true, mode: "media", defaultContent: "s1", attachments: [a, b] },
      }),
      prefabNode("s2", "builtin:source-media", {
        source: { active: true, mode: "media", defaultContent: "s2", attachments: [a, c] },
      }),
      prefabNode("w1", "builtin:engineer", {
        mountGrants: [{ alias: "m", access: "readonly", subpaths: ["assets"] }],
      }),
    ];
    const edges = [edge("e1", "s1", "w1"), edge("e2", "s2", "w1")];
    h.factory.on("w1", (req) => ({ content: `收到 ${req.attachments?.length ?? 0} 个附件` }));

    const report = await h.makeRuntime(topologyOf(nodes, edges)).run(invocation({ mode: "full" }));
    assert.equal(report.status, "completed");

    // 两个 source 的 SlotOutputPayload.attachments 均留档。
    for (const uid of ["s1", "s2"]) {
      const meta = h.archive.getSlotMeta("g-w7", "main", uid);
      assert.ok(meta.latestEntry !== undefined, `${uid} 应有留档`);
      const record = h.archive.getEntry("g-w7", "main", uid, meta.latestEntry!);
      assert.ok(record, `${uid} 留档可读`);
      assert.equal(record.output.attachments?.length, 2);
    }

    // worker 收到聚合去重后的附件（a 重复 → 只保留一份），按 uri 排序。
    const reqs = h.factory.requestsOf("w1");
    assert.equal(reqs.length, 1);
    const uris = reqs[0].attachments?.map((x) => x.uri) ?? [];
    assert.deepEqual(uris, ["mount://m/a.png", "mount://m/b.png", "mount://m/c.png"]);
    assert.equal(new Set(uris).size, uris.length, "附件必须按 uri 去重");

    // mountGrants 从 config 透传到 NodeRequestV2。
    assert.deepEqual(reqs[0].mountGrants, [
      { alias: "m", access: "readonly", subpaths: ["assets"] },
    ]);
  } finally {
    h.cleanup();
  }
});

test("W7-1：runtime-v2 无附件节点不产生 attachments 字段（向后兼容）", async () => {
  const h = makeHarness();
  try {
    const nodes = [
      prefabNode("s1", "builtin:source-task", {
        source: { active: true, supply: "infinite", defaultContent: "目标" },
      }),
      prefabNode("w1", "builtin:engineer"),
    ];
    h.factory.on("w1", (req) => ({ content: req.input }));
    const report = await h
      .makeRuntime(topologyOf(nodes, [edge("e1", "s1", "w1")]))
      .run(invocation({ mode: "full" }));
    assert.equal(report.status, "completed");
    const req = h.factory.requestsOf("w1")[0];
    assert.equal(req.attachments, undefined);
    assert.equal(req.mountGrants, undefined);
    const meta = h.archive.getSlotMeta("g-w7", "main", "s1");
    const record = h.archive.getEntry("g-w7", "main", "s1", meta.latestEntry!);
    assert.equal(record?.output.attachments, undefined);
  } finally {
    h.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════
// 4. resolveImageAttachments
// ═══════════════════════════════════════════════════════════

test("W7-1：resolveImageAttachments 读取真实 PNG 转 base64", () => {
  const ws = tmp("calcite-w7-img-");
  try {
    mkdirSync(join(ws, "assets"), { recursive: true });
    const file = join(ws, "assets", "pic.png");
    writeFileSync(file, Buffer.from(PNG_BASE64, "base64"));
    assert.ok(existsSync(file));

    const resolved = resolveImageAttachments(
      [attachment({ id: "p", uri: "assets/pic.png", name: "pic.png" })],
      ws,
    );
    assert.equal(resolved.images.length, 1);
    assert.equal(resolved.images[0].type, "image");
    assert.equal(resolved.images[0].mimeType, "image/png");
    assert.equal(resolved.images[0].data, PNG_BASE64);
    assert.deepEqual(resolved.references, []);
    assert.equal(resolved.imageReferences[0], "[附件: pic.png (assets/pic.png)]");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("W7-1：resolveImageAttachments 非图片 / 缺失 / 超 10MB 一律降级为文本引用", () => {
  const ws = tmp("calcite-w7-degrade-");
  try {
    mkdirSync(join(ws, "assets"), { recursive: true });
    // 超 10MB 图片。
    const big = join(ws, "assets", "big.png");
    writeFileSync(big, Buffer.alloc(MAX_IMAGE_ATTACHMENT_BYTES + 1, 1));

    const resolved = resolveImageAttachments(
      [
        attachment({ id: "doc", uri: "assets/doc.md", kind: "file", mimeType: "text/markdown", name: "doc.md" }),
        attachment({ id: "missing", uri: "assets/missing.png" }),
        attachment({ id: "big", uri: "assets/big.png", sizeBytes: MAX_IMAGE_ATTACHMENT_BYTES + 1 }),
      ],
      ws,
    );
    assert.equal(resolved.images.length, 0);
    assert.equal(resolved.references.length, 3);
    assert.ok(resolved.references[0].includes("[附件: doc.md (assets/doc.md)]"));
    assert.ok(resolved.references.some((r) => r.includes("missing.png")));
    assert.ok(resolved.references.some((r) => r.includes("big.png")));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("W7-1：resolveImageAttachments 拦截路径穿越 / 绝对路径，mount:// 无解析器降级", () => {
  const ws = tmp("calcite-w7-traversal-");
  try {
    // 相对穿越。
    assert.throws(
      () =>
        resolveImageAttachments(
          [attachment({ id: "x", uri: "../evil.png" })],
          ws,
        ),
      /不安全|逃出|穿越|绝对/,
    );
    // 归一后逃逸。
    assert.throws(
      () =>
        resolveImageAttachments(
          [attachment({ id: "x", uri: "sub/../../evil.png" })],
          ws,
        ),
    );
    // 绝对路径。
    assert.throws(
      () =>
        resolveImageAttachments(
          [attachment({ id: "x", uri: resolve(ws, "..", "evil.png") })],
          ws,
        ),
    );
    // mount:// 未提供解析器 → 安全降级为文本引用，绝不崩溃。
    const resolved = resolveImageAttachments(
      [attachment({ id: "m", uri: "mount://assets/pic.png" })],
      ws,
    );
    assert.equal(resolved.images.length, 0);
    assert.equal(resolved.references.length, 1);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("W7-1：resolveImageAttachments 支持 mount:// + resolveMountUri 回调", () => {
  const ws = tmp("calcite-w7-mount-");
  const mountRoot = tmp("calcite-w7-mount-root-");
  try {
    mkdirSync(join(ws, "assets"), { recursive: true });
    const mounted = join(mountRoot, "pic.png");
    writeFileSync(mounted, Buffer.from(PNG_BASE64, "base64"));

    const resolved = resolveImageAttachments(
      [attachment({ id: "m", uri: "mount://media/pic.png", name: "pic.png" })],
      ws,
      (uri) => (uri === "mount://media/pic.png" ? mounted : undefined),
    );
    assert.equal(resolved.images.length, 1);
    assert.equal(resolved.images[0].data, PNG_BASE64);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(mountRoot, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════
// 5. PiNodeExecutorV2 图片注入与安全降级
// ═══════════════════════════════════════════════════════════

function workerPlan(): CompiledNodePlan {
  return {
    uid: "w1",
    primitive: "worker",
    execMode: "active",
    config: {
      label: "w1",
      persona: "",
      toolMode: "none",
      tools: [],
      references: [],
      outputContract: { mode: "text" },
      joinPolicy: "AND",
      retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
      blackboardReads: [],
      blackboardWrites: [],
      workspaceIsolation: "shared",
      snapshotBeforeRun: false,
    },
    configHash: "hash",
    incoming: [],
    outgoing: [],
    barrierIncoming: [],
    rejectIncoming: [],
    rejectOutgoing: [],
    errorOutgoing: [],
    conditionalOutgoing: {},
  };
}

class FakeSession implements PiSessionLike {
  readonly calls: Array<{ text: string; options?: unknown }> = [];
  throwOnImages = false;

  subscribe(): () => void {
    return () => undefined;
  }

  async prompt(text: string, options?: unknown): Promise<void> {
    this.calls.push({ text, options });
    if (this.throwOnImages && (options as { images?: unknown[] } | undefined)?.images) {
      throw new Error("runner does not support images");
    }
  }

  async sendUserMessage(text: string, options?: unknown): Promise<void> {
    this.calls.push({ text, options });
  }

  async abort(): Promise<void> {
    /* noop */
  }
  dispose(): void {
    /* noop */
  }
  getLastAssistantText(): string {
    return "ok";
  }
  getSessionStats(): {
    tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
    cost: number;
  } {
    return { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, cost: 0 };
  }
}

test("W7-1：PiNodeExecutorV2 把图片传给 session.prompt 并回传附件", async () => {
  const ws = tmp("calcite-w7-exec-");
  try {
    mkdirSync(join(ws, "assets"), { recursive: true });
    writeFileSync(join(ws, "assets", "pic.png"), Buffer.from(PNG_BASE64, "base64"));
    const session = new FakeSession();
    const executor = new PiNodeExecutorV2({
      node: workerPlan(),
      ctx: { workspaceDir: ws, graphId: "g-w7", runId: "r1", branchId: "main" },
      sessionFactory: async () => session,
    });
    const req: NodeRequestV2 = {
      node: workerPlan(),
      input: "看图",
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
      attachments: [attachment({ id: "p", uri: "assets/pic.png", name: "pic.png" })],
    };
    const result = await executor.execute(req);
    assert.equal(result.error, undefined);
    assert.equal(result.content, "ok");
    assert.equal(session.calls.length, 1);
    const images = (session.calls[0].options as { images: unknown[] }).images;
    assert.equal(images.length, 1);
    assert.deepEqual(images[0], { type: "image", data: PNG_BASE64, mimeType: "image/png" });
    assert.equal(result.attachments?.length, 1, "执行器应回传附件以继续向下游流动");
    executor.dispose();
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("W7-1：PiNodeExecutorV2 遇不支持图片的 runner 自动降级为文本引用且不崩溃", async () => {
  const ws = tmp("calcite-w7-exec-fallback-");
  try {
    mkdirSync(join(ws, "assets"), { recursive: true });
    writeFileSync(join(ws, "assets", "pic.png"), Buffer.from(PNG_BASE64, "base64"));
    const session = new FakeSession();
    session.throwOnImages = true;
    const executor = new PiNodeExecutorV2({
      node: workerPlan(),
      ctx: { workspaceDir: ws, graphId: "g-w7", runId: "r1", branchId: "main" },
      sessionFactory: async () => session,
    });
    const result = await executor.execute({
      node: workerPlan(),
      input: "看图",
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
      attachments: [attachment({ id: "p", uri: "assets/pic.png", name: "pic.png" })],
    });
    assert.equal(result.error, undefined, "降级绝不能崩溃");
    assert.equal(result.content, "ok");
    assert.equal(session.calls.length, 2, "首次带图失败后用文本引用重试");
    assert.ok((session.calls[0].options as { images?: unknown[] }).images);
    assert.equal(session.calls[1].options, undefined);
    assert.ok(session.calls[1].text.includes("[附件: pic.png (assets/pic.png)]"));
    executor.dispose();
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════
// 6. model-service input 模态透出
// ═══════════════════════════════════════════════════════════

test("W7-1：model-service listModels 透出 input 模态（内置读取 + 自定义默认 text/image）", async () => {
  const dir = tmp("calcite-w7-models-");
  try {
    const s = await CalciteModelService.create({ agentDir: dir });

    // 内置模型：input 恒为合法模态数组。
    const builtin = await s.listModels("anthropic");
    assert.ok(builtin.length > 0, "内置 anthropic 应有模型");
    for (const m of builtin) {
      assert.ok(Array.isArray(m.input), `${m.id} 应透出 input 数组`);
      assert.ok(m.input!.every((x) => x === "text" || x === "image"));
    }

    // 自定义模型：未声明 input → 默认 ["text","image"]；显式声明则原样透出并持久化。
    await s.upsertCustomProvider({
      providerId: "w7-mm",
      name: "W7 多模态",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      models: [
        { id: "mm-default" },
        { id: "mm-text", input: ["text"] },
        { id: "mm-vision", input: ["text", "image"] },
      ],
    });
    const custom = await s.listModels("w7-mm");
    const byId = Object.fromEntries(custom.map((m) => [m.id, m.input]));
    assert.deepEqual(byId["mm-default"], ["text", "image"]);
    assert.deepEqual(byId["mm-text"], ["text"]);
    assert.deepEqual(byId["mm-vision"], ["text", "image"]);

    // 重启后模态数组仍从持久化恢复。
    const s2 = await CalciteModelService.create({ agentDir: dir });
    const reloaded = await s2.listModels("w7-mm");
    assert.deepEqual(
      Object.fromEntries(reloaded.map((m) => [m.id, m.input])),
      byId,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
