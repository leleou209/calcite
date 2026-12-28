import { test } from "node:test";
import assert from "node:assert/strict";
import { ServerTruthStore } from "../store/server-truth.ts";
import { useStableCallback } from "../lib/use-stable-callback.ts";

test("ServerTruth.appendRunEvent：单调递增快速路径、同 seq 覆盖、乱序回退均保持升序去重", () => {
  const store = new ServerTruthStore();
  for (let seq = 1; seq <= 5; seq += 1) store.appendRunEvent("r", { seq, type: `e${seq}` });
  assert.deepEqual(store.getSnapshot().runEvents.map((e) => e.seq), [1, 2, 3, 4, 5]);

  store.appendRunEvent("r", { seq: 5, type: "e5b" });
  assert.equal(store.getSnapshot().runEvents.length, 5);
  assert.equal(store.getSnapshot().runEvents[4]!.type, "e5b");

  store.appendRunEvent("r", { seq: 3, type: "e3b" });
  assert.deepEqual(store.getSnapshot().runEvents.map((e) => e.seq), [1, 2, 3, 4, 5]);
  assert.equal(store.getSnapshot().runEvents[2]!.type, "e3b");

  store.appendRunEvent("r", { seq: 9, type: "e9" });
  assert.deepEqual(store.getSnapshot().runEvents.map((e) => e.seq), [1, 2, 3, 4, 5, 9]);
});

test("ServerTruth.appendRunEvent：同一微任务内的事件风暴只通知订阅者一次，且快照始终即时可读", async () => {
  const store = new ServerTruthStore();
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });
  for (let seq = 1; seq <= 50; seq += 1) store.appendRunEvent("r", { seq, type: "tick" });
  assert.equal(store.getSnapshot().runEvents.length, 50, "状态同步写入，不等通知");
  assert.equal(notified, 0, "通知被合并到微任务");
  await Promise.resolve();
  assert.equal(notified, 1);
  store.appendRunEvent("r", { seq: 51, type: "tick" });
  await Promise.resolve();
  assert.equal(notified, 2, "下一批事件继续正常通知");
});

test("useStableCallback 导出为函数（引用稳定性由 App 画布 memo 门禁保证）", () => {
  assert.equal(typeof useStableCallback, "function");
});
