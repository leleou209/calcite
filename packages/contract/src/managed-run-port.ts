/**
 * @calcite/contract —— 受管运行守卫与预算纯契约（U05 ↔ U13 反转解耦窄口）。
 *
 * 本文件零运行时 I/O、零 `node:*`、零 `@calcite/store` / `@calcite/prefab` 依赖，
 * 供 `apps/daemon/src/modules/runs/*` 与 `apps/daemon/src/governance/*` 共同消费，
 * 彻底消除 U05 → U13 反向导入（AG-05）。
 */
import { canonicalJson, sha256Hex } from "./canonical.ts";
import { assertSafeId } from "./paths.ts";
import type * as G from "./governance.ts";
import type { ExecutionPlanV2, NodeConfig, NodeInstanceDef } from "./v2-types.ts";

export type ManagedGrant = {
  taskMaterials?: G.TaskMaterial[];
  allowedUids: ReadonlySet<string>;
  /**
   * 订单生效策略 `allowedPrefabIds` 白名单。缺省视为没有任何可写预制件授权；
   * 可写受管运行必须同时命中该白名单与预制件自身的授权能力。
   */
  allowedPrefabIds?: ReadonlySet<string> | readonly string[];
  /** 旧预算协议的执行成本上限；默认路径不提供，表示不按价格封顶。 */
  maxUsd?: number;
  goal: string;
  /** 同分支只读受管运行并发上限（订单 parallelism；缺省用全局配置）。 */
  maxParallel?: number;
};

export type ManagedGuard = (request: G.ManagedRun) => ManagedGrant;

/** 受管运行对工作区的访问模式：只读走共享读锁，可写必须拿独占写锁。 */
export type ManagedPlanAccess = "read" | "write";

/** 可选的预制件基准配置解析端口（兼容 PrefabRegistry 结构与纯函数）。 */
export type ManagedPrefabBaselineSource =
  | { resolveInstance(instance: NodeInstanceDef): NodeConfig }
  | ((uid: string, prefabId: string) => NodeConfig);

export interface ManagedRunMetaSnapshot {
  endedAt?: number;
  status?: string;
}

export interface ManagedRecordLookupDeps {
  exists(path: string): boolean;
  readText(path: string): string;
  readMeta(dir: string): ManagedRunMetaSnapshot | undefined;
  joinPath(...segments: string[]): string;
}

/** 只读工作节点的工具白名单（与 kernel/执行器的只读集合一致）。 */
const READONLY_TOOL_NAMES = ["read", "find", "grep", "ls"] as const;
const READONLY_TOOLS: ReadonlySet<string> = new Set(READONLY_TOOL_NAMES);
/** 只读自动化裁判 / 验收器允许的工具白名单（内置只读 + 结构化裁决）。 */
const READONLY_VERIFIER_TOOLS: ReadonlySet<string> = new Set([
  ...READONLY_TOOL_NAMES,
  "judge_decision",
  "ask_human",
]);
/** 确定性只读系统脚本算子白名单（严禁 file_export 写盘与 http_request 外部请求）。 */
const READONLY_SYSTEM_SCRIPT_OPS: ReadonlySet<string> = new Set([
  "doc_parse",
  "table_ops",
  "template_merge",
  "rule_router",
]);
/** 允许以有界测试脚本身份运行的具名测试框架。 */
const VALID_TEST_FRAMEWORKS: ReadonlySet<string> = new Set([
  "pytest",
  "vitest",
  "jest",
  "npm_test",
  "go_test",
  "cargo_test",
  "make_test",
]);
const MAX_MANAGED_SCRIPT_TIMEOUT_MS = 600_000;
const SAFE_VERIFY_SCRIPT_NAME_RE = /^(?:test|check|lint|typecheck|verify)(?:[-:_a-z0-9]*)?$/i;
const SAFE_EXEC_VERIFY_BINS: ReadonlySet<string> = new Set(["vitest", "jest", "tsc", "eslint", "pytest"]);
const FORBIDDEN_CMD_FLAGS: ReadonlySet<string> = new Set([
  "-e",
  "--eval",
  "-c",
  "--command",
  "-p",
  "--print",
  "--exec",
  "-exec",
  "--fix",
  "--write",
  "-u",
  "--update-snapshots",
]);
/** toolMode=readwrite 且未显式声明 tools 时执行器的缺省写工具集。 */
const DEFAULT_READWRITE_TOOL_NAMES = ["read", "write", "bash", "edit"] as const;
/** 禁止通过工具体现的额外能力（浏览器/桌面/MCP/CLI 应用/文件柜写/黑板写等）。 */
const FORBIDDEN_WRITABLE_TOOL_PREFIXES = ["browser_", "desktop_", "mcp__", "cua_"] as const;
const FORBIDDEN_WRITABLE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "spawn_agent",
  "vault_write",
  "vault_append",
  "vault_kv_set",
  "kb_record",
  "blackboard_write",
]);

export function actionRunId(domain: G.Domain, actionId: string): string {
  assertSafeId(domain.rootGraphId, "rootGraphId");
  assertSafeId(domain.branchId, "branchId");
  if (!actionId.trim()) throw new Error("受管执行缺少动作编号");
  return "run-g-" + sha256Hex(JSON.stringify([domain.rootGraphId, domain.branchId, actionId])).slice(0, 40);
}

/**
 * 纯版受管运行记录核对（由调用方注入文件系统与 RunMeta 读取器，保持契约层零 I/O）。
 */
export function lookupManagedRunRecord(
  dir: string,
  domain: G.Domain,
  actionId: string,
  active: boolean,
  deps: ManagedRecordLookupDeps,
  request?: G.ManagedRun,
): G.RunLookup {
  if (!deps.exists(dir)) return { state: "not_started" };
  const runId = actionRunId(domain, actionId);
  let record: {
    runId?: unknown;
    actionId?: unknown;
    temporaryBase?: unknown;
    effectiveHash?: unknown;
    snapshotHash?: unknown;
    requestHash?: unknown;
    started?: unknown;
  };
  try {
    record = JSON.parse(deps.readText(deps.joinPath(dir, "managed.json")));
    const snapshot = JSON.parse(deps.readText(deps.joinPath(dir, "graph.snap.json")));
    const expectedHash = record.temporaryBase ? record.effectiveHash : record.snapshotHash;
    if (
      record.runId !== runId ||
      record.actionId !== actionId ||
      expectedHash !== sha256Hex(JSON.stringify(snapshot))
    ) {
      throw new Error("快照不匹配");
    }
  } catch {
    return { state: "unknown", reason: "运行登记或快照不完整，请核对工作留档" };
  }
  if (request && record.requestHash !== sha256Hex(canonicalJson(request))) {
    throw new Error("执行键对应的请求已变更");
  }
  const info = { runId, snapshotHash: String(record.snapshotHash ?? "") };
  if (!record.started) return { state: "registered", ...info };
  if (active) return { state: "running", ...info };
  const meta = deps.readMeta(dir);
  if (meta?.endedAt !== undefined && meta.status !== "interrupted") return { state: "ended", ...info };
  if (meta?.status === "interrupted") {
    return { state: "unknown", reason: "运行已中断（daemon_restart），请核对后重做或恢复原运行" };
  }
  return { state: "unknown", reason: "启动标记存在但尚无可核对的终态，请检查原运行" };
}

function isPrefabAllowed(grant: ManagedGrant, prefabId: string): boolean {
  const allowed = grant.allowedPrefabIds;
  if (allowed === undefined) return false;
  if (typeof (allowed as ReadonlySet<string>).has === "function") {
    return (allowed as ReadonlySet<string>).has(prefabId);
  }
  return Array.isArray(allowed) && (allowed as readonly string[]).includes(prefabId);
}

function nonEmptyList(value: readonly unknown[] | undefined): boolean {
  return Array.isArray(value) && value.length > 0;
}

function isSafeCabinetMountId(entry: unknown): entry is string {
  return (
    typeof entry === "string" &&
    entry.length > 0 &&
    entry === entry.trim() &&
    entry !== "." &&
    entry !== ".." &&
    /^[^/\\\s\u0000-\u001f]+$/.test(entry)
  );
}

/** 仅允许合法的只读文件柜 ID 清单；拒绝空串、路径跳转或带 readwrite 标记的对象。 */
function hasValidReadonlyCabinetMounts(mounts: unknown): boolean {
  if (mounts === undefined) return true;
  return Array.isArray(mounts) && mounts.every(isSafeCabinetMountId);
}

/** 仅禁止可写/非法知识库配置；未设置或显式 readonly/off 均属只读安全（受管运行时强制只读）。 */
function hasReadwriteKnowledgeAccess(access: NodeConfig["knowledgeAccess"]): boolean {
  if (access === undefined) return false;
  if (access === null || typeof access !== "object" || Array.isArray(access)) return true;
  for (const key of Object.keys(access)) {
    if (key !== "vault" && key !== "knowledgeLibrary") return true;
    const mode = (access as Record<string, unknown>)[key];
    if (mode !== undefined && mode !== "readonly" && mode !== "off") return true;
  }
  return false;
}

function hasForbiddenAuthority(
  authority: NodeConfig["authority"],
  allowSupervisor: boolean,
): boolean {
  if (!authority) return false;
  const validRole = authority.role === "worker" || (allowSupervisor && authority.role === "supervisor");
  if (!validRole) return true;
  if (nonEmptyList(authority.skills)) return true;
  return Boolean(
    authority.commanderId ||
      authority.parentCommanderId ||
      authority.level !== undefined ||
      authority.scopeId ||
      authority.supervision ||
      authority.threadId ||
      authority.threadTitle,
  );
}

function isSafeWorkspaceRelativeCwd(cwd: string | undefined): boolean {
  if (cwd === undefined || cwd === "") return true;
  if (typeof cwd !== "string" || /[\u0000-\u001f]/.test(cwd)) return false;
  const trimmed = cwd.trim();
  if (!trimmed) return true;
  if (/^(?:[\\/]|[a-zA-Z]:|~|\$|%)/.test(trimmed)) return false;
  return !trimmed.split(/[\\/]/).some((seg) => seg === "..");
}

function tokenizeSafeCommand(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || /[;&|`$><\r\n\0]/.test(trimmed)) return null;
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (quote !== null) return null;
  if (current.length > 0) tokens.push(current);
  return tokens.length > 0 ? tokens : null;
}

function isSafeBoundedVerificationCommand(command: string): boolean {
  const tokens = tokenizeSafeCommand(command);
  if (!tokens) return false;
  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (
      /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(token) ||
      /^[a-zA-Z]:[\\/]/.test(token) ||
      /^\\\\/.test(token) ||
      /^~(?:[\\/]|$)/.test(token) ||
      /^\/(?:etc|usr|bin|sbin|var|root|home|proc|sys|dev|tmp)(?:\/|$)/i.test(token) ||
      FORBIDDEN_CMD_FLAGS.has(lower) ||
      lower.startsWith("--eval=") ||
      lower.startsWith("--exec=") ||
      lower.startsWith("--command=") ||
      lower.startsWith("--fix=")
    ) {
      return false;
    }
  }
  const [rawCmd, rawSub, rawArg2] = tokens;
  const cmd = rawCmd!.toLowerCase();
  const sub = rawSub?.toLowerCase();
  const arg2 = rawArg2?.toLowerCase();
  if (cmd === "npm") {
    return sub === "test" || sub === "t" || (sub === "run" && arg2 !== undefined && SAFE_VERIFY_SCRIPT_NAME_RE.test(arg2));
  }
  if (cmd === "pnpm" || cmd === "yarn") {
    if (sub !== undefined && SAFE_VERIFY_SCRIPT_NAME_RE.test(sub)) return true;
    if (sub === "run" && arg2 !== undefined && SAFE_VERIFY_SCRIPT_NAME_RE.test(arg2)) return true;
    if (sub === "exec" && arg2 !== undefined && SAFE_EXEC_VERIFY_BINS.has(arg2)) {
      return arg2 !== "tsc" || tokens.includes("--noEmit");
    }
    return false;
  }
  if (cmd === "npx") {
    if (tokens.some((t) => ["-y", "--yes", "-p", "--package"].includes(t.toLowerCase()))) return false;
    return sub !== undefined && SAFE_EXEC_VERIFY_BINS.has(sub) && (sub !== "tsc" || tokens.includes("--noEmit"));
  }
  if (cmd === "vitest" || cmd === "jest" || cmd === "pytest" || cmd === "eslint") return true;
  if (cmd === "tsc") return tokens.includes("--noEmit");
  if (cmd === "node") {
    if (
      tokens.some((t) =>
        ["-r", "--require", "--import", "--loader", "--experimental-loader"].includes(t.toLowerCase()),
      )
    ) {
      return false;
    }
    if (tokens.slice(1).some((t) => t === "--test" || t === "--check")) return true;
    return (
      sub !== undefined &&
      !sub.startsWith("-") &&
      /^(?:\.[\\/])?(?:scripts[\\/]run-tests(?:\.[mc]?js|\.ts)?|tests?[\\/].+)$/i.test(rawSub!)
    );
  }
  if (cmd === "python" || cmd === "python3") {
    return sub === "-m" && (arg2 === "pytest" || arg2 === "unittest");
  }
  if (cmd === "go") return sub === "test" || sub === "vet";
  if (cmd === "cargo") return sub === "test" || sub === "check" || sub === "clippy";
  if (cmd === "make") {
    return (sub === "test" || sub === "check") && !tokens.slice(1).some((t) => t.includes("="));
  }
  return false;
}

/** 校验 script 节点是否属于受管只读系统算子或有界工作区内测试脚本。 */
function isSafeReadonlyScript(config: NodeConfig): boolean {
  const script = config.script;
  if (!script || typeof script !== "object") return false;
  if (!["none", "readonly"].includes(config.toolMode) || config.snapshotBeforeRun) return false;
  if (config.workspaceIsolation === "worktree") return false;
  if (config.tools?.some((tool) => !READONLY_TOOLS.has(tool))) return false;
  if (nonEmptyList(script.envAllowList)) return false;
  if (!isSafeWorkspaceRelativeCwd(script.cwd)) return false;
  if (
    script.timeoutMs !== undefined &&
    (!Number.isSafeInteger(script.timeoutMs) || script.timeoutMs <= 0 || script.timeoutMs > MAX_MANAGED_SCRIPT_TIMEOUT_MS)
  ) {
    return false;
  }
  if (script.runtime === "system") {
    return (
      typeof script.systemOp === "string" &&
      READONLY_SYSTEM_SCRIPT_OPS.has(script.systemOp) &&
      !script.code &&
      !script.command?.trim()
    );
  }
  if (script.runtime === "command" || script.runtime === undefined) {
    if (script.code || script.systemOp) return false;
    const declaredTest =
      (typeof script.testFramework === "string" && VALID_TEST_FRAMEWORKS.has(script.testFramework)) ||
      config.outputContract?.mode === "verdict";
    if (!declaredTest) return false;
    if (
      typeof script.timeoutMs !== "number" ||
      !Number.isSafeInteger(script.timeoutMs) ||
      script.timeoutMs <= 0 ||
      script.timeoutMs > MAX_MANAGED_SCRIPT_TIMEOUT_MS
    ) {
      return false;
    }
    return typeof script.command === "string" && isSafeBoundedVerificationCommand(script.command);
  }
  return false;
}

/**
 * 可写受管运行仍然禁止的额外能力。返回命中的能力名；undefined 表示通过。
 * 既检查实例最终配置，也检查预制件默认能力（避免借白名单预制件夹带浏览器/MCP 等）。
 * 注：可写工作节点允许挂载只读 `cabinetMounts`（与 `organizeScope` 一致），
 * 但仍严格禁止 `knowledgeAccess.vault/knowledgeLibrary === "readwrite"` 及任何文件柜写工具。
 */
function forbiddenWritableCapability(config: NodeConfig): string | undefined {
  if (hasForbiddenAuthority(config.authority, false)) {
    return nonEmptyList(config.authority?.skills) ? "authority.skills" : "authority";
  }
  if (config.assistantProxy) return "assistantProxy";
  if (nonEmptyList(config.mcpServers)) return "mcpServers";
  if (nonEmptyList(config.cliToolKits)) return "cliToolKits";
  if (config.mediaGen) return "mediaGen";
  if (config.collection) return "collection";
  if (config.bundleOps) return "bundleOps";
  if (config.verifier) return "verifier";
  if (config.knowledge) return "knowledge";
  if (config.specCarrierPath) return "specCarrierPath";
  if (config.subgraph) return "subgraph";
  if (config.script) return "script";
  if (nonEmptyList(config.mountGrants)) return "mountGrants";
  if (!hasValidReadonlyCabinetMounts(config.cabinetMounts)) return "cabinetMounts";
  if (nonEmptyList(config.blackboardWrites)) return "blackboardWrites";
  if (nonEmptyList(config.blackboardReads)) return "blackboardReads";
  if (config.browser) return "browser";
  if (config.desktop) return "desktop";
  if (config.appSpecialist) return "appSpecialist";
  if (config.gate) return "gate";
  if (config.source) return "source";
  if (config.sink) return "sink";
  if (config.sharedNode) return "sharedNode";
  if (config.fanout) return "fanout";
  if (config.session) return "session";
  if (config.commander) return "commander";
  if (config.decisionGate) return "decisionGate";
  if (config.attentionJoin) return "attentionJoin";
  if (hasReadwriteKnowledgeAccess(config.knowledgeAccess)) return "knowledgeAccess";
  return undefined;
}

function hasForbiddenReadonlyCapability(
  config: NodeConfig,
  opts: { allowScript: boolean; allowVerifier: boolean; allowDecisionGate: boolean; allowSupervisor: boolean },
): boolean {
  if (hasForbiddenAuthority(config.authority, opts.allowSupervisor)) return true;
  if (config.verifier) {
    if (!opts.allowVerifier || config.verifier.mode === "compare_picker") return true;
  }
  return Boolean(
    config.assistantProxy ||
      nonEmptyList(config.mcpServers) ||
      nonEmptyList(config.cliToolKits) ||
      config.mediaGen ||
      config.collection ||
      config.bundleOps ||
      config.knowledge ||
      config.specCarrierPath ||
      config.subgraph ||
      (!opts.allowScript && config.script) ||
      nonEmptyList(config.mountGrants) ||
      nonEmptyList(config.blackboardWrites) ||
      nonEmptyList(config.blackboardReads) ||
      config.browser ||
      config.desktop ||
      config.appSpecialist ||
      config.gate ||
      config.sink ||
      config.sharedNode ||
      config.fanout ||
      config.commander ||
      (!opts.allowDecisionGate && config.decisionGate) ||
      config.snapshotBeforeRun ||
      config.workspaceIsolation === "worktree" ||
      hasReadwriteKnowledgeAccess(config.knowledgeAccess) ||
      !hasValidReadonlyCabinetMounts(config.cabinetMounts),
  );
}

function forbiddenWritableTool(tool: string): boolean {
  if (FORBIDDEN_WRITABLE_TOOL_NAMES.has(tool)) return true;
  return FORBIDDEN_WRITABLE_TOOL_PREFIXES.some((prefix) => tool.startsWith(prefix));
}

function effectiveTools(config: Pick<NodeConfig, "tools">): string[] {
  return config.tools.length > 0 ? [...config.tools] : [...DEFAULT_READWRITE_TOOL_NAMES];
}

/** 预制件自身授权的基准配置（不带任何实例 overrides）。 */
function resolvePrefabBaseline(
  prefabs: ManagedPrefabBaselineSource,
  uid: string,
  prefabId: string,
): NodeConfig {
  if (typeof prefabs === "function") {
    return prefabs(uid, prefabId);
  }
  const instance: NodeInstanceDef = {
    uid,
    primitive: "worker",
    prefabId,
    overrides: {},
    lifecycle: "active",
    execMode: "active",
  };
  return prefabs.resolveInstance(instance);
}

function rejectCapability(uid: string, detail: string): never {
  throw new Error(`节点 ${uid} 包含未授权能力：${detail}，请改为只读工作节点或申请正确授权`);
}

export function checkManagedPlan(
  plan: ExecutionPlanV2,
  request: G.ManagedRun,
  grant: ManagedGrant,
  prefabs?: ManagedPrefabBaselineSource,
): ManagedPlanAccess {
  const { target } = request;
  if (
    request.chamberPath.length ||
    !["run_to_node", "run_single_node"].includes(target.mode) ||
    !Object.hasOwn(plan.nodes, target.nodeUid) ||
    (grant.maxUsd !== undefined && (!Number.isFinite(grant.maxUsd) || grant.maxUsd < 0))
  ) {
    throw new Error("请为受管运行指定有效的根图目标和执行额度");
  }
  let access: ManagedPlanAccess = "read";
  const seen = new Set<string>();
  const pending = [target.nodeUid];
  while (pending.length) {
    const uid = pending.pop()!;
    if (seen.has(uid)) continue;
    seen.add(uid);
    const node = plan.nodes[uid];
    if (!node || !grant.allowedUids.has(uid) || node.execMode !== "active") {
      throw new Error(`节点 ${uid} 不在本次直辖授权内，请检查依赖`);
    }
    const c = node.config;
    if (!["worker", "source", "judge", "script"].includes(node.primitive)) {
      throw new Error(`节点 ${uid} 包含未授权能力，请改为只读工作节点`);
    }
    if (node.primitive === "worker" && c.toolMode === "readwrite") {
      const prefabId = node.prefabId;
      if (!prefabId || !isPrefabAllowed(grant, prefabId)) {
        rejectCapability(uid, `可写预制件 ${prefabId ?? "（未绑定）"} 不在本任务授权策略内`);
      }
      if (!prefabs) {
        rejectCapability(uid, `缺少可写预制件 ${prefabId} 的能力定义`);
      }
      let baseline: NodeConfig;
      try {
        baseline = resolvePrefabBaseline(prefabs, uid, prefabId);
      } catch {
        rejectCapability(uid, `可写预制件 ${prefabId} 不存在或配置损坏`);
      }
      const baselineForbidden = forbiddenWritableCapability(baseline);
      if (baselineForbidden) {
        rejectCapability(uid, `预制件 ${prefabId} 声明了禁止的能力 ${baselineForbidden}`);
      }
      if (baseline.toolMode !== "readwrite" || baseline.snapshotBeforeRun !== true) {
        rejectCapability(uid, `预制件 ${prefabId} 未授权可写运行（需要 readwrite 与运行前快照）`);
      }
      const actualForbidden = forbiddenWritableCapability(c);
      if (actualForbidden) {
        rejectCapability(uid, `可写节点不允许 ${actualForbidden}`);
      }
      if (c.toolMode !== baseline.toolMode || c.snapshotBeforeRun !== baseline.snapshotBeforeRun) {
        rejectCapability(uid, `节点能力与预制件 ${prefabId} 授权不一致（需保持 readwrite 与运行前快照）`);
      }
      if (c.workspaceIsolation !== baseline.workspaceIsolation) {
        rejectCapability(uid, `工作区隔离模式与预制件 ${prefabId} 授权不一致`);
      }
      if (c.nodeClass !== baseline.nodeClass) {
        rejectCapability(uid, `节点附加了预制件 ${prefabId} 未授权的资源或节点类型配置`);
      }
      const allowedTools = new Set(effectiveTools(baseline));
      for (const tool of allowedTools) {
        if (forbiddenWritableTool(tool)) {
          rejectCapability(uid, `预制件 ${prefabId} 的工具 ${tool} 属于禁止的额外能力`);
        }
      }
      for (const tool of effectiveTools(c)) {
        if (forbiddenWritableTool(tool) || !allowedTools.has(tool)) {
          rejectCapability(uid, `工具 ${tool} 不在预制件 ${prefabId} 的授权工具集内`);
        }
      }
      access = "write";
    } else if (node.primitive === "judge") {
      if (
        !["none", "readonly"].includes(c.toolMode) ||
        hasForbiddenReadonlyCapability(c, {
          allowScript: false,
          allowVerifier: true,
          allowDecisionGate: true,
          allowSupervisor: true,
        }) ||
        c.tools?.some((tool) => !READONLY_VERIFIER_TOOLS.has(tool))
      ) {
        throw new Error(`节点 ${uid} 包含未授权能力，请改为只读工作节点`);
      }
    } else if (node.primitive === "script") {
      if (
        !isSafeReadonlyScript(c) ||
        hasForbiddenReadonlyCapability(c, {
          allowScript: true,
          allowVerifier: false,
          allowDecisionGate: false,
          allowSupervisor: true,
        })
      ) {
        throw new Error(`节点 ${uid} 包含未授权能力，请改为只读工作节点`);
      }
    } else {
      const isReadonlyVerifier = node.primitive === "worker" && c.nodeClass === "verifier";
      const allowedTools = isReadonlyVerifier ? READONLY_VERIFIER_TOOLS : READONLY_TOOLS;
      if (
        (node.primitive === "worker" && !["none", "readonly"].includes(c.toolMode)) ||
        hasForbiddenReadonlyCapability(c, {
          allowScript: false,
          allowVerifier: isReadonlyVerifier,
          allowDecisionGate: false,
          allowSupervisor: isReadonlyVerifier,
        }) ||
        c.tools?.some((tool) => !allowedTools.has(tool))
      ) {
        throw new Error(`节点 ${uid} 包含未授权能力，请改为只读工作节点`);
      }
    }
    if (target.mode === "run_to_node") {
      pending.push(...(plan.reverseAdj[uid] ?? []));
    }
  }
  return access;
}

/**
 * 受管工作运行（runStep）执行预算配置契约（纯结构，零 process.env 依赖）。
 */
export interface ManagedRunBudgetConfig {
  maxToolCalls: number;
  maxWallClockMs: number;
  wrapUpMs: number;
  maxParallel: number;
  reserveMicros: number;
  commanderReserveMicros: number;
  commanderReserveRatio: number;
  reviewReserveMicros: number;
  governanceTurnMicros: number;
  minRunMicros: number;
  runCostP95Factor: number;
}

export const DEFAULT_MANAGED_RUN_BUDGET: ManagedRunBudgetConfig = {
  maxToolCalls: 0,
  maxWallClockMs: 0,
  wrapUpMs: 60_000,
  maxParallel: 4,
  reserveMicros: 400_000,
  commanderReserveMicros: 0,
  commanderReserveRatio: 0.2,
  reviewReserveMicros: 30_000,
  governanceTurnMicros: 30_000,
  minRunMicros: 0,
  runCostP95Factor: 1.5,
};

function parseNonNegInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function parseUnitRatio(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : fallback;
}

function parsePositiveFloat(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** 纯 env 字典解析受管运行预算（由宿主传入 process.env）。 */
export function parseManagedRunBudget(
  env: Record<string, string | undefined>,
): ManagedRunBudgetConfig {
  return {
    maxToolCalls: parseNonNegInt(env.CALCITE_MANAGED_MAX_TOOL_CALLS, DEFAULT_MANAGED_RUN_BUDGET.maxToolCalls),
    maxWallClockMs: parseNonNegInt(env.CALCITE_MANAGED_MAX_WALL_MS, DEFAULT_MANAGED_RUN_BUDGET.maxWallClockMs),
    wrapUpMs: parseNonNegInt(env.CALCITE_MANAGED_WRAPUP_MS, DEFAULT_MANAGED_RUN_BUDGET.wrapUpMs),
    maxParallel: parseNonNegInt(env.CALCITE_MANAGED_MAX_PARALLEL, DEFAULT_MANAGED_RUN_BUDGET.maxParallel),
    reserveMicros: parseNonNegInt(env.CALCITE_MANAGED_RUN_RESERVE_MICROS, DEFAULT_MANAGED_RUN_BUDGET.reserveMicros),
    commanderReserveMicros: parseNonNegInt(
      env.CALCITE_MANAGED_RUN_COMMANDER_RESERVE_MICROS,
      DEFAULT_MANAGED_RUN_BUDGET.commanderReserveMicros,
    ),
    commanderReserveRatio: parseUnitRatio(
      env.CALCITE_MANAGED_RUN_COMMANDER_RESERVE_RATIO,
      DEFAULT_MANAGED_RUN_BUDGET.commanderReserveRatio,
    ),
    reviewReserveMicros: parseNonNegInt(
      env.CALCITE_GOVERNANCE_REVIEW_RESERVE_MICROS,
      DEFAULT_MANAGED_RUN_BUDGET.reviewReserveMicros,
    ),
    governanceTurnMicros: parseNonNegInt(
      env.CALCITE_GOVERNANCE_TURN_MICROS,
      DEFAULT_MANAGED_RUN_BUDGET.governanceTurnMicros,
    ),
    minRunMicros: parseNonNegInt(env.CALCITE_MANAGED_MIN_RUN_MICROS, DEFAULT_MANAGED_RUN_BUDGET.minRunMicros),
    runCostP95Factor: parsePositiveFloat(
      env.CALCITE_MANAGED_RUN_COST_P95_FACTOR,
      DEFAULT_MANAGED_RUN_BUDGET.runCostP95Factor,
    ),
  };
}
