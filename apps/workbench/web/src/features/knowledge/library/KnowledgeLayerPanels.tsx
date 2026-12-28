/**
 * 全局知识图书馆 L1 锚点表单与列表、L2 高速配方、L3 经验规则面板（U09 内部拆分）。
 */
import { CalciteSelect } from "../../../components/CalciteUi.tsx";
import { IconPlus, UiIcon } from "../../../components/icons.tsx";
import {
  describeStep,
  formatSuccessRate,
  healthLabel,
  type KnowledgeBookFullView,
  type RecipeStepView,
} from "./knowledge-types.ts";

export function KnowledgeAnchorPanel({
  L,
  isZh,
  activeBook,
  showAnchorForm,
  setShowAnchorForm,
  anchorKey,
  setAnchorKey,
  anchorTitle,
  setAnchorTitle,
  anchorAutoId,
  setAnchorAutoId,
  anchorUiName,
  setAnchorUiName,
  anchorUiRole,
  setAnchorUiRole,
  anchorWinPattern,
  setAnchorWinPattern,
  anchorRx,
  setAnchorRx,
  anchorRy,
  setAnchorRy,
  anchorNotes,
  setAnchorNotes,
  highlightedAnchorId,
  setHighlightedAnchorId,
  handleSaveAnchor,
  handleDeleteEntry,
}: {
  L: (zh: string, en: string) => string;
  isZh: boolean;
  activeBook: KnowledgeBookFullView;
  showAnchorForm: boolean;
  setShowAnchorForm: (v: boolean) => void;
  anchorKey: string;
  setAnchorKey: (v: string) => void;
  anchorTitle: string;
  setAnchorTitle: (v: string) => void;
  anchorAutoId: string;
  setAnchorAutoId: (v: string) => void;
  anchorUiName: string;
  setAnchorUiName: (v: string) => void;
  anchorUiRole: string;
  setAnchorUiRole: (v: string) => void;
  anchorWinPattern: string;
  setAnchorWinPattern: (v: string) => void;
  anchorRx: number;
  setAnchorRx: (v: number) => void;
  anchorRy: number;
  setAnchorRy: (v: number) => void;
  anchorNotes: string;
  setAnchorNotes: (v: string) => void;
  highlightedAnchorId: string | null;
  setHighlightedAnchorId: (id: string | null) => void;
  handleSaveAnchor: () => Promise<void>;
  handleDeleteEntry: (layer: "anchor" | "recipe" | "rule", id: string) => Promise<void>;
}) {
  return (
    <>
      {showAnchorForm ? (
        <div className="kb-entry-form ui-pane-enter" data-testid="kb-anchor-form">
          <h4>{L("新增或校准 UI 锚点", "Record / Calibrate UI Anchor")}</h4>
          <div className="kb-form-row">
            <input
              type="text"
              value={anchorKey}
              onChange={(e) => setAnchorKey(e.target.value)}
              placeholder={L("语义 Key（如 toolbar.export_btn）", "Semantic key (e.g. toolbar.export_btn)")}
              data-testid="kb-anchor-key-input"
            />
            <input
              type="text"
              value={anchorTitle}
              onChange={(e) => setAnchorTitle(e.target.value)}
              placeholder={L("控件名称（如 导出按钮）", "Control title (e.g. Export Button)")}
              data-testid="kb-anchor-title-input"
            />
          </div>
          <div className="kb-form-row">
            <input type="text" value={anchorAutoId} onChange={(e) => setAnchorAutoId(e.target.value)} placeholder="UIA automationId" />
            <input type="text" value={anchorUiName} onChange={(e) => setAnchorUiName(e.target.value)} placeholder={L("UIA 控件名 (uiName)", "UIA Name")} />
            <input type="text" value={anchorUiRole} onChange={(e) => setAnchorUiRole(e.target.value)} placeholder="Role (Button / MenuItem)" />
          </div>
          <div className="kb-form-row">
            <input type="text" value={anchorWinPattern} onChange={(e) => setAnchorWinPattern(e.target.value)} placeholder={L("窗口标题特征（可选）", "Window title pattern (optional)")} />
            <input type="number" step="0.01" min="0" max="1" value={anchorRx} onChange={(e) => setAnchorRx(Number(e.target.value))} placeholder="rx (0..1)" />
            <input type="number" step="0.01" min="0" max="1" value={anchorRy} onChange={(e) => setAnchorRy(Number(e.target.value))} placeholder="ry (0..1)" />
          </div>
          <input type="text" value={anchorNotes} onChange={(e) => setAnchorNotes(e.target.value)} placeholder={L("补充备注（如点击前需展开左侧面板）", "Optional notes")} />
          <div className="kb-form-actions">
            <button type="button" className="btn small" onClick={() => setShowAnchorForm(false)}>
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn small primary"
              data-testid="kb-anchor-submit"
              disabled={!anchorTitle.trim()}
              onClick={() => void handleSaveAnchor()}
            >
              {L("保存锚点", "Save Anchor")}
            </button>
          </div>
        </div>
      ) : (
        <div className="kb-atlas-summary-card">
          <h4>{L("软件操控师调用方式（四级渐进披露）", "Operator Usage (Progressive Disclosure)")}</h4>
          <ol className="kb-atlas-steps">
            <li>
              <code>kb_catalog</code> → {L("定位专著", "Locate book")} <code>{activeBook.bookId}</code>
            </li>
            <li>
              <code>kb_open_book</code> → {L("仅拉取紧凑锚点与配方目录", "Read compact TOC")}
            </li>
            <li>
              <code>kb_click_anchor</code> / <code>kb_run_recipe</code> →{" "}
              {L("优先 UIA 语义直击，自动按实时窗口尺寸换算 (rx, ry)", "UIA first, auto-scaled (rx, ry) fallback")}
            </li>
            <li>
              <code>kb_record</code> → {L("免审批原地校准，跨会话即刻生效", "Zero-approval live recalibration")}
            </li>
          </ol>
          <div className="kb-legend-row">
            <span><i className="kb-legend-dot is-verified" /> {L("已验证 (≥2次成功)", "Verified")}</span>
            <span><i className="kb-legend-dot is-active" /> {L("活跃", "Active")}</span>
            <span><i className="kb-legend-dot is-flaky" /> {L("波动", "Flaky")}</span>
            <span><i className="kb-legend-dot is-stale" /> {L("待校准", "Stale")}</span>
          </div>
        </div>
      )}

      <div className="kb-entry-list">
        {activeBook.anchors.length === 0 ? (
          <div className="kb-empty">{L("尚无界面锚点，操控师跑通点击后会自动记录到此。", "No UI anchors yet.")}</div>
        ) : (
          activeBook.anchors.map((anc) => (
            <div
              key={anc.id}
              className={`kb-entry-card ${highlightedAnchorId === anc.id ? "is-highlighted" : ""}`}
              data-testid={`kb-anchor-card-${anc.key}`}
              onMouseEnter={() => setHighlightedAnchorId(anc.id)}
            >
              <div className="kb-entry-head">
                <div className="kb-entry-title-group">
                  <strong>{anc.title}</strong>
                  <code className="kb-key-chip">{anc.key}</code>
                  <span className={`kb-health-badge is-${anc.health}`}>{healthLabel(anc.health, isZh)}</span>
                  <span className="kb-rev-tag">rev {anc.revision}</span>
                </div>
                <button type="button" className="icon-btn lite" title={L("删除锚点", "Delete anchor")} onClick={() => void handleDeleteEntry("anchor", anc.id)}>
                  <UiIcon name="close" size={12} />
                </button>
              </div>
              <div className="kb-anchor-meta-row">
                {anc.automationId && <span className="kb-meta-pill">UIA id: {anc.automationId}</span>}
                {anc.uiName && <span className="kb-meta-pill">{anc.uiRole ?? "UI"}: {anc.uiName}</span>}
                {typeof anc.rx === "number" && typeof anc.ry === "number" && (
                  <span className="kb-meta-pill mono">({Math.round(anc.rx * 100)}%, {Math.round(anc.ry * 100)}%)</span>
                )}
                {anc.windowTitlePattern && <span className="kb-meta-pill">窗口: {anc.windowTitlePattern}</span>}
              </div>
              {anc.notes && <p className="kb-entry-notes">{anc.notes}</p>}
              <div className="kb-entry-foot">
                <span>{L("命中", "Hits")}: {anc.stats.hits}</span>
                <span>{L("成功率", "Success")}: {formatSuccessRate(anc.stats)}</span>
                {anc.stats.avgDurationMs !== undefined && <span>{anc.stats.avgDurationMs}ms</span>}
                {anc.updatedBy && <span>{L("记录者", "By")}: {anc.updatedBy}</span>}
              </div>
            </div>
          ))
        )}
      </div>
    </>
  );
}

export function KnowledgeRecipesPanel({
  L,
  isZh,
  activeBook,
  showRecipeForm,
  setShowRecipeForm,
  recipeKey,
  setRecipeKey,
  recipeTitle,
  setRecipeTitle,
  recipeGoal,
  setRecipeGoal,
  recipeFallback,
  setRecipeFallback,
  recipeStepsDraft,
  setRecipeStepsDraft,
  handleSaveRecipe,
  handleDeleteEntry,
}: {
  L: (zh: string, en: string) => string;
  isZh: boolean;
  activeBook: KnowledgeBookFullView;
  showRecipeForm: boolean;
  setShowRecipeForm: (v: boolean | ((prev: boolean) => boolean)) => void;
  recipeKey: string;
  setRecipeKey: (v: string) => void;
  recipeTitle: string;
  setRecipeTitle: (v: string) => void;
  recipeGoal: string;
  setRecipeGoal: (v: string) => void;
  recipeFallback: string;
  setRecipeFallback: (v: string) => void;
  recipeStepsDraft: RecipeStepView[];
  setRecipeStepsDraft: (steps: RecipeStepView[]) => void;
  handleSaveRecipe: () => Promise<void>;
  handleDeleteEntry: (layer: "anchor" | "recipe" | "rule", id: string) => Promise<void>;
}) {
  return (
    <section className="kb-layer-body ui-pane-enter" data-testid="kb-recipes-panel">
      <div className="kb-layer-toolbar">
        <p>
          {L(
            "新会话里的软件操控师可直接调用 `kb_run_recipe` 单次跑完多步快捷键 + 锚点点击 + 验真，免去每步截图等待大模型推理。",
            "Operators execute multi-step recipes in a single deterministic call via `kb_run_recipe`, skipping per-step vision loops.",
          )}
        </p>
        <button type="button" className="btn small primary" data-testid="kb-add-recipe-btn" onClick={() => setShowRecipeForm((v) => !v)}>
          <IconPlus size={12} /> {L("新建高速配方", "Add Recipe")}
        </button>
      </div>

      {showRecipeForm && (
        <div className="kb-entry-form ui-pane-enter" data-testid="kb-recipe-form">
          <h4>{L("新增或更新高速动作配方", "Record / Update Action Recipe")}</h4>
          <div className="kb-form-row">
            <input type="text" value={recipeKey} onChange={(e) => setRecipeKey(e.target.value)} placeholder={L("语义 Key（如 export_png）", "Semantic key (e.g. export_png)")} />
            <input type="text" value={recipeTitle} onChange={(e) => setRecipeTitle(e.target.value)} placeholder={L("配方名称（如 快捷导出 PNG）", "Recipe title")} data-testid="kb-recipe-title-input" />
          </div>
          <input type="text" value={recipeGoal} onChange={(e) => setRecipeGoal(e.target.value)} placeholder={L("配方目标描述", "Goal description")} />
          <div className="kb-step-builder">
            {recipeStepsDraft.map((step, idx) => (
              <div key={idx} className="kb-step-builder-row">
                <span className="kb-step-num">{idx + 1}</span>
                <CalciteSelect
                  compact
                  value={step.action}
                  ariaLabel={`step-${idx}-action`}
                  onValueChange={(val) => {
                    const next = recipeStepsDraft.slice();
                    next[idx] = { action: val as RecipeStepView["action"] };
                    setRecipeStepsDraft(next);
                  }}
                  options={[
                    { value: "focus_window", label: L("聚焦窗口", "Focus Window") },
                    { value: "hotkey", label: L("快捷键", "Hotkey") },
                    { value: "click_anchor", label: L("锚点点击", "Click Anchor") },
                    { value: "type", label: L("输入文本", "Type Text") },
                    { value: "wait_stable", label: L("等待稳定", "Wait Stable") },
                    { value: "verify_window", label: L("验真窗口", "Verify Window") },
                  ]}
                />
                {step.action === "hotkey" && (
                  <input
                    type="text"
                    value={(step.keys ?? []).join("+")}
                    onChange={(e) => {
                      const next = recipeStepsDraft.slice();
                      next[idx] = { ...step, keys: e.target.value.split("+").map((s) => s.trim()).filter(Boolean) };
                      setRecipeStepsDraft(next);
                    }}
                    placeholder="Ctrl+Shift+E"
                  />
                )}
                {step.action === "click_anchor" && (
                  <input
                    type="text"
                    value={step.anchorKey ?? ""}
                    onChange={(e) => {
                      const next = recipeStepsDraft.slice();
                      next[idx] = { ...step, anchorKey: e.target.value };
                      setRecipeStepsDraft(next);
                    }}
                    placeholder={L("锚点 key", "Anchor key")}
                  />
                )}
                {step.action === "focus_window" && (
                  <input
                    type="text"
                    value={step.windowQuery ?? ""}
                    onChange={(e) => {
                      const next = recipeStepsDraft.slice();
                      next[idx] = { ...step, windowQuery: e.target.value };
                      setRecipeStepsDraft(next);
                    }}
                    placeholder={L("窗口标题或进程关键字", "Window title / process")}
                  />
                )}
                {step.action === "type" && (
                  <input
                    type="text"
                    value={step.text ?? ""}
                    onChange={(e) => {
                      const next = recipeStepsDraft.slice();
                      next[idx] = { ...step, text: e.target.value };
                      setRecipeStepsDraft(next);
                    }}
                    placeholder={L("输入文本（支持 {{变量}}）", "Text (supports {{var}})")}
                  />
                )}
                {step.action === "verify_window" && (
                  <input
                    type="text"
                    value={step.expectTitleContains ?? ""}
                    onChange={(e) => {
                      const next = recipeStepsDraft.slice();
                      next[idx] = { ...step, expectTitleContains: e.target.value };
                      setRecipeStepsDraft(next);
                    }}
                    placeholder={L("预期窗口标题关键字", "Expected window title")}
                  />
                )}
                {step.action === "wait_stable" && (
                  <input
                    type="number"
                    value={step.timeoutMs ?? 800}
                    onChange={(e) => {
                      const next = recipeStepsDraft.slice();
                      next[idx] = { ...step, timeoutMs: Number(e.target.value) };
                      setRecipeStepsDraft(next);
                    }}
                    placeholder="ms"
                  />
                )}
                <button type="button" className="icon-btn lite" onClick={() => setRecipeStepsDraft(recipeStepsDraft.filter((_, i) => i !== idx))}>
                  <UiIcon name="close" size={11} />
                </button>
              </div>
            ))}
            <button type="button" className="btn small" onClick={() => setRecipeStepsDraft([...recipeStepsDraft, { action: "click_anchor", anchorKey: "" }])}>
              <IconPlus size={11} /> {L("加一步", "Add Step")}
            </button>
          </div>
          <input type="text" value={recipeFallback} onChange={(e) => setRecipeFallback(e.target.value)} placeholder={L("失败兜底提示（可选）", "Fallback recovery hint (optional)")} />
          <div className="kb-form-actions">
            <button type="button" className="btn small" onClick={() => setShowRecipeForm(false)}>{L("取消", "Cancel")}</button>
            <button
              type="button"
              className="btn small primary"
              data-testid="kb-recipe-submit"
              disabled={!recipeTitle.trim() || recipeStepsDraft.length === 0}
              onClick={() => void handleSaveRecipe()}
            >
              {L("保存配方", "Save Recipe")}
            </button>
          </div>
        </div>
      )}

      <div className="kb-entry-list">
        {activeBook.recipes.length === 0 ? (
          <div className="kb-empty">{L("尚无高速动作配方，操控师跑通套路后会自动写入。", "No recipes yet.")}</div>
        ) : (
          activeBook.recipes.map((rcp) => (
            <div key={rcp.id} className="kb-entry-card" data-testid={`kb-recipe-card-${rcp.key}`}>
              <div className="kb-entry-head">
                <div className="kb-entry-title-group">
                  <strong>{rcp.title}</strong>
                  <code className="kb-key-chip">{rcp.key}</code>
                  <span className={`kb-health-badge is-${rcp.health}`}>{healthLabel(rcp.health, isZh)}</span>
                  <span className="kb-rev-tag">rev {rcp.revision}</span>
                </div>
                <button type="button" className="icon-btn lite" title={L("删除配方", "Delete recipe")} onClick={() => void handleDeleteEntry("recipe", rcp.id)}>
                  <UiIcon name="close" size={12} />
                </button>
              </div>
              <p className="kb-entry-notes">{rcp.goal}</p>
              <div className="kb-step-pipeline">
                {rcp.steps.map((st, idx) => {
                  const info = describeStep(st);
                  return (
                    <span key={idx} className="kb-step-chip">
                      <b>{idx + 1}. {info.badge}</b>
                      {info.detail && <code className="mono">{info.detail}</code>}
                    </span>
                  );
                })}
              </div>
              {rcp.fallbackHint && (
                <div className="kb-avoid-callout">
                  <b>{L("兜底策略", "Fallback")}:</b> {rcp.fallbackHint}
                </div>
              )}
              <div className="kb-entry-foot">
                <span>{rcp.steps.length} {L("步", "steps")}</span>
                <span>{L("执行", "Runs")}: {rcp.stats.hits}</span>
                <span>{L("成功率", "Success")}: {formatSuccessRate(rcp.stats)}</span>
                {rcp.stats.avgDurationMs !== undefined && <span>{L("均耗", "Avg")}: {rcp.stats.avgDurationMs}ms</span>}
                {rcp.updatedBy && <span>{L("记录者", "By")}: {rcp.updatedBy}</span>}
              </div>
            </div>
          ))
        )}
      </div>
    </section>
  );
}

export function KnowledgeRulesPanel({
  L,
  activeBook,
  showRuleForm,
  setShowRuleForm,
  ruleKey,
  setRuleKey,
  ruleTitle,
  setRuleTitle,
  ruleContent,
  setRuleContent,
  ruleAvoid,
  setRuleAvoid,
  ruleTags,
  setRuleTags,
  handleSaveRule,
  handleDeleteEntry,
}: {
  L: (zh: string, en: string) => string;
  activeBook: KnowledgeBookFullView;
  showRuleForm: boolean;
  setShowRuleForm: (v: boolean | ((prev: boolean) => boolean)) => void;
  ruleKey: string;
  setRuleKey: (v: string) => void;
  ruleTitle: string;
  setRuleTitle: (v: string) => void;
  ruleContent: string;
  setRuleContent: (v: string) => void;
  ruleAvoid: string;
  setRuleAvoid: (v: string) => void;
  ruleTags: string;
  setRuleTags: (v: string) => void;
  handleSaveRule: () => Promise<void>;
  handleDeleteEntry: (layer: "anchor" | "recipe" | "rule", id: string) => Promise<void>;
}) {
  return (
    <section className="kb-layer-body ui-pane-enter" data-testid="kb-rules-panel">
      <div className="kb-layer-toolbar">
        <p>
          {L(
            "沉淀软件特性、异常恢复与历史踩坑经验，供操控师按需查阅，不阻塞执行链路。",
            "Operational SOPs, edge-case recovery rules, and learned pitfalls retrieved progressively on demand.",
          )}
        </p>
        <button type="button" className="btn small primary" data-testid="kb-add-rule-btn" onClick={() => setShowRuleForm((v) => !v)}>
          <IconPlus size={12} /> {L("记录新经验", "Add Rule")}
        </button>
      </div>

      {showRuleForm && (
        <div className="kb-entry-form ui-pane-enter" data-testid="kb-rule-form">
          <h4>{L("记录或更新经验规则", "Record / Update Experience Rule")}</h4>
          <div className="kb-form-row">
            <input type="text" value={ruleKey} onChange={(e) => setRuleKey(e.target.value)} placeholder={L("语义 Key（可选）", "Semantic key (optional)")} />
            <input type="text" value={ruleTitle} onChange={(e) => setRuleTitle(e.target.value)} placeholder={L("经验标题", "Rule title")} data-testid="kb-rule-title-input" />
          </div>
          <textarea rows={3} value={ruleContent} onChange={(e) => setRuleContent(e.target.value)} placeholder={L("详细经验与操作要点…", "Detailed experience and guidance…")} data-testid="kb-rule-content-input" />
          <div className="kb-form-row">
            <input type="text" value={ruleAvoid} onChange={(e) => setRuleAvoid(e.target.value)} placeholder={L("避坑规则（高亮提示，可选）", "Avoid rule (optional)")} />
            <input type="text" value={ruleTags} onChange={(e) => setRuleTags(e.target.value)} placeholder={L("标签（逗号分隔）", "Tags (comma-separated)")} />
          </div>
          <div className="kb-form-actions">
            <button type="button" className="btn small" onClick={() => setShowRuleForm(false)}>{L("取消", "Cancel")}</button>
            <button
              type="button"
              className="btn small primary"
              data-testid="kb-rule-submit"
              disabled={!ruleTitle.trim() || !ruleContent.trim()}
              onClick={() => void handleSaveRule()}
            >
              {L("保存经验", "Save Rule")}
            </button>
          </div>
        </div>
      )}

      <div className="kb-entry-list">
        {activeBook.rules.length === 0 ? (
          <div className="kb-empty">{L("尚无经验规则记录。", "No experience rules yet.")}</div>
        ) : (
          activeBook.rules.map((rule) => (
            <div key={rule.id} className="kb-entry-card" data-testid={`kb-rule-card-${rule.key}`}>
              <div className="kb-entry-head">
                <div className="kb-entry-title-group">
                  <strong>{rule.title}</strong>
                  <code className="kb-key-chip">{rule.key}</code>
                  <span className="kb-rev-tag">rev {rule.revision}</span>
                </div>
                <button type="button" className="icon-btn lite" title={L("删除经验", "Delete rule")} onClick={() => void handleDeleteEntry("rule", rule.id)}>
                  <UiIcon name="close" size={12} />
                </button>
              </div>
              <p className="kb-rule-content">{rule.content}</p>
              {rule.avoidRule && (
                <div className="kb-avoid-callout">
                  <b>{L("避坑规则", "Avoid")}:</b> {rule.avoidRule}
                </div>
              )}
              <div className="kb-entry-foot">
                {(rule.tags ?? []).map((t) => (
                  <span key={t} className="kb-tag-pill">#{t}</span>
                ))}
                {rule.updatedBy && <span>{L("记录者", "By")}: {rule.updatedBy}</span>}
              </div>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
