/**
 * @calcite/contract —— 全局通用知识图书馆（Global Knowledge Library）公共契约。
 *
 * 设计原则：
 * 1. 全局跨项目共享：所有软件操控师 / Agent 在新会话中均可访问同一座全局知识图书馆；
 * 2. 四级深度渐进披露（像去图书馆找书）：
 *    - Level 0 馆址提示（System Prompt 极短指引，不灌入正文）
 *    - Level 1 总馆书目（KnowledgeBookMeta 摘要列表）
 *    - Level 2 书本目录 / 章节索引（KnowledgeBookToc，仅短标题/窗口特征/命中率）
 *    - Level 3 条目正文与高速执行（UiAnchorEntry / ActionRecipeEntry / ExperienceRuleEntry）
 * 3. 免人工批阅，动态演进：按语义 key 原地 upsert 校准、自动记录命中率/耗时/健康态。
 */

export type KnowledgeEntryKind = "anchor" | "recipe" | "rule";

export type KnowledgeEntryHealth = "verified" | "active" | "flaky" | "stale";

export interface KnowledgeUsageStats {
  hits: number;
  successes: number;
  failures: number;
  consecutiveFailures: number;
  lastUsedAt?: number;
  lastVerifiedAt?: number;
  avgDurationMs?: number;
}

export interface KnowledgeBookMeta {
  bookId: string;
  title: string;
  /** 领域分类，如 software / workflow / domain / troubleshooting。 */
  domain: string;
  /** 若为软件操控专著，记录进程名（如 blender.exe / Figma.exe / chrome.exe）。 */
  appProcess?: string;
  /** 窗口标题匹配关键字或简单模式（不区分大小写子串）。 */
  windowTitlePattern?: string;
  summary: string;
  tags: string[];
  anchorCount: number;
  recipeCount: number;
  ruleCount: number;
  totalHits: number;
  updatedAt: number;
}

/**
 * L1 · 界面控件锚点（支持 UIA 语义定位 + 窗口归一化相对坐标双重解析，实现毫秒级高速点击）。
 */
export interface UiAnchorEntry {
  id: string;
  /** 书内稳定语义键（如 "toolbar.export_btn"），重复写入同 key 自动原地校准不产生脏副本。 */
  key: string;
  title: string;
  /** 目标进程名（缺省继承所属 Book 的 appProcess）。 */
  processName?: string;
  /** 目标窗口标题/界面态特征（如 "Export" / "主工作区"）。 */
  windowTitlePattern?: string;
  /** UIA / DOM 控件语义指纹（最高优先级定位，免疫缩放与布局微调）。 */
  uiRole?: string;
  uiName?: string;
  automationId?: string;
  /** 窗口客户区归一化相对坐标（0..1），窗口移动或缩放后自动反算真实屏幕像素坐标。 */
  rx?: number;
  ry?: number;
  /** 可选控件相对宽高比例（0..1）。 */
  widthRatio?: number;
  heightRatio?: number;
  /** 鼠标点击方式默认参数。 */
  defaultButton?: "left" | "right" | "middle";
  defaultClicks?: number;
  notes?: string;
  tags?: string[];
  revision: number;
  health: KnowledgeEntryHealth;
  stats: KnowledgeUsageStats;
  updatedAt: number;
  updatedBy?: string;
}

/**
 * L2 · 高速动作配方步骤（零 LLM 视觉往返，单次确定性批量执行）。
 */
export type RecipeStep =
  | {
      action: "focus_window";
      windowQuery: string;
      note?: string;
    }
  | {
      action: "hotkey";
      keys: string[];
      note?: string;
    }
  | {
      action: "click_anchor";
      /** 引用同书（或 bookId:anchorKey）的 L1 界面锚点 key/id。 */
      anchorKey: string;
      button?: "left" | "right" | "middle";
      clicks?: number;
      note?: string;
    }
  | {
      action: "click_ratio";
      /** 直接按当前目标窗口归一化相对坐标 (0..1) 点击。 */
      rx: number;
      ry: number;
      button?: "left" | "right" | "middle";
      clicks?: number;
      windowQuery?: string;
      note?: string;
    }
  | {
      action: "type";
      text: string;
      note?: string;
    }
  | {
      action: "scroll";
      delta: number;
      rx?: number;
      ry?: number;
      note?: string;
    }
  | {
      action: "wait_stable";
      timeoutMs?: number;
      note?: string;
    }
  | {
      action: "wait_change";
      timeoutMs?: number;
      note?: string;
    }
  | {
      action: "verify_window";
      /** 验证前台或目标窗口标题/进程包含指定关键字。 */
      expectTitleContains?: string;
      expectProcess?: string;
      note?: string;
    }
  | {
      action: "sleep";
      ms: number;
      note?: string;
    };

/**
 * L2 · 高速操作配方（经实战验证的快捷键 + 控件锚点 + 轻量验真多步宏）。
 */
export interface ActionRecipeEntry {
  id: string;
  key: string;
  title: string;
  goal: string;
  processName?: string;
  windowTitlePattern?: string;
  preconditions?: string[];
  steps: RecipeStep[];
  /** 若某步验真失败，指导操控师如何视觉兜底与自愈。 */
  fallbackHint?: string;
  tags?: string[];
  revision: number;
  health: KnowledgeEntryHealth;
  stats: KnowledgeUsageStats;
  updatedAt: number;
  updatedBy?: string;
}

/**
 * L3 · 经验与避坑规则（自然语言 SOP、异常恢复与版本差异）。
 */
export interface ExperienceRuleEntry {
  id: string;
  key: string;
  title: string;
  content: string;
  avoidRule?: string;
  appliesTo?: string;
  tags?: string[];
  revision: number;
  health: KnowledgeEntryHealth;
  stats: KnowledgeUsageStats;
  updatedAt: number;
  updatedBy?: string;
}

export interface KnowledgeBook {
  schemaVersion: 1;
  bookId: string;
  title: string;
  domain: string;
  appProcess?: string;
  windowTitlePattern?: string;
  summary: string;
  tags: string[];
  anchors: UiAnchorEntry[];
  recipes: ActionRecipeEntry[];
  rules: ExperienceRuleEntry[];
  createdAt: number;
  updatedAt: number;
}

/** Level 2 · 渐进披露章节短索引项（不含冗长正文或完整步骤数组，极省 Token）。 */
export interface KnowledgeTocItem {
  id: string;
  key: string;
  kind: KnowledgeEntryKind;
  title: string;
  summary: string;
  windowTitlePattern?: string;
  tags: string[];
  health: KnowledgeEntryHealth;
  hits: number;
  successRate?: number;
  avgDurationMs?: number;
  stepCount?: number;
  hasUiaSelector?: boolean;
  hasRelativeCoords?: boolean;
  updatedAt: number;
}

export interface KnowledgeBookToc {
  meta: KnowledgeBookMeta;
  anchors: KnowledgeTocItem[];
  recipes: KnowledgeTocItem[];
  rules: KnowledgeTocItem[];
}

export interface KnowledgeSearchHit {
  bookId: string;
  bookTitle: string;
  appProcess?: string;
  item: KnowledgeTocItem;
  score: number;
}

export interface KnowledgeUpsertBookInput {
  bookId?: string;
  title: string;
  domain?: string;
  appProcess?: string;
  windowTitlePattern?: string;
  summary?: string;
  tags?: string[];
}

export interface KnowledgeUpsertAnchorInput {
  bookId: string;
  id?: string;
  key?: string;
  title: string;
  processName?: string;
  windowTitlePattern?: string;
  uiRole?: string;
  uiName?: string;
  automationId?: string;
  rx?: number;
  ry?: number;
  widthRatio?: number;
  heightRatio?: number;
  defaultButton?: "left" | "right" | "middle";
  defaultClicks?: number;
  notes?: string;
  tags?: string[];
  updatedBy?: string;
}

export interface KnowledgeUpsertRecipeInput {
  bookId: string;
  id?: string;
  key?: string;
  title: string;
  goal: string;
  processName?: string;
  windowTitlePattern?: string;
  preconditions?: string[];
  steps: RecipeStep[];
  fallbackHint?: string;
  tags?: string[];
  updatedBy?: string;
}

export interface KnowledgeUpsertRuleInput {
  bookId: string;
  id?: string;
  key?: string;
  title: string;
  content: string;
  avoidRule?: string;
  appliesTo?: string;
  tags?: string[];
  updatedBy?: string;
}

export type KnowledgeUpsertEntryInput =
  | ({ kind: "anchor" } & KnowledgeUpsertAnchorInput)
  | ({ kind: "recipe" } & KnowledgeUpsertRecipeInput)
  | ({ kind: "rule" } & KnowledgeUpsertRuleInput);

export interface KnowledgeReadEntriesResult {
  bookId: string;
  bookTitle: string;
  anchors: UiAnchorEntry[];
  recipes: ActionRecipeEntry[];
  rules: ExperienceRuleEntry[];
  missing: string[];
}

export interface KnowledgeOutcomeInput {
  bookId: string;
  kind: KnowledgeEntryKind;
  idOrKey: string;
  ok: boolean;
  durationMs?: number;
}

export interface KnowledgeLibraryPort {
  listCatalog(filter?: { domain?: string; appProcess?: string; query?: string }): KnowledgeBookMeta[];
  openBook(bookId: string, opts?: { kind?: KnowledgeEntryKind; windowTitle?: string }): KnowledgeBookToc | undefined;
  getFullBook(bookId: string): KnowledgeBook | undefined;
  search(query: string, opts?: { bookId?: string; kind?: KnowledgeEntryKind; appProcess?: string; limit?: number }): KnowledgeSearchHit[];
  readEntries(bookId: string, idsOrKeys: readonly string[]): KnowledgeReadEntriesResult | undefined;
  upsertBook(input: KnowledgeUpsertBookInput): KnowledgeBookMeta;
  deleteBook(bookId: string): boolean;
  upsertEntry(input: KnowledgeUpsertEntryInput): {
    book: KnowledgeBookMeta;
    kind: KnowledgeEntryKind;
    entry: UiAnchorEntry | ActionRecipeEntry | ExperienceRuleEntry;
    created: boolean;
  };
  deleteEntry(bookId: string, kind: KnowledgeEntryKind, idOrKey: string): boolean;
  recordOutcome(input: KnowledgeOutcomeInput): { ok: boolean; health?: KnowledgeEntryHealth; stats?: KnowledgeUsageStats };
}
