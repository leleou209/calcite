/**
 * @calcite/node-agent —— Wave 29 `FlowLoopExecutor`（确定性 0-LLM 循环激发器与 Go Back 回环节点）。
 *
 * 支持两种角色：
 * - `role: "driver"`：驱动 `for_each / count / while` 确定性循环，接收 `return` 边回传并按 `collectMode` 汇总产出后走 `done` 出口；
 * - `role: "go_back"`：按确定性条件触发 `return` 回环边或走 `exit` 放行。
 */
import type {
  BundleItem,
  CompiledNodePlan,
  FlowLoopConditionConfig,
  MediaAttachment,
  NodeExecutorV2,
  NodeRequestV2,
  NodeResultV2,
} from "@calcite/contract";

function extractJsonPath(raw: string, path: string): unknown {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const parts = path.split(".").map((p) => p.trim()).filter(Boolean);
  let cur: unknown = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export function evaluateFlowLoopCondition(
  condition: FlowLoopConditionConfig | undefined,
  content: string,
): boolean {
  const cfg = condition ?? { kind: "always" as const };
  let matched = false;
  switch (cfg.kind) {
    case "always":
      matched = true;
      break;
    case "non_empty":
      matched = content.trim().length > 0;
      break;
    case "contains":
      matched = cfg.pattern ? content.includes(cfg.pattern) : false;
      break;
    case "equals":
      matched = content.trim() === (cfg.pattern ?? "").trim();
      break;
    case "regex":
      if (cfg.pattern) {
        try {
          matched = new RegExp(cfg.pattern).test(content);
        } catch {
          matched = false;
        }
      }
      break;
    case "json_truthy":
      if (cfg.jsonPath) {
        matched = Boolean(extractJsonPath(content, cfg.jsonPath));
      } else {
        try {
          matched = Boolean(JSON.parse(content));
        } catch {
          matched = false;
        }
      }
      break;
    default:
      matched = false;
  }
  return cfg.negate === true ? !matched : matched;
}

function parseForEachItems(raw: string, inputJsonPath?: string): unknown[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (inputJsonPath?.trim()) {
    const extracted = extractJsonPath(trimmed, inputJsonPath.trim());
    if (Array.isArray(extracted)) return extracted;
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    /* 非 JSON 数组则按非空行切分 */
  }
  return trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function formatCollected(
  items: string[],
  collectMode: "array_json" | "newline" | "last" | undefined,
): string {
  switch (collectMode ?? "array_json") {
    case "newline":
      return items.join("\n");
    case "last":
      return items.length > 0 ? items[items.length - 1]! : "";
    case "array_json":
    default: {
      const parsed = items.map((item) => {
        try {
          return JSON.parse(item);
        } catch {
          return item;
        }
      });
      return JSON.stringify(parsed);
    }
  }
}

function dedupeLoopAttachments(lists: ReadonlyArray<ReadonlyArray<MediaAttachment> | undefined>): MediaAttachment[] {
  const byUri = new Map<string, MediaAttachment>();
  for (const list of lists) {
    if (!list) continue;
    for (const att of list) {
      if (att?.uri && !byUri.has(att.uri)) byUri.set(att.uri, att);
    }
  }
  return [...byUri.values()];
}

function looksLikeItemError(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("[ERROR]")) return trimmed;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: unknown };
      if (typeof parsed?.error === "string" && parsed.error.trim()) return parsed.error.trim();
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

export interface FlowLoopExecutorSnapshot {
  schemaVersion: 1;
  initialized: boolean;
  iteration: number;
  forEachItems: unknown[];
  collected: string[];
  collectedAttachments: MediaAttachment[];
  collectedBundleItems: BundleItem[];
}

export class FlowLoopExecutor implements NodeExecutorV2 {
  readonly nodeUid: string;
  private readonly plan: CompiledNodePlan;
  private initialized = false;
  private iteration = 0;
  private forEachItems: unknown[] = [];
  private collected: string[] = [];
  private collectedAttachments: MediaAttachment[] = [];
  private collectedBundleItems: BundleItem[] = [];

  constructor(plan: CompiledNodePlan) {
    this.plan = plan;
    this.nodeUid = plan.uid;
  }

  async execute(req: NodeRequestV2): Promise<NodeResultV2> {
    const cfg = this.plan.config.flowLoop;
    if (!cfg) {
      return { content: "", error: `flow_loop 节点 ${this.nodeUid} 缺少 flowLoop 配置` };
    }
    if (cfg.role === "go_back") {
      return this.executeGoBack(req);
    }
    return this.executeDriver(req);
  }

  private collectReturnedMedia(req: NodeRequestV2, returnedText: string): void {
    const loopBackPayloads = req.portInputs?.loop_back;
    const incomingAtts = dedupeLoopAttachments([
      ...(loopBackPayloads ?? []).map((p) => p.attachments),
      req.attachments,
    ]);
    for (const att of incomingAtts) {
      if (!this.collectedAttachments.some((a) => a.uri === att.uri)) {
        this.collectedAttachments.push(att);
      }
    }
    const incomingBundles: BundleItem[] = [];
    for (const entry of loopBackPayloads ?? []) {
      if (entry.bundleItems && entry.bundleItems.length > 0) {
        incomingBundles.push(...entry.bundleItems);
      }
    }
    if (incomingBundles.length === 0 && req.bundleItems && req.bundleItems.length > 0) {
      incomingBundles.push(...req.bundleItems);
    }
    if (incomingBundles.length > 0) {
      for (const bi of incomingBundles) {
        this.collectedBundleItems.push({ ...bi });
      }
    } else if (returnedText.trim().length > 0 || incomingAtts.length > 0) {
      const idx = this.collected.length;
      const firstKind = incomingAtts[0]?.kind;
      const dataType =
        firstKind === "image"
          ? "image"
          : firstKind === "video"
            ? "video"
            : firstKind === "audio"
              ? "audio"
              : "text";
      this.collectedBundleItems.push({
        id: `${this.nodeUid}:iter:${idx}`,
        label: `循环项 #${idx}`,
        dataType,
        fromNodeUid: this.nodeUid,
        content: returnedText,
        ...(incomingAtts.length > 0 ? { attachments: incomingAtts } : {}),
      });
    }
  }

  private buildDoneResult(doneContent: string, signalMeta: Record<string, unknown>): NodeResultV2 {
    const attachments = this.collectedAttachments.length > 0 ? [...this.collectedAttachments] : undefined;
    const bundleItems = this.collectedBundleItems.length > 0 ? [...this.collectedBundleItems] : undefined;
    return {
      content: doneContent,
      route: "done",
      ...(attachments ? { attachments } : {}),
      ...(bundleItems ? { bundleItems } : {}),
      portOutputs: {
        done: {
          content: doneContent,
          ...(attachments ? { attachments } : {}),
          ...(bundleItems ? { bundleItems } : {}),
        },
      },
      signalMeta,
    };
  }

  private executeDriver(req: NodeRequestV2): NodeResultV2 {
    const cfg = this.plan.config.flowLoop!;
    const mode = cfg.mode ?? "count";
    const executionMode = cfg.executionMode ?? "serial";
    const maxConcurrency = Math.max(1, Math.min(32, Math.floor(cfg.maxConcurrency ?? 4)));
    const onItemError = cfg.onItemError ?? "fail_fast";
    const maxIterations = Math.max(1, cfg.maxIterations || 100);

    const loopBackPayloads = req.portInputs?.loop_back;
    const isReturnTurn =
      this.initialized &&
      ((loopBackPayloads && loopBackPayloads.length > 0) || req.entry > 1);

    if (!this.initialized) {
      this.initialized = true;
      this.iteration = 0;
      this.collected = [];
      this.collectedAttachments = [];
      this.collectedBundleItems = [];
      if (mode === "for_each") {
        const initInput = req.portInputs?.in?.map((p) => p.content).join("\n") ?? req.input;
        this.forEachItems = parseForEachItems(initInput, cfg.inputJsonPath);
      }
    } else if (isReturnTurn) {
      const returnedText =
        loopBackPayloads && loopBackPayloads.length > 0
          ? loopBackPayloads.map((p) => p.content).join("\n")
          : req.input;
      const itemErr = looksLikeItemError(returnedText);
      if (itemErr && onItemError === "fail_fast" && executionMode === "parallel_map") {
        return {
          content: formatCollected(this.collected, cfg.collectMode),
          error: `flow_loop_item_failed: ${itemErr}`,
        };
      }
      this.collected.push(returnedText);
      this.collectReturnedMedia(req, returnedText);
    }

    const latestInput =
      isReturnTurn && this.collected.length > 0
        ? this.collected[this.collected.length - 1]!
        : req.input;

    if (mode === "for_each") {
      const total = Math.min(this.forEachItems.length, maxIterations);
      if (this.iteration >= total) {
        const doneContent = formatCollected(this.collected, cfg.collectMode);
        req.hooks?.onProgress?.({
          phase: "loop_done",
          completed: total,
          total,
          message: `循环完成（${this.collected.length}/${total}）`,
          ...(this.collectedAttachments.length > 0
            ? { partialAttachments: [...this.collectedAttachments] }
            : {}),
        });
        return this.buildDoneResult(doneContent, {
          iteration: this.iteration,
          total,
          done: true,
          executionMode,
          maxConcurrency,
          onItemError,
        });
      }
      const item = this.forEachItems[this.iteration];
      const itemStr = typeof item === "string" ? item : JSON.stringify(item);
      const currentIndex = this.iteration;
      this.iteration += 1;
      req.hooks?.onProgress?.({
        phase: "loop_iteration",
        completed: this.collected.length,
        total,
        currentItem: itemStr.slice(0, 120),
        message: `进入第 ${this.iteration}/${total} 轮迭代`,
        ...(this.collectedAttachments.length > 0
          ? { partialAttachments: [...this.collectedAttachments] }
          : {}),
      });
      return {
        content: itemStr,
        route: "body",
        portOutputs: { body: { content: itemStr } },
        signalMeta: {
          index: currentIndex,
          iteration: this.iteration,
          total,
          executionMode,
          maxConcurrency,
          onItemError,
        },
      };
    }

    if (mode === "count") {
      const total = Math.min(Math.max(1, cfg.count ?? 1), maxIterations);
      if (this.iteration >= total) {
        const doneContent = formatCollected(this.collected, cfg.collectMode);
        req.hooks?.onProgress?.({
          phase: "loop_done",
          completed: total,
          total,
          message: `计数循环完成（${total}/${total}）`,
          ...(this.collectedAttachments.length > 0
            ? { partialAttachments: [...this.collectedAttachments] }
            : {}),
        });
        return this.buildDoneResult(doneContent, { iteration: this.iteration, total, done: true });
      }
      const currentIndex = this.iteration;
      this.iteration += 1;
      const bodyPayload = isReturnTurn ? latestInput : req.input || String(currentIndex);
      req.hooks?.onProgress?.({
        phase: "loop_iteration",
        completed: this.collected.length,
        total,
        currentItem: String(currentIndex),
        message: `进入计数循环第 ${this.iteration}/${total} 轮`,
        ...(this.collectedAttachments.length > 0
          ? { partialAttachments: [...this.collectedAttachments] }
          : {}),
      });
      return {
        content: bodyPayload,
        route: "body",
        portOutputs: { body: { content: bodyPayload } },
        signalMeta: { index: currentIndex, iteration: this.iteration, total },
      };
    }

    // while 模式
    const shouldContinue =
      this.iteration < maxIterations &&
      evaluateFlowLoopCondition(cfg.condition, latestInput);
    if (!shouldContinue) {
      const doneContent = formatCollected(
        this.collected.length > 0 ? this.collected : [latestInput],
        cfg.collectMode,
      );
      req.hooks?.onProgress?.({
        phase: "loop_done",
        completed: this.iteration,
        total: Math.max(this.iteration, 1),
        message: `条件循环结束（共 ${this.iteration} 轮）`,
        ...(this.collectedAttachments.length > 0
          ? { partialAttachments: [...this.collectedAttachments] }
          : {}),
      });
      return this.buildDoneResult(doneContent, { iteration: this.iteration, done: true });
    }
    const currentIndex = this.iteration;
    this.iteration += 1;
    req.hooks?.onProgress?.({
      phase: "loop_iteration",
      completed: this.iteration - 1,
      total: maxIterations,
      currentItem: latestInput.slice(0, 120),
      message: `进入条件循环第 ${this.iteration}/${maxIterations} 轮`,
      ...(this.collectedAttachments.length > 0
        ? { partialAttachments: [...this.collectedAttachments] }
        : {}),
    });
    return {
      content: latestInput,
      route: "body",
      portOutputs: { body: { content: latestInput } },
      signalMeta: { index: currentIndex, iteration: this.iteration },
    };
  }

  private executeGoBack(req: NodeRequestV2): NodeResultV2 {
    const cfg = this.plan.config.flowLoop!;
    const maxIterations = Math.max(1, cfg.maxIterations || 100);
    const shouldReturn =
      this.iteration < maxIterations &&
      evaluateFlowLoopCondition(cfg.condition, req.input);
    const attachments = req.attachments && req.attachments.length > 0 ? [...req.attachments] : undefined;
    const bundleItems = req.bundleItems && req.bundleItems.length > 0 ? [...req.bundleItems] : undefined;

    if (shouldReturn) {
      this.iteration += 1;
      req.hooks?.onProgress?.({
        phase: "go_back_return",
        completed: this.iteration,
        total: maxIterations,
        message: `触发回环返回（第 ${this.iteration}/${maxIterations} 轮）`,
        ...(attachments ? { partialAttachments: attachments } : {}),
      });
      return {
        content: req.input,
        returnTriggered: true,
        returnCarryState: {
          iteration: this.iteration,
          ...(cfg.carryStateKey ? { key: cfg.carryStateKey } : {}),
          content: req.input,
          ...(attachments ? { attachments } : {}),
          ...(bundleItems ? { bundleItems } : {}),
        },
        ...(attachments ? { attachments } : {}),
        ...(bundleItems ? { bundleItems } : {}),
        portOutputs: {
          return: {
            content: req.input,
            ...(attachments ? { attachments } : {}),
            ...(bundleItems ? { bundleItems } : {}),
          },
        },
        signalMeta: { iteration: this.iteration, returned: true },
      };
    }

    req.hooks?.onProgress?.({
      phase: "go_back_exit",
      completed: this.iteration,
      total: Math.max(this.iteration, 1),
      message: "回环条件满足退出，放行 exit 出口",
      ...(attachments ? { partialAttachments: attachments } : {}),
    });
    return {
      content: req.input,
      route: "exit",
      ...(attachments ? { attachments } : {}),
      ...(bundleItems ? { bundleItems } : {}),
      portOutputs: {
        exit: {
          content: req.input,
          ...(attachments ? { attachments } : {}),
          ...(bundleItems ? { bundleItems } : {}),
        },
      },
      signalMeta: { iteration: this.iteration, exited: true },
    };
  }

  /** Wave C (RT-4)：导出循环驱动器（driver）无损内部状态快照，供检查点落盘；go_back 的回环计数由 runtime.returnCounts 权威持久化。 */
  getStateSnapshot(): FlowLoopExecutorSnapshot | undefined {
    if (this.plan.config.flowLoop?.role === "go_back") return undefined;
    return {
      schemaVersion: 1,
      initialized: this.initialized,
      iteration: this.iteration,
      forEachItems: structuredClone(this.forEachItems),
      collected: [...this.collected],
      collectedAttachments: structuredClone(this.collectedAttachments),
      collectedBundleItems: structuredClone(this.collectedBundleItems),
    };
  }

  /** Wave C (RT-4)：从检查点无损恢复循环内部状态（支持崩溃重启续跑不重复不丢项）。 */
  restoreStateSnapshot(state: unknown): void {
    if (!state || typeof state !== "object" || Array.isArray(state)) return;
    const snap = state as Partial<FlowLoopExecutorSnapshot>;
    this.initialized = snap.initialized === true;
    this.iteration =
      typeof snap.iteration === "number" && Number.isFinite(snap.iteration) && snap.iteration >= 0
        ? Math.floor(snap.iteration)
        : 0;
    this.forEachItems = Array.isArray(snap.forEachItems) ? structuredClone(snap.forEachItems) : [];
    this.collected = Array.isArray(snap.collected)
      ? snap.collected.filter((s): s is string => typeof s === "string")
      : [];
    this.collectedAttachments = Array.isArray(snap.collectedAttachments)
      ? structuredClone(snap.collectedAttachments)
      : [];
    this.collectedBundleItems = Array.isArray(snap.collectedBundleItems)
      ? structuredClone(snap.collectedBundleItems)
      : [];
  }

  async reset(): Promise<void> {
    this.initialized = false;
    this.iteration = 0;
    this.forEachItems = [];
    this.collected = [];
    this.collectedAttachments = [];
    this.collectedBundleItems = [];
  }

  refresh(): void {}

  dispose(): void {
    this.initialized = false;
    this.iteration = 0;
    this.forEachItems = [];
    this.collected = [];
    this.collectedAttachments = [];
    this.collectedBundleItems = [];
  }
}
