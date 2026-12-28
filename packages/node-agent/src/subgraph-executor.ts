/**
 * @calcite/node-agent v2 —— SubgraphNodeExecutor（子图复用执行器）。
 *
 * 通过依赖注入 `runSubgraph` 与 `@calcite/runtime` 解耦，避免包循环依赖。
 * 负责：嵌套深度熔断、inputMap 装配、outputMap 汇总、子图 CostMetrics 透传。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  canonicalJson,
  sha256Hex,
  type BundleItem,
  type CompiledNodePlan,
  type CostMetrics,
  type ExecutorCreateContextV2,
  type GraphTopologyDef,
  type MediaAttachment,
  type NodeExecutorV2,
  type NodeRequestV2,
  type NodeResultV2,
  type PortDataType,
  type PortDef,
} from "@calcite/contract";

export interface SubgraphOuterPortInput {
  content: string;
  attachments?: MediaAttachment[];
  dataType?: PortDataType;
  bundleItems?: BundleItem[];
}

export interface SubgraphPortOutput {
  content: string;
  attachments?: MediaAttachment[];
  dataType?: PortDataType;
  bundleItems?: BundleItem[];
}

export interface SubgraphInvokeRequest {
  /** 父运行 ID（RT-1：即使在 mapMode 下也始终保留真实父 runId，确保预算/追踪链路不中断）。 */
  runId: string;
  /** RT-1：显式父运行 ID（与 runId 对齐，供调用方明确区分父 Run 与子 Run）。 */
  parentRunId?: string;
  /** RT-1：mapMode 单项派生子运行标识提示（如 `${parentRunId}__map_${idx}`）。 */
  subRunIdHint?: string;
  /** RT-1：mapMode 当前单项下标（0-based）。 */
  mapItemIndex?: number;
  /** RT-1：mapMode 当前单项确定性内容哈希键（用于隔离分支与单项缓存）。 */
  mapItemKey?: string;
  /** RT-1：要求子运行时使用的隔离分支 ID（如 `map_<itemKey>`），消除并发槽位/黑板竞态。 */
  childBranchId?: string;
  graphId: string;
  branchId: string;
  parentNodeUid: string;
  targetGraphId: string;
  targetVersion?: number;
  /** external（默认）= 引用外部图包；chamber = 内联室/芯片节点（支持任意层嵌套，零机械深度上限）。 */
  mode?: "external" | "chamber";
  /** chamber 模式下的外壳室节点 UID。 */
  chamberUid?: string;
  /** chamber 模式下的内联子图拓扑（含 __chamber_in__ / __chamber_out__ 总排）。 */
  inlineGraph?: GraphTopologyDef;
  /** chamber 模式下按输入引脚 ID 汇总的完整多模态/打包入参。 */
  outerPortInputs?: Record<string, SubgraphOuterPortInput>;
  /** 当前子图嵌套深度（父图根节点为 0，子图调用为 1…）。 */
  depth: number;
  /** 父节点输入原文。 */
  input: string;
  /** 按 inputMap 装配好的子图 source 端口 → 上游载荷。 */
  inputs: Record<string, string>;
  /** W21-8：本轮实时按输入端口聚合的上游载荷（避免下游误读旧留档）。 */
  portInputs?: Record<string, string>;
  cwd: string;
  signal?: AbortSignal;
}

export interface SubgraphInvokeResult {
  /** 子图整体输出（无 outputMap 时直接作为父节点 content）。 */
  output: string;
  /** 主输出正文（chamber 模式下与 output 对齐）。 */
  content?: string;
  /** 子图 sink 节点 uid → 产出。 */
  outputs: Record<string, string>;
  /** chamber 模式下按输出引脚 ID 汇总的多路输出（透传给 NodeResultV2.portOutputs）。 */
  portOutputs?: Record<string, SubgraphPortOutput>;
  /** 透传的媒体素材附件。 */
  attachments?: MediaAttachment[];
  /** 透传的集合/封包项。 */
  bundleItems?: BundleItem[];
  /** 子图/室节点的子运行 ID。 */
  subRunId?: string;
  cost?: CostMetrics;
  error?: string;
}

export interface SubgraphExecutorOptions {
  runSubgraph: (req: SubgraphInvokeRequest) => Promise<SubgraphInvokeResult>;
  /** 当前深度；根图创建时为 0，子图运行时递增。 */
  depth?: number;
  /** 深度上限（默认 5；`depth >= maxDepth` 立即熔断）。 */
  maxDepth?: number;
}

function flattenPortInputs(
  portInputs?: NodeRequestV2["portInputs"],
): Record<string, string> | undefined {
  if (!portInputs) return undefined;
  const out: Record<string, string> = {};
  for (const [portId, items] of Object.entries(portInputs)) {
    if (!Array.isArray(items) || items.length === 0) continue;
    const nonEmpty = items.map((item) => item.content).filter((s) => s.length > 0);
    out[portId] = nonEmpty.length > 0 ? nonEmpty.join("\n\n") : "";
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function mapInputs(
  inputMap: Record<string, string>,
  input: string,
  portInputs?: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [port, source] of Object.entries(inputMap)) {
    if (source === "$input" || source === "input" || source === "{{input}}") {
      out[port] = input;
    } else if (source.startsWith("$port.")) {
      const portId = source.slice("$port.".length);
      if (portInputs && Object.prototype.hasOwnProperty.call(portInputs, portId)) {
        out[port] = portInputs[portId]!;
      } else {
        out[port] = source;
      }
    } else if (portInputs && Object.prototype.hasOwnProperty.call(portInputs, source)) {
      out[port] = portInputs[source]!;
    } else {
      out[port] = source;
    }
  }
  return out;
}

function declaredChamberInputPins(node: CompiledNodePlan): PortDef[] {
  const outerInputs = node.config.ports?.inputs;
  if (outerInputs && outerInputs.length > 0) return outerInputs;
  const inBus = node.config.subgraph?.inlineGraph?.nodes?.["__chamber_in__"];
  return inBus?.overrides?.ports?.outputs ?? [];
}

function buildChamberOuterPortInputs(
  node: CompiledNodePlan,
  req: NodeRequestV2,
): Record<string, SubgraphOuterPortInput> {
  const declaredPins = declaredChamberInputPins(node);
  const declaredById = new Map(declaredPins.map((p) => [p.id, p]));
  const out: Record<string, SubgraphOuterPortInput> = {};

  if (req.portInputs) {
    for (const [portId, items] of Object.entries(req.portInputs)) {
      if (!Array.isArray(items) || items.length === 0) continue;
      const nonEmpty = items.map((item) => item.content).filter((s) => s.length > 0);
      const content = nonEmpty.length > 0 ? nonEmpty.join("\n\n") : "";
      const byUri = new Map<string, MediaAttachment>();
      const bundleItems: BundleItem[] = [];
      let dataType: PortDataType | undefined;

      for (const item of items) {
        if (dataType === undefined && item.dataType !== undefined) {
          dataType = item.dataType;
        }
        if (item.attachments) {
          for (const att of item.attachments) {
            if (!byUri.has(att.uri)) byUri.set(att.uri, att);
          }
        }
        if (item.bundleItems && item.bundleItems.length > 0) {
          for (const b of item.bundleItems) bundleItems.push(b);
        }
      }

      if (dataType === undefined) {
        dataType = declaredById.get(portId)?.dataType;
      }
      const attachments = [...byUri.values()];
      out[portId] = {
        content,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(dataType !== undefined ? { dataType } : {}),
        ...(bundleItems.length > 0 ? { bundleItems } : {}),
      };
    }
  }

  // 默认端口 "in" 回退映射到首个已声明输入引脚（兼容未显式标 toPort 的外部入边）。
  if (
    out.in !== undefined &&
    declaredPins.length > 0 &&
    !declaredById.has("in")
  ) {
    const firstPin = declaredPins[0]!;
    if (out[firstPin.id] === undefined) {
      out[firstPin.id] = {
        ...out.in,
        ...(out.in.dataType === undefined && firstPin.dataType !== undefined
          ? { dataType: firstPin.dataType }
          : {}),
      };
    }
  }

  // 若无按端口入参，则用 req.input / req.attachments / req.bundleItems 回退映射到首个声明引脚（或 "in"）。
  if (
    Object.keys(out).length === 0 &&
    (req.input.length > 0 ||
      (req.attachments !== undefined && req.attachments.length > 0) ||
      (req.bundleItems !== undefined && req.bundleItems.length > 0))
  ) {
    const firstPin = declaredPins[0];
    const targetPinId = firstPin?.id ?? "in";
    out[targetPinId] = {
      content: req.input,
      ...(req.attachments && req.attachments.length > 0 ? { attachments: req.attachments } : {}),
      ...(firstPin?.dataType !== undefined ? { dataType: firstPin.dataType } : {}),
      ...(req.bundleItems && req.bundleItems.length > 0 ? { bundleItems: req.bundleItems } : {}),
    };
  }

  return out;
}

function extractMapItems(raw: string, jsonPath?: string): unknown[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try {
    let parsed: unknown = JSON.parse(trimmed);
    if (jsonPath && jsonPath.trim()) {
      for (const seg of jsonPath.trim().split(".")) {
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          parsed = (parsed as Record<string, unknown>)[seg];
        } else {
          parsed = undefined;
          break;
        }
      }
    }
    if (Array.isArray(parsed)) return parsed;
  } catch {
    /* fallback to line split */
  }
  return trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function sumCostMetrics(list: Array<CostMetrics | undefined>): CostMetrics | undefined {
  let seen = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let estimatedUsd = 0;
  let durationMs = 0;
  let model = "";
  for (const c of list) {
    if (!c) continue;
    seen = true;
    inputTokens += c.inputTokens ?? 0;
    outputTokens += c.outputTokens ?? 0;
    cacheReadTokens += c.cacheReadTokens ?? 0;
    estimatedUsd += c.estimatedUsd ?? 0;
    durationMs = Math.max(durationMs, c.durationMs ?? 0);
    if (!model && c.model) model = c.model;
  }
  if (!seen) return undefined;
  return { inputTokens, outputTokens, cacheReadTokens, estimatedUsd, durationMs, model: model || "map-reduce" };
}

interface MapItemMemoRecord {
  schemaVersion: 1;
  itemKey: string;
  output: string;
  content?: string;
  outputs: Record<string, string>;
  portOutputs?: Record<string, SubgraphPortOutput>;
  attachments?: MediaAttachment[];
  bundleItems?: BundleItem[];
  subRunId?: string;
  cachedAt: number;
}

function sanitizeMemoSegment(raw: string): string {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "");
  return cleaned || "node";
}

function resolveMapMemoDir(
  cwd: string,
  graphId: string,
  branchId: string,
  nodeUid: string,
  explicitMemoize: boolean | undefined,
): string | undefined {
  if (explicitMemoize === false) return undefined;
  const graphRoot = join(resolve(cwd), ".calcite", "graphs", sanitizeMemoSegment(graphId));
  if (explicitMemoize !== true && !existsSync(graphRoot)) {
    return undefined;
  }
  return join(
    graphRoot,
    "archive",
    "branches",
    sanitizeMemoSegment(branchId || "main"),
    "map-memo",
    sanitizeMemoSegment(nodeUid),
  );
}

function attachmentsStillPresentOnDisk(cwd: string, attachments?: readonly MediaAttachment[]): boolean {
  if (!attachments || attachments.length === 0) return true;
  const base = resolve(cwd);
  for (const att of attachments) {
    const uri = att.uri?.trim();
    if (!uri) continue;
    if (uri.startsWith("mount://") || uri.startsWith("http://") || uri.startsWith("https://")) continue;
    const abs = isAbsolute(uri) ? uri : resolve(base, uri);
    if (!existsSync(abs)) return false;
  }
  return true;
}

function readMapItemMemo(memoDir: string, itemKey: string, cwd: string): SubgraphInvokeResult | undefined {
  const file = join(memoDir, `${itemKey}.json`);
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as MapItemMemoRecord;
    if (!parsed || parsed.schemaVersion !== 1 || parsed.itemKey !== itemKey) return undefined;
    if (!attachmentsStillPresentOnDisk(cwd, parsed.attachments)) return undefined;
    return {
      output: parsed.output,
      ...(parsed.content !== undefined ? { content: parsed.content } : {}),
      outputs: parsed.outputs ?? {},
      ...(parsed.portOutputs ? { portOutputs: parsed.portOutputs } : {}),
      ...(parsed.attachments ? { attachments: parsed.attachments } : {}),
      ...(parsed.bundleItems ? { bundleItems: parsed.bundleItems } : {}),
      ...(parsed.subRunId ? { subRunId: parsed.subRunId } : {}),
    };
  } catch {
    return undefined;
  }
}

function writeMapItemMemo(memoDir: string, itemKey: string, result: SubgraphInvokeResult): void {
  try {
    const file = join(memoDir, `${itemKey}.json`);
    mkdirSync(dirname(file), { recursive: true });
    const record: MapItemMemoRecord = {
      schemaVersion: 1,
      itemKey,
      output: result.output ?? result.content ?? "",
      ...(result.content !== undefined ? { content: result.content } : {}),
      outputs: result.outputs ?? {},
      ...(result.portOutputs ? { portOutputs: result.portOutputs } : {}),
      ...(result.attachments && result.attachments.length > 0 ? { attachments: result.attachments } : {}),
      ...(result.bundleItems && result.bundleItems.length > 0 ? { bundleItems: result.bundleItems } : {}),
      ...(result.subRunId ? { subRunId: result.subRunId } : {}),
      cachedAt: Date.now(),
    };
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    writeFileSync(tmp, JSON.stringify(record, null, 2), "utf8");
    try {
      renameSync(tmp, file);
    } catch {
      rmSync(tmp, { force: true });
    }
  } catch {
    /* 缓存落盘异常不得阻断主运行 */
  }
}

export class SubgraphNodeExecutor implements NodeExecutorV2 {
  readonly nodeUid: string;
  private readonly node: CompiledNodePlan;
  private readonly ctx: ExecutorCreateContextV2;
  private readonly opts: SubgraphExecutorOptions;
  private readonly depth: number;
  private readonly maxDepth: number;

  constructor(node: CompiledNodePlan, ctx: ExecutorCreateContextV2, opts: SubgraphExecutorOptions) {
    this.node = node;
    this.nodeUid = node.uid;
    this.ctx = ctx;
    this.opts = opts;
    this.depth = opts.depth ?? 0;
    this.maxDepth = opts.maxDepth ?? 5;
  }

  async execute(req: NodeRequestV2): Promise<NodeResultV2> {
    const cfg = this.node.config.subgraph;
    const isChamber = cfg?.mode === "chamber";

    // 仅外部图包引用做循环深度熔断；内联室节点（Chamber）为有限嵌套树，零机械深度上限。
    if (!isChamber && this.depth >= this.maxDepth) {
      return {
        content: "",
        error: `subgraph_depth_exceeded: depth ${this.depth} >= maxDepth ${this.maxDepth}`,
      };
    }
    if (req.signal?.aborted) return { content: "", error: "aborted" };

    const flatPortInputs = flattenPortInputs(req.portInputs);

    // W30：动态并发 Map-Reduce 扇出（对应 LangGraph Send），支持 chamber 与 external 两种子图。
    if (cfg?.mapMode?.enabled === true) {
      if (isChamber && !cfg.inlineGraph) {
        return { content: "", error: "chamber_inline_graph_missing" };
      }
      if (!isChamber && !cfg.targetGraphId) {
        return { content: "", error: "subgraph_target_missing" };
      }
      const declaredPins = declaredChamberInputPins(this.node);
      const primaryListPortId =
        req.portInputs && Object.keys(req.portInputs).length > 0
          ? req.portInputs.in
            ? "in"
            : declaredPins[0]?.id && req.portInputs[declaredPins[0].id]
              ? declaredPins[0].id
              : Object.keys(req.portInputs)[0]!
          : declaredPins[0]?.id ?? "in";
      const primaryListText =
        req.portInputs?.[primaryListPortId] && req.portInputs[primaryListPortId]!.length > 0
          ? req.portInputs[primaryListPortId]!
              .map((e) => e.content)
              .filter(Boolean)
              .join("\n")
          : req.input;
      const items = extractMapItems(primaryListText, cfg.mapMode.inputJsonPath);
      if (items.length === 0) {
        return { content: "[]", verdict: "PASS", route: "pass", bundleItems: [] };
      }
      const maxConcurrency = Math.max(1, Math.min(32, Math.floor(cfg.mapMode.maxConcurrency ?? 4)));
      const onItemError = cfg.mapMode.onItemError ?? "fail_fast";
      const failFast = onItemError !== "collect_partial" && onItemError !== "continue";
      const memoDir = resolveMapMemoDir(
        req.cwd,
        this.ctx.graphId,
        this.ctx.branchId,
        this.nodeUid,
        cfg.mapMode.memoizeItems,
      );
      const useMemoRead = Boolean(memoDir) && cfg.mapMode.retryFailedItemsOnly !== false;
      const targetSig = isChamber
        ? sha256Hex(canonicalJson(cfg.inlineGraph))
        : `${cfg.targetGraphId}@${cfg.targetVersion ?? "latest"}`;

      const orderedResults: Array<{
        index: number;
        item: unknown;
        itemKey: string;
        output?: string;
        error?: string;
        cached?: boolean;
        result?: SubgraphInvokeResult;
      }> = new Array(items.length);
      let cursor = 0;
      let fatalError: string | undefined;
      let cacheHits = 0;
      let executedCount = 0;
      let completedCount = 0;

      req.hooks?.onProgress?.({
        phase: "map_start",
        completed: 0,
        total: items.length,
        message: `开始并发映射 ${items.length} 项（并发度 ${maxConcurrency}）`,
      });

      const sideInputsSig: Record<string, Array<{ content: string; attachments?: Array<{ uri: string; sha256?: string }> }>> = {};
      if (req.portInputs) {
        for (const [portId, entries] of Object.entries(req.portInputs)) {
          if (portId === primaryListPortId) continue;
          sideInputsSig[portId] = entries.map((e) => ({
            content: e.content,
            ...(e.attachments && e.attachments.length > 0
              ? { attachments: e.attachments.map((a) => ({ uri: a.uri, ...(a.sha256 ? { sha256: a.sha256 } : {}) })) }
              : {}),
          }));
        }
      }

      const worker = async (): Promise<void> => {
        while (true) {
          if (req.signal?.aborted) {
            fatalError = "aborted";
            return;
          }
          if (failFast && fatalError) return;
          const idx = cursor++;
          if (idx >= items.length) return;
          const item = items[idx];
          const itemStr = typeof item === "string" ? item : JSON.stringify(item);
          const itemKey = sha256Hex(
            canonicalJson({
              v: 1,
              item,
              sideInputsSig,
              targetSig,
              inputMap: cfg.inputMap ?? {},
              outputMap: cfg.outputMap ?? {},
            }),
          ).slice(0, 16);

          // RT-1：命中单项内容哈希缓存（且本地附件未丢失）→ 零费用复用，不调用 runSubgraph
          if (useMemoRead && memoDir) {
            const cached = readMapItemMemo(memoDir, itemKey, req.cwd);
            if (cached) {
              cacheHits += 1;
              const outStr = cached.content ?? cached.output ?? "";
              orderedResults[idx] = {
                index: idx,
                item,
                itemKey,
                output: outStr,
                cached: true,
                result: cached,
              };
              completedCount += 1;
              req.hooks?.onProgress?.({
                phase: "map_item_cached",
                completed: completedCount,
                total: items.length,
                currentItem: itemStr.slice(0, 120),
                message: `复用缓存项 #${idx + 1} (${completedCount}/${items.length})`,
                ...(cached.attachments && cached.attachments.length > 0
                  ? { partialAttachments: [...cached.attachments] }
                  : {}),
              });
              continue;
            }
          }

          // 保留除列表主口外的其余侧输入端口（如 ref_image / style_guide / audio 等）供每一路并行子图共享读取
          let itemPortInputs: NodeRequestV2["portInputs"] | undefined;
          if (req.portInputs && Object.keys(req.portInputs).length > 0) {
            itemPortInputs = {};
            for (const [portId, entries] of Object.entries(req.portInputs)) {
              if (portId === primaryListPortId) continue;
              itemPortInputs[portId] = entries;
            }
            itemPortInputs[primaryListPortId] = [{ fromNodeUid: "__map__", content: itemStr }];
          }
          const itemFlatPorts = flattenPortInputs(itemPortInputs);
          const itemReq: NodeRequestV2 = {
            ...req,
            input: itemStr,
            ...(itemPortInputs ? { portInputs: itemPortInputs } : { portInputs: undefined }),
          };
          // RT-1：隔离每条并发项的 childBranchId，并保留真实 parentRunId 防止预算/留痕链断裂
          const isolatedChildBranchId = `map_${itemKey}`;
          const invoke: SubgraphInvokeRequest = isChamber
            ? {
                runId: this.ctx.runId,
                parentRunId: this.ctx.runId,
                subRunIdHint: `${this.ctx.runId}__map_${idx}`,
                mapItemIndex: idx,
                mapItemKey: itemKey,
                childBranchId: isolatedChildBranchId,
                graphId: this.ctx.graphId,
                branchId: this.ctx.branchId,
                parentNodeUid: this.nodeUid,
                targetGraphId: cfg.targetGraphId || `${this.nodeUid}__chamber`,
                mode: "chamber",
                chamberUid: this.nodeUid,
                inlineGraph: cfg.inlineGraph!,
                outerPortInputs: buildChamberOuterPortInputs(this.node, itemReq),
                ...(itemFlatPorts ? { portInputs: itemFlatPorts } : {}),
                depth: this.depth + 1,
                input: itemStr,
                inputs: {},
                cwd: req.cwd,
                ...(req.signal ? { signal: req.signal } : {}),
              }
            : {
                runId: this.ctx.runId,
                parentRunId: this.ctx.runId,
                subRunIdHint: `${this.ctx.runId}__map_${idx}`,
                mapItemIndex: idx,
                mapItemKey: itemKey,
                childBranchId: isolatedChildBranchId,
                graphId: this.ctx.graphId,
                branchId: this.ctx.branchId,
                parentNodeUid: this.nodeUid,
                targetGraphId: cfg.targetGraphId,
                ...(cfg.targetVersion !== undefined ? { targetVersion: cfg.targetVersion } : {}),
                ...(itemFlatPorts ? { portInputs: itemFlatPorts } : {}),
                depth: this.depth + 1,
                input: itemStr,
                inputs: mapInputs(cfg.inputMap ?? {}, itemStr, itemFlatPorts ?? flatPortInputs),
                cwd: req.cwd,
                ...(req.signal ? { signal: req.signal } : {}),
              };
          executedCount += 1;
          try {
            const subRes = await this.opts.runSubgraph(invoke);
            if (subRes.error) {
              orderedResults[idx] = { index: idx, item, itemKey, error: subRes.error, result: subRes };
              completedCount += 1;
              req.hooks?.onProgress?.({
                phase: "map_item_failed",
                completed: completedCount,
                total: items.length,
                currentItem: itemStr.slice(0, 120),
                message: `映射项 #${idx + 1} 失败：${subRes.error.slice(0, 120)}`,
              });
              if (failFast && !fatalError) fatalError = `map_item_${idx}_failed: ${subRes.error}`;
            } else {
              const outStr = subRes.content ?? subRes.output ?? "";
              orderedResults[idx] = { index: idx, item, itemKey, output: outStr, cached: false, result: subRes };
              if (memoDir) writeMapItemMemo(memoDir, itemKey, subRes);
              completedCount += 1;
              req.hooks?.onProgress?.({
                phase: "map_item_done",
                completed: completedCount,
                total: items.length,
                currentItem: itemStr.slice(0, 120),
                message: `完成映射项 #${idx + 1} (${completedCount}/${items.length})`,
                ...(subRes.attachments && subRes.attachments.length > 0
                  ? { partialAttachments: [...subRes.attachments] }
                  : {}),
              });
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            orderedResults[idx] = { index: idx, item, itemKey, error: msg };
            completedCount += 1;
            req.hooks?.onProgress?.({
              phase: "map_item_failed",
              completed: completedCount,
              total: items.length,
              currentItem: itemStr.slice(0, 120),
              message: `映射项 #${idx + 1} 异常：${msg.slice(0, 120)}`,
            });
            if (failFast && !fatalError) fatalError = `map_item_${idx}_failed: ${msg}`;
          }
        }
      };

      const runners = Array.from({ length: Math.min(maxConcurrency, items.length) }, () => worker());
      await Promise.all(runners);

      const totalCost = sumCostMetrics(orderedResults.map((r) => r?.result?.cost));
      if (fatalError) {
        return {
          content: JSON.stringify(
            orderedResults.filter(Boolean).map((r) => ({ index: r.index, output: r.output, error: r.error })),
            null,
            2,
          ),
          error: fatalError,
          ...(totalCost ? { cost: totalCost } : {}),
          signalMeta: {
            total: items.length,
            cacheHits,
            executedCount,
            failedCount: orderedResults.filter((r) => Boolean(r?.error)).length,
            maxConcurrency,
          },
        };
      }

      const byUri = new Map<string, MediaAttachment>();
      const bundleItems: BundleItem[] = [];
      const structuredManifest: Array<{
        index: number;
        item: unknown;
        itemKey: string;
        output?: string;
        error?: string;
        cached?: boolean;
        attachments: MediaAttachment[];
      }> = [];
      const payloadList = orderedResults.map((entry, idx) => {
        const out = entry?.output ?? "";
        const itemAtts = entry?.result?.attachments ?? [];
        for (const att of itemAtts) {
          if (!byUri.has(att.uri)) byUri.set(att.uri, att);
        }
        const firstKind = itemAtts[0]?.kind;
        const itemDataType: PortDataType =
          firstKind === "image"
            ? "image"
            : firstKind === "video"
              ? "video"
              : firstKind === "audio"
                ? "audio"
                : "text";
        bundleItems.push({
          id: `${this.nodeUid}:map:${idx}`,
          label: `并行项 #${idx + 1}`,
          dataType: itemDataType,
          fromNodeUid: this.nodeUid,
          content: entry?.error ? `[ERROR] ${entry.error}` : out,
          ...(itemAtts.length > 0 ? { attachments: [...itemAtts] } : {}),
        });
        structuredManifest.push({
          index: idx,
          item: entry?.item,
          itemKey: entry?.itemKey ?? String(idx),
          ...(entry?.error ? { error: entry.error } : { output: out }),
          ...(entry?.cached !== undefined ? { cached: entry.cached } : {}),
          attachments: [...itemAtts],
        });
        return entry?.error ? { index: idx, item: entry.item, error: entry.error } : out;
      });
      const mergedAttachments = [...byUri.values()];
      req.hooks?.onProgress?.({
        phase: "map_complete",
        completed: items.length,
        total: items.length,
        message: `并发映射完成（共 ${items.length} 项，命中缓存 ${cacheHits} 项）`,
        ...(mergedAttachments.length > 0 ? { partialAttachments: mergedAttachments } : {}),
      });
      const mainContent = JSON.stringify(payloadList, null, 2);
      const manifestContent = JSON.stringify(structuredManifest, null, 2);
      const primaryOutPort = this.node.config.ports?.outputs?.[0]?.id ?? "out";
      const portOutputs: NonNullable<NodeResultV2["portOutputs"]> = {
        [primaryOutPort]: {
          content: mainContent,
          ...(mergedAttachments.length > 0 ? { attachments: mergedAttachments } : {}),
          bundleItems,
          dataType: "json",
        },
        manifest: {
          content: manifestContent,
          ...(mergedAttachments.length > 0 ? { attachments: mergedAttachments } : {}),
          bundleItems,
          dataType: "json",
        },
      };
      return {
        content: mainContent,
        verdict: "PASS",
        route: "pass",
        bundleItems,
        portOutputs,
        signalMeta: {
          total: items.length,
          cacheHits,
          executedCount,
          failedCount: orderedResults.filter((r) => Boolean(r?.error)).length,
          maxConcurrency,
        },
        ...(mergedAttachments.length > 0 ? { attachments: mergedAttachments } : {}),
        ...(totalCost ? { cost: totalCost } : {}),
      };
    }

    if (isChamber) {
      if (!cfg.inlineGraph) {
        return { content: "", error: "chamber_inline_graph_missing" };
      }
      const outerPortInputs = buildChamberOuterPortInputs(this.node, req);
      const invoke: SubgraphInvokeRequest = {
        runId: this.ctx.runId,
        graphId: this.ctx.graphId,
        branchId: this.ctx.branchId,
        parentNodeUid: this.nodeUid,
        targetGraphId: cfg.targetGraphId || `${this.nodeUid}__chamber`,
        mode: "chamber",
        chamberUid: this.nodeUid,
        inlineGraph: cfg.inlineGraph,
        outerPortInputs,
        depth: this.depth + 1,
        input: req.input,
        inputs: {},
        ...(flatPortInputs !== undefined ? { portInputs: flatPortInputs } : {}),
        cwd: req.cwd,
        ...(req.signal ? { signal: req.signal } : {}),
      };

      let result: SubgraphInvokeResult;
      try {
        result = await this.opts.runSubgraph(invoke);
      } catch (err) {
        return { content: "", error: `chamber_failed: ${(err as Error).message}` };
      }

      const primaryContent = result.content ?? result.output ?? "";
      if (result.error) {
        return {
          content: primaryContent,
          error: result.error,
          ...(result.cost ? { cost: result.cost } : {}),
        };
      }

      return {
        content: primaryContent,
        verdict: "PASS",
        route: "pass",
        ...(result.attachments && result.attachments.length > 0
          ? { attachments: result.attachments }
          : {}),
        ...(result.bundleItems && result.bundleItems.length > 0
          ? { bundleItems: result.bundleItems }
          : {}),
        ...(result.portOutputs && Object.keys(result.portOutputs).length > 0
          ? { portOutputs: result.portOutputs }
          : {}),
        ...(result.cost ? { cost: result.cost } : {}),
      };
    }

    if (!cfg || !cfg.targetGraphId) return { content: "", error: "subgraph_target_missing" };

    const invoke: SubgraphInvokeRequest = {
      runId: this.ctx.runId,
      graphId: this.ctx.graphId,
      branchId: this.ctx.branchId,
      parentNodeUid: this.nodeUid,
      targetGraphId: cfg.targetGraphId,
      ...(cfg.targetVersion !== undefined ? { targetVersion: cfg.targetVersion } : {}),
      depth: this.depth + 1,
      input: req.input,
      inputs: mapInputs(cfg.inputMap ?? {}, req.input, flatPortInputs),
      ...(flatPortInputs !== undefined ? { portInputs: flatPortInputs } : {}),
      cwd: req.cwd,
      ...(req.signal ? { signal: req.signal } : {}),
    };

    let result: SubgraphInvokeResult;
    try {
      result = await this.opts.runSubgraph(invoke);
    } catch (err) {
      return { content: "", error: `subgraph_failed: ${(err as Error).message}` };
    }

    if (result.error) {
      return {
        content: result.output ?? "",
        error: result.error,
        ...(result.cost ? { cost: result.cost } : {}),
      };
    }

    const outputs = result.outputs ?? {};
    const outputMap = cfg.outputMap ?? {};
    const mapped: Record<string, string> = {};
    for (const [childSinkUid, parentKey] of Object.entries(outputMap)) {
      const value = outputs[childSinkUid];
      if (value !== undefined) mapped[parentKey] = value;
    }
    const content = Object.keys(mapped).length > 0 ? Object.values(mapped).join("\n") : result.output;

    return {
      content,
      verdict: "PASS",
      route: "pass",
      ...(result.cost ? { cost: result.cost } : {}),
    };
  }

  async reset(): Promise<void> {
    /* 子图运行时负责自身状态 */
  }

  refresh(): void {
    /* 无状态 */
  }

  dispose(): void {
    /* 无状态 */
  }
}
