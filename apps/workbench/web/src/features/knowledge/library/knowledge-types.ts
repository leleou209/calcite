/**
 * 全局知识图书馆类型与格式化工具（迁自 KnowledgeLibraryPage.tsx，U09 内部拆分）。
 */
export interface KnowledgeUsageStatsView {
  hits: number;
  successes: number;
  failures: number;
  consecutiveFailures: number;
  lastUsedAt?: number;
  lastVerifiedAt?: number;
  avgDurationMs?: number;
}

export interface KnowledgeBookMetaView {
  bookId: string;
  title: string;
  domain: string;
  appProcess?: string;
  windowTitlePattern?: string;
  summary: string;
  tags: string[];
  anchorCount: number;
  recipeCount: number;
  ruleCount: number;
  totalHits: number;
  updatedAt: number;
}

export interface UiAnchorView {
  id: string;
  key: string;
  title: string;
  processName?: string;
  windowTitlePattern?: string;
  uiRole?: string;
  uiName?: string;
  automationId?: string;
  rx?: number;
  ry?: number;
  defaultButton?: "left" | "right" | "middle";
  defaultClicks?: number;
  notes?: string;
  tags?: string[];
  revision: number;
  health: "verified" | "active" | "flaky" | "stale";
  stats: KnowledgeUsageStatsView;
  updatedAt: number;
  updatedBy?: string;
}

export interface RecipeStepView {
  action:
    | "focus_window"
    | "hotkey"
    | "click_anchor"
    | "click_ratio"
    | "type"
    | "scroll"
    | "wait_stable"
    | "wait_change"
    | "verify_window"
    | "sleep";
  windowQuery?: string;
  keys?: string[];
  anchorKey?: string;
  rx?: number;
  ry?: number;
  text?: string;
  delta?: number;
  timeoutMs?: number;
  expectTitleContains?: string;
  expectProcess?: string;
  ms?: number;
  note?: string;
}

export interface ActionRecipeView {
  id: string;
  key: string;
  title: string;
  goal: string;
  processName?: string;
  windowTitlePattern?: string;
  preconditions?: string[];
  steps: RecipeStepView[];
  fallbackHint?: string;
  tags?: string[];
  revision: number;
  health: "verified" | "active" | "flaky" | "stale";
  stats: KnowledgeUsageStatsView;
  updatedAt: number;
  updatedBy?: string;
}

export interface ExperienceRuleView {
  id: string;
  key: string;
  title: string;
  content: string;
  avoidRule?: string;
  appliesTo?: string;
  tags?: string[];
  revision: number;
  health: "verified" | "active" | "flaky" | "stale";
  stats: KnowledgeUsageStatsView;
  updatedAt: number;
  updatedBy?: string;
}

export interface KnowledgeBookFullView {
  bookId: string;
  title: string;
  domain: string;
  appProcess?: string;
  windowTitlePattern?: string;
  summary: string;
  tags: string[];
  anchors: UiAnchorView[];
  recipes: ActionRecipeView[];
  rules: ExperienceRuleView[];
  createdAt: number;
  updatedAt: number;
}

export type BookLayerTab = "anchors" | "recipes" | "rules";

export function formatSuccessRate(stats?: KnowledgeUsageStatsView): string {
  if (!stats) return "—";
  const total = stats.successes + stats.failures;
  if (total === 0) return "未验证";
  return `${Math.round((stats.successes / total) * 100)}%`;
}

export function healthLabel(health: "verified" | "active" | "flaky" | "stale", isZh: boolean): string {
  switch (health) {
    case "verified":
      return isZh ? "已验证" : "Verified";
    case "flaky":
      return isZh ? "波动" : "Flaky";
    case "stale":
      return isZh ? "待校准" : "Stale";
    default:
      return isZh ? "活跃" : "Active";
  }
}

export function describeStep(step: RecipeStepView): { badge: string; detail: string } {
  switch (step.action) {
    case "focus_window":
      return { badge: "聚焦窗口", detail: step.windowQuery ?? "" };
    case "hotkey":
      return { badge: "快捷键", detail: (step.keys ?? []).join("+") };
    case "click_anchor":
      return { badge: "锚点点击", detail: step.anchorKey ?? "" };
    case "click_ratio":
      return {
        badge: "比例点击",
        detail: `${Math.round((step.rx ?? 0.5) * 100)}%, ${Math.round((step.ry ?? 0.5) * 100)}%`,
      };
    case "type":
      return { badge: "输入文本", detail: step.text ?? "" };
    case "scroll":
      return { badge: "滚轮", detail: `${step.delta ?? 0}` };
    case "wait_stable":
      return { badge: "等待稳定", detail: `${step.timeoutMs ?? 2000}ms` };
    case "wait_change":
      return { badge: "等待变化", detail: `${step.timeoutMs ?? 1500}ms` };
    case "verify_window":
      return { badge: "验真窗口", detail: step.expectTitleContains || step.expectProcess || "前台窗口" };
    case "sleep":
      return { badge: "等待", detail: `${step.ms ?? 200}ms` };
  }
}
