/**
 * U07 · F-01 离线模拟验收：供应商配额熔断器、ProviderQuotaAdapter 与 OpenCode Go 适配器。
 *
 * 严格红线：
 * - 零真实模型/网络请求；
 * - 全部使用临时 `agentDir` / `workspace`，在 `t.after()` 清理，绝不触碰宿主机 `~/.calcite`。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompiledNodePlan, Governance as G } from "@calcite/contract";
import { GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import { AssistantService, type CopilotSession, type SessionRunner } from "@calcite/copilot";
import {
  PROVIDER_AVAILABILITY_FILE,
  PiNodeExecutorV2,
  ProviderAvailabilityService,
  createOpenCodeGoQuotaAdapter,
  fingerprintCredential,
  type PiSessionLike,
} from "@calcite/node-agent";
import { GovernanceRuntime } from "../../../apps/daemon/src/governance-runtime.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function makeFakePiSession(opts: {
  onPrompt?: (text: string) => void | Promise<void>;
  errorMessage?: string;
}): PiSessionLike {
  const listeners: Array<(ev: unknown) => void> = [];
  return {
    subscribe: (listener) => {
      listeners.push(listener);
      return () => {
        const idx = listeners.indexOf(listener);
        if (idx >= 0) listeners.splice(idx, 1);
      };
    },
    prompt: async (text) => {
      await opts.onPrompt?.(text);
      if (opts.errorMessage) {
        for (const fn of listeners) {
          fn({
            type: "message_end",
            message: { role: "assistant", stopReason: "error", errorMessage: opts.errorMessage },
          });
        }
        return;
      }
      for (const fn of listeners) {
        fn({
          type: "message_end",
          message: { role: "assistant", stopReason: "stop", usage: { input: 10, output: 5 } },
        });
      }
    },
    sendUserMessage: async () => {},
    abort: async () => {},
    getLastAssistantText: () => (opts.errorMessage ? "" : "ok"),
    getActiveToolNames: () => [],
    getSessionStats: () => ({
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      cost: 0,
    }),
    dispose: () => {},
  };
}

function makeFakeWorkerNode(provider: string, model: string): CompiledNodePlan {
  return {
    uid: "n-worker",
    primitive: "worker",
    config: {
      label: "Worker",
      persona: "test",
      toolMode: "none",
      provider,
      model,
    },
  } as unknown as CompiledNodePlan;
}

test("Test 1: OpenCode Go explicit weekly quota exhaustion (incl. outer HTTP 500 wrapping inner opencode.allowance) trips shared_quota_exhausted", async (t) => {
  const agentDir = makeTempDir("calcite-f01-t1-");
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));

  const now = Date.UTC(2026, 11, 19, 12, 0, 0);
  const resetAt = Date.UTC(2026, 11, 20, 0, 0, 0);
  const svc = new ProviderAvailabilityService({ agentDir, now: () => now });

  // 外层 HTTP 500 / RPC 包装内层 opencode.allowance 耗尽错误（含伪密钥验证脱敏）。
  const wrappedErr = new Error(
    `RPC failed: HTTP 500 Internal Server Error for Bearer sk-super-secret-123456: ${JSON.stringify({
      error: {
        message: "OpenCode Go weekly usage limit reached",
        "opencode.allowance": {
          used: 100,
          limit: 100,
          remaining: 0,
          unit: "opencode.allowance",
          resetAt: new Date(resetAt).toISOString(),
        },
      },
    })}`,
  );

  const obs = svc.observeError(
    { providerId: "opencode-go", modelId: "glm-5", accountId: "acct-alpha" },
    wrappedErr,
  );
  assert.equal(obs.category, "shared_quota_exhausted");
  assert.equal(obs.unit, "opencode.allowance");
  assert.equal(obs.used, 100);
  assert.equal(obs.limit, 100);
  assert.equal(obs.resetAtMs, resetAt);
  assert.equal(obs.source, "opencode.allowance");
  assert.ok(!obs.sanitizedReason.includes("sk-super-secret-123456"), "必须脱敏密钥");

  const gate = svc.checkQuotaGate({ providerId: "opencode-go", modelId: "glm-5", accountId: "acct-alpha" });
  assert.equal(gate.allowed, false);
  if (!gate.allowed) {
    assert.equal(gate.state.scopeId, "opencode-go:acct:acct-alpha");
    assert.equal(gate.state.resetAtMs, resetAt);
    assert.equal(gate.probeNeeded, false);
  }
});

test("Test 2: Switching assistant thread OR switching model under same shared quota scope still hits wait gate (0 extra requests)", async (t) => {
  const agentDir = makeTempDir("calcite-f01-t2-agent-");
  const wsDir = makeTempDir("calcite-f01-t2-ws-");
  t.after(() => {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  });

  const now = Date.UTC(2026, 11, 19, 12, 0, 0);
  const resetAt = now + 3_600_000;
  const availability = new ProviderAvailabilityService({ agentDir, now: () => now });
  const credFp = fingerprintCredential("mock-opencode-key-alpha");

  let assistantInferenceCalls = 0;
  const runner: SessionRunner = {
    createSession: async () => {
      assistantInferenceCalls += 1;
      const listeners: Array<(ev: unknown) => void> = [];
      const session: CopilotSession = {
        subscribe: (fn) => {
          listeners.push(fn);
          return () => {};
        },
        run: async () => {
          // 第一次真实调用返回周额度耗尽 stopReason="error"
          for (const fn of listeners) {
            fn({
              type: "message_end",
              message: {
                role: "assistant",
                stopReason: "error",
                errorMessage: JSON.stringify({
                  error: {
                    code: "weekly_quota_exhausted",
                    message: "Weekly usage limit reached",
                    resetAt: new Date(resetAt).toISOString(),
                  },
                }),
              },
            });
          }
        },
        abort: async () => {},
        getLastAssistantText: () => "",
        getActiveToolNames: () => ["list_prefabs"],
        dispose: async () => {},
      };
      return session;
    },
  };

  const assistant = new AssistantService({
    workspaceDir: wsDir,
    store: new GraphPackageStore(wsDir),
    prefabs: new PrefabRegistry({ workspaceDir: wsDir }),
    sessionRunner: runner,
    availability,
    resolveQuotaContext: (override) => ({
      providerId: override?.provider ?? "opencode-go",
      modelId: override?.model ?? "model-a",
      credentialFingerprint: credFp,
    }),
  });

  const t1 = assistant.createThread("g1", "Thread 1");
  const t2 = assistant.createThread("g1", "Thread 2");

  // 第一次调用触发熔断（1 次真实推理）。
  await assert.rejects(() =>
    assistant.sendMessage("g1", t1.threadId, "hello", {
      modelOverride: { provider: "opencode-go", model: "model-a" },
    }),
  );
  assert.equal(assistantInferenceCalls, 1);

  // 切线程 + 换同共享配额下的另一模型：仍然被门控拦下（0 次新增推理）。
  await assert.rejects(
    () =>
      assistant.sendMessage("g1", t2.threadId, "try thread 2", {
        modelOverride: { provider: "opencode-go", model: "model-b" },
      }),
    (err: unknown) => (err as { code?: string }).code === "SHARED_QUOTA_EXHAUSTED",
  );
  assert.equal(assistantInferenceCalls, 1, "切线程/换同额度模型不得绕过等待门控");

  // 工作节点 PiNodeExecutorV2 共享同一 availability 实例与凭据指纹 → 同样 0 次新增推理。
  let workerPromptCalls = 0;
  const worker = new PiNodeExecutorV2({
    node: makeFakeWorkerNode("opencode-go", "model-c"),
    ctx: { workspaceDir: wsDir, graphId: "g1", runId: "r1", branchId: "main" },
    agentDir,
    availability,
    credentialFingerprint: credFp,
    sessionFactory: async () =>
      makeFakePiSession({
        onPrompt: () => {
          workerPromptCalls += 1;
        },
      }),
  });
  const res = await worker.execute({
    node: makeFakeWorkerNode("opencode-go", "model-c"),
    input: "do work",
    entry: 1,
    blackboardSlice: {},
    cwd: wsDir,
  });
  assert.ok(res.error?.includes("共享额度已用尽"));
  assert.equal(workerPromptCalls, 0, "工作节点在共享额度等待态不得发起新推理");
});

test("Test 3: Persisted state in provider-availability.json survives reload (simulated Daemon restart)", async (t) => {
  const agentDir = makeTempDir("calcite-f01-t3-");
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));

  const now = Date.UTC(2026, 11, 19, 12, 0, 0);
  const resetAt = now + 7_200_000;
  const svc1 = new ProviderAvailabilityService({ agentDir, now: () => now });
  svc1.observeError(
    { providerId: "opencode-go", modelId: "m1", accountId: "acct-restart", credentialFingerprint: "fp-1" },
    { error: { code: "weekly_quota_exhausted", message: "weekly limit reached", resetAt } },
  );

  const file = join(agentDir, PROVIDER_AVAILABILITY_FILE);
  assert.ok(existsSync(file), "provider-availability.json 必须落盘");
  if (process.platform !== "win32") {
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }
  const disk = JSON.parse(readFileSync(file, "utf8")) as { waits: Record<string, { resetAtMs?: number }> };
  assert.equal(Object.keys(disk.waits).length, 1);

  // 模拟重启 Daemon：新建实例从磁盘恢复。
  const svc2 = new ProviderAvailabilityService({ agentDir, now: () => now + 60_000 });
  const gateBefore = svc2.checkQuotaGate({
    providerId: "opencode-go",
    modelId: "m2",
    accountId: "acct-restart",
  });
  assert.equal(gateBefore.allowed, false);
  if (!gateBefore.allowed) {
    assert.equal(gateBefore.state.resetAtMs, resetAt);
    assert.equal(gateBefore.probeNeeded, false);
  }
});

test("Test 4: Independent account and model-free local work remain unblocked", async (t) => {
  const agentDir = makeTempDir("calcite-f01-t4-");
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));

  const svc = new ProviderAvailabilityService({ agentDir });
  svc.observeError(
    { providerId: "opencode-go", accountId: "acct-a", credentialFingerprint: fingerprintCredential("key-a") },
    new Error("OpenCode Go weekly limit reached"),
  );

  // 相同 provider，但独立 accountId → 未被冻结。
  assert.equal(
    svc.checkQuotaGate({
      providerId: "opencode-go",
      accountId: "acct-b",
      credentialFingerprint: fingerprintCredential("key-b"),
    }).allowed,
    true,
  );
  // 相同 provider，无 accountId 但不同凭据指纹 → 未被冻结。
  assert.equal(
    svc.checkQuotaGate({
      providerId: "opencode-go",
      credentialFingerprint: fingerprintCredential("key-c"),
    }).allowed,
    true,
  );
  // 完全不同的 provider → 未被冻结。
  assert.equal(
    svc.checkQuotaGate({ providerId: "openai", accountId: "acct-a" }).allowed,
    true,
  );
  // 原账号仍被冻结。
  assert.equal(
    svc.checkQuotaGate({
      providerId: "opencode-go",
      accountId: "acct-a",
      credentialFingerprint: fingerprintCredential("key-a"),
    }).allowed,
    false,
  );
});

test("Test 5: Short-term 429 and plain outer HTTP 500 DO NOT falsely trip shared_quota_exhausted", async (t) => {
  const agentDir = makeTempDir("calcite-f01-t5-");
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));

  const svc = new ProviderAvailabilityService({ agentDir });
  const rateLimitObs = svc.observeError(
    { providerId: "opencode-go", modelId: "m1", accountId: "acct-rl" },
    { status: 429, headers: { "retry-after": "3" }, message: "Too many requests, please slow down" },
  );
  assert.equal(rateLimitObs.category, "transient_rate_limit");
  assert.equal(rateLimitObs.retryAfterMs, 3000);
  assert.equal(svc.listStates().length, 0);

  const plain500Obs = svc.observeError(
    { providerId: "opencode-go", modelId: "m1", accountId: "acct-500" },
    { status: 500, message: "Internal Server Error" },
  );
  assert.equal(plain500Obs.category, "unknown");
  assert.equal(svc.listStates().length, 0);

  assert.equal(svc.checkQuotaGate({ providerId: "opencode-go", accountId: "acct-rl" }).allowed, true);
  assert.equal(svc.checkQuotaGate({ providerId: "opencode-go", accountId: "acct-500" }).allowed, true);

  // 通用适配器也绝不把单次 429 误判为 shared_quota_exhausted。
  const generic429 = svc.observeError(
    { providerId: "custom-openai", modelId: "gpt-4.1" },
    new Error("HTTP 429 Rate limit exceeded"),
  );
  assert.equal(generic429.category, "transient_rate_limit");
  assert.equal(svc.listStates().length, 0);
});

test("Test 6: Invalid auth classifies cleanly as auth_invalid without freezing unrelated accounts", async (t) => {
  const agentDir = makeTempDir("calcite-f01-t6-");
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));

  const svc = new ProviderAvailabilityService({ agentDir });
  const obs = svc.observeError(
    { providerId: "opencode-go", modelId: "m1", accountId: "acct-bad-key" },
    { status: 401, message: "Invalid API key sk-bad-secret-99999" },
  );
  assert.equal(obs.category, "auth_invalid");
  assert.ok(!obs.sanitizedReason.includes("sk-bad-secret-99999"));
  assert.equal(svc.listStates().length, 0);
  assert.equal(svc.checkQuotaGate({ providerId: "opencode-go", accountId: "acct-bad-key" }).allowed, true);
  assert.equal(svc.checkQuotaGate({ providerId: "opencode-go", accountId: "acct-good-key" }).allowed, true);
});

test("Test 7: At resetAtMs, 5 concurrent callers coalesce to ONLY 1 recovery probe, and recordSuccess resumes traffic", async (t) => {
  const agentDir = makeTempDir("calcite-f01-t7-");
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));

  let clock = Date.UTC(2026, 11, 19, 12, 0, 0);
  const resetAt = clock + 10_000;
  const svc = new ProviderAvailabilityService({ agentDir, now: () => clock });
  const ctx = { providerId: "opencode-go", modelId: "m1", accountId: "acct-probe" };

  svc.observeError(ctx, { error: { code: "weekly_quota_exhausted", message: "weekly limit reached", resetAt } });
  const scopeId = svc.listStates()[0]!.scopeId;

  // 到点前：全员被拒，无探针可抢。
  const early = svc.checkQuotaGate(ctx);
  assert.equal(early.allowed, false);
  if (!early.allowed) assert.equal(early.probeNeeded, false);
  assert.equal(svc.acquireRecoveryProbe(scopeId), false);

  // 到 resetAtMs：5 个并发调用方同时争抢探针，仅 1 个获胜。
  clock = resetAt;
  const results = await Promise.all(
    Array.from({ length: 5 }, async () => {
      const gate = svc.checkQuotaGate(ctx);
      if (!gate.allowed && gate.probeNeeded) {
        return svc.acquireRecoveryProbe(gate.state.scopeId);
      }
      return false;
    }),
  );
  assert.equal(results.filter(Boolean).length, 1, "同一调度域到点只能放行 1 个恢复探针");

  // 探针进行中，后续检查显示 probeNeeded=false。
  const during = svc.checkQuotaGate(ctx);
  assert.equal(during.allowed, false);
  if (!during.allowed) assert.equal(during.probeNeeded, false);

  // 探针成功后恢复正常放行。
  svc.recordSuccess(ctx);
  assert.equal(svc.checkQuotaGate(ctx).allowed, true);
  assert.equal(svc.listStates().length, 0);
});

test("Test 8: Without resetAtMs, stays paused until manualRecheck or clearOnConfigChange", async (t) => {
  const agentDir = makeTempDir("calcite-f01-t8-");
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));

  let clock = Date.UTC(2026, 11, 19, 12, 0, 0);
  const svc = new ProviderAvailabilityService({ agentDir, now: () => clock });
  const ctxA = { providerId: "opencode-go", modelId: "m1", accountId: "acct-no-reset-a" };
  const ctxB = { providerId: "opencode-go", modelId: "m1", accountId: "acct-no-reset-b" };

  // 服务端未给 resetAt → 严禁伪造恢复时刻。
  const obsA = svc.observeError(ctxA, new Error("OpenCode Go weekly limit reached"));
  assert.equal(obsA.category, "shared_quota_exhausted");
  assert.equal(obsA.resetAtMs, undefined);

  svc.observeError(ctxB, new Error("OpenCode Go weekly limit reached"));

  // 时间前进 7 天仍保持暂停，不会自动放行探针。
  clock += 7 * 24 * 3_600_000;
  const stillPaused = svc.checkQuotaGate(ctxA);
  assert.equal(stillPaused.allowed, false);
  if (!stillPaused.allowed) {
    assert.equal(stillPaused.probeNeeded, false);
    assert.equal(svc.acquireRecoveryProbe(stillPaused.state.scopeId), false);
    // 手动复查解除 A。
    assert.equal(svc.manualRecheck(stillPaused.state.scopeId), true);
  }
  assert.equal(svc.checkQuotaGate(ctxA).allowed, true);
  // B 仍保持暂停，直到配置变更。
  assert.equal(svc.checkQuotaGate(ctxB).allowed, false);
  assert.equal(svc.clearOnConfigChange("opencode-go", "acct-no-reset-b"), 1);
  assert.equal(svc.checkQuotaGate(ctxB).allowed, true);

  // 确认 adapter parseUsageHeaderOrBody 不会伪造缺失的 resetAtMs。
  const adapter = createOpenCodeGoQuotaAdapter();
  const snap = adapter.parseUsageHeaderOrBody?.(ctxA, {
    "opencode.allowance": { used: 42, limit: 100, remaining: 58, unit: "credits" },
  });
  assert.equal(snap?.used, 42);
  assert.equal(snap?.limit, 100);
  assert.equal(snap?.remaining, 58);
  assert.equal(snap?.unit, "credits");
  assert.equal(snap?.resetAtMs, undefined);
});

test("Test 9: GovernanceRuntime pauses without tight backoff loop, releases lease, and never resurrects cancelled/paused order after recovery", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.mock.timers.setTime(10_000);
  const agentDir = makeTempDir("calcite-f01-t9-agent-");
  const wsDir = makeTempDir("calcite-f01-t9-ws-");
  t.after(() => {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  });

  const domain: G.Domain = { rootGraphId: "gov-f01", branchId: "main" };
  const resetAt = Date.now() + 60_000;
  const availability = new ProviderAvailabilityService({ agentDir, now: () => Date.now() });

  let orderStatus: G.Order["status"] = "issued";
  let orderHold: G.Order["hold"] = undefined;
  let dispatches = 0;
  let assistantHandleCalls = 0;
  let lastTurnDeferred = false;
  let lastDeferReason: string | undefined;
  let revisions = 1;

  const makeTurn = () => ({
    ctx: {
      orderId: "ord-1",
      attempt: 1,
      revision: revisions,
      lease: 1,
      actor: { ...domain, kind: "assistant" as const, threadId: "thread-1" },
    },
    state: {
      order: {
        id: "ord-1",
        status: orderStatus,
        ...(orderHold ? { hold: orderHold } : {}),
        revision: revisions,
        attempt: 1,
        issuer: { ...domain, kind: "assistant" as const, threadId: "thread-1" },
      },
      goals: [],
      steps: [],
    },
    readJournal: () => [],
    members: [],
    teamBrief: "",
    reports: [],
    children: [],
    requests: [],
    messages: [],
    childReports: [],
    port: {},
    meter: {} as { deferred?: boolean; deferReason?: string },
  });

  const team = {
    leaseTtlMs: 60_000,
    dispatch: async (fn: (turn: ReturnType<typeof makeTurn>) => Promise<void>) => {
      dispatches += 1;
      const turn = makeTurn();
      await fn(turn);
      lastTurnDeferred = Boolean(turn.meter.deferred);
      lastDeferReason = turn.meter.deferReason;
      return 1;
    },
    recover: async () => undefined,
    snapshot: () => ({
      receipts: new Map(),
      orders: new Map([
        [
          "ord-1",
          {
            order: {
              id: "ord-1",
              status: orderStatus,
              ...(orderHold ? { hold: orderHold } : {}),
              revision: revisions,
              attempt: 1,
              issuer: { ...domain, kind: "assistant" as const, threadId: "thread-1" },
            },
          },
        ],
      ]),
    }),
    renew: () => undefined,
    release: () => undefined,
  };

  const assistant = {
    listThreads: () => [{ threadId: "thread-1", graphId: domain.rootGraphId }],
    isThreadBusy: () => false,
    threadModelOverride: () => ({ provider: "opencode-go", model: "glm-5" }),
    ensureGovernance: async () => true,
    handleGovernanceTurn: async () => {
      assistantHandleCalls += 1;
      throw new Error(
        JSON.stringify({
          error: {
            code: "weekly_quota_exhausted",
            message: "OpenCode Go weekly limit reached",
            resetAt: new Date(resetAt).toISOString(),
          },
        }),
      );
    },
  };

  const runtime = new GovernanceRuntime({
    workspaceDir: () => wsDir,
    teams: (() => ({ setBudgeting: () => undefined, forDomain: async () => team })) as never,
    packageStore: (() => ({})) as never,
    prefabs: (() => ({})) as never,
    archive: (() => ({})) as never,
    catalog: (() => ({})) as never,
    executorFactory: (() => ({})) as never,
    assistant: (() => assistant) as never,
    publish: () => undefined,
    now: () => Date.now(),
    assistantBusyBackoffMs: 250,
    availability,
    resolveQuotaContext: () => ({ providerId: "opencode-go", modelId: "glm-5", accountId: "acct-gov" }),
    timelineDir: join(wsDir, "timeline"),
  });
  runtime.attachAssistant(assistant as never);
  t.after(async () => runtime.close());

  // 首次触发遇到周额度耗尽：延迟释放租约，不增 revision，不抛错。
  runtime.wake(domain);
  t.mock.timers.tick(0);
  await flush();
  assert.equal(dispatches, 1);
  assert.equal(assistantHandleCalls, 1);
  assert.equal(lastTurnDeferred, true);
  assert.equal(lastDeferReason, "shared_quota_exhausted");
  assert.equal(revisions, 1);

  // 在接下来的 59 秒内即使按 250ms 多次推进时间或收到外部进度 wake，也不得空转重试。
  for (let i = 0; i < 10; i += 1) {
    t.mock.timers.tick(500);
    runtime.wake(domain);
    await flush();
  }
  assert.equal(dispatches, 1, "共享额度等待态期间不得在 250-1000ms 空转重试");
  assert.equal(assistantHandleCalls, 1);

  // 等待期间用户取消了该订单。
  orderStatus = "cancelled";
  orderHold = "paused";

  // 到达 resetAtMs：单一恢复定时器触发重新检查，发现订单已取消，绝不复活调用模型！
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(assistantHandleCalls, 1, "已取消/暂停的订单在额度恢复后绝不得复活执行模型");
  assert.equal(lastDeferReason, "order-inactive");
});
