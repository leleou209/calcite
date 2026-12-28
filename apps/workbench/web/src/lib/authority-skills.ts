/**
 * 指挥官 / AI 助手节点可选的专属 skill 元数据（UI 侧）。
 * 执行口径与 packages/node-agent/src/authority-skills.ts 保持同一 id。
 */
export interface AuthoritySkillOption {
  id: string;
  title: string;
  description: string;
}

export const AUTHORITY_SKILL_OPTIONS: readonly AuthoritySkillOption[] = [
  {
    id: "global-supervision",
    title: "AI 助手全局监督",
    description: "全局协调、芯片/预制件创建、共享节点、跨辖区并行。",
  },
  {
    id: "dev-loop-basic",
    title: "经典开发循环",
    description: "需求→设计→实现→测试→评审→交付，带闸门/产物/失败回退。",
  },
  {
    id: "tdd-loop",
    title: "TDD 红绿重构",
    description: "先失败测试，再最小实现，最后重构与全量回归。",
  },
  {
    id: "parallel-fanout",
    title: "并行分工与汇总",
    description: "独立子任务扇出、汇总去重与冲突消解。",
  },
  {
    id: "layout-composition",
    title: "排版艺术与构图",
    description: "分层/间距/分组/边交叉/标签/密度/缩略图可读性。",
  },
  {
    id: "acceptance-loop",
    title: "验收与修正",
    description: "按既定要求验收并做限定修正；不授予指挥权。",
  },
];