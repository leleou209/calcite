/**
 * Cycle 1 · Track B01 — ExecutionEnvironmentManager 租约 TTL 自动驱逐、严格 FIFO、人工接管防抢锁与急停熔断回归测试。
 */
import test from "node:test";
import assert from "node:assert/strict";
import type {
  CreateEnvironmentRequest,
  DesktopEnvironmentAction,
  EnvironmentDescriptor,
  EnvironmentExecuteResult,
  EnvironmentObserveResult,
  EnvironmentProvider,
  EnvironmentWaitResult,
  ExecutionEnvironment,
} from "@calcite/contract";
import { ExecutionEnvironmentManager } from "@calcite/node-agent";

function createFakeEnv(id: string, inputLockKey: string, ownerAgentId?: string): ExecutionEnvironment {
  const descriptor: EnvironmentDescriptor = {
    id,
    name: id,
    kind: "host",
    status: "ready",
    inputLockKey,
    capabilities: {
      screenshot: true,
      backgroundCapture: true,
      backgroundInput: true,
      independentInput: false,
      accessibilityTree: true,
      terminal: false,
      filesystem: true,
      gpu: false,
      snapshot: false,
    },
    ...(ownerAgentId ? { ownerAgentId } : {}),
    authorizedObservers: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  return {
    descriptor,
    async start() {
      descriptor.status = "ready";
    },
    async observe(): Promise<EnvironmentObserveResult> {
      throw new Error("not used");
    },
    async inspectRegion(): Promise<EnvironmentObserveResult> {
      throw new Error("not used");
    },
    async compareFrames() {
      return null;
    },
    async execute(_action: DesktopEnvironmentAction): Promise<EnvironmentExecuteResult> {
      return {
        feedback: {
          ok: true,
          actionExecuted: true,
          envId: id,
          tool: "mock",
          visualChanged: false,
          changeRatio: 0,
          changedRegions: [],
          stability: "stable",
          windowChanged: false,
          elapsedMs: 1,
        },
      };
    },
    async waitFor(): Promise<EnvironmentWaitResult> {
      return { matched: true, timedOut: false, elapsedMs: 1 };
    },
    async recallFrame() {
      return null;
    },
    getHistory() {
      return [];
    },
    getLatestFrame() {
      return null;
    },
    async pause() {
      descriptor.status = "paused";
    },
    async resume() {
      descriptor.status = "ready";
    },
    async enterTakeover() {
      descriptor.status = "takeover";
    },
    async releaseTakeover() {
      descriptor.status = "ready";
    },
    async stop() {
      descriptor.status = "stopping";
    },
    async dispose() {
      descriptor.status = "disposed";
    },
  };
}

function makeManager(defaultLeaseTtlMs = 200): ExecutionEnvironmentManager {
  const manager = new ExecutionEnvironmentManager({
    defaultLeaseTtlMs,
    getMaxConcurrentInstances: () => 8,
  });
  const provider: EnvironmentProvider = {
    kind: "host",
    async create(req: CreateEnvironmentRequest) {
      return createFakeEnv(req.id ?? `host_${Math.random().toString(36).slice(2, 6)}`, "host:win32-input", req.ownerAgentId);
    },
  };
  manager.registerProvider(provider);
  return manager;
}

test("TTL 自动驱逐唤醒排队者（无死锁）：Agent A 卡死不释放时，Agent B 在 TTL 到期后自动获得租约", async () => {
  const manager = makeManager(60);
  const env = await manager.create({ kind: "host", id: "host-default" });

  const leaseA = await manager.acquireWriteLease(env.descriptor.id, "agent-A", 60);
  assert.equal(leaseA.holderAgentId, "agent-A");

  // Agent A 不调用 releaseLease，直接进入卡死；Agent B 排队等待
  const t0 = Date.now();
  const leaseB = await manager.acquireWriteLease(env.descriptor.id, "agent-B", 200);
  const waitedMs = Date.now() - t0;

  assert.equal(leaseB.holderAgentId, "agent-B");
  assert.notEqual(leaseB.leaseId, leaseA.leaseId);
  assert.ok(waitedMs >= 40 && waitedMs < 1500, `TTL 自动驱逐应在 ~60ms 唤醒 Agent B（实际 ${waitedMs}ms）`);

  manager.releaseLease(leaseB.leaseId);
  await manager.dispose(env.descriptor.id);
});

test("严格 FIFO 防插队：租约到期瞬间新到达的 Agent C 绝不可越过已在排队的 Agent B", async () => {
  const manager = makeManager(500);
  const env = await manager.create({ kind: "host", id: "host-default" });

  // Agent A 拿到 50ms 短租约
  const leaseA = await manager.acquireWriteLease(env.descriptor.id, "agent-A", 50);
  assert.equal(leaseA.holderAgentId, "agent-A");

  const grantOrder: string[] = [];
  const pB = manager.acquireWriteLease(env.descriptor.id, "agent-B", 500).then((l) => {
    grantOrder.push(`B:${l.holderAgentId}`);
    return l;
  });

  // 主动把 A 的 expiresAt 调到已过期，再立刻发起 Agent C 请求（触发 evictExpiredLease 同步路径）
  const activeSummary = manager.summarize(env);
  assert.equal(activeSummary.waitingLeasesCount, 1);
  // 等待 A 刚好过期，同时让 C 立刻争抢
  await new Promise((r) => setTimeout(r, 65));
  const pC = manager.acquireWriteLease(env.descriptor.id, "agent-C", 500).then((l) => {
    grantOrder.push(`C:${l.holderAgentId}`);
    return l;
  });

  const leaseB = await pB;
  assert.equal(grantOrder[0], "B:agent-B", "已在排队的 Agent B 必须严格先于新到达的 Agent C 获得租约");

  // B 未释放前 C 必须仍在等待
  let cResolvedEarly = false;
  void pC.then(() => {
    cResolvedEarly = true;
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(cResolvedEarly, false, "Agent B 持有期间 Agent C 绝不得插队");

  manager.releaseLease(leaseB.leaseId);
  const leaseC = await pC;
  assert.deepEqual(grantOrder, ["B:agent-B", "C:agent-C"]);

  manager.releaseLease(leaseC.leaseId);
  await manager.dispose(env.descriptor.id);
});

test("人工接管安全护栏：enterTakeover 期间暂停派发排队 AI，releaseTakeover 后按 FIFO 恢复派发", async () => {
  const manager = makeManager(5000);
  const env = await manager.create({ kind: "host", id: "host-default" });

  const leaseA = await manager.acquireWriteLease(env.descriptor.id, "agent-A", 5000);
  assert.equal(leaseA.holderAgentId, "agent-A");

  let bGranted = false;
  let cGranted = false;
  const grantOrder: string[] = [];

  const pB = manager.acquireWriteLease(env.descriptor.id, "agent-B", 5000).then((l) => {
    bGranted = true;
    grantOrder.push("B");
    return l;
  });

  // 人类介入接管：释放 A 的写租约，但严禁立刻把锁交给排队的 Agent B！
  const ok = await manager.enterTakeover(env.descriptor.id, "human-fixing-dialog");
  assert.equal(ok, true);
  assert.equal(env.descriptor.status, "takeover");

  // 接管期间新来的 Agent C 也必须挂起排队
  const pC = manager.acquireWriteLease(env.descriptor.id, "agent-C", 5000).then((l) => {
    cGranted = true;
    grantOrder.push("C");
    return l;
  });

  await new Promise((r) => setTimeout(r, 50));
  assert.equal(bGranted, false, "人工接管期间严禁将释放的写租约立即授予排队的 Agent B");
  assert.equal(cGranted, false, "人工接管期间严禁将写租约授予新到达的 Agent C");
  assert.equal(manager.summarize(env).activeLease, undefined, "人工接管期间不得存在活跃 AI 写租约");
  assert.equal(manager.summarize(env).waitingLeasesCount, 2);

  // 人类结束接管：按 FIFO 唤醒 B，B 释放后再唤醒 C
  await manager.releaseTakeover(env.descriptor.id);
  const leaseB = await pB;
  assert.equal(bGranted, true);
  assert.equal(cGranted, false);
  assert.equal(leaseB.holderAgentId, "agent-B");

  manager.releaseLease(leaseB.leaseId);
  const leaseC = await pC;
  assert.equal(leaseC.holderAgentId, "agent-C");
  assert.deepEqual(grantOrder, ["B", "C"]);

  manager.releaseLease(leaseC.leaseId);
  await manager.dispose(env.descriptor.id);
});

test("全局急停（E-stop）：立刻中止排队等待者、清空活跃租约并阻断后续派发，reset 后恢复正常", async () => {
  const manager = makeManager(5000);
  const env = await manager.create({ kind: "host", id: "host-default" });

  const leaseA = await manager.acquireWriteLease(env.descriptor.id, "agent-A", 5000);
  const waitingB = manager.acquireWriteLease(env.descriptor.id, "agent-B", 5000);
  // 附着 rejection 处理避免 unhandledRejection
  const waitingResult = waitingB.then(
    () => ({ ok: true as const }),
    (err: Error) => ({ ok: false as const, message: err.message }),
  );

  await manager.emergencyStopAll("user-panic-hotkey");
  assert.equal(manager.isEmergencyStopped(), true);
  assert.equal(env.descriptor.status, "paused");
  assert.equal(manager.summarize(env).activeLease, undefined);
  assert.equal(manager.summarize(env).waitingLeasesCount, 0);

  const bRes = await waitingResult;
  assert.equal(bRes.ok, false);
  assert.match(bRes.message, /Emergency stop triggered/i);

  // 急停态下拒绝新的租约申请与环境派生
  await assert.rejects(() => manager.acquireWriteLease(env.descriptor.id, "agent-C"), /emergency stop/i);
  await assert.rejects(() => manager.create({ kind: "host", id: "host-extra" }), /emergency stop/i);

  // 释放旧租约幂等无副作用
  manager.releaseLease(leaseA.leaseId);

  // 解除急停后可正常重新获取租约
  await manager.resetEmergencyStop();
  assert.equal(manager.isEmergencyStopped(), false);
  assert.equal(env.descriptor.status, "ready");
  const leaseD = await manager.acquireWriteLease(env.descriptor.id, "agent-D", 500);
  assert.equal(leaseD.holderAgentId, "agent-D");
  manager.releaseLease(leaseD.leaseId);
  await manager.dispose(env.descriptor.id);
});

test("Cycle 2 急停清接管无死锁：enterTakeover -> emergencyStopAll -> resetEmergencyStop -> acquireWriteLease 立即成功", async () => {
  const manager = makeManager(5000);
  const env = await manager.create({ kind: "host", id: "host-default" });

  await manager.enterTakeover(env.descriptor.id, "human-fix");
  assert.equal(env.descriptor.status, "takeover");

  await manager.emergencyStopAll("panic-while-in-takeover");
  assert.equal(manager.isEmergencyStopped(), true);
  assert.equal(env.descriptor.status, "paused");

  await manager.resetEmergencyStop();
  assert.equal(manager.isEmergencyStopped(), false);
  assert.equal(env.descriptor.status, "ready");

  // 绝不能因残留 takeoverEnvs 而永久挂起
  const lease = await Promise.race([
    manager.acquireWriteLease(env.descriptor.id, "agent-recovered", 500),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("acquireWriteLease deadlocked after estop")), 500)),
  ]);
  assert.equal(lease.holderAgentId, "agent-recovered");
  manager.releaseLease(lease.leaseId);
  await manager.dispose(env.descriptor.id);
});

test("Cycle 2 接管失败唤醒排队者：enterTakeover 抛错时必须释放 takeover 锁并立即派发排队中的 Agent B", async () => {
  const manager = new ExecutionEnvironmentManager({ defaultLeaseTtlMs: 5000, getMaxConcurrentInstances: () => 4 });
  let failNextTakeover = true;
  let releaseTakeoverTrigger!: () => void;
  const takeoverStarted = new Promise<void>((resolve) => {
    releaseTakeoverTrigger = resolve;
  });
  let triggerReject!: () => void;
  const rejectGate = new Promise<void>((resolve) => {
    triggerReject = resolve;
  });

  manager.registerProvider({
    kind: "host",
    async create(req) {
      const base = createFakeEnv(req.id ?? "host-fail", "host:win32-input", req.ownerAgentId);
      return {
        ...base,
        async enterTakeover() {
          releaseTakeoverTrigger();
          await rejectGate;
          if (failNextTakeover) throw new Error("enterTakeover_hardware_error");
          base.descriptor.status = "takeover";
        },
      };
    },
  });

  const env = await manager.create({ kind: "host", id: "host-default" });
  const leaseA = await manager.acquireWriteLease(env.descriptor.id, "agent-A", 5000);
  const pB = manager.acquireWriteLease(env.descriptor.id, "agent-B", 5000);

  // 启动 enterTakeover（同步占住 takeoverEnvs），期间 A 释放租约（此时 B 仍因接管排队）
  const takeoverPromise = manager.enterTakeover(env.descriptor.id, "attempt-1");
  await takeoverStarted;
  manager.releaseLease(leaseA.leaseId);

  // 让 enterTakeover 失败：catch 必须清除 takeoverEnvs 并唤醒 B
  triggerReject();
  await assert.rejects(() => takeoverPromise, /enterTakeover_hardware_error/);

  const leaseB = await Promise.race([
    pB,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("queued waiter deadlocked after failed enterTakeover")), 500)),
  ]);
  assert.equal(leaseB.holderAgentId, "agent-B");
  failNextTakeover = false;
  manager.releaseLease(leaseB.leaseId);
  await manager.dispose(env.descriptor.id);
});

test("Cycle 2 重叠 enterTakeover / releaseTakeover 竞态不误删新租约，且超大 TTL 裁剪防 32 位 setTimeout 溢出", async () => {
  const manager = new ExecutionEnvironmentManager({ defaultLeaseTtlMs: 5000, getMaxConcurrentInstances: () => 2 });
  let resolveSlowEnter!: () => void;
  const slowEnterGate = new Promise<void>((resolve) => {
    resolveSlowEnter = resolve;
  });
  let slowEnterCalled = false;

  manager.registerProvider({
    kind: "host",
    async create(req) {
      const base = createFakeEnv(req.id ?? "host-race", "host:win32-input", req.ownerAgentId);
      return {
        ...base,
        async enterTakeover() {
          if (!slowEnterCalled) {
            slowEnterCalled = true;
            await slowEnterGate;
          }
          base.descriptor.status = "takeover";
        },
      };
    },
  });

  const env = await manager.create({ kind: "host", id: "host-default" });
  const pEnter = manager.enterTakeover(env.descriptor.id, "slow-takeover");
  // 在慢 enterTakeover 完成前抢先 releaseTakeover 并授予 Agent B 租约
  const relOk = await manager.releaseTakeover(env.descriptor.id);
  assert.equal(relOk, true);
  const leaseB = await manager.acquireWriteLease(env.descriptor.id, "agent-B", 3_000_000_000);

  // 超大 TTL（> 2_147_483_647）必须被安全裁剪到 <= 24h，防止 Node setTimeout 溢出为 1ms 立即驱逐
  const maxAllowedTtl = 24 * 60 * 60_000;
  const actualTtl = leaseB.expiresAt - leaseB.acquiredAt;
  assert.ok(actualTtl > 0 && actualTtl <= maxAllowedTtl, `超大 TTL 应裁剪至 <= 24h，实际 ${actualTtl}`);
  assert.ok(actualTtl < 2_147_483_647);

  // 慢 enterTakeover 晚到完成：必须识别过期 epoch，不得撤销已授予 Agent B 的租约，也不得将 status 留在 takeover
  resolveSlowEnter();
  const enterRes = await pEnter;
  assert.equal(enterRes, false);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(manager.summarize(env).activeLease?.leaseId, leaseB.leaseId, "过期 enterTakeover 绝不可删除新租约");
  assert.notEqual(env.descriptor.status, "takeover");

  manager.releaseLease(leaseB.leaseId);
  await manager.dispose(env.descriptor.id);
});

test("Cycle 2 并发动态 create 严格遵守并发预算、急停竞态自动销毁、dispose 异常仍清槽位并唤醒等待者", async () => {
  let releaseCreates!: () => void;
  const createGate = new Promise<void>((resolve) => {
    releaseCreates = resolve;
  });
  let disposedCount = 0;
  const manager = new ExecutionEnvironmentManager({ defaultLeaseTtlMs: 5000, getMaxConcurrentInstances: () => 2 });
  manager.registerProvider({
    kind: "host",
    async create(req) {
      await createGate;
      const base = createFakeEnv(req.id ?? `dyn_${Math.random().toString(36).slice(2, 6)}`, "host:win32-input");
      return {
        ...base,
        async dispose() {
          disposedCount += 1;
          base.descriptor.status = "disposed";
          if (req.id === "dyn-throw-dispose") {
            throw new Error("dispose_io_failure");
          }
        },
      };
    },
  });

  // 并发发起 3 个动态环境创建（上限为 2）：第 3 个必须在 await 之前即被并发预算拦截
  const p1 = manager.create({ kind: "host", id: "dyn-throw-dispose" });
  const p2 = manager.create({ kind: "host", id: "dyn-ok" });
  await assert.rejects(() => manager.create({ kind: "host", id: "dyn-over-budget" }), /concurrency budget exceeded/i);

  releaseCreates();
  const [e1, e2] = await Promise.all([p1, p2]);

  // e1 持锁、e2 排队；e1 dispose 抛错时仍必须移除 e1 并唤醒 e2
  await manager.acquireWriteLease(e1.descriptor.id, "agent-1", 5000);
  const pLease2 = manager.acquireWriteLease(e2.descriptor.id, "agent-2", 5000);
  await assert.rejects(() => manager.dispose(e1.descriptor.id), /dispose_io_failure/);
  assert.equal(manager.get(e1.descriptor.id), undefined, "dispose 抛错后也必须从注册表清理 envId");
  const lease2 = await Promise.race([
    pLease2,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("waiter deadlocked after throwing dispose")), 500)),
  ]);
  assert.equal(lease2.envId, e2.descriptor.id);
  manager.releaseLease(lease2.leaseId);
  await manager.dispose(e2.descriptor.id);
  assert.ok(disposedCount >= 2);
});
