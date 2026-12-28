/**
 * 治理调度：助手线程忙时的有界退避。
 *
 * 实测缺陷（m1-real-3/A）：聊天占用期间调度器约 16 次/秒 claim→defer→release，
 * 878 次修订把时间线推到 1.4MB。修复后忙时只缓存退避、不进入领取；聊天结束的
 * wake 清除退避并在同一 tick 重新领取。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Governance as G } from "@calcite/contract";
import { GovernanceRuntime } from "../../apps/daemon/src/governance-runtime.ts";

const domain: G.Domain = { rootGraphId: "backoff", branchId: "main" };

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test("治理调度：助手线程忙时缓存退避、不高频领取；聊天结束 wake 同一 tick 重领", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.mock.timers.setTime(1_000);
  const workspace = mkdtempSync(join(tmpdir(), "calcite-gov-backoff-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  let busy = true;
  let dispatches = 0;
  const team = {
    leaseTtlMs: 60_000,
    dispatch: async () => {
      dispatches += 1;
      return 0;
    },
    recover: async () => undefined,
    snapshot: () => ({ receipts: new Map() }),
    renew: () => undefined,
    release: () => undefined,
  };
  const teams = {
    setBudgeting: () => undefined,
    forDomain: async () => team,
  };
  const assistant = {
    listThreads: () => [{ threadId: "thread-1", graphId: domain.rootGraphId }],
    isThreadBusy: () => busy,
    threadModelOverride: () => undefined,
  };

  const runtime = new GovernanceRuntime({
    workspaceDir: () => workspace,
    teams: (() => teams) as never,
    packageStore: (() => ({})) as never,
    prefabs: (() => ({})) as never,
    archive: (() => ({})) as never,
    catalog: (() => ({})) as never,
    executorFactory: (() => ({})) as never,
    assistant: (() => assistant) as never,
    publish: () => undefined,
    now: () => Date.now(),
    assistantBusyBackoffMs: 250,
    timelineDir: join(workspace, "timeline"),
  });
  runtime.attachAssistant(assistant as never);
  t.after(async () => runtime.close());

  runtime.wake(domain);
  t.mock.timers.tick(0);
  await flush();
  assert.equal(dispatches, 0, "线程忙时不得领取治理回合");

  // 250ms 退避到点只重试一次，仍然忙就不再进入领取。
  t.mock.timers.tick(250);
  await flush();
  assert.equal(dispatches, 0);
  t.mock.timers.tick(250);
  await flush();
  assert.equal(dispatches, 0);

  // 聊天结束：wake 必须清除退避并在同一 tick 重新领取。
  busy = false;
  runtime.wake(domain);
  t.mock.timers.tick(0);
  await flush();
  assert.equal(dispatches, 1, "聊天结束后的 wake 必须立即重领");
});
