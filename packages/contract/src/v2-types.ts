/**
 * @calcite/contract v2 —— 方解石 v2 领域契约（纯类型 + 端口，零运行时依赖）
 *
 * Thin compatibility facade re-exporting pure domain modules under `./domain/*`.
 * Preserves 100% of every exported type, constant, and function.
 *
 * 命名约定（与 v1 共存，绝不破坏旧导出）：
 * - v1 已有同名但语义不同的 `EdgeDef` / `ExecutionPlan`，v2 版本分别命名为
 *   `EdgeDefV2` / `ExecutionPlanV2`；`index.ts` 同时保留 v1 原名与 v2 新名。
 * - v1 的 `NodeKind`（white/black/...）在 v2 中改称 `LegacyNodeKind`，
 *   仅用于旧图迁移；新图一律使用 `NodePrimitive` + 预制件。
 * - v1 的 `FanoutConfig` / `SessionConfig` 仍是图域旧契约；v2 的节点配置块
 *   命名为 `FanoutNodeConfig` / `SessionNodeConfig` 以彻底避免语义混淆。
 */
export * from "./domain/index.ts";
