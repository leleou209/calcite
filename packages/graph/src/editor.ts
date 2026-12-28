/**
 * @calcite/graph v2 —— GraphEditor：Per-Graph 异步互斥 + 6 步原子事务（specs/01 §2.3）。
 *
 * 铁律：
 * - 幂等键命中直接返回当时版本（deduplicated=true）；
 * - baseVersion 不等立即 409，严禁自动 rebase / 合并；
 * - 全部 op 在内存深拷贝上试演，任一诊断 error 整批回滚 422、不 bump 版本；
 * - archive_node 只禁用关联边并留 archivedByNode 标记，restore_node 精确复原；
 * - purge_node_hard 必须 confirmUid === uid；
 * - 普通删除（画布）默认编为 archive_node，绝不硬删。
 */
import {
  ResourceNotFoundError,
  assertSafeId,
  canonicalJson,
  defaultPortsForPrimitive,
  sha256Hex,
  type BlackboardSlotDef,
  type EdgeDefV2,
  type GraphApplyRequest,
  type GraphApplyResult,
  type GraphDiagnostic,
  type GraphOp,
  type GraphTopologyDef,
  type NodeConfig,
  type NodeInstanceDef,
  type NodePortsConfig,
  type NodePrimitive,
  type NodeWiringConfig,
  type WiringKind,
} from "@calcite/contract";
import { collectAuthorityTree, diagnoseAuthorityTree } from "./authority-tree.ts";
import { diagnoseGraphV2 } from "./diagnose-v2.ts";
import { assertCreatedJudgesHaveInput } from "./governance-scope.ts";
import type { GraphPackageStore, GraphRevisionInfo } from "./package-store.ts";
import type { PrefabRegistryPort } from "./ports.ts";
import { buildWiringPorts, normalizeRelayGroupKey } from "./wiring.ts";

/** 编辑器内部操作不合法（转 422，可携带精确诊断码）。 */
export class GraphOpError extends Error {
  readonly op: string;
  readonly code: string;

  constructor(op: string, message: string, code = "op_invalid") {
    super(message);
    this.name = "GraphOpError";
    this.op = op;
    this.code = code;
  }
}

export interface GraphEditorDeps {
  /** 图包存储；`graphStore` 为兼容 specs/01 命名的别名。 */
  store?: GraphPackageStore;
  graphStore?: GraphPackageStore;
  prefabs: PrefabRegistryPort;
  /** 时钟注入（测试确定性）。 */
  now?: () => number;
  /**
   * 诊断模式（默认 "edit"）：编辑期 E08 降级为 warning，便于先拖 judge 再连边；
   * 运行前预检可显式传 `mode:"compile"`。
   */
  diagnoseMode?: "compile" | "edit";
}

export interface GraphValidateResult {
  ok: boolean;
  diagnostics: GraphDiagnostic[];
  preview?: GraphTopologyDef;
}

/** 显式提交语义：draft 强制草稿覆盖（不 bump 版本），snapshot 强制写不可变版本快照。 */
export type GraphCommitMode = "draft" | "snapshot";

/** W23-3：扩展图编辑提交输入（支持 minorSeq / content hash 修订级乐观锁 + commitMode）。 */
export type ApplyGraphOpsInput = GraphApplyRequest & {
  expectedMinorSeq?: number;
  expectedHash?: string;
  commitMode?: GraphCommitMode;
};

/** W23-3：扩展图编辑提交结果（携带最新 minorSeq、拓扑内容哈希与草稿标记）。 */
export type ApplyGraphOpsResult =
  | (Extract<GraphApplyResult, { ok: true }> & {
      minorSeq?: number;
      hash?: string;
      draft?: boolean;
      hasDraftChanges?: boolean;
    })
  | Extract<GraphApplyResult, { ok: false; code: 409 }>
  | Extract<GraphApplyResult, { ok: false; code: 422 }>;

/**
 * 内部受信复核点（治理提交专用）：在 Per-Graph 锁内、版本检查之后、模拟提交之前调用。
 * 回调可抛错拒绝整批提交；抛出后不会写入任何版本，也不会返回旧幂等回执。
 */
export interface GraphTrustedCheckInput {
  graphId: string;
  /** 锁内复读的当前图（新图可能为 undefined）。 */
  current: GraphTopologyDef | undefined;
  ops: readonly GraphOp[];
  baseVersion: number;
  expectedMinorSeq?: number;
  expectedHash?: string;
  commitMode?: GraphCommitMode;
  mode?: "version" | "minor";
  idempotencyKey: string;
  /** 规范化请求摘要；幂等重试必须与原调用域一致。 */
  requestDigest: string;
  /** true = 本次命中幂等记录，正在返回历史回执。 */
  replay: boolean;
  /** 仅在 replay=true 时存在：即将返回的历史版本快照。 */
  replayGraph?: GraphTopologyDef;
}
export type GraphTrustedCheck = (input: GraphTrustedCheckInput) => void;

/** 手动版本快照归档请求 / 结果。 */
export interface GraphSnapshotInput {
  graphId: string;
  message?: string;
  idempotencyKey?: string;
}

export interface GraphSnapshotResult {
  ok: true;
  version: number;
  created: boolean;
  revision: GraphRevisionInfo;
  hasDraftChanges: boolean;
  deduplicated?: boolean;
}

/** W2-2：追加式版本恢复请求 / 结果。 */
export interface GraphRestoreVersionRequest {
  baseVersion: number;
  targetVersion: number;
  idempotencyKey: string;
  message?: string;
}

export type GraphRestoreVersionResult =
  | {
      ok: true;
      version: number;
      graph: GraphTopologyDef;
      restoredFrom: number;
      warnings: GraphDiagnostic[];
      deduplicated?: boolean;
    }
  | {
      ok: false;
      code: 409;
      baseVersion: number;
      currentVersion: number;
      message: string;
    }
  | {
      ok: false;
      code: 422;
      diagnostics: GraphDiagnostic[];
      message: string;
    };

/** 边现已由契约正式携带 archivedByNode（P1-23），保留别名仅为可读性。 */
type StoredEdge = EdgeDefV2;

interface EditorContext {
  graphId: string;
  store: GraphPackageStore;
  prefabs: PrefabRegistryPort;
  pending: Map<string, GraphTopologyDef>;
  now: () => number;
}

const NESTED_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "outputContract",
  "retry",
  "source",
  "trigger",
  "sink",
  "script",
  "workTerminal",
  "workBrowser",
  "flowLoop",
  "gate",
  "subgraph",
  "mediaGen",
  "videoCompose",
  "bundleOps",
  "knowledge",
  "knowledgeAccess",
  "collection",
  "sharedNode",
  "verifier",
  "wiring",
  "commander",
  "authority",
  "assistantProxy",
  "stateBinding",
  "interrupt",
  "toolNode",
  "externalAgent",
  "mcpToolNode",
  "fanout",
  "session",
  "paramValues",
  "browser",
  "desktop",
  "appSpecialist",
  "decisionGate",
  "attentionJoin",
  "toolPromptOverrides",
]);

const PRIMITIVES: ReadonlySet<string> = new Set([
  "source",
  "worker",
  "judge",
  "script",
  "gate",
  "sink",
  "subgraph",
]);

export class GraphEditor {
  private readonly store: GraphPackageStore;
  private readonly prefabs: PrefabRegistryPort;
  private readonly now: () => number;
  private readonly diagnoseMode: "compile" | "edit";
  private readonly locks = new Map<string, Promise<void>>();

  constructor(deps: GraphEditorDeps) {
    const store = deps?.store ?? deps?.graphStore;
    const prefabs = deps?.prefabs;
    if (!store || !prefabs) {
      throw new Error("GraphEditor 需要 { store | graphStore, prefabs } 依赖");
    }
    this.store = store;
    this.prefabs = prefabs;
    this.now = deps.now ?? (() => Date.now());
    this.diagnoseMode = deps.diagnoseMode ?? "edit";
  }

  /** 读取当前图（加载前先自愈崩溃窗口）。 */
  load(graphId: string): GraphTopologyDef | undefined {
    assertSafeId(graphId, "graphId");
    this.store.reconcileIndex(graphId);
    return this.store.loadTopology(graphId);
  }

  /** 只读预演：返回模拟应用 ops 后的诊断与预览图，不写盘、不 bump 版本。 */
  validate(
    graphId: string,
    ops: GraphOp[],
    opts?: { mode?: "compile" | "edit" },
  ): GraphValidateResult {
    assertSafeId(graphId, "graphId");
    this.store.reconcileIndex(graphId);
    const current = this.store.loadTopology(graphId);
    const base = current ?? emptyTopology(graphId);

    let simulated: { draft: GraphTopologyDef; pending: Map<string, GraphTopologyDef> };
    try {
      simulated = this.simulate(base, ops);
    } catch (err) {
      if (err instanceof GraphOpError) {
        return { ok: false, diagnostics: [opDiagnostic(err)] };
      }
      throw err;
    }
    const diagnostics = this.diagnoseAll(simulated.draft, simulated.pending, opts?.mode ?? this.diagnoseMode);
    return {
      ok: diagnostics.every((diag) => diag.severity !== "error"),
      diagnostics,
      preview: simulated.draft,
    };
  }

  /** 串行单写者原子提交。`trusted` 为治理侧锁内复核点（可选，既有调用不变）。 */
  async apply(
    graphId: string,
    req: ApplyGraphOpsInput,
    trusted?: GraphTrustedCheck,
  ): Promise<ApplyGraphOpsResult> {
    assertSafeId(graphId, "graphId");
    return this.withLock(graphId, async () => this.applyLocked(graphId, req, trusted));
  }

  /**
   * 手动归档版本快照：将当前 graph.json（含草稿改动）固化为不可变 versions/<v+1>.json。
   * 若当前无草稿改动且未传入显式 message，则幂等返回 created=false，不制造重复空版本。
   */
  async snapshot(input: GraphSnapshotInput): Promise<GraphSnapshotResult> {
    assertSafeId(input.graphId, "graphId");
    return this.withLock(input.graphId, () => {
      const { graphId, message, idempotencyKey } = input;
      this.store.reconcileIndex(graphId);

      if (typeof idempotencyKey === "string" && idempotencyKey.length > 0) {
        const idem = this.store.readIdempotency(graphId, idempotencyKey);
        if (idem !== undefined) {
          const snapGraph = this.store.loadVersion(graphId, idem.version);
          const currentRev = this.store.getRevisionInfo(graphId);
          if (currentRev === undefined && snapGraph === undefined) {
            throw new ResourceNotFoundError("graph", graphId);
          }
          const revision: GraphRevisionInfo = snapGraph
            ? {
                version: snapGraph.version,
                minorSeq: currentRev?.minorSeq ?? 0,
                hash: idem.hash ?? sha256Hex(JSON.stringify(snapGraph)),
              }
            : currentRev!;
          return {
            ok: true,
            version: idem.version,
            created: false,
            revision,
            hasDraftChanges: this.store.hasDraftChanges(graphId),
            deduplicated: true,
          };
        }
      }

      const current = this.store.loadTopology(graphId);
      if (current === undefined) {
        throw new ResourceNotFoundError("graph", graphId);
      }

      const hasDraft = this.store.hasDraftChanges(graphId);
      const trimmedMessage = typeof message === "string" ? message.trim() : "";
      const hasExplicitMessage = trimmedMessage.length > 0;

      if (!hasDraft && !hasExplicitMessage) {
        const revision = this.store.getRevisionInfo(graphId)!;
        return {
          ok: true,
          version: current.version,
          created: false,
          revision,
          hasDraftChanges: false,
        };
      }

      const next: GraphTopologyDef = {
        ...structuredClone(current),
        version: current.version + 1,
      };
      this.store.commitVersion(next, {
        ...(hasExplicitMessage ? { message: trimmedMessage } : {}),
        ...(typeof idempotencyKey === "string" && idempotencyKey.length > 0 ? { idempotencyKey } : {}),
        timestamp: this.now(),
      });
      const revision = this.store.getRevisionInfo(graphId)!;
      return {
        ok: true,
        version: next.version,
        created: true,
        revision,
        hasDraftChanges: false,
      };
    });
  }

  /**
   * W2-2：追加式版本恢复。把 targetVersion 的拓扑内容作为 current.version+1 追加提交，
   * 绝不删除/覆盖任何历史版本文件；baseVersion 乐观锁 + 幂等键双防护。
   */
  async restoreVersion(
    graphId: string,
    req: GraphRestoreVersionRequest,
  ): Promise<GraphRestoreVersionResult> {
    assertSafeId(graphId, "graphId");
    return this.withLock(graphId, async () => {
      this.store.reconcileIndex(graphId);

      // 幂等键命中：直接返回当时提交（restoredFrom 仍标记本次请求目标）。
      const idem = this.store.readIdempotency(graphId, req.idempotencyKey);
      if (idem !== undefined) {
        const graph = this.store.loadVersion(graphId, idem.version);
        if (graph === undefined) {
          throw new ResourceNotFoundError("graph_version", `${graphId}@v${idem.version}`);
        }
        const diagnostics = diagnoseGraphV2(graph, this.prefabs, {
          loadSubgraph: this.subgraphLoader(new Map()),
          mode: "edit",
        });
        return {
          ok: true,
          version: graph.version,
          graph,
          restoredFrom: req.targetVersion,
          warnings: warningsOf(diagnostics),
          deduplicated: true,
        };
      }

      const current = this.store.loadTopology(graphId);
      if (current === undefined) throw new ResourceNotFoundError("graph", graphId);
      if (current.version !== req.baseVersion) {
        return {
          ok: false,
          code: 409,
          baseVersion: req.baseVersion,
          currentVersion: current.version,
          message: `图 '${graphId}' 版本冲突：基线 v${req.baseVersion}，当前 v${current.version}`,
        };
      }

      const target = this.store.loadVersion(graphId, req.targetVersion);
      if (target === undefined) {
        throw new ResourceNotFoundError("graph_version", `${graphId}@v${req.targetVersion}`);
      }

      const next: GraphTopologyDef = {
        ...structuredClone(target),
        id: graphId,
        version: current.version + 1,
      };
      // 编辑态诊断：防止恢复引用已删除预制件的历史版本写入坏图。
      const diagnostics = diagnoseGraphV2(next, this.prefabs, {
        loadSubgraph: this.subgraphLoader(new Map()),
        mode: "edit",
      });
      const errors = diagnostics.filter((diag) => diag.severity === "error");
      if (errors.length > 0) {
        return { ok: false, code: 422, diagnostics, message: "目标历史版本校验未通过" };
      }

      this.store.commitVersion(next, {
        idempotencyKey: req.idempotencyKey,
        message: req.message ?? `restore v${req.targetVersion}`,
        timestamp: this.now(),
      });
      return {
        ok: true,
        version: next.version,
        graph: next,
        restoredFrom: req.targetVersion,
        warnings: warningsOf(diagnostics),
      };
    });
  }

  private async applyLocked(
    graphId: string,
    req: ApplyGraphOpsInput,
    trusted?: GraphTrustedCheck,
  ): Promise<ApplyGraphOpsResult> {
    const requestDigest = sha256Hex(canonicalJson({
      graphId,
      baseVersion: req.baseVersion,
      ops: req.ops,
      mode: req.mode ?? null,
      commitMode: req.commitMode ?? null,
      expectedMinorSeq: req.expectedMinorSeq ?? null,
      expectedHash: req.expectedHash ?? null,
    }));
    if (!Number.isInteger(req.baseVersion) || req.baseVersion < 0) {
      return {
        ok: false,
        code: 422,
        diagnostics: [
          {
            code: "op_invalid",
            severity: "error",
            message: `baseVersion 必须是非负整数，收到 ${String(req.baseVersion)}`,
          },
        ],
        message: "请求参数非法",
      };
    }
    if (typeof req.idempotencyKey !== "string" || req.idempotencyKey.length === 0) {
      return {
        ok: false,
        code: 422,
        diagnostics: [
          { code: "op_invalid", severity: "error", message: "idempotencyKey 不能为空" },
        ],
        message: "请求参数非法",
      };
    }
    if (req.commitMode !== undefined && req.commitMode !== "draft" && req.commitMode !== "snapshot") {
      return {
        ok: false,
        code: 422,
        diagnostics: [
          {
            code: "op_invalid",
            severity: "error",
            message: `commitMode 必须是 "draft" 或 "snapshot"，收到 ${String(req.commitMode)}`,
          },
        ],
        message: "请求参数非法",
      };
    }

    this.store.reconcileIndex(graphId);

    // Step 1 幂等检查
    const idem = this.store.readIdempotency(graphId, req.idempotencyKey);
    if (idem !== undefined) {
      // W23-3：minor 幂等重放仅在当前 graph.json 版本仍等于 idem.version 时才回读当前拓扑，
      // 否则回读历史版本文件 versions/<idem.version>.json，防止把后续 v5 错标成 v1 返回。
      let graph: GraphTopologyDef | undefined;
      if (idem.minor === true) {
        const currentTop = this.store.loadTopology(graphId);
        graph =
          currentTop !== undefined && currentTop.version === idem.version
            ? currentTop
            : this.store.loadVersion(graphId, idem.version);
      } else {
        graph = this.store.loadVersion(graphId, idem.version);
      }
      if (graph === undefined) {
        throw new ResourceNotFoundError(idem.minor === true ? "graph" : "graph_version", `${graphId}@v${idem.version}`);
      }
      const diagnostics = diagnoseGraphV2(graph, this.prefabs, {
        loadSubgraph: this.subgraphLoader(new Map()),
        mode: this.diagnoseMode,
      });
      // W23 Stage 4 (P2-3)：按实际返回的拓扑计算哈希，保证 minor 幂等重放时 hash 始终与 graph 一致。
      const hash = sha256Hex(JSON.stringify(graph));
      // 幂等重放也必须过内部复核：调用域与请求摘要不一致时拒绝返回旧回执。
      const replayFailure = this.runTrustedCheck(trusted, {
        graphId,
        current: this.store.loadTopology(graphId),
        ops: req.ops,
        baseVersion: req.baseVersion,
        ...(req.expectedMinorSeq !== undefined ? { expectedMinorSeq: req.expectedMinorSeq } : {}),
        ...(req.expectedHash !== undefined ? { expectedHash: req.expectedHash } : {}),
        ...(req.commitMode !== undefined ? { commitMode: req.commitMode } : {}),
        ...(req.mode !== undefined ? { mode: req.mode } : {}),
        idempotencyKey: req.idempotencyKey,
        requestDigest,
        replay: true,
        replayGraph: graph,
      });
      if (replayFailure !== undefined) return replayFailure;
      return {
        ok: true,
        version: graph.version,
        graph,
        warnings: warningsOf(diagnostics),
        deduplicated: true,
        hash,
        ...(idem.minor === true
          ? {
              minor: true as const,
              ...(idem.draft === true ? { draft: true as const, hasDraftChanges: this.store.hasDraftChanges(graphId) } : {}),
              ...(idem.minorSeq !== undefined ? { minorSeq: idem.minorSeq } : {}),
            }
          : {}),
      };
    }

    // Step 2 乐观锁（版本号 + W23-3 minorSeq / hash 修订级防覆盖）
    const current = this.store.loadTopology(graphId);
    const currentVersion = current?.version ?? 0;
    const revInfo = current !== undefined ? this.store.getRevisionInfo(graphId) : undefined;
    const currentMinorSeq = revInfo?.minorSeq ?? 0;
    const currentHash = revInfo?.hash;
    if (currentVersion !== req.baseVersion) {
      return {
        ok: false,
        code: 409,
        baseVersion: req.baseVersion,
        currentVersion,
        message: `图 '${graphId}' 版本冲突：基线 v${req.baseVersion}，当前 v${currentVersion}`,
      };
    }
    if (req.expectedMinorSeq !== undefined && req.expectedMinorSeq !== currentMinorSeq) {
      return {
        ok: false,
        code: 409,
        baseVersion: req.baseVersion,
        currentVersion,
        message: `图 '${graphId}' 修订序号冲突：期望 minorSeq=${req.expectedMinorSeq}，当前 minorSeq=${currentMinorSeq}`,
      };
    }
    if (req.expectedHash !== undefined && req.expectedHash !== currentHash) {
      return {
        ok: false,
        code: 409,
        baseVersion: req.baseVersion,
        currentVersion,
        message: `图 '${graphId}' 内容哈希冲突：期望 ${req.expectedHash.slice(0, 12)}，当前 ${(currentHash ?? "none").slice(0, 12)}`,
      };
    }

    // 写入模式仲裁：commitMode 优先于 mode；未传 commitMode 时 100% 沿用既有 mode 语义。
    const isDraftCommit = req.commitMode === "draft";
    const isInPlaceWrite = isDraftCommit || (req.commitMode === undefined && req.mode === "minor");

    // W23-3（P1-S5）/ Stage 4（P2-3）：在试演与 group_to_subgraph 落盘前校验 minor/draft 不可用于 v0 空图，返回结构化 422 而非 500。
    if (isInPlaceWrite && currentVersion < 1) {
      return {
        ok: false,
        code: 422,
        diagnostics: [
          {
            code: "op_invalid",
            severity: "error",
            message: isDraftCommit ? "版本号无效，无法执行 draft 修改" : "版本号无效，无法执行 minor 修改",
          },
        ],
        message: isDraftCommit ? "版本号无效，无法执行 draft 修改" : "版本号无效，无法执行 minor 修改",
      };
    }

    // 锁内受信复核：版本检查之后、模拟提交之前；回调可拒绝整批。
    const trustedFailure = this.runTrustedCheck(trusted, {
      graphId,
      current,
      ops: req.ops,
      baseVersion: req.baseVersion,
      ...(req.expectedMinorSeq !== undefined ? { expectedMinorSeq: req.expectedMinorSeq } : {}),
      ...(req.expectedHash !== undefined ? { expectedHash: req.expectedHash } : {}),
      ...(req.commitMode !== undefined ? { commitMode: req.commitMode } : {}),
      ...(req.mode !== undefined ? { mode: req.mode } : {}),
      idempotencyKey: req.idempotencyKey,
      requestDigest,
      replay: false,
    });
    if (trustedFailure !== undefined) return trustedFailure;

    // Step 3 内存深拷贝试演
    const base = current ?? emptyTopology(graphId);
    let simulated: { draft: GraphTopologyDef; pending: Map<string, GraphTopologyDef> };
    try {
      simulated = this.simulate(base, req.ops);
    } catch (err) {
      if (err instanceof GraphOpError) {
        return {
          ok: false,
          code: 422,
          diagnostics: [opDiagnostic(err)],
          message: err.message,
        };
      }
      throw err;
    }

    // Step 4 编译期全量诊断（含新生子图包）
    // 治理提交（带 trusted 复核）不允许留下“本批新建 judge 无入边”的中间态：
    // 编辑态 E08 只是 warning，但整图严格编译会阻断所有指挥官回合的模型费率解析，
    // 子指挥官又拿不到修复回合；这里在落盘前整批拒绝并要求同批 wire。
    if (trusted !== undefined) {
      try {
        assertCreatedJudgesHaveInput(current, req.ops, this.prefabs);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          code: 422,
          diagnostics: [{ code: "E08_judge_no_input", severity: "error", message }],
          message,
        };
      }
    }
    const diagnostics = this.diagnoseAll(simulated.draft, simulated.pending, this.diagnoseMode);
    const errors = diagnostics.filter((diag) => diag.severity === "error");
    if (errors.length > 0) {
      return {
        ok: false,
        code: 422,
        diagnostics,
        message: `图 '${graphId}' 校验失败：${errors.map((diag) => `[${diag.code}] ${diag.message}`).join("；")}`,
      };
    }

    // 防御：子图包 ID 在试演后被并发创建
    for (const id of simulated.pending.keys()) {
      if (this.store.loadTopology(id) !== undefined) {
        return {
          ok: false,
          code: 422,
          diagnostics: [
            {
              code: "op_invalid",
              severity: "error",
              message: `目标产线 '${id}' 已存在`,
            },
          ],
          message: `目标产线 '${id}' 已存在`,
        };
      }
    }

    // Step 5 有序原子落盘：先新建子图包，再切换父图
    for (const subgraph of simulated.pending.values()) {
      this.store.commitVersion(subgraph, {
        message: `由图 '${graphId}' 的 group_to_subgraph 创建`,
        timestamp: this.now(),
      });
    }
    const next = structuredClone(simulated.draft);

    // Step 5.5 小变化 / 显式草稿覆盖：就地落盘 graph.json，版本号不变（不写 versions/<v>.json）。
    if (isInPlaceWrite) {
      next.version = currentVersion;
      const { minorSeq, hash } = this.store.commitMinor(next, {
        message: req.message,
        idempotencyKey: req.idempotencyKey,
        timestamp: this.now(),
        ...(isDraftCommit ? { draft: true } : {}),
      });
      return {
        ok: true,
        version: next.version,
        graph: next,
        warnings: warningsOf(diagnostics),
        deduplicated: false,
        minor: true,
        ...(isDraftCommit ? { draft: true, hasDraftChanges: this.store.hasDraftChanges(graphId) } : {}),
        minorSeq,
        hash,
      };
    }

    next.version = currentVersion + 1;
    this.store.commitVersion(next, {
      message: req.message,
      idempotencyKey: req.idempotencyKey,
      timestamp: this.now(),
    });
    const nextRev = this.store.getRevisionInfo(graphId);

    // Step 6 返回
    return {
      ok: true,
      version: next.version,
      graph: next,
      warnings: warningsOf(diagnostics),
      deduplicated: false,
      ...(nextRev ? { minorSeq: nextRev.minorSeq, hash: nextRev.hash } : {}),
    };
  }

  private runTrustedCheck(
    trusted: GraphTrustedCheck | undefined,
    input: GraphTrustedCheckInput,
  ): Extract<ApplyGraphOpsResult, { ok: false; code: 422 }> | undefined {
    if (trusted === undefined) return undefined;
    try {
      trusted(input);
      return undefined;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        code: 422,
        diagnostics: [{
          code: err instanceof GraphOpError ? err.code : "trusted_check_failed",
          severity: "error",
          message,
        }],
        message,
      };
    }
  }

  private simulate(
    base: GraphTopologyDef,
    ops: GraphOp[],
  ): { draft: GraphTopologyDef; pending: Map<string, GraphTopologyDef> } {
    const draft = structuredClone(base) as GraphTopologyDef;
    const pending = new Map<string, GraphTopologyDef>();
    const ctx: EditorContext = {
      graphId: draft.id,
      store: this.store,
      prefabs: this.prefabs,
      pending,
      now: this.now,
    };
    for (const op of ops) this.applyOp(draft, op, ctx);
    return { draft, pending };
  }

  private diagnoseAll(
    draft: GraphTopologyDef,
    pending: Map<string, GraphTopologyDef>,
    mode: "compile" | "edit",
  ): GraphDiagnostic[] {
    const loader = this.subgraphLoader(pending);
    const diagnostics = diagnoseGraphV2(draft, this.prefabs, { loadSubgraph: loader, mode });
    // 监督扩散：根 draft 已递归 inlineGraph，权威树只需对根图调用一次，
    // 避免对每个 pending 子图重复诊断同一棵芯片树。
    diagnostics.push(...diagnoseAuthorityTree(draft, this.prefabs));
    diagnostics.sort(compareDiagnostics);
    for (const subgraph of [...pending.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      const subDiagnostics = diagnoseGraphV2(subgraph, this.prefabs, { loadSubgraph: loader, mode });
      for (const diag of subDiagnostics) {
        diagnostics.push({ ...diag, message: `[子图 ${subgraph.id}] ${diag.message}` });
      }
    }
    return diagnostics;
  }

  private subgraphLoader(
    pending: Map<string, GraphTopologyDef>,
  ): (graphId: string) => GraphTopologyDef | undefined {
    // P1-36：编辑器默认接线 workspace catalog，E12 在提交阶段真实生效。
    return (graphId) => pending.get(graphId) ?? this.store.tryLoad(graphId);
  }

  // ═══════════════════════════════════════════════════════════
  // 14 种 GraphOp 语义
  // ═══════════════════════════════════════════════════════════

  private applyOp(draft: GraphTopologyDef, op: GraphOp, ctx: EditorContext): void {
    if (!op || typeof op !== "object" || Array.isArray(op) || typeof (op as { op?: unknown }).op !== "string") {
      throw new GraphOpError("invalid_op", "图操作项必须是包含字符串字段 op 的普通对象");
    }
    assertNoForbiddenKeys(op, op.op);
    switch (op.op) {
      case "instantiate_prefab":
        this.opInstantiate(draft, op, ctx);
        return;
      case "add_custom_node":
        this.opAddCustom(draft, op, ctx);
        return;
      case "patch_node_overrides":
        this.opPatch(draft, op, ctx);
        return;
      case "set_node_exec_mode": {
        const node = requireNode(draft, op.uid, op.op);
        node.execMode = op.execMode;
        return;
      }
      case "archive_node":
        this.opArchive(draft, op, ctx);
        return;
      case "restore_node":
        this.opRestore(draft, op);
        return;
      case "purge_node_hard":
        this.opPurge(draft, op);
        return;
      case "add_edge":
        this.opAddEdge(draft, op.edge, op.op);
        return;
      case "update_edge":
        this.opUpdateEdge(draft, op.id, op.patch, op.op, op as unknown as Record<string, unknown>);
        return;
      case "delete_edge":
        if (draft.edges[op.id] === undefined) {
          throw new GraphOpError(op.op, `边不存在：${op.id}`);
        }
        delete draft.edges[op.id];
        return;
      case "upsert_blackboard_slot":
        this.opUpsertBlackboard(draft, op.slot, op.op);
        return;
      case "delete_blackboard_slot":
        if (draft.blackboard[op.key] === undefined) {
          throw new GraphOpError(op.op, `黑板槽位不存在：${op.key}`);
        }
        delete draft.blackboard[op.key];
        return;
      case "update_graph_meta":
        this.opUpdateMeta(draft, op.patch, op.op);
        return;
      case "group_to_subgraph":
        this.opGroupToSubgraph(draft, op, ctx);
        return;
      case "rebind_node_prefab":
        this.opRebind(draft, op, ctx);
        return;
      default: {
        const exhaustive: never = op;
        throw new GraphOpError("unknown", `未知操作：${JSON.stringify(exhaustive)}`);
      }
    }
  }

  private opInstantiate(
    draft: GraphTopologyDef,
    op: Extract<GraphOp, { op: "instantiate_prefab" }>,
    ctx: EditorContext,
  ): void {
    const prefab = ctx.prefabs.get(op.prefabId);
    if (prefab === undefined) {
      throw new GraphOpError(op.op, `预制件不存在：${op.prefabId}`);
    }
    if (prefab.assetKind === "pack") {
      throw new GraphOpError(
        op.op,
        `预制件 '${op.prefabId}' 是多节点模板包（pack），不可作为单个节点实例化；请将其 pack.nodes / pack.edges 展开为独立的节点与连线操作`,
        "E_instantiate_pack_not_allowed",
      );
    }
    const uid = op.uid ?? nextUid(draft, prefab.id.split(":")[1] ?? prefab.primitive);
    ensureNewUid(draft, uid, op.op);
    const node: NodeInstanceDef = {
      uid,
      prefabId: prefab.id,
      syncedPrefabVersion: prefab.version,
      primitive: prefab.primitive,
      overrides: structuredClone(op.overrides ?? {}),
      lifecycle: "active",
      execMode: "active",
    };
    // 指挥官身份分配下沉到图内核：AI 助手/提案/工厂直接实例化 builtin:commander 时
    // 不再全部拿预制件默认 C-01，而是按当前图已有指挥官谱系顺延。
    const prefabAuthority = (prefab.defaults as Partial<NodeConfig> | undefined)?.authority;
    const overrideAuthority = node.overrides.authority;
    const commanderRole = overrideAuthority?.role ?? prefabAuthority?.role;
    if (commanderRole === "commander") {
      const explicitId = overrideAuthority?.commanderId?.trim();
      if (explicitId) {
        // 全树（含 inlineGraph 与同批新增节点）显式重复编号立即拒绝，不等到事后诊断。
        if (commanderSlotsInGraph(draft, ctx.prefabs).has(explicitId)) {
          throw new GraphOpError(
            op.op,
            `指挥官编号 ${explicitId} 已在整棵权威树中出现，请重新指定全局唯一编号`,
            "E_COMMANDER_DUPLICATE",
          );
        }
      } else {
        const parentId =
          overrideAuthority?.parentCommanderId?.trim() ||
          prefabAuthority?.parentCommanderId?.trim();
        const identity = nextCommanderIdentityInGraph(
          draft,
          ctx.prefabs,
          parentId,
          overrideAuthority?.level,
        );
        node.overrides = {
          ...node.overrides,
          authority: {
            ...prefabAuthority,
            ...node.overrides.authority,
            role: "commander",
            ...identity,
          },
        };
      }
    }
    draft.nodes[uid] = node;
    this.syncWiringNode(draft, node, ctx, {
      wiringProvidedOrChanged: op.overrides?.wiring !== undefined,
      portsProvided: op.overrides?.ports !== undefined,
    });
  }

  private opAddCustom(
    draft: GraphTopologyDef,
    op: Extract<GraphOp, { op: "add_custom_node" }>,
    ctx: EditorContext,
  ): void {
    if (!PRIMITIVES.has(op.primitive)) {
      throw new GraphOpError(op.op, `未知原语：${String(op.primitive)}`);
    }
    if (op.config === undefined || typeof op.config !== "object") {
      throw new GraphOpError(op.op, "自定义节点必须提供完整 config");
    }
    const uid = op.uid ?? nextUid(draft, op.primitive);
    ensureNewUid(draft, uid, op.op);
    const node: NodeInstanceDef = {
      uid,
      primitive: op.primitive,
      overrides: structuredClone(op.config) as Partial<NodeConfig>,
      lifecycle: "active",
      execMode: "active",
    };
    draft.nodes[uid] = node;
    if (node.overrides.wiring !== undefined) {
      this.syncWiringNode(draft, node, ctx, {
        wiringProvidedOrChanged: true,
        portsProvided: node.overrides.ports !== undefined,
      });
    }
  }

  private opPatch(
    draft: GraphTopologyDef,
    op: Extract<GraphOp, { op: "patch_node_overrides" }>,
    ctx: EditorContext,
  ): void {
    const node = requireNode(draft, op.uid, op.op);
    const rawOp = op as unknown as Record<string, unknown>;
    const hasPatchObj = op.patch !== null && typeof op.patch === "object" && !Array.isArray(op.patch);
    const hasUnset = Array.isArray(op.unsetFields) && op.unsetFields.length > 0;
    if (!hasPatchObj && !hasUnset) {
      const hint =
        rawOp.overrides !== undefined
          ? 'patch_node_overrides 必须使用对象字段 patch（不是 overrides），例如：{ op: "patch_node_overrides", uid: "...", patch: { ... } }'
          : 'patch_node_overrides 必须提供对象字段 patch（或 unsetFields），例如：{ op: "patch_node_overrides", uid: "...", patch: { ... } }';
      throw new GraphOpError(op.op, hint);
    }
    const patchRec = hasPatchObj ? (op.patch as Record<string, unknown>) : {};
    const overrides = structuredClone(node.overrides) as Record<string, unknown>;
    if (hasPatchObj) mergeIntoOverrides(overrides, patchRec);
    for (const field of op.unsetFields ?? []) delete overrides[field as string];
    node.overrides = overrides as Partial<NodeConfig>;
    const wiringProvidedOrChanged =
      Object.prototype.hasOwnProperty.call(patchRec, "wiring") ||
      (op.unsetFields ?? []).includes("wiring");
    const portsProvided = Object.prototype.hasOwnProperty.call(patchRec, "ports");
    this.syncWiringNode(draft, node, ctx, { wiringProvidedOrChanged, portsProvided });
  }

  /**
   * 内核纯布线守卫（自动端口同步 + relay_in ↔ relay_out 双向镜像）：
   * - 提供或修改 wiring 时自动用 buildWiringPorts 补齐/修复失同步的 ports；
   * - relay_in 更新时自动镜像 groupName / color / channels / ports 到同组所有 active relay_out；
   * - relay_out 新建或清空 channels 时，若同组 active relay_in 已存在，自动反向镜像其通道与端口。
   */
  private syncWiringNode(
    draft: GraphTopologyDef,
    node: NodeInstanceDef,
    ctx: EditorContext,
    opts: { wiringProvidedOrChanged: boolean; portsProvided: boolean },
  ): void {
    if (node.lifecycle !== "active") return;
    let effectiveWiring = resolveEffectiveWiring(node, ctx.prefabs);
    if (!effectiveWiring) return;

    let reverseMirrored = false;
    if (effectiveWiring.kind === "relay_out" && (effectiveWiring.channels ?? []).length === 0) {
      const groupKey = normalizeRelayGroupKey(effectiveWiring);
      if (groupKey) {
        const sourceIn = findActiveRelayInForGroup(draft, node.uid, groupKey, ctx.prefabs);
        if (sourceIn) {
          const mirroredChannels = structuredClone(sourceIn.channels ?? []);
          const nextWiring: NodeWiringConfig = {
            ...effectiveWiring,
            kind: "relay_out",
            ...(sourceIn.groupId !== undefined ? { groupId: sourceIn.groupId } : {}),
            ...(sourceIn.groupName !== undefined ? { groupName: sourceIn.groupName } : {}),
            ...(sourceIn.color !== undefined ? { color: sourceIn.color } : {}),
            channels: mirroredChannels,
          };
          const changed =
            mirroredChannels.length > 0 ||
            nextWiring.groupName !== effectiveWiring.groupName ||
            nextWiring.color !== effectiveWiring.color ||
            nextWiring.groupId !== effectiveWiring.groupId;
          if (changed) {
            effectiveWiring = nextWiring;
            node.overrides.wiring = structuredClone(effectiveWiring);
            node.overrides.ports = buildWiringPorts(effectiveWiring);
            reverseMirrored = true;
          }
        }
      }
    }

    if (!reverseMirrored && opts.wiringProvidedOrChanged) {
      node.overrides.wiring = structuredClone(effectiveWiring);
      if (!opts.portsProvided || !areWiringPortsInSync(effectiveWiring, node.overrides.ports)) {
        node.overrides.ports = buildWiringPorts(effectiveWiring);
      }
    }

    if (
      effectiveWiring.kind === "relay_in" &&
      (opts.wiringProvidedOrChanged || (effectiveWiring.channels ?? []).length > 0)
    ) {
      const groupKey = normalizeRelayGroupKey(effectiveWiring);
      if (groupKey) {
        for (const [otherUid, otherNode] of Object.entries(draft.nodes)) {
          if (otherUid === node.uid || otherNode.lifecycle !== "active") continue;
          const otherWiring = resolveEffectiveWiring(otherNode, ctx.prefabs);
          if (!otherWiring || otherWiring.kind !== "relay_out") continue;
          if (normalizeRelayGroupKey(otherWiring) !== groupKey) continue;
          const mirroredChannels = structuredClone(effectiveWiring.channels ?? []);
          const nextOutWiring: NodeWiringConfig = {
            ...otherWiring,
            kind: "relay_out",
            ...(effectiveWiring.groupId !== undefined ? { groupId: effectiveWiring.groupId } : {}),
            ...(effectiveWiring.groupName !== undefined ? { groupName: effectiveWiring.groupName } : {}),
            ...(effectiveWiring.color !== undefined ? { color: effectiveWiring.color } : {}),
            channels: mirroredChannels,
          };
          otherNode.overrides = {
            ...otherNode.overrides,
            wiring: nextOutWiring,
            ports: buildWiringPorts(nextOutWiring),
          };
        }
      }
    }
  }

  private opArchive(
    draft: GraphTopologyDef,
    op: Extract<GraphOp, { op: "archive_node" }>,
    ctx: EditorContext,
  ): void {
    const node = requireNode(draft, op.uid, op.op);
    node.lifecycle = "archived";
    node.archivedAt = ctx.now();
    if (op.reason !== undefined) node.archivedReason = op.reason;
    // 不删边：禁用并留下 archivedByNode 标记，便于 restore 精确恢复。
    for (const edge of Object.values(draft.edges) as StoredEdge[]) {
      if (edge.from !== op.uid && edge.to !== op.uid) continue;
      if (edge.enabled) {
        edge.enabled = false;
        edge.archivedByNode = op.uid;
      }
    }
  }

  private opRestore(
    draft: GraphTopologyDef,
    op: Extract<GraphOp, { op: "restore_node" }>,
  ): void {
    const node = requireNode(draft, op.uid, op.op);
    node.lifecycle = "active";
    delete node.archivedAt;
    delete node.archivedReason;
    for (const edge of Object.values(draft.edges) as StoredEdge[]) {
      if (edge.archivedByNode === undefined) continue;
      if (edge.from !== op.uid && edge.to !== op.uid) continue;
      const other = edge.from === op.uid ? edge.to : edge.from;
      const otherNode = draft.nodes[other];
      if (otherNode === undefined || otherNode.lifecycle !== "active") continue;
      // 归档标记的来源节点也必须已恢复（或已被物理销毁），否则继续挂起。
      const marker = draft.nodes[edge.archivedByNode];
      if (marker !== undefined && marker.lifecycle !== "active") continue;
      edge.enabled = true;
      delete edge.archivedByNode;
    }
  }

  private opPurge(
    draft: GraphTopologyDef,
    op: Extract<GraphOp, { op: "purge_node_hard" }>,
  ): void {
    if (op.confirmUid !== op.uid) {
      throw new GraphOpError(op.op, `硬删必须二次确认：confirmUid 必须等于 uid（${op.uid}）`);
    }
    requireNode(draft, op.uid, op.op);
    delete draft.nodes[op.uid];
    for (const [id, edge] of Object.entries(draft.edges)) {
      if (edge.from === op.uid || edge.to === op.uid) delete draft.edges[id];
    }
  }

  private opAddEdge(draft: GraphTopologyDef, edge: EdgeDefV2, opName: string): void {
    if (edge === undefined || typeof edge.id !== "string" || edge.id.length === 0) {
      throw new GraphOpError(opName, "边必须携带非空 id");
    }
    if (FORBIDDEN_OBJECT_KEYS.has(edge.id)) {
      throw new GraphOpError(opName, `禁止使用保留键作为边 id：${edge.id}`);
    }
    // 同 id 视为更新/重放（提案二次 apply 或不同幂等键重放），不抛错、不重复计数；
    // 只有「不同 edge.id、同 from/to/端口/kind/route」才判定为语义重复边。
    const existingSameId = draft.edges[edge.id];
    if (draft.nodes[edge.from] === undefined) {
      throw new GraphOpError(opName, `边 ${edge.id} 的起点节点不存在：${edge.from}`);
    }
    if (draft.nodes[edge.to] === undefined) {
      throw new GraphOpError(opName, `边 ${edge.id} 的终点节点不存在：${edge.to}`);
    }
    // C-P2-02 根修：同源、同目标、同端口（缺省端口归一化为节点首个端口）的语义重复边
    // 不再允许叠加（重复边会把同一 prompt/sink 内容聚合多次）。不同来源接同一端口仍合法。
    const fromPort = edge.fromPort?.trim() || this.firstPortId(draft, edge.from, "outputs");
    const toPort = edge.toPort?.trim() || this.firstPortId(draft, edge.to, "inputs");
    const route = edge.conditionRoute?.trim() ?? "";
    for (const existing of Object.values(draft.edges) as EdgeDefV2[]) {
      if (existing.id === edge.id) continue;
      if (existing.enabled === false) continue;
      if (existing.from !== edge.from || existing.to !== edge.to) continue;
      if (existing.kind !== edge.kind) continue;
      if ((existing.conditionRoute?.trim() ?? "") !== route) continue;
      const existingFromPort =
        existing.fromPort?.trim() || this.firstPortId(draft, existing.from, "outputs");
      const existingToPort =
        existing.toPort?.trim() || this.firstPortId(draft, existing.to, "inputs");
      if (existingFromPort !== fromPort || existingToPort !== toPort) continue;
      throw new GraphOpError(
        opName,
        `已存在同源同目标口的边（${existing.id}）：${edge.from}.${fromPort || "默认出口"} → ${edge.to}.${toPort || "默认入口"}；不同来源接入同一端口仍是允许的，无需重复添加相同来源`,
        "duplicate_edge",
      );
    }
    const stored = structuredClone(edge);
    if (stored.enabled === undefined) stored.enabled = existingSameId?.enabled ?? true;
    if (stored.archivedByNode === undefined && existingSameId?.archivedByNode !== undefined) {
      stored.archivedByNode = existingSameId.archivedByNode;
    }
    draft.edges[edge.id] = stored;
  }

  /** 返回节点端口表首个端口 id（显式 ports 优先，否则回退原语默认端口）；无端口时为空串。 */
  private firstPortId(
    draft: GraphTopologyDef,
    uid: string,
    direction: "inputs" | "outputs",
  ): string {
    const node = draft.nodes[uid];
    if (node === undefined) return "";
    let config: NodeConfig | undefined;
    try {
      config = this.prefabs.resolveInstance(node);
    } catch {
      config = undefined;
    }
    const declared = config?.ports?.[direction];
    if (Array.isArray(declared)) return declared[0]?.id?.trim() ?? "";
    const defaults = defaultPortsForPrimitive(node.primitive);
    return defaults[direction][0]?.id ?? "";
  }

  private opUpdateEdge(
    draft: GraphTopologyDef,
    id: string,
    patch: Partial<Omit<EdgeDefV2, "id">>,
    opName: string,
    rawOp?: Record<string, unknown>,
  ): void {
    const edge = Object.prototype.hasOwnProperty.call(draft.edges, id) ? draft.edges[id] : undefined;
    if (edge === undefined || FORBIDDEN_OBJECT_KEYS.has(id)) throw new GraphOpError(opName, `边不存在：${id}`);
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      const hint =
        rawOp?.edge !== undefined
          ? 'update_edge 必须使用对象字段 patch（不是 edge），例如：{ op: "update_edge", id: "...", patch: { toPort: "part_a" } }'
          : 'update_edge 必须提供对象字段 patch，例如：{ op: "update_edge", id: "...", patch: { toPort: "part_a" } }';
      throw new GraphOpError(opName, hint);
    }
    assertNoForbiddenKeys(patch, opName);
    const record = edge as unknown as Record<string, unknown>;
    for (const key of Object.keys(patch)) {
      if (key === "id" || FORBIDDEN_OBJECT_KEYS.has(key)) {
        throw new GraphOpError(opName, `update_edge 禁止修改不可变或保留字段：${key}`);
      }
      const value = (patch as Record<string, unknown>)[key];
      if (value === undefined) delete record[key];
      else record[key] = structuredClone(value);
    }
  }

  private opUpsertBlackboard(
    draft: GraphTopologyDef,
    slot: BlackboardSlotDef,
    opName: string,
  ): void {
    if (slot === undefined || typeof slot.key !== "string" || slot.key.length === 0) {
      throw new GraphOpError(opName, "黑板槽位必须携带非空 key");
    }
    if (FORBIDDEN_OBJECT_KEYS.has(slot.key)) {
      throw new GraphOpError(opName, `禁止使用保留键作为黑板槽位 key：${slot.key}`);
    }
    assertNoForbiddenKeys(slot, opName);
    draft.blackboard[slot.key] = structuredClone(slot);
  }

  private opUpdateMeta(
    draft: GraphTopologyDef,
    patch: Extract<GraphOp, { op: "update_graph_meta" }>["patch"],
    opName: string,
  ): void {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new GraphOpError(opName, 'update_graph_meta 必须提供对象字段 patch，例如：{ op: "update_graph_meta", patch: { name: "..." } }');
    }
    assertNoForbiddenKeys(patch, opName);
    for (const key of Object.keys(patch)) {
      if (!ALLOWED_GRAPH_META_KEYS.has(key)) {
        throw new GraphOpError(opName, `update_graph_meta 不允许修改字段：${key}`);
      }
    }
    if (patch.maxLoopCount !== undefined) {
      if (!Number.isInteger(patch.maxLoopCount) || patch.maxLoopCount < 0) {
        throw new GraphOpError(opName, `maxLoopCount 必须是非负整数，收到 ${String(patch.maxLoopCount)}`);
      }
    }
    const record = draft as unknown as Record<string, unknown>;
    for (const key of Object.keys(patch)) {
      const value = (patch as Record<string, unknown>)[key];
      if (value === undefined) delete record[key];
      else record[key] = structuredClone(value);
    }
  }

  private opGroupToSubgraph(
    draft: GraphTopologyDef,
    op: Extract<GraphOp, { op: "group_to_subgraph" }>,
    ctx: EditorContext,
  ): void {
    if (!Array.isArray(op.nodeUids) || op.nodeUids.length === 0) {
      throw new GraphOpError(op.op, "nodeUids 不能为空");
    }
    const selected = [...new Set(op.nodeUids)];
    if (selected.length !== op.nodeUids.length) {
      throw new GraphOpError(op.op, "nodeUids 含重复节点");
    }
    for (const uid of selected) {
      const node = requireNode(draft, uid, op.op);
      if (node.lifecycle !== "active") {
        throw new GraphOpError(op.op, `节点 ${uid} 已归档，不能编组`);
      }
    }
    if (typeof op.newGraphId !== "string" || op.newGraphId.length === 0) {
      throw new GraphOpError(op.op, "newGraphId 不能为空");
    }
    assertSafeId(op.newGraphId, "newGraphId");
    if (op.newGraphId === draft.id) {
      throw new GraphOpError(op.op, "newGraphId 不能与当前图相同");
    }
    if (ctx.pending.has(op.newGraphId) || ctx.store.loadTopology(op.newGraphId) !== undefined) {
      throw new GraphOpError(op.op, `目标产线已存在：${op.newGraphId}`);
    }

    const subgraphUid = op.subgraphNodeUid ?? nextUid(draft, "subgraph");
    ensureNewUid(draft, subgraphUid, op.op);
    const selectedSet = new Set(selected);

    const subNodes: Record<string, NodeInstanceDef> = {};
    const subEdges: Record<string, StoredEdge> = {};
    const inputMap: Record<string, string> = {};
    const outputMap: Record<string, string> = {};

    for (const uid of [...selected].sort(compareIds)) {
      subNodes[uid] = structuredClone(draft.nodes[uid]);
    }
    const parentEdges = Object.values(draft.edges).sort((a, b) => compareIds(a.id, b.id)) as StoredEdge[];
    for (const edge of parentEdges) {
      if (selectedSet.has(edge.from) && selectedSet.has(edge.to)) {
        subEdges[edge.id] = structuredClone(edge);
        delete draft.edges[edge.id];
      }
    }

    // 外部入边 → 子图 source 端口
    for (const edge of parentEdges) {
      if (selectedSet.has(edge.from) || !selectedSet.has(edge.to)) continue;
      const portUid = uniqueSubUid(`${subgraphUid}_in_${sanitize(edge.id)}`, subNodes);
      subNodes[portUid] = {
        uid: portUid,
        primitive: "source",
        overrides: {
          label: `入口 ${edge.id}`,
          toolMode: "none",
          source: { active: true, supply: "limited", quota: 1 },
        },
        lifecycle: "active",
        execMode: "active",
      };
      const portEdgeId = uniqueEdgeId(`${edge.id}__in`, subEdges);
      subEdges[portEdgeId] = {
        id: portEdgeId,
        from: portUid,
        to: edge.to,
        kind: "required",
        enabled: true,
      };
      inputMap[portUid] = edge.id;
      edge.to = subgraphUid;
    }

    // 外部出边 → 子图 sink 端口
    for (const edge of parentEdges) {
      if (!selectedSet.has(edge.from) || selectedSet.has(edge.to)) continue;
      const portUid = uniqueSubUid(`${subgraphUid}_out_${sanitize(edge.id)}`, subNodes);
      subNodes[portUid] = {
        uid: portUid,
        primitive: "sink",
        overrides: {
          label: `出口 ${edge.id}`,
          toolMode: "none",
          sink: { outputPath: `ports/${sanitize(edge.id)}.md`, format: "markdown" },
        },
        lifecycle: "active",
        execMode: "active",
      };
      const portEdgeId = uniqueEdgeId(`${edge.id}__out`, subEdges);
      subEdges[portEdgeId] = {
        id: portEdgeId,
        from: edge.from,
        to: portUid,
        kind: "required",
        enabled: true,
      };
      outputMap[portUid] = edge.id;
      edge.from = subgraphUid;
    }

    for (const uid of selected) delete draft.nodes[uid];

    draft.nodes[subgraphUid] = {
      uid: subgraphUid,
      primitive: "subgraph",
      overrides: {
        label: `子图 ${op.newGraphId}`,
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
        subgraph: {
          targetGraphId: op.newGraphId,
          targetVersion: 1,
          inputMap,
          outputMap,
        },
      },
      lifecycle: "active",
      execMode: "active",
    };

    ctx.pending.set(op.newGraphId, {
      schemaVersion: 2,
      id: op.newGraphId,
      name: `子图 ${op.newGraphId}`,
      profileTags: [],
      version: 1,
      maxLoopCount: draft.maxLoopCount,
      blackboard: structuredClone(draft.blackboard),
      nodes: subNodes,
      edges: subEdges,
    });
  }

  /**
   * W2-4：原子重绑节点预制件。
   * - prefabId === undefined：Unpack 解绑（展平生效配置到 overrides，清除 prefabId）。
   * - prefabId 非空：校验存在 + primitive 一致；按 canonicalJson 清理与目标默认值重合的 overrides。
   */
  private opRebind(
    draft: GraphTopologyDef,
    op: Extract<GraphOp, { op: "rebind_node_prefab" }>,
    ctx: EditorContext,
  ): void {
    const node = draft.nodes[op.uid];
    if (node === undefined || node.lifecycle !== "active") {
      throw new GraphOpError(op.op, `重绑目标不存在或已归档：${op.uid}`, "E_rebind_missing_node");
    }

    if (op.prefabId == null || op.prefabId === "") {
      // Unpack：把完整生效配置展平写入 overrides，彻底去除预制件绑定（兼容 undefined / null / ""）。
      const effective = ctx.prefabs.resolveInstance(node);
      node.overrides = effective as Partial<NodeConfig>;
      delete node.prefabId;
      delete node.syncedPrefabVersion;
      return;
    }

    const target = ctx.prefabs.get(op.prefabId);
    if (target === undefined) {
      throw new GraphOpError(op.op, `目标预制件不存在：${op.prefabId}`, "E01_unknown_prefab");
    }
    if (target.assetKind === "pack") {
      throw new GraphOpError(
        op.op,
        `目标预制件 '${target.id}' 是多节点模板包（pack），不可重绑到单个节点`,
        "E_rebind_pack_not_allowed",
      );
    }
    if (target.primitive !== node.primitive) {
      throw new GraphOpError(
        op.op,
        `重绑原语不一致：节点 ${node.uid} 是 ${node.primitive}，目标预制件 ${target.id} 是 ${target.primitive}`,
        "E_rebind_primitive_mismatch",
      );
    }

    if (op.clearMatchingOverrides !== false) {
      const probe: NodeInstanceDef = {
        uid: "__rebind_probe__",
        primitive: target.primitive,
        prefabId: target.id,
        overrides: {},
        lifecycle: "active",
        execMode: "active",
      };
      const targetDefaults = ctx.prefabs.resolveInstance(probe) as unknown as Record<string, unknown>;
      const cleared: Partial<NodeConfig> = {};
      for (const [key, value] of Object.entries(node.overrides)) {
        if (canonicalJson(value) !== canonicalJson(targetDefaults[key])) {
          (cleared as Record<string, unknown>)[key] = value;
        }
      }
      node.overrides = cleared;
    }

    node.prefabId = target.id;
    node.syncedPrefabVersion = target.version;
  }

  // ── Per-Graph 互斥 ──

  private async withLock<T>(graphId: string, fn: () => Promise<T> | T): Promise<T> {
    const previous = this.locks.get(graphId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.locks.set(graphId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(graphId) === tail) this.locks.delete(graphId);
    }
  }
}

// ═══════════════════════════════════════════════════════════
// 工具
// ═══════════════════════════════════════════════════════════

function emptyTopology(graphId: string): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id: graphId,
    name: graphId,
    profileTags: [],
    version: 0,
    maxLoopCount: 5,
    blackboard: {},
    nodes: {},
    edges: {},
  };
}

function opDiagnostic(err: GraphOpError): GraphDiagnostic {
  return { code: err.code, severity: "error", message: err.message };
}

function warningsOf(diagnostics: GraphDiagnostic[]): GraphDiagnostic[] {
  return diagnostics.filter((diag) => diag.severity === "warning");
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 与 diagnose-v2 一致的诊断排序：severity → code → nodeId → edgeId。 */
function compareDiagnostics(a: GraphDiagnostic, b: GraphDiagnostic): number {
  const rank = (diag: GraphDiagnostic): number => (diag.severity === "error" ? 0 : 1);
  return (
    rank(a) - rank(b) ||
    compareIds(a.code, b.code) ||
    compareIds(a.nodeId ?? "", b.nodeId ?? "") ||
    compareIds(a.edgeId ?? "", b.edgeId ?? "")
  );
}

function requireNode(
  draft: GraphTopologyDef,
  uid: string,
  opName: string,
): NodeInstanceDef {
  const node = draft.nodes[uid];
  if (node === undefined) throw new GraphOpError(opName, `节点不存在：${uid}`);
  return node;
}

function ensureNewUid(draft: GraphTopologyDef, uid: string, opName: string): void {
  if (typeof uid !== "string" || uid.length === 0) {
    throw new GraphOpError(opName, "uid 不能为空");
  }
  if (draft.nodes[uid] !== undefined) {
    throw new GraphOpError(opName, `节点 uid 重复：${uid}`);
  }
}

function nextUid(draft: GraphTopologyDef, prefix: string): string {
  const slug = sanitize(prefix) || "node";
  let index = Object.keys(draft.nodes).length + 1;
  for (;;) {
    const uid = `n_${String(index).padStart(3, "0")}_${slug}`;
    if (draft.nodes[uid] === undefined) return uid;
    index++;
  }
}

function commanderSlotsInGraph(
  draft: GraphTopologyDef,
  prefabs: PrefabRegistryPort,
): Map<string, number> {
  const slots = new Map<string, number>();
  try {
    for (const record of collectAuthorityTree(draft, prefabs)) {
      if (record.role !== "commander") continue;
      const commanderId = String(record.commanderId ?? "").trim();
      if (!commanderId || slots.has(commanderId)) continue;
      slots.set(commanderId, typeof record.level === "number" ? record.level : 1);
    }
    return slots;
  } catch {
    // 既有节点预制件损坏时退回根层扫描，具体错误由 diagnoseGraphV2/diagnoseAuthorityTree 报告。
    for (const existing of Object.values(draft.nodes)) {
      if (existing.lifecycle !== "active") continue;
      let config: NodeConfig;
      try {
        config = prefabs.resolveInstance(existing);
      } catch {
        continue;
      }
      const authority = config.authority;
      const commanderId = String(authority?.commanderId ?? "").trim();
      if (authority?.role !== "commander" || !commanderId || slots.has(commanderId)) continue;
      slots.set(commanderId, typeof authority.level === "number" ? authority.level : 1);
    }
    return slots;
  }
}

function nextCommanderIdentityInGraph(
  draft: GraphTopologyDef,
  prefabs: PrefabRegistryPort,
  parentId?: string,
  explicitLevel?: number,
): { commanderId: string; level: number; parentCommanderId?: string } {
  const slots = commanderSlotsInGraph(draft, prefabs);
  if (parentId) {
    const prefix = `${parentId}-`;
    let maxSuffix = 0;
    for (const commanderId of slots.keys()) {
      if (!commanderId.startsWith(prefix)) continue;
      const suffix = Number(commanderId.slice(prefix.length));
      if (Number.isFinite(suffix) && suffix > maxSuffix) maxSuffix = suffix;
    }
    const parentLevel = slots.get(parentId);
    return {
      commanderId: `${prefix}${String(maxSuffix + 1).padStart(2, "0")}`,
      level: explicitLevel ?? (parentLevel !== undefined ? parentLevel + 1 : 2),
      parentCommanderId: parentId,
    };
  }
  let maxTop = 0;
  for (const commanderId of slots.keys()) {
    const match = /^C-(\d+)$/.exec(commanderId);
    if (match) maxTop = Math.max(maxTop, Number(match[1]));
  }
  return {
    commanderId: `C-${String(maxTop + 1).padStart(2, "0")}`,
    level: explicitLevel ?? 1,
  };
}

function sanitize(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+|_+$/g, "").toLowerCase();
}

function uniqueSubUid(base: string, nodes: Record<string, NodeInstanceDef>): string {
  let uid = base;
  let suffix = 2;
  while (nodes[uid] !== undefined) {
    uid = `${base}_${suffix}`;
    suffix++;
  }
  return uid;
}

function uniqueEdgeId(base: string, edges: Record<string, StoredEdge>): string {
  let id = base;
  let suffix = 2;
  while (edges[id] !== undefined) {
    id = `${base}_${suffix}`;
    suffix++;
  }
  return id;
}

const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const ALLOWED_GRAPH_META_KEYS: ReadonlySet<string> = new Set([
  "name",
  "description",
  "profileTags",
  "maxLoopCount",
  "defaultBudget",
]);

function assertNoForbiddenKeys(value: unknown, opName: string, seen = new Set<unknown>()): void {
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertNoForbiddenKeys(item, opName, seen);
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      throw new GraphOpError(opName, `禁止使用原型污染保留键：${key}`);
    }
    assertNoForbiddenKeys(obj[key], opName, seen);
  }
}

function mergeIntoOverrides(target: Record<string, unknown>, patch: Record<string, unknown>): void {
  for (const key of Object.keys(patch)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
    const value = patch[key];
    if (value === undefined) {
      delete target[key];
      continue;
    }
    if (NESTED_CONFIG_KEYS.has(key)) {
      const merged =
        target[key] !== null && typeof target[key] === "object" && !Array.isArray(target[key])
          ? structuredClone(target[key] as Record<string, unknown>)
          : {};
      const patchObj =
        value !== null && typeof value === "object" && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : {};
      for (const subKey of Object.keys(patchObj)) {
        if (FORBIDDEN_OBJECT_KEYS.has(subKey)) continue;
        const subValue = patchObj[subKey];
        if (subValue === undefined) delete merged[subKey];
        else merged[subKey] = structuredClone(subValue);
      }
      target[key] = merged;
    } else {
      target[key] = structuredClone(value);
    }
  }
}

const WIRING_KINDS: ReadonlySet<string> = new Set<WiringKind>([
  "reroute",
  "hub",
  "relay_in",
  "relay_out",
]);

function resolveEffectiveWiring(
  node: NodeInstanceDef,
  prefabs: PrefabRegistryPort,
): NodeWiringConfig | undefined {
  let baseWiring: NodeWiringConfig | undefined;
  if (node.prefabId !== undefined) {
    try {
      const baseConfig = prefabs.resolveInstance({ ...node, overrides: {} });
      if (baseConfig.wiring && WIRING_KINDS.has(baseConfig.wiring.kind)) {
        baseWiring = baseConfig.wiring;
      }
    } catch {
      /* 预制件不存在时交由后续 diagnoseGraphV2 报 E09 */
    }
  }
  const overrideWiring = node.overrides?.wiring;
  if (!baseWiring && !overrideWiring) return undefined;
  const merged = {
    ...(baseWiring ?? {}),
    ...(overrideWiring ?? {}),
  } as NodeWiringConfig;
  if (!WIRING_KINDS.has(merged.kind)) return undefined;
  return merged;
}

function findActiveRelayInForGroup(
  draft: GraphTopologyDef,
  excludeUid: string,
  groupKey: string,
  prefabs: PrefabRegistryPort,
): NodeWiringConfig | undefined {
  let fallback: NodeWiringConfig | undefined;
  for (const uid of Object.keys(draft.nodes).sort(compareIds)) {
    if (uid === excludeUid) continue;
    const candidate = draft.nodes[uid];
    if (!candidate || candidate.lifecycle !== "active") continue;
    const wiring = resolveEffectiveWiring(candidate, prefabs);
    if (!wiring || wiring.kind !== "relay_in") continue;
    if (normalizeRelayGroupKey(wiring) !== groupKey) continue;
    if ((wiring.channels ?? []).length > 0) return wiring;
    if (!fallback) fallback = wiring;
  }
  return fallback;
}

function areWiringPortsInSync(
  wiring: NodeWiringConfig,
  ports: NodePortsConfig | undefined,
): boolean {
  if (!ports) return false;
  const expected = buildWiringPorts(wiring);
  const actualInputs = ports.inputs ?? [];
  const actualOutputs = ports.outputs ?? [];
  if (actualInputs.length !== expected.inputs.length || actualOutputs.length !== expected.outputs.length) {
    return false;
  }
  for (let i = 0; i < expected.inputs.length; i++) {
    const a = actualInputs[i]!;
    const b = expected.inputs[i]!;
    if (a.id !== b.id || a.label !== b.label || a.dataType !== b.dataType) return false;
  }
  for (let i = 0; i < expected.outputs.length; i++) {
    const a = actualOutputs[i]!;
    const b = expected.outputs[i]!;
    if (a.id !== b.id || a.label !== b.label || a.dataType !== b.dataType) return false;
  }
  return true;
}
