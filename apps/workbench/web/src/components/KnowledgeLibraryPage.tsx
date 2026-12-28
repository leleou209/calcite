/**
 * 全局通用知识图书馆 / 知识板（原生多页签工作区）。
 *
 * 面向人类与软件操控师双受众设计：
 * - 左侧书架：总馆目录（Level 1），支持按软件进程/领域筛选、跨书检索与新建知识书；
 * - 右侧工作区：3 层知识结构清晰呈现与免审批动态编辑：
 *   1. L1 界面锚点地图（带窗口比例可视化热区标点，点击即可拾取 (rx, ry) + UIA 语义指纹）
 *   2. L2 高速动作配方（快捷键 / 锚点点击 / 输入 / 验真步骤流 + 命中率与平均耗时）
 *   3. L3 经验与避坑规则（SOP / 避坑红条 / 标签 / 动态修订版本）
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import "../styles/05-features/knowledge-library.css";
import type { DaemonTransport } from "../api/transport.ts";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { CalciteSelect } from "./CalciteUi.tsx";
import { useConfirmDialog } from "./ConfirmAction.tsx";
import { IconPlus, UiIcon } from "./icons.tsx";

import {
  KnowledgeAnchorPanel,
  KnowledgeRecipesPanel,
  KnowledgeRulesPanel,
} from "../features/knowledge/library/KnowledgeLayerPanels.tsx";
import type {
  ActionRecipeView,
  BookLayerTab,
  ExperienceRuleView,
  KnowledgeBookFullView,
  KnowledgeBookMetaView,
  KnowledgeUsageStatsView,
  RecipeStepView,
  UiAnchorView,
} from "../features/knowledge/library/knowledge-types.ts";

export type {
  ActionRecipeView,
  ExperienceRuleView,
  KnowledgeBookFullView,
  KnowledgeBookMetaView,
  KnowledgeUsageStatsView,
  RecipeStepView,
  UiAnchorView,
};

export interface KnowledgeLibraryPageProps {
  transport: DaemonTransport;
  /** 由 Vault 等工作区嵌入时，页面骨架与滚动由外层容器承载。 */
  embedded?: boolean;
  initialBookId?: string | null;
  initialLayer?: BookLayerTab;
  newBookNonce?: number;
  onBooksChanged?: () => void;
  onNotify?: (message: string, tone?: "info" | "success" | "warn" | "error") => void;
}

export function KnowledgeLibraryPage(props: KnowledgeLibraryPageProps) {
  const [locale] = useLocale();
  const isZh = locale === "zh-CN";
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const confirmDialog = useConfirmDialog();
  const bookReqRef = useRef(0);
  const catalogReqRef = useRef(0);

  const [books, setBooks] = useState<KnowledgeBookMetaView[]>([]);
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [query, setQuery] = useState("");
  const [domainFilter, setDomainFilter] = useState<string>("all");
  const [selectedBookId, setSelectedBookId] = useState<string | null>(props.initialBookId ?? null);
  const [activeBook, setActiveBook] = useState<KnowledgeBookFullView | null>(null);
  const [loadingBook, setLoadingBook] = useState(false);
  const [activeLayer, setActiveLayer] = useState<BookLayerTab>(props.initialLayer ?? "anchors");
  const [highlightedAnchorId, setHighlightedAnchorId] = useState<string | null>(null);

  // 新建知识书表单
  const [showNewBook, setShowNewBook] = useState(false);
  const [newBookTitle, setNewBookTitle] = useState("");
  const [newBookApp, setNewBookApp] = useState("");
  const [newBookDomain, setNewBookDomain] = useState("software");
  const [newBookSummary, setNewBookSummary] = useState("");

  // L1 新增/校准锚点表单
  const [showAnchorForm, setShowAnchorForm] = useState(false);
  const [anchorKey, setAnchorKey] = useState("");
  const [anchorTitle, setAnchorTitle] = useState("");
  const [anchorWinPattern, setAnchorWinPattern] = useState("");
  const [anchorAutoId, setAnchorAutoId] = useState("");
  const [anchorUiName, setAnchorUiName] = useState("");
  const [anchorUiRole, setAnchorUiRole] = useState("Button");
  const [anchorRx, setAnchorRx] = useState(0.5);
  const [anchorRy, setAnchorRy] = useState(0.5);
  const [anchorNotes, setAnchorNotes] = useState("");

  // L2 新增配方表单
  const [showRecipeForm, setShowRecipeForm] = useState(false);
  const [recipeKey, setRecipeKey] = useState("");
  const [recipeTitle, setRecipeTitle] = useState("");
  const [recipeGoal, setRecipeGoal] = useState("");
  const [recipeFallback, setRecipeFallback] = useState("");
  const [recipeStepsDraft, setRecipeStepsDraft] = useState<RecipeStepView[]>([
    { action: "hotkey", keys: ["Ctrl", "Shift", "E"] },
    { action: "wait_stable", timeoutMs: 800 },
  ]);

  // L3 新增经验规则表单
  const [showRuleForm, setShowRuleForm] = useState(false);
  const [ruleKey, setRuleKey] = useState("");
  const [ruleTitle, setRuleTitle] = useState("");
  const [ruleContent, setRuleContent] = useState("");
  const [ruleAvoid, setRuleAvoid] = useState("");
  const [ruleTags, setRuleTags] = useState("");

  const loadCatalog = useCallback(async () => {
    const reqId = ++catalogReqRef.current;
    setLoadingCatalog(true);
    try {
      const res = await props.transport.rpc<{ books: KnowledgeBookMetaView[] }>("knowledge.catalog", {
        ...(domainFilter !== "all" ? { domain: domainFilter } : {}),
        ...(query.trim() ? { query: query.trim() } : {}),
      });
      if (reqId !== catalogReqRef.current) return;
      const list = Array.isArray(res?.books) ? res.books : [];
      setBooks(list);
      setSelectedBookId((prev) => {
        if (prev && list.some((b) => b.bookId === prev)) return prev;
        return list[0]?.bookId ?? null;
      });
    } catch (err) {
      if (reqId !== catalogReqRef.current) return;
      props.onNotify?.(err instanceof Error ? err.message : String(err), "error");
    } finally {
      if (reqId === catalogReqRef.current) setLoadingCatalog(false);
    }
  }, [props.transport, props.onNotify, domainFilter, query]);

  const loadBook = useCallback(
    async (bookId: string | null) => {
      const reqId = ++bookReqRef.current;
      if (!bookId) {
        setActiveBook(null);
        setLoadingBook(false);
        return;
      }
      setLoadingBook(true);
      try {
        const res = await props.transport.rpc<{ book: KnowledgeBookFullView }>("knowledge.get_book", { bookId });
        if (reqId !== bookReqRef.current) return;
        setActiveBook(res?.book ?? null);
      } catch (err) {
        if (reqId !== bookReqRef.current) return;
        props.onNotify?.(err instanceof Error ? err.message : String(err), "error");
      } finally {
        if (reqId === bookReqRef.current) setLoadingBook(false);
      }
    },
    [props.transport, props.onNotify],
  );

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  useEffect(() => {
    void loadBook(selectedBookId);
  }, [selectedBookId, loadBook]);

  useEffect(() => {
    if (props.initialBookId) setSelectedBookId(props.initialBookId);
  }, [props.initialBookId]);

  useEffect(() => {
    if (props.initialLayer) setActiveLayer(props.initialLayer);
  }, [props.initialLayer]);

  useEffect(() => {
    if (props.newBookNonce && props.newBookNonce > 0) setShowNewBook(true);
  }, [props.newBookNonce]);

  const handleCreateBook = async (): Promise<void> => {
    const title = newBookTitle.trim();
    if (!title) return;
    try {
      const res = await props.transport.rpc<{ book: KnowledgeBookMetaView }>("knowledge.upsert_book", {
        title,
        domain: newBookDomain,
        ...(newBookApp.trim() ? { appProcess: newBookApp.trim() } : {}),
        ...(newBookSummary.trim() ? { summary: newBookSummary.trim() } : {}),
      });
      setShowNewBook(false);
      setNewBookTitle("");
      setNewBookApp("");
      setNewBookSummary("");
      await loadCatalog();
      if (res?.book?.bookId) setSelectedBookId(res.book.bookId);
      props.onBooksChanged?.();
      props.onNotify?.(L(`已创建知识书「${title}」`, `Created book "${title}"`), "success");
    } catch (err) {
      props.onNotify?.(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const performDeleteBook = async (bookId: string): Promise<void> => {
    try {
      await props.transport.rpc("knowledge.delete_book", { bookId });
      props.onNotify?.(L("已删除知识书", "Deleted book"), "success");
      await loadCatalog();
      props.onBooksChanged?.();
    } catch (err) {
      props.onNotify?.(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleDeleteBook = (bookId: string): void => {
    const title = activeBook?.bookId === bookId ? activeBook.title : bookId;
    confirmDialog.ask({
      title: L("确认删除知识书？", "Delete Knowledge Book?"),
      message: L(`将永久删除「${title}」及其全部锚点、配方与经验规则，此操作无法撤销。`, `Permanently delete "${title}" along with all anchors, recipes, and rules.`),
      confirmLabel: L("确认删除", "Delete"),
      cancelLabel: L("取消", "Cancel"),
      tone: "danger",
      onConfirm: () => performDeleteBook(bookId),
    });
  };

  const handleSaveAnchor = async (): Promise<void> => {
    if (!activeBook || !anchorTitle.trim()) return;
    try {
      await props.transport.rpc("knowledge.upsert_entry", {
        kind: "anchor",
        bookId: activeBook.bookId,
        ...(anchorKey.trim() ? { key: anchorKey.trim() } : {}),
        title: anchorTitle.trim(),
        ...(anchorWinPattern.trim() ? { windowTitlePattern: anchorWinPattern.trim() } : {}),
        ...(anchorAutoId.trim() ? { automationId: anchorAutoId.trim() } : {}),
        ...(anchorUiName.trim() ? { uiName: anchorUiName.trim() } : {}),
        ...(anchorUiRole.trim() ? { uiRole: anchorUiRole.trim() } : {}),
        rx: anchorRx,
        ry: anchorRy,
        ...(anchorNotes.trim() ? { notes: anchorNotes.trim() } : {}),
        updatedBy: "workbench-user",
      });
      setShowAnchorForm(false);
      setAnchorKey("");
      setAnchorTitle("");
      setAnchorAutoId("");
      setAnchorUiName("");
      setAnchorNotes("");
      await Promise.all([loadBook(activeBook.bookId), loadCatalog()]);
      props.onNotify?.(L("已保存界面锚点", "Saved UI anchor"), "success");
    } catch (err) {
      props.onNotify?.(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleSaveRecipe = async (): Promise<void> => {
    if (!activeBook || !recipeTitle.trim() || recipeStepsDraft.length === 0) return;
    try {
      await props.transport.rpc("knowledge.upsert_entry", {
        kind: "recipe",
        bookId: activeBook.bookId,
        ...(recipeKey.trim() ? { key: recipeKey.trim() } : {}),
        title: recipeTitle.trim(),
        goal: recipeGoal.trim() || recipeTitle.trim(),
        steps: recipeStepsDraft,
        ...(recipeFallback.trim() ? { fallbackHint: recipeFallback.trim() } : {}),
        updatedBy: "workbench-user",
      });
      setShowRecipeForm(false);
      setRecipeKey("");
      setRecipeTitle("");
      setRecipeGoal("");
      setRecipeFallback("");
      await Promise.all([loadBook(activeBook.bookId), loadCatalog()]);
      props.onNotify?.(L("已保存高速动作配方", "Saved action recipe"), "success");
    } catch (err) {
      props.onNotify?.(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleSaveRule = async (): Promise<void> => {
    if (!activeBook || !ruleTitle.trim() || !ruleContent.trim()) return;
    try {
      await props.transport.rpc("knowledge.upsert_entry", {
        kind: "rule",
        bookId: activeBook.bookId,
        ...(ruleKey.trim() ? { key: ruleKey.trim() } : {}),
        title: ruleTitle.trim(),
        content: ruleContent.trim(),
        ...(ruleAvoid.trim() ? { avoidRule: ruleAvoid.trim() } : {}),
        ...(ruleTags.trim()
          ? { tags: ruleTags.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean) }
          : {}),
        updatedBy: "workbench-user",
      });
      setShowRuleForm(false);
      setRuleKey("");
      setRuleTitle("");
      setRuleContent("");
      setRuleAvoid("");
      setRuleTags("");
      await Promise.all([loadBook(activeBook.bookId), loadCatalog()]);
      props.onNotify?.(L("已保存经验规则", "Saved experience rule"), "success");
    } catch (err) {
      props.onNotify?.(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleDeleteEntry = async (kind: "anchor" | "recipe" | "rule", idOrKey: string): Promise<void> => {
    if (!activeBook) return;
    const bookId = activeBook.bookId;
    const kindLabel = kind === "anchor" ? L("界面锚点", "UI anchor") : kind === "recipe" ? L("动作配方", "action recipe") : L("经验规则", "experience rule");
    confirmDialog.ask({
      title: L(`确认删除该${kindLabel}？`, `Delete ${kindLabel}?`),
      message: L(`删除后将无法恢复条目「${idOrKey}」。`, `Entry "${idOrKey}" will be permanently deleted.`),
      confirmLabel: L("确认删除", "Delete"),
      cancelLabel: L("取消", "Cancel"),
      tone: "danger",
      onConfirm: async () => {
        try {
          await props.transport.rpc("knowledge.delete_entry", { bookId, kind, idOrKey });
          await Promise.all([loadBook(bookId), loadCatalog()]);
          props.onNotify?.(L("已删除条目", "Deleted entry"), "success");
        } catch (err) {
          props.onNotify?.(err instanceof Error ? err.message : String(err), "error");
        }
      },
    });
  };

  const totalStats = useMemo(() => {
    return books.reduce(
      (acc, b) => ({
        anchors: acc.anchors + b.anchorCount,
        recipes: acc.recipes + b.recipeCount,
        rules: acc.rules + b.ruleCount,
        hits: acc.hits + b.totalHits,
      }),
      { anchors: 0, recipes: 0, rules: 0, hits: 0 },
    );
  }, [books]);

  return (
    <div className="kb-page" data-testid="knowledge-library-page">
      {confirmDialog.dialog}
      {/* 左侧书架目录（Level 1） */}
      <aside className="kb-shelf" data-testid="kb-shelf">
        <div className="kb-shelf-head">
          <div>
            <span className="eyebrow">{L("全局共享 · 深度渐进披露", "GLOBAL · PROGRESSIVE DISCLOSURE")}</span>
            <h2>{L("全局知识图书馆", "Global Knowledge Library")}</h2>
          </div>
          <button
            type="button"
            className="btn small primary"
            data-testid="kb-new-book-btn"
            onClick={() => setShowNewBook((v) => !v)}
          >
            <IconPlus size={12} /> {L("新书", "New")}
          </button>
        </div>

        <div className="kb-shelf-stats">
          <span>{books.length} {L("本专著", "Books")}</span>
          <span>·</span>
          <span>{totalStats.anchors} {L("锚点", "Anchors")}</span>
          <span>·</span>
          <span>{totalStats.recipes} {L("配方", "Recipes")}</span>
          <span>·</span>
          <span>{totalStats.rules} {L("经验", "Rules")}</span>
        </div>

        <div className="kb-shelf-filters">
          <input
            type="text"
            className="kb-search-input"
            data-testid="kb-search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={L("搜索软件名、进程或主题…", "Search app, process, or topic…")}
          />
          <div className="kb-domain-pills">
            {[
              { key: "all", label: L("全部", "All") },
              { key: "software", label: L("软件操机", "Software") },
              { key: "workflow", label: L("流程规范", "Workflow") },
              { key: "domain", label: L("通用经验", "Domain") },
            ].map((item) => (
              <button
                key={item.key}
                type="button"
                className={`kb-domain-pill ${domainFilter === item.key ? "active" : ""}`}
                onClick={() => setDomainFilter(item.key)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        {showNewBook && (
          <div className="kb-inline-form ui-pane-enter" data-testid="kb-new-book-form">
            <input
              type="text"
              value={newBookTitle}
              onChange={(e) => setNewBookTitle(e.target.value)}
              placeholder={L("书名（如：Blender 4.2 操机指南）", "Book title (e.g. Blender 4.2 Guide)")}
              data-testid="kb-new-book-title"
            />
            <div className="kb-form-row">
              <input
                type="text"
                value={newBookApp}
                onChange={(e) => setNewBookApp(e.target.value)}
                placeholder={L("关联进程（如 blender.exe）", "App process (e.g. blender.exe)")}
              />
              <CalciteSelect
                compact
                value={newBookDomain}
                onValueChange={setNewBookDomain}
                ariaLabel={L("知识书领域", "Book domain")}
                options={[
                  { value: "software", label: L("软件操机", "Software") },
                  { value: "workflow", label: L("流程规范", "Workflow") },
                  { value: "domain", label: L("通用经验", "Domain") },
                ]}
              />
            </div>
            <input
              type="text"
              value={newBookSummary}
              onChange={(e) => setNewBookSummary(e.target.value)}
              placeholder={L("一句话摘要（供 Agent 馆藏检索）", "One-line summary for agent catalog")}
            />
            <div className="kb-form-actions">
              <button type="button" className="btn small" onClick={() => setShowNewBook(false)}>
                {L("取消", "Cancel")}
              </button>
              <button
                type="button"
                className="btn small primary"
                data-testid="kb-new-book-submit"
                disabled={!newBookTitle.trim()}
                onClick={() => void handleCreateBook()}
              >
                {L("创建知识书", "Create Book")}
              </button>
            </div>
          </div>
        )}

        <div className="kb-book-list" data-testid="kb-book-list">
          {loadingCatalog && books.length === 0 ? (
            <div className="kb-empty">{L("正在读取馆藏书目…", "Loading catalog…")}</div>
          ) : books.length === 0 ? (
            <div className="kb-empty">
              {L(
                "全局图书馆暂无藏书。软件操控师在会话中运行 `kb_record` 会自动沉淀，你也可以点右上角「+ 新书」预先建立专著。",
                "No books yet. Operators dynamically record knowledge via `kb_record`, or click '+ New' to create one.",
              )}
            </div>
          ) : (
            books.map((book) => {
              const active = book.bookId === selectedBookId;
              return (
                <button
                  key={book.bookId}
                  type="button"
                  className={`kb-book-card ${active ? "active" : ""}`}
                  data-testid={`kb-book-card-${book.bookId}`}
                  onClick={() => setSelectedBookId(book.bookId)}
                >
                  <div className="kb-book-card-top">
                    <strong className="kb-book-title">{book.title}</strong>
                    {book.appProcess && <span className="kb-proc-pill mono">{book.appProcess}</span>}
                  </div>
                  {book.summary && <p className="kb-book-summary">{book.summary}</p>}
                  <div className="kb-book-counts">
                    <span>{book.anchorCount} {L("锚点", "Anchors")}</span>
                    <span>{book.recipeCount} {L("配方", "Recipes")}</span>
                    <span>{book.ruleCount} {L("经验", "Rules")}</span>
                    <span className="kb-hits">{book.totalHits} {L("次命中", "hits")}</span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* 右侧书本 3 层结构工作区 */}
      <main className="kb-reader" data-testid="kb-reader">
        {!activeBook ? (
          <div className="kb-reader-empty">
            <UiIcon name="book" size={28} />
            <h3>{loadingBook ? L("正在翻开知识书…", "Opening book…") : L("选择左侧一本知识书", "Select a book from the shelf")}</h3>
            <p>
              {L(
                "所有软件操控师在新会话中只需记住图书馆地址，按「总书目 → 章节目录 → 精准条目 / 高速配方」渐进调取，并在实战中自动记录与校准。",
                "Operators only receive a minimal library signpost at session start, progressively read entries on demand, execute fast recipes, and dynamically recalibrate knowledge.",
              )}
            </p>
          </div>
        ) : (
          <div className="kb-book-workspace ui-pane-enter" key={activeBook.bookId}>
            <header className="kb-book-header">
              <div className="kb-book-header-main">
                <div className="kb-book-title-row">
                  <h1>{activeBook.title}</h1>
                  <code className="kb-book-id">{activeBook.bookId}</code>
                  {activeBook.appProcess && <span className="kb-proc-pill mono">{activeBook.appProcess}</span>}
                </div>
                {activeBook.summary && <p className="kb-book-header-desc">{activeBook.summary}</p>}
              </div>
              <div className="kb-book-header-actions">
                <button
                  type="button"
                  className="btn small"
                  onClick={() => void Promise.all([loadBook(activeBook.bookId), loadCatalog()])}
                >
                  <UiIcon name="refresh" size={12} /> {L("刷新", "Refresh")}
                </button>
                <button
                  type="button"
                  className="btn small danger"
                  data-testid="kb-delete-book-btn"
                  onClick={() => handleDeleteBook(activeBook.bookId)}
                >
                  {L("删除本书", "Delete Book")}
                </button>
              </div>
            </header>

            <div className="kb-layer-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={activeLayer === "anchors"}
                className={`kb-layer-tab ${activeLayer === "anchors" ? "active" : ""}`}
                data-testid="kb-tab-anchors"
                onClick={() => setActiveLayer("anchors")}
              >
                <span>L1 · {L("界面锚点地图", "UI Anchor Atlas")}</span>
                <em>{activeBook.anchors.length}</em>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeLayer === "recipes"}
                className={`kb-layer-tab ${activeLayer === "recipes" ? "active" : ""}`}
                data-testid="kb-tab-recipes"
                onClick={() => setActiveLayer("recipes")}
              >
                <span>L2 · {L("高速动作配方", "Fast Action Recipes")}</span>
                <em>{activeBook.recipes.length}</em>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeLayer === "rules"}
                className={`kb-layer-tab ${activeLayer === "rules" ? "active" : ""}`}
                data-testid="kb-tab-rules"
                onClick={() => setActiveLayer("rules")}
              >
                <span>L3 · {L("经验与避坑规则", "Experience & Rules")}</span>
                <em>{activeBook.rules.length}</em>
              </button>
            </div>

            {/* L1 界面锚点地图 */}
            {activeLayer === "anchors" && (
              <section className="kb-layer-body ui-pane-enter" data-testid="kb-anchors-panel">
                <div className="kb-layer-toolbar">
                  <p>
                    {L(
                      "优先通过 UIA 控件语义指纹定位，自动降级至窗口归一化坐标 (rx, ry)，窗口移动或缩放后依然毫秒级直击。",
                      "Resolves via UIA semantic selector first, falling back to normalized window (rx, ry) coordinates for millisecond clicks.",
                    )}
                  </p>
                  <button
                    type="button"
                    className="btn small primary"
                    data-testid="kb-add-anchor-btn"
                    onClick={() => setShowAnchorForm((v) => !v)}
                  >
                    <IconPlus size={12} /> {L("记录 / 校准锚点", "Record Anchor")}
                  </button>
                </div>

                {/* 窗口相对坐标可视化迷你地图 + 右侧表单或选中锚点速览 */}
                <div className="kb-atlas-grid">
                  <div className="kb-window-minimap-wrap">
                    <div className="kb-minimap-caption">
                      <span>{L("窗口归一化锚点分布图", "Normalized Window Anchor Map")}</span>
                      {showAnchorForm && (
                        <span className="kb-minimap-hint">
                          {L("点击画框拾取相对坐标", "Click frame to pick (rx, ry)")} ({Math.round(anchorRx * 100)}%, {Math.round(anchorRy * 100)}%)
                        </span>
                      )}
                    </div>
                    <div className="kb-window-minimap-frame">
                      <div className="kb-minimap-titlebar">
                        <span className="kb-minimap-dot" />
                        <span className="kb-minimap-dot" />
                        <span className="kb-minimap-dot" />
                        <span className="kb-minimap-wintitle">{activeBook.appProcess || activeBook.title}</span>
                      </div>
                      <div
                        className={`kb-window-minimap ${showAnchorForm ? "is-picking" : ""}`}
                        data-testid="kb-window-minimap"
                        onClick={(e) => {
                          if (!showAnchorForm) return;
                          const rect = e.currentTarget.getBoundingClientRect();
                          const rx = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
                          const ry = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));
                          setAnchorRx(Math.round(rx * 1000) / 1000);
                          setAnchorRy(Math.round(ry * 1000) / 1000);
                        }}
                      >
                        {activeBook.anchors.map((anc) =>
                          typeof anc.rx === "number" && typeof anc.ry === "number" ? (
                            <button
                              key={anc.id}
                              type="button"
                              className={`kb-anchor-pin is-${anc.health} ${highlightedAnchorId === anc.id ? "active" : ""}`}
                              data-testid={`kb-anchor-pin-${anc.key}`}
                              style={{ left: `${anc.rx * 100}%`, top: `${anc.ry * 100}%` }}
                              title={`${anc.title} (${Math.round(anc.rx * 100)}%, ${Math.round(anc.ry * 100)}%)`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setHighlightedAnchorId(anc.id);
                              }}
                            >
                              <span className="kb-anchor-pin-label">{anc.title}</span>
                            </button>
                          ) : null,
                        )}
                        {showAnchorForm && (
                          <span
                            className="kb-anchor-pin is-draft"
                            style={{ left: `${anchorRx * 100}%`, top: `${anchorRy * 100}%` }}
                          />
                        )}
                      </div>
                    </div>
                  </div>
                </div>

                <KnowledgeAnchorPanel
                  L={L}
                  isZh={isZh}
                  activeBook={activeBook}
                  showAnchorForm={showAnchorForm}
                  setShowAnchorForm={setShowAnchorForm}
                  anchorKey={anchorKey}
                  setAnchorKey={setAnchorKey}
                  anchorTitle={anchorTitle}
                  setAnchorTitle={setAnchorTitle}
                  anchorAutoId={anchorAutoId}
                  setAnchorAutoId={setAnchorAutoId}
                  anchorUiName={anchorUiName}
                  setAnchorUiName={setAnchorUiName}
                  anchorUiRole={anchorUiRole}
                  setAnchorUiRole={setAnchorUiRole}
                  anchorWinPattern={anchorWinPattern}
                  setAnchorWinPattern={setAnchorWinPattern}
                  anchorRx={anchorRx}
                  setAnchorRx={setAnchorRx}
                  anchorRy={anchorRy}
                  setAnchorRy={setAnchorRy}
                  anchorNotes={anchorNotes}
                  setAnchorNotes={setAnchorNotes}
                  highlightedAnchorId={highlightedAnchorId}
                  setHighlightedAnchorId={setHighlightedAnchorId}
                  handleSaveAnchor={handleSaveAnchor}
                  handleDeleteEntry={handleDeleteEntry}
                />
              </section>
            )}

            {activeLayer === "recipes" && (
              <KnowledgeRecipesPanel
                L={L}
                isZh={isZh}
                activeBook={activeBook}
                showRecipeForm={showRecipeForm}
                setShowRecipeForm={setShowRecipeForm}
                recipeKey={recipeKey}
                setRecipeKey={setRecipeKey}
                recipeTitle={recipeTitle}
                setRecipeTitle={setRecipeTitle}
                recipeGoal={recipeGoal}
                setRecipeGoal={setRecipeGoal}
                recipeFallback={recipeFallback}
                setRecipeFallback={setRecipeFallback}
                recipeStepsDraft={recipeStepsDraft}
                setRecipeStepsDraft={setRecipeStepsDraft}
                handleSaveRecipe={handleSaveRecipe}
                handleDeleteEntry={handleDeleteEntry}
              />
            )}

            {activeLayer === "rules" && (
              <KnowledgeRulesPanel
                L={L}
                activeBook={activeBook}
                showRuleForm={showRuleForm}
                setShowRuleForm={setShowRuleForm}
                ruleKey={ruleKey}
                setRuleKey={setRuleKey}
                ruleTitle={ruleTitle}
                setRuleTitle={setRuleTitle}
                ruleContent={ruleContent}
                setRuleContent={setRuleContent}
                ruleAvoid={ruleAvoid}
                setRuleAvoid={setRuleAvoid}
                ruleTags={ruleTags}
                setRuleTags={setRuleTags}
                handleSaveRule={handleSaveRule}
                handleDeleteEntry={handleDeleteEntry}
              />
            )}
          </div>
        )}
      </main>
    </div>
  );
}
