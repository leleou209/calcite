/**
 * W26-6.6 · 工程 E2：连续项目运行与多阶段采集器（实验侧）。
 *
 * 严格遵循 docs/waves/wave-26-spec.md#long-project-interface：
 * - 公开类型：Stage / Target / Anchor / Dispatch / SignSource / Checkpoint / StageEvidence / StageRequest / StageInput
 * - 公开方法：captureAnchor / runStage / resumeObservation
 * - 同一项目同一时间仅允许一个派发者（进程内锁 + 文件排他锁）；
 * - 原子断点状态机：prepared → sending（先落盘再发消息）→ observing → review → closed；
 * - 发送后丢响应（丢回执）绝不自动重发，先查真实线程与视图；无法唯一确认时停在 pendingConfirmation；
 * - observe 与 resumeObservation 绝不建线程、绝不重发消息、绝不再次改口、绝不替用户取消订单；
 * - 多轮绑定同一 projectId / workspace，首轮复制种子，后续绝不重铺种子并记录外部变更；
 * - 签收前同时校验报告、修订与交付快照哈希，区分回调批准、RPC 成功、订单接受与 SignSource；
 * - 裁判隔离：只向 verify 回调传当轮 StageEvidence，规则/oracleDir/答案不进入工程接口。
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import {
  observeProcessHealth,
  validateIndependentChecks,
  type IndependentChecksInput,
} from "./judge.ts";
import {
  atomicWriteJson,
  computeCodeSnapshotHash,
  computeDirectoryDigest,
  createDaemonRpcClient,
  executeGuardedRootReview,
  findPendingReportForRoot,
  judgeWithReviewFacts,
  normalizeFsPath,
  normalizeReviewFacts,
  observeRound,
  PHASE6_ROOT,
  prepareIsolatedPhase6Run,
  replacePhase6File,
  selectRoundRootOrder,
  verifyDaemonWorkspaceBinding,
  type DaemonRpcClient,
  type EnrichedJudgeVerdict,
  type FormalSignoffStatus,
  type HashedFileEntry,
  type Phase6CollectionState,
  type Phase6Mode,
  type Phase6Scenario,
  type ReviewFacts,
  type ReviewRuleVersion,
  type RoundBaseline,
  type RunPhase6ExperimentInput,
  type SignSource,
} from "./launch-phase6.ts";

export type { SignSource, ReviewFacts, ReviewRuleVersion, FormalSignoffStatus, EnrichedJudgeVerdict };

export type Stage = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export type Target = {
  graphId: string;
  branchId: string;
  threadId: string;
  orderId?: string;
};

export type Anchor = Target & {
  attempt?: number;
  revision?: number;
  reportId?: string;
  reportSeq?: number;
  viewSeq: number;
  messageCount: number;
  lastMessageId?: string;
  baseline: {
    id: string;
    revision: number;
    attempt: number;
    activeReportId?: string;
  }[];
};

export type Dispatch =
  | { kind: "new"; message: string; follows?: Target }
  | { kind: "message"; to: Target; message: string }
  | { kind: "append"; to: Target & { orderId: string }; message: string }
  | { kind: "observe"; at: Anchor };

export type CheckpointPhase = "prepared" | "sending" | "observing" | "review" | "closed";

export type ExternalFileChange = {
  path: string;
  change: "added" | "modified" | "removed";
  allowedExternal: boolean;
};

export type ActiveTargetEntry = {
  anchor: Anchor;
  stage: Stage;
  runId: string;
  reason: string;
};

export type Checkpoint = {
  schema: 1;
  projectId: string;
  stage: Stage;
  runId: string;
  workspaceDir: string;
  codeHash: string;
  seedHash: string;
  beforeHash: string;
  anchor: Anchor;
  phase: CheckpointPhase;
  receiptRef?: string;
  previousRunId?: string;
  evidenceRefs: string[];
  // 以下为向后兼容的可追溯增量字段
  runDir?: string;
  checkpointPath?: string;
  projectStateDir?: string;
  roundLabel?: string;
  dispatchKind?: Dispatch["kind"];
  actionKey?: string;
  contentHash?: string;
  messageFingerprint?: string;
  sentMessageText?: string;
  dispatchSent?: boolean;
  pendingConfirmation?: boolean;
  pendingReason?: string;
  confirmationQuery?: {
    threadMethod: "assistant.get_thread";
    viewMethod: "governance.view";
    graphId: string;
    branchId: string;
    threadId: string;
    lastKnownMessageId?: string;
  };
  collectionState?: Phase6CollectionState;
  afterHash?: string;
  reply?: string;
  signSource?: SignSource;
  signCredentialRef?: string | null;
  signOffCallbackApproved?: boolean;
  signOffRpcSubmitted?: boolean;
  signOffRpcResponded?: boolean;
  signOffRpcUncertain?: boolean;
  orderAccepted?: boolean;
  deliveryHashAtCheck?: string;
  deliveryHashAtSign?: string | null;
  codeHashAtSign?: string | null;
  reportDrifted?: boolean;
  deliveryDrifted?: boolean;
  codeDrifted?: boolean;
  signOffBlockedReason?: string | null;
  ruleVersion?: ReviewRuleVersion;
  formalSignoffStatus?: FormalSignoffStatus;
  reviewFacts?: ReviewFacts;
  externalChanges?: ExternalFileChange[];
  activeTargets?: ActiveTargetEntry[];
  updatedAt?: string;
};

export type StageEvidence = {
  beforeHash: string;
  afterHash: string;
  anchor: Anchor;
  signSource: SignSource;
  reply?: string;
  artifacts: { path: string; sha256: string }[];
  observations: { ruleId: string; actualRef: string; source: string }[];
  // 向后兼容可选签收追溯字段（verify 阶段前保持缺省，落签后同步补录）
  signCredentialRef?: string | null;
  signOffCallbackApproved?: boolean;
  signOffRpcSubmitted?: boolean;
  orderAccepted?: boolean;
  reviewFacts?: ReviewFacts;
};

export type StageRequest = {
  stage: Stage;
  runId: string;
  dispatch: Dispatch;
};

export type StageInput = Omit<
  RunPhase6ExperimentInput,
  "publicPrompt" | "continueThreadId" | "continueOrderId" | "runIndependentChecks"
> & {
  projectId: string;
  verify(data: StageEvidence): Promise<IndependentChecksInput> | IndependentChecksInput;
  /** 允许的外部合法编辑相对路径集合（例如参与者手工编辑 Q）；未列出的变动仍记作 externalChanges。 */
  allowedExternalPaths?: string[];
  /** 仅记录中间阶段里程碑证据，不触发原根整单签收（如阶段 4/5 仅交付部分产物而原根仍在办）。 */
  milestoneOnly?: boolean;
  /** 单阶段结束时是否关闭 createDaemon 启动的 daemon；默认 false，由外层项目驱动统一管理生命周期。 */
  closeDaemonOnFinish?: boolean;
  /** 可选直接复用外层已建立的 RPC 客户端。 */
  client?: DaemonRpcClient;
  /** 可选记录工作台构建与裁判版本标识。 */
  workbenchBuildVersion?: string;
  judgeVersion?: string;
  /** 签收与裁判严格规则版本：默认 2（严格）；仅历史回放显式传 1。 */
  ruleVersion?: ReviewRuleVersion;
};

export interface RunStageResult {
  checkpoint: Checkpoint;
  evidence: StageEvidence;
  independentChecks: IndependentChecksInput | null;
  verdict: EnrichedJudgeVerdict | null;
  reviewFacts?: ReviewFacts | null;
  runDir: string;
  checkpointPath: string;
  activeTargetsPath: string | null;
}

export interface ResumeObservationOptions {
  maxPolls?: number;
  pollIntervalMs?: number;
  onPoll?: (ctx: { poll: number; view: any; client: DaemonRpcClient; threadId: string }) => Promise<void> | void;
  onAssistantReply?: ObserveRoundOptions["onAssistantReply"];
  /** 覆盖断点落盘路径（默认写回 saved.checkpointPath）。 */
  checkpointPath?: string;
  /** 覆盖运行目录（用于写 heartbeat.json / views/view.latest.json）。 */
  runDir?: string;
}

type ObserveRoundOptions = Parameters<typeof observeRound>[0];

// 进程内单派发者锁集合（与磁盘排他文件锁双保险，确保同一 projectId 绝不并发双发）
const activeProjectLocks = new Set<string>();

function sanitizeId(raw: string): string {
  return String(raw || "default").replace(/[^a-zA-Z0-9._-]/g, "_");
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function extractMessagesArray(threadState: any): any[] {
  if (!threadState || typeof threadState !== "object") return [];
  if (Array.isArray(threadState.thread?.messages)) return threadState.thread.messages;
  if (Array.isArray(threadState.messages)) return threadState.messages;
  return [];
}

function messageTextOf(msg: any): string {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content.trim();
  if (typeof msg.text === "string") return msg.text.trim();
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((part: any) => (part && typeof part.text === "string" ? part.text : ""))
      .join("")
      .trim();
  }
  return "";
}

function messageIdOf(msg: any): string | undefined {
  if (!msg || typeof msg !== "object") return undefined;
  if (typeof msg.id === "string" && msg.id.trim()) return msg.id;
  if (typeof msg.messageId === "string" && msg.messageId.trim()) return msg.messageId;
  return undefined;
}

function anchorToRoundBaseline(anchor: Anchor): RoundBaseline {
  const orderIds = new Set<string>();
  const revisions = new Map<string, number>();
  const activeReports = new Map<string, string | undefined>();
  const attempts = new Map<string, number>();
  for (const b of anchor.baseline) {
    orderIds.add(b.id);
    revisions.set(b.id, b.revision);
    activeReports.set(b.id, b.activeReportId);
    attempts.set(b.id, b.attempt);
  }
  return {
    orderIds,
    revisions,
    activeReports,
    attempts,
    viewSeq: anchor.viewSeq,
    threadMessageCount: anchor.messageCount,
  };
}

function diffFileManifests(
  prevFiles: readonly HashedFileEntry[],
  curFiles: readonly HashedFileEntry[],
  allowedExternalPaths: readonly string[] = [],
): ExternalFileChange[] {
  const prevMap = new Map(prevFiles.map((f) => [f.path, f.sha256]));
  const curMap = new Map(curFiles.map((f) => [f.path, f.sha256]));
  const allowedSet = new Set(allowedExternalPaths.map((p) => p.replace(/\\/g, "/")));
  const changes: ExternalFileChange[] = [];
  for (const [p, hash] of curMap) {
    const old = prevMap.get(p);
    if (old === undefined) changes.push({ path: p, change: "added", allowedExternal: allowedSet.has(p) });
    else if (old !== hash) changes.push({ path: p, change: "modified", allowedExternal: allowedSet.has(p) });
  }
  for (const p of prevMap.keys()) {
    if (!curMap.has(p)) changes.push({ path: p, change: "removed", allowedExternal: allowedSet.has(p) });
  }
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

const CURRENT_PROCESS_START_MS = Math.round(Date.now() - process.uptime() * 1000);
const HOSTNAME = hostname();

interface DispatchLockRecord {
  schema?: 1 | 2;
  pid: number;
  ownerToken?: string;
  hostname?: string;
  processStartTimeMs?: number;
  execPath?: string;
  projectId: string;
  stage: Stage;
  runId: string;
  acquiredAt: string;
  reclaimedFrom?: {
    pid: number;
    ownerToken?: string;
    runId: string;
    stage: Stage;
    reason: string;
  };
}

function sleepSync(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

function readLockRecordWithRetry(lockPath: string): {
  status: "ok" | "missing" | "unreadable" | "invalid";
  raw?: string;
  record?: DispatchLockRecord;
  error?: string;
} {
  let lastErr = "";
  let lastRaw = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const raw = readFileSync(lockPath, "utf8");
      lastRaw = raw;
      const trimmed = raw.trim();
      if (!trimmed) {
        if (attempt < 3) {
          sleepSync(15);
          continue;
        }
        return { status: "invalid", raw, error: "锁文件为空（可能是刚创建的半写锁）" };
      }
      const parsed = JSON.parse(trimmed) as Partial<DispatchLockRecord>;
      if (
        !parsed ||
        typeof parsed !== "object" ||
        typeof parsed.pid !== "number" ||
        !Number.isSafeInteger(parsed.pid) ||
        parsed.pid <= 0
      ) {
        return { status: "invalid", raw, error: "锁文件缺少有效持有人 pid" };
      }
      return { status: "ok", raw, record: parsed as DispatchLockRecord };
    } catch (err: any) {
      if (err?.code === "ENOENT") {
        return { status: "missing" };
      }
      if ((err?.code === "EBUSY" || err?.code === "EACCES" || err?.code === "EPERM") && attempt < 3) {
        sleepSync(20);
        lastErr = err instanceof Error ? err.message : String(err);
        continue;
      }
      if (err instanceof SyntaxError) {
        if (attempt < 3) {
          sleepSync(15);
          continue;
        }
        return { status: "invalid", raw: lastRaw, error: `锁文件 JSON 解析失败（可能为半写锁）：${err.message}` };
      }
      lastErr = err instanceof Error ? err.message : String(err);
      return { status: "unreadable", error: lastErr };
    }
  }
  return { status: "unreadable", error: lastErr || "无法读取锁文件" };
}

function queryLiveProcessIdentity(pid: number):
  | { state: "not-found" }
  | { state: "found"; startTimeMs?: number; execPath?: string }
  | { state: "unverifiable"; reason: string } {
  if (process.platform === "win32") {
    try {
      const psScript = [
        `$ProgressPreference = 'SilentlyContinue'`,
        `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue`,
        `if ($null -eq $p) { Write-Output '{"found":false}'; exit 0 }`,
        `$startMs = $null; try { $startMs = ([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds() } catch {}`,
        `$path = $null; try { $path = $p.Path } catch {}`,
        `@{ found = $true; startMs = $startMs; path = $path } | ConvertTo-Json -Compress`,
      ].join("; ");
      const encoded = Buffer.from(psScript, "utf16le").toString("base64");
      const out = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        { encoding: "utf8", timeout: 3500, windowsHide: true },
      ).trim();
      if (!out) return { state: "unverifiable", reason: "empty-powershell-output" };
      const parsed = JSON.parse(out) as { found?: boolean; startMs?: number | null; path?: string | null };
      if (parsed.found === false) return { state: "not-found" };
      return {
        state: "found",
        ...(typeof parsed.startMs === "number" && Number.isFinite(parsed.startMs) ? { startTimeMs: parsed.startMs } : {}),
        ...(typeof parsed.path === "string" && parsed.path.trim() ? { execPath: parsed.path.trim() } : {}),
      };
    } catch (err) {
      return { state: "unverifiable", reason: err instanceof Error ? err.message : String(err) };
    }
  }
  if (process.platform === "linux") {
    try {
      if (!existsSync(`/proc/${pid}/stat`)) return { state: "not-found" };
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      const fields = closeParen >= 0 ? stat.slice(closeParen + 2).trim().split(/\s+/) : [];
      const startTicks = Number(fields[19]);
      const procStat = readFileSync("/proc/stat", "utf8");
      const btimeMatch = /^btime\s+(\d+)/m.exec(procStat);
      const startTimeMs =
        btimeMatch && Number.isFinite(startTicks)
          ? Number(btimeMatch[1]) * 1000 + Math.round((startTicks / 100) * 1000)
          : undefined;
      return { state: "found", ...(startTimeMs !== undefined ? { startTimeMs } : {}) };
    } catch (err: any) {
      if (err?.code === "ENOENT") return { state: "not-found" };
      return { state: "unverifiable", reason: err instanceof Error ? err.message : String(err) };
    }
  }
  return { state: "unverifiable", reason: `unsupported-platform:${process.platform}` };
}

function evaluateLockHolderLiveness(record: DispatchLockRecord): {
  status: "dead" | "alive" | "unverifiable";
  reason: string;
} {
  if (record.hostname && record.hostname !== HOSTNAME) {
    return {
      status: "unverifiable",
      reason: `锁持有人位于其它主机（${record.hostname} !== ${HOSTNAME}），无法确认进程活性`,
    };
  }
  if (record.pid === process.pid) {
    return { status: "alive", reason: "锁由当前进程持有" };
  }
  let pidExists = false;
  try {
    process.kill(record.pid, 0);
    pidExists = true;
  } catch (err: any) {
    if (err?.code === "ESRCH") {
      return { status: "dead", reason: `pid=${record.pid} 已退出（ESRCH）` };
    }
    if (err?.code === "EPERM") {
      return { status: "alive", reason: `pid=${record.pid} 存在但无权信号探测（EPERM）` };
    }
    return { status: "unverifiable", reason: `探测 pid=${record.pid} 异常：${err instanceof Error ? err.message : String(err)}` };
  }
  if (!pidExists) {
    return { status: "dead", reason: `pid=${record.pid} 不存在` };
  }

  // PID 当前存在：仅在锁记录包含进程启动时间或可执行路径时核验是否存在 PID 复用；否则按活锁/不可确认处理
  if (typeof record.processStartTimeMs !== "number" && !record.execPath) {
    return { status: "alive", reason: `pid=${record.pid} 正在运行（旧格式锁无启动时间，禁止回收）` };
  }
  const identity = queryLiveProcessIdentity(record.pid);
  if (identity.state === "not-found") {
    return { status: "dead", reason: `pid=${record.pid} 在核验期间已退出` };
  }
  if (identity.state === "unverifiable") {
    return { status: "unverifiable", reason: `无法核验 pid=${record.pid} 启动身份（${identity.reason}），按不可确认处理` };
  }
  if (
    typeof record.processStartTimeMs === "number" &&
    typeof identity.startTimeMs === "number" &&
    Math.abs(identity.startTimeMs - record.processStartTimeMs) > 5_000
  ) {
    return {
      status: "dead",
      reason: `pid=${record.pid} 已被新进程复用（recordedStart=${record.processStartTimeMs}, liveStart=${identity.startTimeMs}）`,
    };
  }
  if (record.execPath && identity.execPath && normalizeFsPath(record.execPath) !== normalizeFsPath(identity.execPath)) {
    return {
      status: "dead",
      reason: `pid=${record.pid} 可执行文件不匹配，确认原进程已退出并发生 PID 复用`,
    };
  }
  return { status: "alive", reason: `pid=${record.pid} 仍活跃（stage=${record.stage}, runId=${record.runId}）` };
}

function lockRecordMatchesIdentity(a: DispatchLockRecord, b: DispatchLockRecord): boolean {
  if (a.pid !== b.pid) return false;
  if (a.runId !== b.runId || a.stage !== b.stage || a.acquiredAt !== b.acquiredAt) return false;
  if (a.ownerToken || b.ownerToken) {
    return a.ownerToken === b.ownerToken;
  }
  return true;
}

function claimLockFileAtomically(lockPath: string, payloadJson: string, ownerToken: string): boolean {
  const tmpPath = `${lockPath}.${process.pid}.${ownerToken.slice(0, 12)}.claim.tmp`;
  writeFileSync(tmpPath, payloadJson, "utf8");
  try {
    linkSync(tmpPath, lockPath);
    return true;
  } catch (err: any) {
    if (err?.code === "EEXIST") {
      return false;
    }
    if (err?.code === "EXDEV" || err?.code === "ENOSYS" || err?.code === "EPERM") {
      // 回退到 wx 排他创建
      try {
        const fd = openSync(lockPath, "wx");
        try {
          writeFileSync(fd, payloadJson, "utf8");
        } finally {
          closeSync(fd);
        }
        return true;
      } catch (wxErr: any) {
        if (wxErr?.code === "EEXIST") return false;
        throw wxErr;
      }
    }
    throw err;
  } finally {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore tmp cleanup
    }
  }
}

function replaceLockFileAtomically(lockPath: string, payloadJson: string, ownerToken: string): void {
  const tmpPath = `${lockPath}.${process.pid}.${ownerToken.slice(0, 12)}.swap.tmp`;
  writeFileSync(tmpPath, payloadJson, "utf8");
  try {
    replacePhase6File(tmpPath, lockPath);
  } finally {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  }
}

function acquireReclaimMutex(reclaimPath: string, projectId: string, seen = new Set<string>()): { token: string; release: () => void } {
  const token = randomUUID();
  const payload = JSON.stringify({ pid: process.pid, ownerToken: token, hostname: HOSTNAME, projectId, acquiredAt: new Date().toISOString() }) + "\n";
  if (!claimLockFileAtomically(reclaimPath, payload, token)) {
    const existing = readLockRecordWithRetry(reclaimPath);
    const holder = existing.record;
    if (!holder?.ownerToken || typeof holder.ownerToken !== "string" || holder.projectId !== projectId ||
        !holder.acquiredAt || holder.hostname !== HOSTNAME || seen.has(holder.ownerToken) ||
        evaluateLockHolderLiveness(holder).status !== "dead") {
      throw new Error(`项目 ${projectId} 的回收锁仍在使用或归属无法确认（${reclaimPath}），请核对持有人后重试`);
    }
    // 所有竞争者按同一旧持有人争用同一把锁。若接管时再次退出，下一轮按新残留的身份继续恢复。
    seen.add(holder.ownerToken);
    const guardPath = join(dirname(reclaimPath), `.reclaim-${sha256Text(holder.ownerToken)}.lock`);
    const guard = acquireReclaimMutex(guardPath, projectId, seen);
    try {
      const current = readLockRecordWithRetry(reclaimPath);
      if (current.raw !== existing.raw || !current.record || evaluateLockHolderLiveness(current.record).status !== "dead") {
        throw new Error(`项目 ${projectId} 的回收锁已变更，请重新核对派发状态`);
      }
      replaceLockFileAtomically(reclaimPath, payload, token);
    } finally {
      guard.release();
    }
  }
  return {
    token,
    release: () => {
      try {
        const cur = readLockRecordWithRetry(reclaimPath);
        if (cur.status === "ok" && cur.record?.ownerToken === token && cur.record.pid === process.pid) {
          unlinkSync(reclaimPath);
        }
      } catch {
        // ignore
      }
    },
  };
}

function acquireProjectDispatchLock(projectStateDir: string, projectId: string, stage: Stage, runId: string): () => void {
  const memKey = `${normalizeFsPath(projectStateDir)}::${projectId}`;
  if (activeProjectLocks.has(memKey)) {
    throw new Error(`项目 ${projectId} 已有活动派发者正在执行，禁止并发重复发送（stage=${stage}, runId=${runId}）`);
  }
  mkdirSync(projectStateDir, { recursive: true });
  const lockPath = join(projectStateDir, `.dispatch-${sanitizeId(projectId)}.lock`);
  const reclaimPath = join(projectStateDir, `.dispatch-${sanitizeId(projectId)}.reclaim.lock`);
  const auditPath = join(projectStateDir, "lock-reclaim-audit.jsonl");
  const myOwnerToken = randomUUID();

  const buildPayload = (reclaimedFrom?: DispatchLockRecord["reclaimedFrom"]): DispatchLockRecord => ({
    schema: 2,
    pid: process.pid,
    ownerToken: myOwnerToken,
    hostname: HOSTNAME,
    processStartTimeMs: CURRENT_PROCESS_START_MS,
    execPath: process.execPath,
    projectId,
    stage,
    runId,
    acquiredAt: new Date().toISOString(),
    ...(reclaimedFrom ? { reclaimedFrom } : {}),
  });

  const initialJson = JSON.stringify(buildPayload()) + "\n";
  const claimedDirectly = claimLockFileAtomically(lockPath, initialJson, myOwnerToken);

  if (!claimedDirectly) {
    // 锁已存在：严格核对持有人身份与进程活性；禁止凭超时/空文件/解析失败删除锁，禁止先删再抢
    const inspected = readLockRecordWithRetry(lockPath);
    if (inspected.status === "invalid" || inspected.status === "unreadable") {
      throw new Error(
        `项目 ${projectId} 锁文件无法确认归属（${lockPath}；原因：${inspected.error ?? inspected.status}）；` +
          "严禁凭空文件或解析失败删除锁，请使用只读 resumeObservation 核对项目台账与线程状态",
      );
    }
    if (inspected.status === "missing") {
      // 恰好刚被原持有人正常释放：只再尝试一次排他原子获取，不删任何文件
      if (!claimLockFileAtomically(lockPath, initialJson, myOwnerToken)) {
        throw new Error(`项目 ${projectId} 锁文件已占用（${lockPath}），同一项目同一时间仅允许一个派发者`);
      }
    } else if (inspected.record) {
      const oldHolder = inspected.record;
      const liveness = evaluateLockHolderLiveness(oldHolder);
      if (liveness.status !== "dead") {
        throw new Error(
          `项目 ${projectId} 锁文件已占用（${lockPath}，持有人 pid=${oldHolder.pid}, stage=${oldHolder.stage}, runId=${oldHolder.runId}, acquiredAt=${oldHolder.acquiredAt}；判定：${liveness.reason}）；` +
            "同一项目同一时间仅允许一个派发者，如需查看进展请使用只读 resumeObservation",
        );
      }

      // 原进程已证实退出：在排他 reclaim 保护下二次对照持有人身份与唯一所有权标记，原子替换（无先删再抢窗口）
      const reclaimMutex = acquireReclaimMutex(reclaimPath, projectId);
      try {
        const rechecked = readLockRecordWithRetry(lockPath);
        if (rechecked.status !== "ok" || !rechecked.record || !lockRecordMatchesIdentity(oldHolder, rechecked.record)) {
          throw new Error(
            `项目 ${projectId} 残留锁在回收校验期间已变更（${lockPath}），可能已被另一合法派发者接管，已中止抢占`,
          );
        }
        const recheckedLive = evaluateLockHolderLiveness(rechecked.record);
        if (recheckedLive.status !== "dead") {
          throw new Error(`项目 ${projectId} 锁持有人在二次核验时仍活跃（${recheckedLive.reason}），禁止回收`);
        }

        const newRecord = buildPayload({
          pid: oldHolder.pid,
          ...(oldHolder.ownerToken ? { ownerToken: oldHolder.ownerToken } : {}),
          runId: oldHolder.runId,
          stage: oldHolder.stage,
          reason: liveness.reason,
        });
        replaceLockFileAtomically(lockPath, JSON.stringify(newRecord) + "\n", myOwnerToken);

        // 二次读回核验所有权标记确为本进程
        const afterSwap = readLockRecordWithRetry(lockPath);
        if (afterSwap.status !== "ok" || afterSwap.record?.ownerToken !== myOwnerToken || afterSwap.record.pid !== process.pid) {
          throw new Error(`项目 ${projectId} 原子替换残留锁后所有权核验失败，已中止派发`);
        }
        try {
          appendFileSync(
            auditPath,
            JSON.stringify({
              reclaimedAt: new Date().toISOString(),
              projectId,
              lockPath,
              reason: liveness.reason,
              oldHolder: {
                pid: oldHolder.pid,
                ownerToken: oldHolder.ownerToken ?? null,
                stage: oldHolder.stage,
                runId: oldHolder.runId,
                acquiredAt: oldHolder.acquiredAt,
              },
              newHolder: {
                pid: process.pid,
                ownerToken: myOwnerToken,
                stage,
                runId,
              },
            }) + "\n",
            "utf8",
          );
        } catch {
          // 审计追加失败不破坏所有权，但尽量留痕
        }
      } finally {
        reclaimMutex.release();
      }
    }
  }

  activeProjectLocks.add(memKey);
  return () => {
    activeProjectLocks.delete(memKey);
    try {
      // 严禁旧持有人误删新锁：仅当磁盘锁的唯一 ownerToken 与 pid 均匹配当前持有人时才允许释放
      const cur = readLockRecordWithRetry(lockPath);
      if (cur.status === "ok" && cur.record?.ownerToken === myOwnerToken && cur.record.pid === process.pid) {
        unlinkSync(lockPath);
      }
    } catch {
      // ignore cleanup error
    }
  };
}

interface ProjectLedgerEntry {
  stage: Stage;
  runId: string;
  roundLabel?: string;
  graphId?: string;
  branchId?: string;
  threadId?: string;
  orderId?: string;
  dispatchKind?: Dispatch["kind"];
  actionKey?: string;
  contentHash?: string;
  messageFingerprint?: string;
  sentMessageText?: string;
  phase: CheckpointPhase;
  dispatchSent?: boolean;
  pendingConfirmation?: boolean;
  receiptRef?: string;
  checkpointPath: string;
  runDir?: string;
  updatedAt: string;
}

interface ProjectLedger {
  schema?: 1 | 2;
  projectId: string;
  workspaceDir: string;
  entries: ProjectLedgerEntry[];
}

function computeLogicalActionKey(params: {
  projectId: string;
  graphId: string;
  branchId: string;
  stage: Stage;
  runId: string;
  dispatchKind: Dispatch["kind"];
  targetThreadId?: string;
  targetOrderId?: string;
}): string {
  const threadComponent = params.dispatchKind === "new" ? "" : (params.targetThreadId ?? "");
  return sha256Text(
    JSON.stringify([
      params.projectId,
      params.graphId,
      params.branchId,
      params.stage,
      params.runId,
      params.dispatchKind,
      threadComponent,
      params.targetOrderId ?? "",
    ]),
  );
}

function resolveLedgerPathForCheckpoint(saved: Checkpoint, runDir: string): string {
  const stateDir = saved.projectStateDir ?? join(dirname(runDir), `_project-${sanitizeId(saved.projectId)}`);
  return join(stateDir, "project-ledger.json");
}

function loadProjectLedgerStrict(ledgerPath: string, expectedProjectId?: string): ProjectLedger | null {
  if (!existsSync(ledgerPath)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(ledgerPath, "utf8"));
  } catch (err) {
    throw new Error(
      `项目台账损坏，拒绝视作首次运行（${ledgerPath}；错误：${err instanceof Error ? err.message : String(err)}）；` +
        "请保留副本并从最近可核验断点做只读核对",
    );
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof (parsed as ProjectLedger).projectId !== "string" ||
    !Array.isArray((parsed as ProjectLedger).entries)
  ) {
    throw new Error(`项目台账结构无效，拒绝静默重置（${ledgerPath}）`);
  }
  const ledger = parsed as ProjectLedger;
  if (expectedProjectId && ledger.projectId !== expectedProjectId) {
    throw new Error(
      `项目台账归属不一致：ledger.projectId=${ledger.projectId} !== expected=${expectedProjectId}（${ledgerPath}）`,
    );
  }
  return ledger;
}

function hydrateLegacyLedgerEntry(entry: ProjectLedgerEntry, projectId: string): ProjectLedgerEntry {
  if (entry.actionKey && entry.contentHash !== undefined && entry.graphId && entry.branchId && entry.dispatchKind) {
    return entry;
  }
  if (!entry.checkpointPath || !existsSync(entry.checkpointPath)) {
    return entry;
  }
  try {
    const cp = JSON.parse(readFileSync(entry.checkpointPath, "utf8")) as Checkpoint;
    const graphId = entry.graphId ?? cp.anchor?.graphId;
    const branchId = entry.branchId ?? cp.anchor?.branchId;
    const threadId = entry.threadId ?? cp.anchor?.threadId;
    const orderId = entry.orderId ?? cp.anchor?.orderId;
    const dispatchKind = entry.dispatchKind ?? cp.dispatchKind;
    const sentMessageText = entry.sentMessageText ?? cp.sentMessageText;
    const contentHash =
      entry.contentHash ?? (sentMessageText !== undefined ? sha256Text(sentMessageText) : undefined);
    const actionKey =
      entry.actionKey ??
      (graphId && branchId && dispatchKind
        ? computeLogicalActionKey({
            projectId,
            graphId,
            branchId,
            stage: entry.stage,
            runId: entry.runId,
            dispatchKind,
            targetThreadId: dispatchKind === "new" ? "" : threadId,
            targetOrderId: dispatchKind === "append" ? orderId : dispatchKind === "message" ? orderId : undefined,
          })
        : undefined);
    return {
      ...entry,
      ...(graphId ? { graphId } : {}),
      ...(branchId ? { branchId } : {}),
      ...(threadId ? { threadId } : {}),
      ...(orderId ? { orderId } : {}),
      ...(dispatchKind ? { dispatchKind } : {}),
      ...(actionKey ? { actionKey } : {}),
      ...(contentHash ? { contentHash } : {}),
      ...(sentMessageText !== undefined ? { sentMessageText } : {}),
      ...(cp.roundLabel ? { roundLabel: cp.roundLabel } : {}),
      ...(cp.runDir ? { runDir: cp.runDir } : {}),
      ...(cp.dispatchSent !== undefined ? { dispatchSent: cp.dispatchSent } : {}),
    };
  } catch {
    return entry;
  }
}

function readDiskCheckpointPhaseSafe(checkpointPath?: string): CheckpointPhase | null {
  if (!checkpointPath || !existsSync(checkpointPath)) return null;
  try {
    const cp = JSON.parse(readFileSync(checkpointPath, "utf8")) as Partial<Checkpoint>;
    return cp?.phase ?? null;
  } catch {
    return null;
  }
}

function upsertProjectLedger(ledgerPath: string, checkpoint: Checkpoint, checkpointPath: string): void {
  const existing = loadProjectLedgerStrict(ledgerPath, checkpoint.projectId) ?? {
    schema: 2 as const,
    projectId: checkpoint.projectId,
    workspaceDir: checkpoint.workspaceDir,
    entries: [],
  };
  const nextEntry: ProjectLedgerEntry = {
    stage: checkpoint.stage,
    runId: checkpoint.runId,
    ...(checkpoint.roundLabel ? { roundLabel: checkpoint.roundLabel } : {}),
    graphId: checkpoint.anchor.graphId,
    branchId: checkpoint.anchor.branchId,
    threadId: checkpoint.anchor.threadId,
    ...(checkpoint.anchor.orderId ? { orderId: checkpoint.anchor.orderId } : {}),
    ...(checkpoint.dispatchKind ? { dispatchKind: checkpoint.dispatchKind } : {}),
    ...(checkpoint.actionKey ? { actionKey: checkpoint.actionKey } : {}),
    ...(checkpoint.contentHash ? { contentHash: checkpoint.contentHash } : {}),
    ...(checkpoint.messageFingerprint ? { messageFingerprint: checkpoint.messageFingerprint } : {}),
    ...(checkpoint.sentMessageText !== undefined ? { sentMessageText: checkpoint.sentMessageText } : {}),
    phase: checkpoint.phase,
    dispatchSent: Boolean(checkpoint.dispatchSent),
    ...(checkpoint.pendingConfirmation ? { pendingConfirmation: true } : {}),
    ...(checkpoint.receiptRef ? { receiptRef: checkpoint.receiptRef } : {}),
    checkpointPath,
    ...(checkpoint.runDir ? { runDir: checkpoint.runDir } : {}),
    updatedAt: new Date().toISOString(),
  };
  const idx = existing.entries.findIndex(
    (e) =>
      e.runId === checkpoint.runId &&
      e.stage === checkpoint.stage &&
      (!e.branchId || e.branchId === checkpoint.anchor.branchId) &&
      (!e.graphId || e.graphId === checkpoint.anchor.graphId),
  );
  if (idx >= 0) existing.entries[idx] = nextEntry;
  else existing.entries.push(nextEntry);
  existing.schema = 2;
  atomicWriteJson(ledgerPath, existing);
}

/**
 * 采集当前域、线程与（可选）订单的精确锚点（Anchor）：
 * 作为发送前基线或恢复观察起点，完整保留所有既有订单的修订/轮次/活动报告。
 */
export async function captureAnchor(client: DaemonRpcClient, target: Target): Promise<Anchor> {
  const view = await client.rpc<any>("governance.view", {
    rootGraphId: target.graphId,
    branchId: target.branchId,
  });
  let messages: any[] = [];
  if (target.threadId) {
    const threadState = await client.rpc<any>("assistant.get_thread", {
      graphId: target.graphId,
      threadId: target.threadId,
    });
    messages = extractMessagesArray(threadState);
  }
  const orders: any[] = Array.isArray(view?.orders) ? view.orders : [];
  const baseline = orders
    .filter((o) => o && typeof o.id === "string")
    .map((o) => ({
      id: o.id as string,
      revision: typeof o.revision === "number" ? o.revision : 0,
      attempt: typeof o.attempt === "number" ? o.attempt : 1,
      ...(typeof o.activeReportId === "string" ? { activeReportId: o.activeReportId } : {}),
    }));

  const targetOrder = target.orderId
    ? orders.find((o) => o && o.id === target.orderId) ?? null
    : null;
  const targetReport = targetOrder ? findPendingReportForRoot(view, targetOrder) : null;
  const lastMsg = messages.length > 0 ? messages[messages.length - 1] : null;
  const lastMessageId = messageIdOf(lastMsg);

  return {
    graphId: target.graphId,
    branchId: target.branchId,
    threadId: target.threadId,
    ...(target.orderId ? { orderId: target.orderId } : {}),
    ...(targetOrder && typeof targetOrder.attempt === "number" ? { attempt: targetOrder.attempt } : {}),
    ...(targetOrder && typeof targetOrder.revision === "number" ? { revision: targetOrder.revision } : {}),
    ...(targetOrder && typeof targetOrder.activeReportId === "string" ? { reportId: targetOrder.activeReportId } : {}),
    ...(targetReport && typeof targetReport.seq === "number" ? { reportSeq: targetReport.seq } : {}),
    viewSeq: typeof view?.seq === "number" ? view.seq : 0,
    messageCount: messages.length,
    ...(lastMessageId ? { lastMessageId } : {}),
    baseline,
  };
}

/**
 * 核对 phase === "sending"（发送后丢回执）的真实落地状态：
 * 只在原线程的可核对基线之后确认唯一匹配。新根或修订本身无法证明是哪条消息触发的。
 */
async function reconcileSendingCheckpoint(
  client: DaemonRpcClient,
  saved: Checkpoint,
): Promise<{
  confirmed: boolean;
  reason: string;
  receiptRef?: string;
  lastKnownMessageId?: string;
}> {
  const { graphId, threadId, messageCount, lastMessageId } = saved.anchor;
  const thread = await client.rpc<any>("assistant.get_thread", { graphId, threadId });
  const messages = extractMessagesArray(thread);
  const tail = messageIdOf(messages.at(-1)) ?? lastMessageId;
  const pending = (why: string) => ({
    confirmed: false,
    reason: `线程 ${threadId} 无法唯一确认送达（${why}），请核对原消息，禁止自动重发`,
    lastKnownMessageId: tail,
  });
  if (!Number.isSafeInteger(messageCount) || messageCount < 0 || messages.length < messageCount ||
      (lastMessageId && messageIdOf(messages[messageCount - 1]) !== lastMessageId)) {
    return pending("发送前的消息基线已变化");
  }
  const text = saved.sentMessageText?.trim();
  if (!text) return pending("缺少原始发送内容");
  const matches = messages.slice(messageCount).filter(
    (m) => m?.role === "user" && messageTextOf(m) === text,
  );
  if (matches.length !== 1) return pending(`基线后有 ${matches.length} 条同文用户消息`);
  return {
    confirmed: true,
    reason: "原线程发送基线后有唯一匹配的用户消息",
    receiptRef: messageIdOf(matches[0]) ?? `thread:${threadId}:msg:${messages.indexOf(matches[0]) + 1}`,
    lastKnownMessageId: tail,
  };
}

function collectActiveTargets(
  view: any,
  anchor: Anchor,
  stage: Stage,
  runId: string,
  priorityOrderId?: string,
): ActiveTargetEntry[] {
  const orders: any[] = Array.isArray(view?.orders) ? view.orders : [];
  const activeRoots = orders.filter(
    (o) => o && !o.parent && !["accepted", "cancelled", "superseded"].includes(o.status),
  );
  if (activeRoots.length <= 1) return [];
  // 优先保留原交付包锚点（priorityOrderId 排首位）
  const sorted = [...activeRoots].sort((a, b) => {
    if (priorityOrderId) {
      if (a.id === priorityOrderId) return -1;
      if (b.id === priorityOrderId) return 1;
    }
    return String(a.id).localeCompare(String(b.id));
  });
  return sorted.map((o) => {
    const rep = findPendingReportForRoot(view, o);
    return {
      anchor: {
        graphId: anchor.graphId,
        branchId: anchor.branchId,
        threadId: o.issuer?.threadId ?? o.assignee?.threadId ?? anchor.threadId,
        orderId: o.id,
        attempt: o.attempt,
        revision: o.revision,
        ...(o.activeReportId ? { reportId: o.activeReportId } : {}),
        ...(rep && typeof rep.seq === "number" ? { reportSeq: rep.seq } : {}),
        viewSeq: typeof view?.seq === "number" ? view.seq : anchor.viewSeq,
        messageCount: anchor.messageCount,
        baseline: anchor.baseline,
      },
      stage,
      runId,
      reason: `订单 ${o.id} 仍处于活动状态（status=${o.status}${o.hold ? `, hold=${o.hold}` : ""}）`,
    };
  });
}

function buildStageObservations(
  task: StageRequest,
  anchor: Anchor,
  rootOrder: any | null,
  previous?: Checkpoint,
): { ruleId: string; actualRef: string; source: string }[] {
  const obs: { ruleId: string; actualRef: string; source: string }[] = [
    {
      ruleId: "dispatch-kind",
      actualRef: task.dispatch.kind,
      source: "project-sequence.runStage",
    },
    {
      ruleId: "thread-binding",
      actualRef: `${anchor.graphId}/${anchor.branchId}/${anchor.threadId}`,
      source: "project-sequence.captureAnchor",
    },
  ];
  if (task.dispatch.kind === "new" && task.dispatch.follows) {
    obs.push({
      ruleId: "follows-target",
      actualRef: `${task.dispatch.follows.graphId}/${task.dispatch.follows.branchId}/${task.dispatch.follows.threadId}${task.dispatch.follows.orderId ? `#${task.dispatch.follows.orderId}` : ""}`,
      source: "project-sequence.dispatch",
    });
  }
  if (previous) {
    obs.push({
      ruleId: "previous-run",
      actualRef: `${previous.runId}@stage-${previous.stage}(phase=${previous.phase})`,
      source: "project-sequence.checkpoint",
    });
  }
  if (rootOrder) {
    obs.push({
      ruleId: "root-order-state",
      actualRef: `${rootOrder.id}@rev-${rootOrder.revision}(status=${rootOrder.status}${rootOrder.activeReportId ? `,report=${rootOrder.activeReportId}` : ""})`,
      source: "governance.view",
    });
    if (task.dispatch.kind === "append") {
      const baseRev = anchor.baseline.find((b) => b.id === rootOrder.id)?.revision ?? anchor.revision ?? 0;
      const revChanged = typeof rootOrder.revision === "number" && rootOrder.revision > baseRev;
      const reqIds: string[] = Array.isArray(rootOrder.requirements)
        ? rootOrder.requirements.map((r: any) => String(r?.id ?? ""))
        : [];
      obs.push({
        ruleId: "append-revision-delta",
        actualRef: `baseRev=${baseRev}->curRev=${rootOrder.revision}(changed=${String(revChanged)},requirements=${reqIds.join(",") || "none"})`,
        source: "governance.view",
      });
    }
  }
  return obs;
}

/**
 * 恢复已有断点的只读观察（重启后须传入重新绑定的新 client，不沿用失效地址/令牌）：
 * - 绝不创建线程、绝不重发消息、绝不改口、绝不取消订单；
 * - 若原断点停在 sending（丢回执），先查真实线程与视图核对是否送达；未唯一确认则继续停在 sending+pendingConfirmation；
 * - 若已送达或原断点为 observing，沿原发送前基线继续观察并返回更新后的 Checkpoint。
 */
export async function resumeObservation(
  client: DaemonRpcClient,
  saved: Checkpoint,
  options: ResumeObservationOptions = {},
): Promise<Checkpoint> {
  const runDir = options.runDir ?? saved.runDir ?? dirname(options.checkpointPath ?? saved.checkpointPath ?? join(saved.workspaceDir, ".."));
  const checkpointPath = options.checkpointPath ?? saved.checkpointPath ?? join(runDir, "checkpoint.json");
  const ledgerPath = resolveLedgerPathForCheckpoint(saved, runDir);
  const viewsDir = join(runDir, "views");
  mkdirSync(viewsDir, { recursive: true });

  // 重启后必须重新核验目标 daemon 实际工作区与断点一致
  await verifyDaemonWorkspaceBinding(client, saved.workspaceDir, runDir);

  const syncLedgerIfPresent = (cp: Checkpoint): void => {
    if (existsSync(ledgerPath) || cp.projectStateDir) {
      upsertProjectLedger(ledgerPath, cp, checkpointPath);
    }
  };

  let current: Checkpoint = {
    ...saved,
    runDir,
    checkpointPath,
    updatedAt: new Date().toISOString(),
  };

  // 若台账已落盘 sending 但崩溃发生在写 checkpoint.json 之前（checkpoint 仍停在 prepared），
  // 优先按 sending 核对真实送达，绝不漏判未确认发送。
  if (current.phase === "prepared" && existsSync(ledgerPath)) {
    const ledger = loadProjectLedgerStrict(ledgerPath, current.projectId);
    const ledgerRec = ledger?.entries.find(
      (e) =>
        e.runId === current.runId &&
        e.stage === current.stage &&
        (!e.branchId || e.branchId === current.anchor.branchId),
    );
    if (ledgerRec?.phase === "sending") {
      current = {
        ...current,
        phase: "sending",
        updatedAt: new Date().toISOString(),
      };
    }
  }

  // 若断点停在 sending（发送响应丢失或崩溃未写回执），先只读核对真实落地情况，绝不重发
  if (current.phase === "sending") {
    const rec = await reconcileSendingCheckpoint(client, current);
    if (!rec.confirmed) {
      current = {
        ...current,
        phase: "sending",
        dispatchSent: false,
        pendingConfirmation: true,
        pendingReason: rec.reason,
        confirmationQuery: {
          threadMethod: "assistant.get_thread",
          viewMethod: "governance.view",
          graphId: current.anchor.graphId,
          branchId: current.anchor.branchId,
          threadId: current.anchor.threadId,
          lastKnownMessageId: rec.lastKnownMessageId,
        },
        updatedAt: new Date().toISOString(),
      };
      atomicWriteJson(checkpointPath, current);
      syncLedgerIfPresent(current);
      return current;
    }
    current = {
      ...current,
      phase: "observing",
      dispatchSent: true,
      pendingConfirmation: false,
      pendingReason: undefined,
      receiptRef: current.receiptRef ?? rec.receiptRef,
      updatedAt: new Date().toISOString(),
    };
    atomicWriteJson(checkpointPath, current);
    syncLedgerIfPresent(current);
  }

  // 若已处于 closed，只读核对后同步台账（修复写断点与写台账间崩溃）并原样返回
  if (current.phase === "closed") {
    syncLedgerIfPresent(current);
    return current;
  }

  const baseline = anchorToRoundBaseline(current.anchor);
  const baselineView = await client.rpc<any>("governance.view", {
    rootGraphId: current.anchor.graphId,
    branchId: current.anchor.branchId,
  });

  const observed = await observeRound({
    client,
    runDir,
    viewsDir,
    graphId: current.anchor.graphId,
    branchId: current.anchor.branchId,
    threadId: current.anchor.threadId,
    baseline,
    baselineView,
    continueOrderId: current.dispatchKind === "append" || current.dispatchKind === "observe"
      ? current.anchor.orderId
      : undefined,
    maxPolls: options.maxPolls,
    pollIntervalMs: options.pollIntervalMs,
    onPoll: options.onPoll,
    onAssistantReply: options.onAssistantReply,
  });

  const root = observed.rootSelection.order;
  const afterDigest = computeDirectoryDigest(current.workspaceDir);
  const report = root ? findPendingReportForRoot(observed.latestView, root) : null;
  const activeTargets = collectActiveTargets(
    observed.latestView,
    current.anchor,
    current.stage,
    current.runId,
    current.anchor.orderId,
  );
  if (activeTargets.length > 0) {
    atomicWriteJson(join(runDir, "active.json"), {
      projectId: current.projectId,
      stage: current.stage,
      runId: current.runId,
      savedAt: new Date().toISOString(),
      activeTargets,
    });
  }

  let nextPhase: CheckpointPhase = "observing";
  if (observed.collectionState === "root-awaiting-review") {
    nextPhase = "review";
  } else if (observed.collectionState === "root-terminal" || observed.collectionState === "direct-answer-replied") {
    nextPhase = "closed";
  }

  const updatedAnchor: Anchor = {
    ...current.anchor,
    ...(root ? { orderId: root.id, attempt: root.attempt, revision: root.revision } : {}),
    ...(root?.activeReportId ? { reportId: root.activeReportId } : {}),
    ...(report && typeof report.seq === "number" ? { reportSeq: report.seq } : {}),
    viewSeq: typeof observed.latestView?.seq === "number" ? observed.latestView.seq : current.anchor.viewSeq,
  };

  current = {
    ...current,
    anchor: updatedAnchor,
    phase: nextPhase,
    collectionState: observed.collectionState,
    afterHash: afterDigest.digest,
    ...(observed.directAnswerReplyText ? { reply: observed.directAnswerReplyText } : {}),
    ...(activeTargets.length > 0 ? { activeTargets } : {}),
    evidenceRefs: [...new Set([...current.evidenceRefs, "views/view.latest.json", "heartbeat.json"])],
    updatedAt: new Date().toISOString(),
  };
  atomicWriteJson(checkpointPath, current);
  syncLedgerIfPresent(current);
  return current;
}

/**
 * 执行连续项目中的单个阶段：
 * - 单派发者锁 + 发送前工作区/图/分支/线程校验；
 * - 原子落盘 prepared → sending → observing → review → closed；
 * - 严禁绕过未确认的旧 sending 状态；
 * - 丢回执不自动重发；签收前二次校验报告、修订与交付快照哈希；
 * - 仅将 StageEvidence 传给测试组 verify 回调（裁判隔离）。
 */
export async function runStage(
  input: StageInput,
  task: StageRequest,
  previous?: Checkpoint,
): Promise<RunStageResult> {
  if (!input.client && !input.createDaemon && !input.daemonUrl) {
    throw new Error("必须提供 client、createDaemon 或 daemonUrl 之一");
  }
  if (previous && previous.projectId !== input.projectId) {
    throw new Error(`项目归属不一致：previous.projectId=${previous.projectId} !== input.projectId=${input.projectId}`);
  }
  // 无论 pendingConfirmation 是否存在、是否更换 runId，凡 previous 停在 sending 均必须先经 resumeObservation 核对
  if (previous && previous.phase === "sending") {
    throw new Error(
      `项目 ${input.projectId} 存在未核对的旧发送断点（runId=${previous.runId}, stage=${previous.stage}, checkpoint=${previous.checkpointPath ?? "unknown"}）；` +
        "新的 runId 不能绕过旧发送结果不明的核对（无论是否带 pendingConfirmation），请先调用 resumeObservation 完成核对",
    );
  }

  const baseDir = input.baseDir ?? PHASE6_ROOT;
  const scenario: Phase6Scenario = input.scenario ?? "A35";
  const mode: Phase6Mode = input.mode ?? "natural";
  const branchId =
    task.dispatch.kind === "message" || task.dispatch.kind === "append"
      ? task.dispatch.to.branchId
      : task.dispatch.kind === "observe"
        ? task.dispatch.at.branchId
        : input.branchId ?? "main";
  const graphId =
    task.dispatch.kind === "message" || task.dispatch.kind === "append"
      ? task.dispatch.to.graphId
      : task.dispatch.kind === "observe"
        ? task.dispatch.at.graphId
        : input.graphId;
  const roundLabel =
    input.round ??
    (branchId !== "main"
      ? `s${task.stage}-${sanitizeId(branchId)}-${sanitizeId(task.runId)}`
      : `s${task.stage}-${sanitizeId(task.runId)}`);
  const projectStateDir = join(baseDir, sanitizeId(input.snapshotId), scenario, mode, `_project-${sanitizeId(input.projectId)}`);
  const ledgerPath = join(projectStateDir, "project-ledger.json");

  const dispatchMessagePre =
    task.dispatch.kind === "observe" ? undefined : task.dispatch.message;
  const targetThreadPre =
    task.dispatch.kind === "message" || task.dispatch.kind === "append"
      ? task.dispatch.to.threadId
      : task.dispatch.kind === "observe"
        ? task.dispatch.at.threadId
        : "";
  const targetOrderPre =
    task.dispatch.kind === "append"
      ? task.dispatch.to.orderId
      : task.dispatch.kind === "message"
        ? task.dispatch.to.orderId
        : task.dispatch.kind === "new"
          ? task.dispatch.follows?.orderId
          : task.dispatch.at.orderId;
  const actionKey = computeLogicalActionKey({
    projectId: input.projectId,
    graphId,
    branchId,
    stage: task.stage,
    runId: task.runId,
    dispatchKind: task.dispatch.kind,
    targetThreadId: targetThreadPre,
    targetOrderId: targetOrderPre,
  });
  const contentHash = dispatchMessagePre !== undefined ? sha256Text(dispatchMessagePre) : undefined;
  const preMessageFingerprint =
    dispatchMessagePre !== undefined
      ? sha256Text(
          JSON.stringify([
            input.projectId,
            graphId,
            branchId,
            task.stage,
            task.runId,
            task.dispatch.kind,
            task.dispatch.kind === "new" ? "" : targetThreadPre,
            targetOrderPre ?? "",
            dispatchMessagePre,
          ]),
        )
      : undefined;

  const releaseLock = acquireProjectDispatchLock(projectStateDir, input.projectId, task.stage, task.runId);
  let startedDaemon: { daemonUrl: string; token?: string; close?: () => Promise<void> | void } | null = null;

  try {
    // 1) 在锁保护下严格重读项目台账（区分首次无文件与损坏）
    const ledger = loadProjectLedgerStrict(ledgerPath, input.projectId);
    const hydratedEntries = (ledger?.entries ?? []).map((e) => hydrateLegacyLedgerEntry(e, input.projectId));

    // 2) 未确认发送强准入门禁：任一记录停在 sending（无论有无 pendingConfirmation、无论是否换 runId），
    //    或台账为 prepared 但磁盘断点已写入 sending，均严禁新发或建替代会话
    for (const entry of hydratedEntries) {
      const diskPhase = entry.phase === "prepared" ? readDiskCheckpointPhaseSafe(entry.checkpointPath) : null;
      if (entry.phase === "sending" || diskPhase === "sending") {
        throw new Error(
          `项目 ${input.projectId} 台账存在未确认的发送记录（runId=${entry.runId}, stage=${entry.stage}, checkpoint=${entry.checkpointPath}）；` +
            "无论是否带 pendingConfirmation 或更换 runId，均不得绕过核对，请先用 resumeObservation 确认原消息是否送达",
        );
      }
    }

    // 3) 项目级逻辑动作去重准入（创建目录、创建线程、发送 RPC 之前）：
    //    按 projectId + graphId + branchId + stage + runId + dispatchKind + 目标身份核对，round 仅用于归档；
    //    允许已明确区分的新任务或不同分支重复同一句话，禁止仅换 round 重发或同动作改内容重发。
    if (task.dispatch.kind !== "observe") {
      const matchedAction = hydratedEntries.find((e) => {
        if (e.dispatchKind === "observe") return false;
        if (e.actionKey && e.actionKey === actionKey) return true;
        // 兼容旧版台账条目
        return (
          e.stage === task.stage &&
          e.runId === task.runId &&
          (!e.graphId || e.graphId === graphId) &&
          (!e.branchId || e.branchId === branchId) &&
          (!e.dispatchKind || e.dispatchKind === task.dispatch.kind)
        );
      });
      if (matchedAction) {
        if (matchedAction.contentHash && contentHash && matchedAction.contentHash !== contentHash) {
          throw new Error(
            `动作内容冲突：项目 ${input.projectId} 阶段 ${task.stage} 动作（runId=${matchedAction.runId}, branch=${branchId}, 原断点=${matchedAction.checkpointPath}）已存在不同消息内容的派发记录，禁止篡改同一动作内容重新发送`,
          );
        }
        throw new Error(
          `重复动作拦截：项目 ${input.projectId} 阶段 ${task.stage} 逻辑动作已存在记录（原 runId=${matchedAction.runId}, 原 round=${matchedAction.roundLabel ?? "unknown"}, 原断点=${matchedAction.checkpointPath}, phase=${matchedAction.phase}）；更换 round 目录标签不能作为重复发送许可`,
        );
      }
    }

    // 首轮复制种子，后续轮次绑定 previous.workspaceDir 且禁止重铺种子
    const explicitWs = previous?.workspaceDir ?? input.workspaceDir;
    const prepared = prepareIsolatedPhase6Run({
      snapshotId: input.snapshotId,
      scenario,
      mode,
      round: roundLabel,
      baseDir,
      signRoot: false,
      resume: false,
      sourceDir: input.sourceDir,
      seedDir: previous ? undefined : input.seedDir,
      workspaceDir: explicitWs,
      seedAlreadyPresent: previous ? true : input.seedAlreadyPresent,
    });

    const runDir = prepared.runDir;
    const viewsDir = join(runDir, "views");
    const checkpointPath = join(runDir, "checkpoint.json");
    mkdirSync(viewsDir, { recursive: true });

    if (input.createDaemon) {
      startedDaemon = await input.createDaemon(prepared);
    }
    const client =
      input.client ??
      createDaemonRpcClient(startedDaemon?.daemonUrl ?? input.daemonUrl!, startedDaemon?.token ?? input.token);

    // 4) 发送前强制通过 system.info 核验工作区一致（绑定失败零发送）
    const binding = await verifyDaemonWorkspaceBinding(
      client,
      prepared.workspaceDir,
      runDir,
      previous ? undefined : input.seedDir,
    );

    // 检查外部工作区变更（与上一阶段末态文件清单对比）
    const beforeDigest = computeDirectoryDigest(prepared.workspaceDir);
    let externalChanges: ExternalFileChange[] = [];
    const prevManifestPath = join(projectStateDir, "last-artifacts.json");
    if (previous && existsSync(prevManifestPath)) {
      const prevFiles = JSON.parse(readFileSync(prevManifestPath, "utf8")) as HashedFileEntry[];
      externalChanges = diffFileManifests(prevFiles, beforeDigest.files, input.allowedExternalPaths ?? []);
      if (externalChanges.length > 0) {
        atomicWriteJson(join(runDir, "external-changes.json"), {
          previousRunId: previous.runId,
          previousAfterHash: previous.afterHash ?? null,
          currentBeforeHash: beforeDigest.digest,
          changes: externalChanges,
        });
      }
    }

    // 5) 核对图/分支/线程归属并采集发送前精确 Anchor
    let threadId = "";
    let anchor: Anchor;
    let continueOrderId: string | undefined;
    let dispatchMessage: string | undefined = dispatchMessagePre;

    if (task.dispatch.kind === "new") {
      // 先验证图与分支可读（不存在则不创建线程、零发送）
      await client.rpc<any>("governance.view", { rootGraphId: graphId, branchId });
      const created = await client.rpc<{ threadId: string }>("assistant.create_thread", {
        graphId,
        title: `project-${input.projectId}-s${task.stage}-${task.runId}`,
      });
      threadId = created.threadId;
      anchor = await captureAnchor(client, { graphId, branchId, threadId });
    } else if (task.dispatch.kind === "message") {
      threadId = task.dispatch.to.threadId;
      anchor = await captureAnchor(client, task.dispatch.to);
    } else if (task.dispatch.kind === "append") {
      threadId = task.dispatch.to.threadId;
      continueOrderId = task.dispatch.to.orderId;
      anchor = await captureAnchor(client, task.dispatch.to);
      if (!anchor.baseline.some((b) => b.id === continueOrderId)) {
        throw new Error(`append 目标订单 ${continueOrderId} 不存在于域 ${graphId}/${branchId}，已中止发送`);
      }
    } else {
      // observe：不建线程、不发消息、直接沿用传入 Anchor
      threadId = task.dispatch.at.threadId;
      continueOrderId = task.dispatch.at.orderId;
      anchor = structuredClone(task.dispatch.at);
    }

    const seedHash = previous?.seedHash ?? prepared.manifest.seedHash ?? "";
    const messageFingerprint = preMessageFingerprint;

    // 6) 原子落盘 prepared 断点与台账
    let checkpoint: Checkpoint = {
      schema: 1,
      projectId: input.projectId,
      stage: task.stage,
      runId: task.runId,
      workspaceDir: prepared.workspaceDir,
      codeHash: prepared.manifest.codeHash,
      seedHash,
      beforeHash: beforeDigest.digest,
      anchor,
      phase: "prepared",
      ...(previous ? { previousRunId: previous.runId } : {}),
      evidenceRefs: ["manifest.json", "checkpoint.json"],
      runDir,
      checkpointPath,
      projectStateDir,
      roundLabel,
      dispatchKind: task.dispatch.kind,
      actionKey,
      ...(contentHash ? { contentHash } : {}),
      ...(messageFingerprint ? { messageFingerprint } : {}),
      ...(dispatchMessage !== undefined ? { sentMessageText: dispatchMessage } : {}),
      dispatchSent: false,
      ...(externalChanges.length > 0 ? { externalChanges } : {}),
      updatedAt: new Date().toISOString(),
    };
    atomicWriteJson(checkpointPath, checkpoint);
    upsertProjectLedger(ledgerPath, checkpoint, checkpointPath);

    // 7) 派发阶段（observe 跳过发送；非 observe 先将 sending 意图写入项目台账，再落盘断点，最后仅发一次 RPC）
    let sendResult: any = null;
    if (task.dispatch.kind !== "observe") {
      writeFileSync(join(runDir, "public-prompt.txt"), dispatchMessage! + "\n", "utf8");
      checkpoint = {
        ...checkpoint,
        phase: "sending",
        evidenceRefs: [...new Set([...checkpoint.evidenceRefs, "public-prompt.txt"])],
        updatedAt: new Date().toISOString(),
      };
      // 先写项目台账再写断点，再发 RPC；任何中间崩溃均可由台账或断点任一侧拦截重复发送
      upsertProjectLedger(ledgerPath, checkpoint, checkpointPath);
      atomicWriteJson(checkpointPath, checkpoint);

      try {
        sendResult = await client.rpc<any>("assistant.send_message", {
          graphId,
          threadId,
          content: dispatchMessage!,
          ...(input.permissionTier ? { permissionTier: input.permissionTier } : {}),
          ...(branchId ? { branchId } : {}),
          ...(input.modelOverride ? { modelOverride: input.modelOverride } : {}),
        });
        const receiptRef =
          (typeof sendResult?.runId === "string" && sendResult.runId) ||
          (typeof sendResult?.messageId === "string" && sendResult.messageId) ||
          `send:${task.runId}:${Date.now()}`;
        checkpoint = {
          ...checkpoint,
          phase: "observing",
          receiptRef,
          dispatchSent: true,
          pendingConfirmation: false,
          updatedAt: new Date().toISOString(),
        };
        atomicWriteJson(checkpointPath, checkpoint);
        upsertProjectLedger(ledgerPath, checkpoint, checkpointPath);
      } catch (sendErr) {
        // 发送后丢响应（丢回执）：绝不自动重发，先只读查真实线程与视图
        const rec = await reconcileSendingCheckpoint(client, checkpoint);
        if (!rec.confirmed) {
          const detail = sendErr instanceof Error ? sendErr.message : String(sendErr);
          checkpoint = {
            ...checkpoint,
            phase: "sending",
            dispatchSent: false,
            pendingConfirmation: true,
            pendingReason: `${rec.reason}（原始错误：${detail}）`,
            confirmationQuery: {
              threadMethod: "assistant.get_thread",
              viewMethod: "governance.view",
              graphId,
              branchId,
              threadId,
              lastKnownMessageId: rec.lastKnownMessageId,
            },
            updatedAt: new Date().toISOString(),
          };
          atomicWriteJson(checkpointPath, checkpoint);
          upsertProjectLedger(ledgerPath, checkpoint, checkpointPath);

          const evidence: StageEvidence = {
            beforeHash: checkpoint.beforeHash,
            afterHash: computeDirectoryDigest(prepared.workspaceDir).digest,
            anchor: checkpoint.anchor,
            signSource: "none",
            artifacts: beforeDigest.files.map((f) => ({ path: f.path, sha256: f.sha256 })),
            observations: [
              ...buildStageObservations(task, checkpoint.anchor, null, previous),
              {
                ruleId: "send-pending-confirmation",
                actualRef: checkpoint.pendingReason!,
                source: "project-sequence.reconcileSending",
              },
            ],
          };
          atomicWriteJson(join(runDir, "stage-evidence.json"), evidence);
          return {
            checkpoint,
            evidence,
            independentChecks: null,
            verdict: null,
            runDir,
            checkpointPath,
            activeTargetsPath: null,
          };
        }
        // 已唯一确认落地 → 不重发，直接进入 observing
        checkpoint = {
          ...checkpoint,
          phase: "observing",
          receiptRef: rec.receiptRef,
          dispatchSent: true,
          pendingConfirmation: false,
          updatedAt: new Date().toISOString(),
        };
        atomicWriteJson(checkpointPath, checkpoint);
        upsertProjectLedger(ledgerPath, checkpoint, checkpointPath);
      }
    } else {
      checkpoint = {
        ...checkpoint,
        phase: "observing",
        updatedAt: new Date().toISOString(),
      };
      atomicWriteJson(checkpointPath, checkpoint);
      upsertProjectLedger(ledgerPath, checkpoint, checkpointPath);
    }

    // 5) 共享观察循环（observeRound）
    const baseline = anchorToRoundBaseline(anchor);
    const baselineView = await client.rpc<any>("governance.view", { rootGraphId: graphId, branchId });
    const observed = await observeRound({
      client,
      runDir,
      viewsDir,
      graphId,
      branchId,
      threadId,
      baseline,
      baselineView,
      continueOrderId,
      maxPolls: input.maxPolls,
      pollIntervalMs: input.pollIntervalMs,
      onPoll: input.onPoll,
      onAssistantReply: input.onAssistantReply,
    });

    let latestView = observed.latestView;
    const rootBeforeSign = observed.rootSelection.order;
    const observationIncomplete =
      observed.collectionState === "poll-timeout" || observed.collectionState === "health-lost";

    const activeTargets = collectActiveTargets(
      latestView,
      anchor,
      task.stage,
      task.runId,
      previous?.anchor.orderId ?? continueOrderId,
    );
    let activeTargetsPath: string | null = null;
    if (activeTargets.length > 0) {
      activeTargetsPath = join(runDir, "active.json");
      atomicWriteJson(activeTargetsPath, {
        projectId: input.projectId,
        stage: task.stage,
        runId: task.runId,
        savedAt: new Date().toISOString(),
        activeTargets,
      });
    }

    // 6) 固化交付快照并构造 StageEvidence（签收前 signSource 恒为 "none"）
    const afterDigest = computeDirectoryDigest(prepared.workspaceDir);
    const reportBeforeSign = rootBeforeSign ? findPendingReportForRoot(latestView, rootBeforeSign) : null;
    const reviewAnchor: Anchor = {
      ...anchor,
      ...(rootBeforeSign ? { orderId: rootBeforeSign.id, attempt: rootBeforeSign.attempt, revision: rootBeforeSign.revision } : {}),
      ...(rootBeforeSign?.activeReportId ? { reportId: rootBeforeSign.activeReportId } : {}),
      ...(reportBeforeSign && typeof reportBeforeSign.seq === "number" ? { reportSeq: reportBeforeSign.seq } : {}),
      viewSeq: typeof latestView?.seq === "number" ? latestView.seq : anchor.viewSeq,
    };

    const evidence: StageEvidence = {
      beforeHash: checkpoint.beforeHash,
      afterHash: afterDigest.digest,
      anchor: reviewAnchor,
      signSource: "none",
      ...(observed.directAnswerReplyText ? { reply: observed.directAnswerReplyText } : {}),
      artifacts: afterDigest.files.map((f) => ({ path: f.path, sha256: f.sha256 })),
      observations: buildStageObservations(task, reviewAnchor, rootBeforeSign, previous),
    };
    atomicWriteJson(join(runDir, "stage-evidence.json"), evidence);

    // 测试组通过 verify 回调接入独立裁判；工程接口不持有任何规则/oracleDir/答案
    const independentChecks = await input.verify(evidence);
    const checksEval = validateIndependentChecks(independentChecks);

    checkpoint = {
      ...checkpoint,
      anchor: reviewAnchor,
      phase: observationIncomplete ? "observing" : "review",
      collectionState: observed.collectionState,
      afterHash: afterDigest.digest,
      ...(observed.directAnswerReplyText ? { reply: observed.directAnswerReplyText } : {}),
      ...(activeTargets.length > 0 ? { activeTargets } : {}),
      evidenceRefs: [
        ...new Set([
          ...checkpoint.evidenceRefs,
          "views/view.latest.json",
          "heartbeat.json",
          "stage-evidence.json",
          ...(activeTargetsPath ? ["active.json"] : []),
        ]),
      ],
      updatedAt: new Date().toISOString(),
    };
    atomicWriteJson(checkpointPath, checkpoint);
    upsertProjectLedger(ledgerPath, checkpoint, checkpointPath);

    // 8) 复用 E1 唯一签收硬门禁与 ReviewFacts 归一化逻辑（milestoneOnly 绝不触发整单签收）
    const scope = {
      rootGraphId: graphId,
      branchId,
      threadId,
      baseline,
      continueOrderId,
    };
    const reviewRes = await executeGuardedRootReview({
      client,
      graphId,
      branchId,
      workspaceDir: prepared.workspaceDir,
      sourceDir: input.sourceDir,
      codeHashAtStart: prepared.manifest.codeHash,
      viewsDir,
      scope,
      collectionState: observed.collectionState,
      latestView,
      rootSelection: observed.rootSelection,
      workspaceVerified: binding.workspaceVerified,
      independentChecks,
      deliveryHashAtCheck: afterDigest.digest,
      idempotencyKeyPrefix: `phase6-stage-${task.stage}-${task.runId}`,
      milestoneOnly: input.milestoneOnly,
      humanSignOff: input.humanSignOff,
      readOperatorConfirmation: input.readOperatorConfirmation,
    });
    latestView = reviewRes.latestView;

    const rootFinal = selectRoundRootOrder(latestView, scope).order;
    const isDirectAnswer = observed.collectionState === "direct-answer-replied" && !rootFinal;
    const reviewFacts = normalizeReviewFacts({
      ruleVersion: input.ruleVersion ?? 2,
      graphId,
      branchId,
      threadId,
      workspaceDir: prepared.workspaceDir,
      rootBeforeSign,
      reportBeforeSign,
      rootFinal,
      isDirectAnswer,
      milestoneOnly: input.milestoneOnly,
      codeHashAtStart: prepared.manifest.codeHash,
      deliveryHashAtCheck: afterDigest.digest,
      review: reviewRes,
    });
    const orderAccepted = reviewFacts.orderAccepted;
    const endCodeSnap = computeCodeSnapshotHash(input.sourceDir);
    const finalAfterDigest = computeDirectoryDigest(prepared.workspaceDir);
    evidence.signSource = reviewFacts.signSource;
    evidence.signCredentialRef = reviewFacts.signCredentialRef;
    evidence.signOffCallbackApproved = reviewFacts.signOffCallbackApproved;
    evidence.signOffRpcSubmitted = reviewFacts.signOffRpcSubmitted;
    evidence.orderAccepted = reviewFacts.orderAccepted;
    evidence.reviewFacts = reviewFacts;
    evidence.afterHash = finalAfterDigest.digest;
    atomicWriteJson(join(runDir, "stage-evidence.json"), evidence);
    atomicWriteJson(prevManifestPath, finalAfterDigest.files);

    const reportedStatus =
      observed.collectionState === "health-lost"
        ? "running"
        : observed.collectionState === "poll-timeout"
          ? "observation-window-ended"
          : orderAccepted || observed.collectionState === "direct-answer-replied"
            ? "completed"
            : "running";
    const processHealth = observeProcessHealth({
      pidAlive: observed.lastHealthOk,
      reportedStatus,
      lastHeartbeatAtMs: observed.lastHeartbeatAtMs,
      nowMs: Date.now(),
      exitCode: observed.lastHealthOk ? null : 1,
    });

    const capabilityCheck = input.evaluateCapability
      ? input.evaluateCapability({
          view: latestView,
          rootOrder: rootFinal,
          checks: independentChecks,
          sendResult,
          directAnswerReplyText: observed.directAnswerReplyText,
        })
      : rootFinal
        ? {
            triggered: true,
            entryAvailable: true,
            ok: false,
            evidenceMissing: true,
            firstBreakpoint: reviewFacts.integrity.signOffBlockedReason ? "signoff-blocked" : null,
          }
        : {
            triggered: false,
            entryAvailable: true,
            ok: false,
            firstBreakpoint: observationIncomplete ? "observation-window-ended" : null,
          };

    const verdict = judgeWithReviewFacts(
      {
        mode,
        snapshotHashes: [prepared.manifest.codeHash, endCodeSnap.digest],
        processHealth,
        directAnswer: isDirectAnswer,
        directAnswerReplyText: observed.directAnswerReplyText,
        observationIncomplete,
        workspaceVerified: binding.workspaceVerified,
        rootOrder: rootFinal
          ? {
              id: rootFinal.id,
              status: rootFinal.status,
              hold: rootFinal.hold,
              blockedByDeadlineMs: rootFinal.blockedByDeadlineMs,
            }
          : null,
        independentChecks,
        autoSignedOnly: false,
        capabilityCheck,
      },
      reviewFacts,
    );

    const isClosed =
      !observationIncomplete &&
      !input.milestoneOnly &&
      (orderAccepted ||
        observed.collectionState === "direct-answer-replied" ||
        ["cancelled", "superseded"].includes(rootFinal?.status ?? ""));

    checkpoint = {
      ...checkpoint,
      anchor: {
        ...reviewAnchor,
        ...(rootFinal ? { orderId: rootFinal.id, attempt: rootFinal.attempt, revision: rootFinal.revision } : {}),
        viewSeq: typeof latestView?.seq === "number" ? latestView.seq : reviewAnchor.viewSeq,
      },
      phase: observationIncomplete ? "observing" : isClosed ? "closed" : "review",
      afterHash: finalAfterDigest.digest,
      signSource: reviewFacts.signSource,
      signCredentialRef: reviewFacts.signCredentialRef,
      signOffCallbackApproved: reviewFacts.signOffCallbackApproved,
      signOffRpcSubmitted: reviewFacts.signOffRpcSubmitted,
      signOffRpcResponded: reviewFacts.signOffRpcResponded,
      signOffRpcUncertain: reviewFacts.signOffRpcUncertain,
      orderAccepted,
      deliveryHashAtCheck: afterDigest.digest,
      deliveryHashAtSign: reviewFacts.integrity.deliveryHashAtSign,
      codeHashAtSign: reviewFacts.integrity.codeHashAtSign ?? null,
      reportDrifted: reviewFacts.integrity.reportDrifted,
      deliveryDrifted: reviewFacts.integrity.deliveryDrifted,
      codeDrifted: reviewFacts.integrity.codeDrifted,
      signOffBlockedReason: reviewFacts.integrity.signOffBlockedReason,
      ruleVersion: reviewFacts.ruleVersion,
      formalSignoffStatus: reviewFacts.formalSignoffStatus,
      reviewFacts,
      evidenceRefs: [...new Set([...checkpoint.evidenceRefs, "verdict.json", "collector.json"])],
      updatedAt: new Date().toISOString(),
    };
    atomicWriteJson(checkpointPath, checkpoint);
    upsertProjectLedger(ledgerPath, checkpoint, checkpointPath);

    atomicWriteJson(join(runDir, "collector.json"), {
      projectId: input.projectId,
      stage: task.stage,
      runId: task.runId,
      roundLabel,
      previousRunId: previous?.runId ?? null,
      polls: observed.polls,
      collectionState: observed.collectionState,
      workspaceVerified: binding.workspaceVerified,
      daemonWorkspace: binding.daemonWorkspace,
      rootOrderId: rootFinal?.id ?? null,
      rootStatusFinal: rootFinal?.status ?? null,
      humanSigned: reviewFacts.legacyHumanSigned,
      signOffCallbackApproved: reviewFacts.signOffCallbackApproved,
      signOffRpcSubmitted: reviewFacts.signOffRpcSubmitted,
      signOffRpcResponded: reviewFacts.signOffRpcResponded,
      signOffRpcUncertain: reviewFacts.signOffRpcUncertain,
      orderAccepted,
      signSource: reviewFacts.signSource,
      signCredentialRef: reviewFacts.signCredentialRef,
      deliveryHashAtCheck: afterDigest.digest,
      deliveryHashAtSign: reviewFacts.integrity.deliveryHashAtSign,
      codeHashAtSign: reviewFacts.integrity.codeHashAtSign ?? null,
      reportDrifted: reviewFacts.integrity.reportDrifted,
      deliveryDrifted: reviewFacts.integrity.deliveryDrifted,
      codeDrifted: reviewFacts.integrity.codeDrifted,
      signOffBlockedReason: reviewFacts.integrity.signOffBlockedReason,
      ruleVersion: reviewFacts.ruleVersion,
      formalSignoffStatus: reviewFacts.formalSignoffStatus,
      reviewFacts,
      milestoneOnly: Boolean(input.milestoneOnly),
      workbenchBuildVersion: input.workbenchBuildVersion ?? null,
      judgeVersion: input.judgeVersion ?? null,
      endCodeHash: endCodeSnap.digest,
    });
    atomicWriteJson(join(runDir, "verdict.json"), { independentChecks, verdict, reviewFacts });

    return {
      checkpoint,
      evidence,
      independentChecks,
      verdict,
      reviewFacts,
      runDir,
      checkpointPath,
      activeTargetsPath,
    };
  } finally {
    releaseLock();
    if (startedDaemon && input.closeDaemonOnFinish === true) {
      await startedDaemon.close?.();
    }
  }
}
