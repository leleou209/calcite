import { test } from "node:test";
import assert from "node:assert/strict";
import { buildClassCardMeta, summarizeNodeClassMeta } from "../lib/flow-graph.ts";

test("文件柜卡片只使用已绑定的柜名，未绑定有恢复提示，不渲染旧内容", () => {
  const knowledge = { storeKind: "cabinet" as const, cabinetTitle: "研发", sourceDirs: ["legacy"], allowWriteBack: true };
  const unbound = buildClassCardMeta("knowledge", { knowledge });
  assert.match(unbound?.knowledgeItems?.[0] ?? "", /选择文件柜/);
  const config = { knowledge: { ...knowledge, cabinetId: "c-1" } };
  const bound = buildClassCardMeta("knowledge", config);
  assert.deepEqual(bound?.knowledgeItems, ["研发"]);
  assert.ok(!bound?.allowWriteBack);
  assert.equal(summarizeNodeClassMeta("knowledge", config), "文件柜 · 研发");
  assert.equal(buildClassCardMeta("knowledge", { knowledge: { storeKind: "library" } })?.knowledgeKind, "library");
});
