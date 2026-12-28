import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssistantStore } from "../../packages/copilot/src/assistant-store.ts";

test("AssistantStore.resolveThreadGraphId：芯片 inlineGraph 下可跨图找到根图 thread", () => {
  const workspace = mkdtempSync(join(tmpdir(), "calcite-assistant-resolve-"));
  try {
    const store = new AssistantStore(workspace);
    const thread = store.createThread("g-root", "根图会话");
    assert.equal(store.getThread("g-root", thread.threadId)?.meta.graphId, "g-root");

    // 芯片运行时 ctx.graphId 是 inlineGraph.id；会话实际属于根图。
    assert.equal(store.resolveThreadGraphId(thread.threadId, "chip_inline"), "g-root");
    assert.equal(store.resolveThreadGraphId(thread.threadId), "g-root");
    assert.equal(store.resolveThreadGraphId(thread.threadId, "g-root"), "g-root");
    assert.equal(store.resolveThreadGraphId("th-missing", "chip_inline"), undefined);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});