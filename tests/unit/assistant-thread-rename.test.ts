import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssistantStore } from "@calcite/copilot";

test("AssistantStore: auto-titles default thread from first user message and persists renameThread", () => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-thread-rename-"));
  try {
    const store = new AssistantStore(dir);
    const created = store.createThread("g1", "新的对话");
    assert.equal(created.title, "新的对话");

    // 1. First user message auto-derives a concise title
    store.appendMessage("g1", created.threadId, {
      id: "m1",
      role: "user",
      content: "使用 Tavily 实现 MCP 搜索并接入画布",
      createdAt: 1000,
    });
    const afterFirst = store.getThread("g1", created.threadId);
    assert.equal(afterFirst?.meta.title, "使用 Tavily 实现 MCP 搜索并接入画布");

    // 2. Subsequent messages do NOT overwrite existing custom/auto title
    store.appendMessage("g1", created.threadId, {
      id: "m2",
      role: "user",
      content: "第二条追问消息",
      createdAt: 2000,
    });
    assert.equal(store.getThread("g1", created.threadId)?.meta.title, "使用 Tavily 实现 MCP 搜索并接入画布");

    // 3. Explicit renameThread updates meta.json cleanly
    const renamed = store.renameThread("g1", created.threadId, "  MCP 搜索方案调研  ");
    assert.equal(renamed.title, "MCP 搜索方案调研");
    assert.equal(renamed.messageCount, 2);
    assert.equal(store.getThread("g1", created.threadId)?.meta.title, "MCP 搜索方案调研");

    // 4. Empty title is rejected
    assert.throws(() => store.renameThread("g1", created.threadId, "   "), /会话名称不能为空/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
