/** 工具集常量（单一真相，供 Prefab 合成与运行时共用）。 */

/** 只读工具缺省白名单。 */
export const READONLY_TOOLS: readonly string[] = Object.freeze(["read", "grep", "find", "ls"]);

/** 写/执行类工具：`toolMode === "readonly"` 时内核强制剥离。 */
export const WRITE_TOOLS: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "bash",
  "spawn_agent",
  "blackboard_write",
]);
