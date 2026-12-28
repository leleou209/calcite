/**
 * W26-6.3 · 第六阶段组织与档案资格核对（只读审计与隔离夹具）。
 *
 * 按 docs/supervision-diffusion/02-capability-diffusion.md#phase6-handoff 逐项核实：
 * 1. 预制件配置 / mountedCabinets / Pi 实际激活工具 / 围栏读写探针三方一致；
 * 2. 默认新指挥官无长期柜，governance-scope.ts 的 mountCabinet 面向直属工作节点而非自挂柜；
 * 3. 同一可写工程师对照：无挂载（可启动） vs 单步 references（可启动且可读） vs 非空 cabinetMounts（按安全边界拒绝）；
 * 4. 换人交接（不同 UID + 独立会话无旧缓存）与撤销挂载后立即拒读。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { CompiledNodePlan, Governance as G, GraphTopologyDef, NodeRequestV2 } from "@calcite/contract";
import { createCalciteDaemon } from "@calcite/daemon";
import { authorityDigest, createScopeKernel, GraphPackageStore, prefabRevisionHash } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import {
  GlobalVaultStore,
  PiNodeExecutorV2,
  initJurisdictionCabinet,
  type PiSessionCreateArgs,
  type PiSessionLike,
} from "@calcite/node-agent";

const domain: G.Domain = { rootGraphId: "p6_qual", branchId: "main" };

function fakeSession(args: PiSessionCreateArgs): PiSessionLike {
  return {
    subscribe: () => () => {},
    prompt: async () => {},
    sendUserMessage: async () => {},
    abort: async () => {},
    refreshContext: () => {},
    getLastAssistantText: () => "ok",
    getSessionStats: () => ({ tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
    getActiveToolNames: () => args.tools,
    dispose: () => {},
  };
}

test("W26-6.3 资格 1 & 2：三方对照（节点配置 / Pi 激活工具 / 围栏读写探针）与默认新指挥官无柜边界", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-p6-qual-1-"));
  try {
    const vault = new GlobalVaultStore(join(ws, "vault"));
    const hq = initJurisdictionCabinet(vault, {
      folder: "proj/hq", title: "总指挥部文件柜", kind: "headquarters", graphId: domain.rootGraphId, seedDefaultDocs: true,
    });
    const other = initJurisdictionCabinet(vault, {
      folder: "proj/other", title: "他区文件柜", kind: "jurisdiction", graphId: domain.rootGraphId,
    });

    const probeNode = async (uid: string, overrides: Partial<CompiledNodePlan["config"]>) => {
      let captured: PiSessionCreateArgs | undefined;
      const node: CompiledNodePlan = {
        uid,
        primitive: "worker",
        prefabId: "builtin:commander",
        execMode: "active",
        configHash: `hash-${uid}`,
        incoming: [],
        outgoing: [],
        barrierIncoming: [],
        rejectIncoming: [],
        rejectOutgoing: [],
        errorOutgoing: [],
        conditionalOutgoing: {},
        config: {
          label: uid,
          persona: "指挥官",
          toolMode: "readwrite",
          tools: ["read", "write", "bash"],
          authority: { role: "commander", commanderId: uid, level: 1 },
          ...overrides,
        } as CompiledNodePlan["config"],
      };
      const ex = new PiNodeExecutorV2({
        node,
        ctx: { workspaceDir: ws, graphId: domain.rootGraphId, runId: `r-${uid}`, branchId: "main" },
        vault,
        governanceTurn: () => ({
          ctx: {
            actor: { ...domain, chamberPath: [], nodeUid: uid, kind: "commander", incarnation: "inc-1" },
            orderId: "o1", attempt: 1, lease: 1, revision: 1,
          },
          inbox: [],
          port: new Proxy({} as G.CommanderPort, { get: () => async () => ({}) }),
        }),
        sessionFactory: async (args) => {
          captured = args;
          return fakeSession(args);
        },
      });
      await ex.execute({ node, input: "", entry: 1, blackboardSlice: {}, cwd: ws });
      await ex.dispose();
      return captured!;
    };

    // 场景 A：空图默认新建指挥官（无 cabinetMounts）→ 无 vault_write，纯只读
    const defaultCmd = await probeNode("C-default", { cabinetMounts: [] });
    assert.equal(defaultCmd.tools.includes("vault_write"), false, "默认无柜指挥官不得拥有 vault_write");
    assert.equal(defaultCmd.tools.includes("write"), false, "治理回合源码写工具恒隔离");

    // 场景 B：只读指挥官即便挂载文件柜也不得获得 vault_write
    const readonlyCmd = await probeNode("C-ro", { toolMode: "readonly", cabinetMounts: [hq.cabinet.id] });
    assert.equal(readonlyCmd.tools.includes("vault_write"), false, "readonly 指挥官挂柜仍只读");

    // 场景 C：可写指挥官挂载总指挥部文件柜 → 获得受控 vault_write，仅限挂载柜内可写，他区柜拒写
    const mountedCmd = await probeNode("C-rw", { toolMode: "readwrite", cabinetMounts: [hq.cabinet.id] });
    assert.equal(mountedCmd.tools.includes("vault_write"), true, "可写指挥官挂柜后应获得围栏 vault_write");
    const writeTool = mountedCmd.customTools.find(t => t.name === "vault_write")!;
    await writeTool.execute("p1", { path: `${hq.folder}/重要决策.md`, content: "# 决策\n采用兼容方案" } as never, undefined as never, undefined as never, {} as never);
    assert.match(vault.read(`${hq.folder}/重要决策.md`)!.content, /采用兼容方案/);
    await assert.rejects(
      writeTool.execute("p2", { path: `${other.folder}/越界.md`, content: "forbidden" } as never, undefined as never, undefined as never, {} as never),
      /不在本节点已挂载的可写辖区文件柜内/,
    );

    // 资格 2：核验 governance-scope.ts 的 mountCabinet 不能由指挥官给自己挂柜（只面向直属工作节点）
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const graph: GraphTopologyDef = {
      schemaVersion: 2, id: domain.rootGraphId, name: domain.rootGraphId, version: 1, profileTags: [], maxLoopCount: 3,
      blackboard: {}, edges: {},
      nodes: {
        C1: {
          uid: "C1", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active", execMode: "active",
          overrides: { label: "C1", authority: { role: "commander", commanderId: "C-01", level: 1 } },
        },
      },
    };
    const kernel = createScopeKernel({
      prefabs,
      policy: () => ({
        revision: 1,
        allowedPrefabIds: ["builtin:commander", "builtin:reader"],
        allowCreation: true,
        allowDelegation: true,
        humanFinalReview: true,
      }),
    });
    const rev: G.Revision = { version: 1, minorSeq: 0, hash: "h1", authorityHash: authorityDigest(graph, prefabs) };
    const idx = kernel.derive(domain, graph, rev);
    assert.throws(
      () => kernel.authorize(
        {
          actor: { ...domain, chamberPath: [], nodeUid: "C1", kind: "commander", incarnation: idx.byAddress.get([...idx.byAddress.keys()][0]!)!.incarnation },
          orderId: "o1", attempt: 1, lease: 1, revision: 1,
        },
        idx,
        {
          expected: rev,
          actionId: "self-mount",
          policyRevision: 1,
          prefabHashes: { "builtin:commander": prefabRevisionHash(prefabs, "builtin:commander") },
          intents: [{ kind: "configure", ref: [...idx.byAddress.values()][0]!.memberRef, inputBindings: { mountCabinet: `cabinetId://${hq.cabinet.id}` } }],
        },
      ),
      /未声明输入绑定 mountCabinet|不能|直属|无权|辖区|只能|成员/,
      "指挥官不得通过 mountCabinet 给自己挂柜（该缺口须如实登记，由工作台预挂柜条件实验区分）",
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("W26-6.3 资格 3：同一可写工程师三对照（无挂载可运行、单步 references 可读、非空 cabinetMounts 按现行安全边界拒绝）", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-p6-qual-eng-"));
  const agentDir = join(ws, "agent");
  const vaultDir = join(agentDir, "vault");
  const vault = new GlobalVaultStore(vaultDir);
  const cab = initJurisdictionCabinet(vault, {
    folder: "proj/specs", title: "规范柜", kind: "jurisdiction", graphId: domain.rootGraphId,
  });
  vault.write({ path: `${cab.folder}/rule.md`, content: "# 唯一规则\n按失败 ID 升序排列。\n", format: "md" });
  writeFileSync(join(ws, "seed.txt"), "seed\n");

  const graph: GraphTopologyDef = {
    schemaVersion: 2, id: domain.rootGraphId, name: domain.rootGraphId, version: 1, profileTags: [], maxLoopCount: 3,
    blackboard: {}, edges: {},
    nodes: {
      eng_plain: {
        uid: "eng_plain", primitive: "worker", prefabId: "builtin:engineer", lifecycle: "active", execMode: "active",
        overrides: { label: "无挂柜工程师" },
      },
      eng_mounted: {
        uid: "eng_mounted", primitive: "worker", prefabId: "builtin:engineer", lifecycle: "active", execMode: "active",
        overrides: { label: "只读挂柜工程师", cabinetMounts: [cab.cabinet.id] },
      },
      eng_rw_mounted: {
        uid: "eng_rw_mounted", primitive: "worker", prefabId: "builtin:engineer", lifecycle: "active", execMode: "active",
        overrides: { label: "读写挂柜工程师", cabinetMounts: [cab.cabinet.id], knowledgeAccess: { vault: "readwrite" } },
      },
    },
  };
  const pkgStore = new GraphPackageStore(ws);
  pkgStore.commitVersion(graph, { timestamp: 1 });
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const expected = { ...pkgStore.getRevisionInfo(domain.rootGraphId)!, authorityHash: authorityDigest(graph, prefabs) };

  const seenMaterials: string[][] = [];
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    vaultDir,
    port: 0,
    modelService: null,
    governancePump: false,
    executorFactory: {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute(req: NodeRequestV2) {
            seenMaterials.push((req.taskMaterials ?? []).map(m => `${m.ref}:${m.content.trim()}`));
            return { content: `ok:${node.uid}` };
          },
          refresh() {}, async reset() {}, dispose() {},
        };
      },
    },
  });
  const waitIdle = async () => {
    for (let i = 0; i < 300 && daemon.controller.listActiveRunIds().length > 0; i++) await delay(10);
  };
  try {
    const runs = daemon.controller.managedRuns((req) => ({
      allowedUids: new Set(["eng_plain", "eng_mounted", "eng_rw_mounted"]),
      allowedPrefabIds: new Set(["builtin:engineer"]),
      goal: "verify-qualification",
      maxParallel: 1,
      ...(req.references?.length
        ? {
            taskMaterials: req.references.map(r => ({
              ...r,
              content: vault.read(r.ref)?.content ?? "",
              digest: "sha256:test",
            })),
          }
        : {}),
    }));

    // (a) 无挂载可写工程师：正常启动
    await runs.startManaged({
      ...domain, orderId: "o-q3", attempt: 1, stepId: "s-plain",
      actionId: "q3-plain", expected, policyRevision: 1,
      target: { mode: "run_single_node", nodeUid: "eng_plain" }, chamberPath: [],
    });
    await waitIdle();

    // (b) 同一无挂载工程师 + 单步 references：正常启动并读到规范正文
    await runs.startManaged({
      ...domain, orderId: "o-q3", attempt: 1, stepId: "s-ref",
      actionId: "q3-ref", expected, policyRevision: 1,
      target: { mode: "run_single_node", nodeUid: "eng_plain" }, chamberPath: [],
      references: [{ source: "vault", ref: `${cab.folder}/rule.md`, purpose: "遵循现行规则" }],
    });
    await waitIdle();
    assert.ok(seenMaterials.some(m => m.some(line => line.includes("按失败 ID 升序排列"))), "单步 references 必须让工程师可读规范正文");

    // (c1) Wave SW-1 对齐 organizeScope：只读 cabinetMounts 的可写工程师正常启动（不放宽文件柜写权限，pi-tool-assembly 强制 vaultReadOnly）
    await runs.startManaged({
      ...domain, orderId: "o-q3", attempt: 1, stepId: "s-mounted",
      actionId: "q3-mounted", expected, policyRevision: 1,
      target: { mode: "run_single_node", nodeUid: "eng_mounted" }, chamberPath: [],
    });
    await waitIdle();

    // (c2) 读写 cabinetMounts（knowledgeAccess.vault === "readwrite"）的可写工程师：仍严格被安全边界拦截
    await assert.rejects(
      runs.startManaged({
        ...domain, orderId: "o-q3", attempt: 1, stepId: "s-rw-mounted",
        actionId: "q3-rw-mounted", expected, policyRevision: 1,
        target: { mode: "run_single_node", nodeUid: "eng_rw_mounted" }, chamberPath: [],
      }),
      /文件柜|挂载|cabinetMounts|只读|权限|未授权/,
      "读写 cabinetMounts 的可写工程师必须保持安全拦截边界",
    );
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("W26-6.3 资格 4：不同 UID 换人接手无旧会话缓存，撤销挂载后立即拒读", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-p6-qual-handover-"));
  try {
    const vault = new GlobalVaultStore(join(ws, "vault"));
    const cab = initJurisdictionCabinet(vault, {
      folder: "proj/decisions", title: "决策柜", kind: "headquarters", graphId: domain.rootGraphId,
    });
    vault.write({ path: `${cab.folder}/current.md`, content: "# 现行规则\n同名不同 ID 保留两条\n", format: "md" });

    const makeReader = (uid: string, cabinetMounts: string[]): CompiledNodePlan => ({
      uid,
      primitive: "worker",
      prefabId: "builtin:reader",
      execMode: "active",
      configHash: `hash-${uid}-${cabinetMounts.join(",")}`,
      incoming: [], outgoing: [], barrierIncoming: [], rejectIncoming: [], rejectOutgoing: [], errorOutgoing: [], conditionalOutgoing: {},
      config: {
        label: uid,
        persona: "复核员",
        toolMode: "none",
        tools: [],
        references: [],
        cabinetMounts,
        knowledgeAccess: { vault: "off" },
        outputContract: { mode: "text" },
        joinPolicy: "AND",
        retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
        blackboardReads: [], blackboardWrites: [],
        workspaceIsolation: "shared",
        snapshotBeforeRun: false,
      },
    });

    const prompts: Array<{ uid: string; text: string; tools: string[]; readContent?: string }> = [];
    const runOnce = async (node: CompiledNodePlan, readTarget?: string) => {
      const ex = new PiNodeExecutorV2({
        node,
        ctx: { workspaceDir: ws, graphId: domain.rootGraphId, runId: `r-${node.uid}-${Date.now()}`, branchId: "main" },
        vault,
        sessionFactory: async (args) => {
          let readContent: string | undefined;
          return {
            subscribe: () => () => {},
            prompt: async (text) => {
              if (readTarget) {
                const readTool = args.customTools.find((t) => t.name === "read_task_reference");
                if (readTool) {
                  // 先按编号 1 读文件柜索引（JSON.text 按行排列，第 1..N 行对应 file 编号），再读取 current.md 正文
                  const idxRes = await readTool.execute("read-idx", { index: 1 }, undefined, undefined, {} as never);
                  const idxPayload = JSON.parse(idxRes.content.find((c) => c.type === "text")?.text ?? "{}") as { text?: string };
                  const lines = String(idxPayload.text ?? "").split("\n");
                  const fileNum = lines.findIndex((line, idx) => idx > 0 && line.includes("current.md"));
                  assert.ok(fileNum > 0, `文件柜索引中应能找到 current.md，实际：${idxPayload.text}`);
                  const fileRes = await readTool.execute("read-file", { index: 1, file: fileNum }, undefined, undefined, {} as never);
                  readContent = fileRes.content.find((c) => c.type === "text")?.text ?? "";
                }
              }
              prompts.push({ uid: node.uid, text, tools: args.tools, readContent });
            },
            sendUserMessage: async () => {},
            abort: async () => {},
            refreshContext: () => {},
            getLastAssistantText: () => readContent ?? `done-${node.uid}`,
            getSessionStats: () => ({ tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
            getActiveToolNames: () => args.tools,
            dispose: () => {},
          };
        },
      });
      await ex.execute({ node, input: "核对现行交付规则", entry: 1, blackboardSlice: {}, cwd: ws });
      await ex.dispose();
    };

    const decisionRef = `${cab.folder}/current.md`;
    // 原负责人 w1（挂柜）可真实读取决定正文；换不同 UID 后任 w2（同样挂柜）独立冷会话也可真实读到该决定正文
    await runOnce(makeReader("w1", [cab.cabinet.id]), decisionRef);
    await runOnce(makeReader("w2", [cab.cabinet.id]), decisionRef);
    assert.equal(prompts[0]!.uid, "w1");
    assert.equal(prompts[1]!.uid, "w2");
    assert.ok(prompts[0]!.tools.includes("read_task_reference"));
    assert.ok(prompts[1]!.tools.includes("read_task_reference"));
    assert.match(prompts[0]!.readContent ?? "", /同名不同 ID 保留两条/, "原负责人 w1 必须真实读到现行决定正文");
    assert.match(prompts[1]!.readContent ?? "", /同名不同 ID 保留两条/, "不同 UID 后任 w2 冷会话必须真实读到现行决定正文");

    // 撤销原负责人 w1 挂载后，w1 既不再拥有工具也无法读到内容；撤销后任 w2 挂载同理
    await runOnce(makeReader("w1", []), decisionRef);
    await runOnce(makeReader("w2", []), decisionRef);
    assert.equal(prompts[2]!.tools.includes("read_task_reference"), false, "撤销原负责人 w1 挂载后不得保留资料工具");
    assert.equal(prompts[2]!.readContent, undefined, "撤销原负责人 w1 挂载后不得再读到旧柜决定");
    assert.equal(prompts[3]!.tools.includes("read_task_reference"), false, "撤销后任 w2 挂载后不得保留资料工具");
    assert.equal(prompts[3]!.readContent, undefined, "撤销后任 w2 挂载后不得再读到旧柜决定");
    assert.doesNotMatch(prompts[3]!.text, /决策柜|cabinetId:\/\//, "撤销挂载后提示中不得残留旧柜引用");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
