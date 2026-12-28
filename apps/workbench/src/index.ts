/**
 * @calcite/workbench —— 纯 Node/TS 元数据入口。
 *
 * 前端 React/TSX 位于 apps/workbench/web/（独立 Vite + tsconfig），
 * 避免根 tsconfig 对 apps 下 src 的扫描在缺少 jsx 配置时冲突。
 */
export const WORKBENCH_APP = {
  id: "@calcite/workbench",
  title: "calcite · 双核工作台",
  webRoot: "web",
  cores: ["studio", "run"] as const,
  rpcMethods: [
    "system.info",
    "workspace.list_graphs",
    "graph.load",
    "graph.apply",
    "graph.save_layout",
    "archive.staleness",
    "archive.list_entries",
    "archive.pin",
    "archive.plan_partial",
    "branch.fork",
    "branch.diff",
    "branch.promote",
    "run.start",
    "run.view",
    "run.events",
    "run.debug_in_editor",
    "supervise.pending",
    "supervise.answer_gate",
    "copilot.propose",
    "copilot.repair",
  ] as const,
} as const;
