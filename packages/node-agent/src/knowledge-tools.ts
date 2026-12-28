/**
 * @calcite/node-agent —— 全局知识图书馆渐进披露工具集 & 高速软件控制执行器。
 *
 * 四级渐进披露：
 * - Level 0（System Prompt 极短馆址指引）：GLOBAL_KNOWLEDGE_LIBRARY_SIGNPOST（不灌入任何书本正文）
 * - Level 1（总馆书目）：kb_catalog
 * - Level 2（书本章节目录 / 跨书紧凑索引）：kb_open_book / kb_search
 * - Level 3（按需读正文 + 高速确定性操机）：kb_read_entry / kb_click_anchor / kb_run_recipe
 * - 动态演进（免人工批阅）：kb_record（原地按 key 校准/新增）
 */
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  resolveEffectiveToolAiPrompt,
  type ActionRecipeEntry,
  type DesktopBridge,
  type DesktopControlSettings,
  type DesktopNodeConfig,
  type DesktopUiElement,
  type DesktopWindowInfo,
  type KnowledgeBook,
  type KnowledgeLibraryPort,
  type RecipeStep,
  type ToolMetadataOverride,
  type UiAnchorEntry,
} from "@calcite/contract";
import { matchesDesktopWindowScope } from "./desktop/window-tracker.ts";

/**
 * Level 0 · 全局知识图书馆馆址指引（严格极短，< 200 字，绝不向初始上下文灌入书本正文）。
 */
export const GLOBAL_KNOWLEDGE_LIBRARY_SIGNPOST =
  "## 全局知识图书馆\n" +
  "你拥有跨会话共享的全局知识图书馆。遇到不熟悉的软件或流程，先调 `kb_catalog` 查看书目，再按需用 `kb_open_book` / `kb_search` 翻章节索引、`kb_read_entry` 读具体条目；操机时优先用 `kb_run_recipe` / `kb_click_anchor` 高速执行。跑通新路径或校准坐标后，用 `kb_record` 直接写回沉淀（免审批）。";

export interface KnowledgeToolsContext {
  library: KnowledgeLibraryPort;
  agentLabel?: string;
  /** 可选桌面操控桥：提供且开启电脑控制时，自动激活高速锚点点击与高速配方执行工具。 */
  desktopBridge?: DesktopBridge;
  getDesktopSettings?: () => DesktopControlSettings;
  desktopConfig?: DesktopNodeConfig;
  /** 是否允许执行桌面高速控制工具（kb_click_anchor / kb_run_recipe）。 */
  enableDesktopExecution?: boolean;
  /** 只读模式下不暴露写与操控工具。 */
  readOnly?: boolean;
  globalToolOverrides?: Record<string, ToolMetadataOverride>;
  nodeToolOverrides?: Record<string, string>;
}

export interface AnchorClickExecutionResult {
  ok: boolean;
  bookId: string;
  anchorKey: string;
  resolvedBy?: "uia" | "relative_ratio";
  clickedAt?: { x: number; y: number };
  matchedWindow?: { title: string; processName: string; x: number; y: number; width: number; height: number };
  matchedElement?: { controlType: string; name: string; automationId?: string };
  durationMs: number;
  error?: string;
  recoveryHint?: string;
}

export interface RecipeStepTrace {
  index: number;
  action: RecipeStep["action"];
  ok: boolean;
  durationMs: number;
  detail?: string;
  error?: string;
}

export interface RecipeExecutionResult {
  ok: boolean;
  bookId: string;
  recipeKey: string;
  completedSteps: number;
  totalSteps: number;
  durationMs: number;
  traces: RecipeStepTrace[];
  failedStepIndex?: number;
  error?: string;
  fallbackHint?: string;
}

function jsonToolResult(payload: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    details: payload,
  };
}

function checkDesktopGuard(
  bridge: DesktopBridge | undefined,
  settings: DesktopControlSettings | undefined,
  scope: string,
  targetWin?: { title?: string; processName?: string } | null,
): string | null {
  if (!bridge) return "desktop_bridge_unavailable: 桌面控制桥未挂载";
  if (!settings?.enabled) return "desktop_control_disabled: 电脑控制总开关未开启";
  if (bridge.getStatus().emergencyStopped) return "desktop_emergency_stopped: 已触发桌面急停";
  if (scope && targetWin && !matchesDesktopWindowScope(targetWin, scope)) {
    return `window_out_of_scope: 窗口「${targetWin.title ?? ""}」不在授权作用域「${scope}」内`;
  }
  return null;
}

async function resolveTargetWindow(
  bridge: DesktopBridge,
  opts: { windowQuery?: string; processName?: string; scope?: string },
): Promise<DesktopWindowInfo | null> {
  const windows = await bridge.listWindows();
  const visible = windows.filter((w) => !w.isMinimized && w.width > 0 && w.height > 0);
  const candidates = (visible.length > 0 ? visible : windows).filter(
    (w) => !opts.scope || matchesDesktopWindowScope(w, opts.scope),
  );
  if (candidates.length === 0) return null;

  const qTitle = opts.windowQuery?.trim().toLowerCase() ?? "";
  const qProc = opts.processName?.trim().toLowerCase().replace(/\.exe$/i, "") ?? "";

  let best: { win: DesktopWindowInfo; score: number } | null = null;
  for (const win of candidates) {
    const wt = (win.title ?? "").toLowerCase();
    const wp = (win.processName ?? "").toLowerCase().replace(/\.exe$/i, "");
    let score = 0;
    if (qTitle && wt.includes(qTitle)) score += 60;
    if (qProc && (wp === qProc || wp.includes(qProc) || qProc.includes(wp))) score += 45;
    if (qTitle && wp.includes(qTitle.replace(/\.exe$/i, ""))) score += 30;
    if (score === 0 && (qTitle || qProc)) continue;
    if (win.isForeground) score += 10;
    if (!best || score > best.score) best = { win, score };
  }
  return best?.win ?? null;
}

function matchUiElement(
  elements: readonly DesktopUiElement[],
  anchor: Pick<UiAnchorEntry, "automationId" | "uiName" | "uiRole">,
): DesktopUiElement | null {
  const wantId = anchor.automationId?.trim().toLowerCase() ?? "";
  const wantName = anchor.uiName?.trim().toLowerCase() ?? "";
  const wantRole = anchor.uiRole?.trim().toLowerCase() ?? "";
  if (!wantId && !wantName && !wantRole) return null;

  let best: { el: DesktopUiElement; score: number } | null = null;
  for (const el of elements) {
    if (el.width <= 0 || el.height <= 0 || el.enabled === false) continue;
    const eid = (el.automationId ?? "").trim().toLowerCase();
    const ename = (el.name ?? "").trim().toLowerCase();
    const erole = (el.controlType ?? "").trim().toLowerCase();
    let score = 0;
    if (wantId && eid === wantId) score += 100;
    if (wantName) {
      if (ename === wantName) score += 65;
      else if (ename.includes(wantName)) score += 38;
    }
    if (wantRole) {
      if (erole === wantRole) score += 25;
      else if (erole.includes(wantRole)) score += 12;
    }
    if (wantId && eid !== wantId && score < 65) continue;
    if (!wantId && wantName && !ename.includes(wantName)) continue;
    if (score > 0 && (!best || score > best.score)) {
      best = { el, score };
    }
  }
  return best?.el ?? null;
}

function resolveAnchorRef(
  library: KnowledgeLibraryPort,
  defaultBook: KnowledgeBook,
  anchorRef: string,
): { book: KnowledgeBook; anchor: UiAnchorEntry } | null {
  let targetBook = defaultBook;
  let key = anchorRef.trim();
  const sepIdx = key.indexOf(":");
  if (sepIdx > 0 && !key.startsWith("anc_")) {
    const maybeBookId = key.slice(0, sepIdx).trim();
    const maybeKey = key.slice(sepIdx + 1).trim();
    const other = library.getFullBook(maybeBookId);
    if (other) {
      targetBook = other;
      key = maybeKey;
    }
  }
  const needle = key.toLowerCase();
  const anchor = targetBook.anchors.find(
    (a) => a.id.toLowerCase() === needle || a.key.toLowerCase() === needle,
  );
  return anchor ? { book: targetBook, anchor } : null;
}

/**
 * 高速执行单个 L1 界面锚点点击（优先级：UIA 语义匹配 → 窗口归一化相对坐标换算）。
 * 全程零 LLM 视觉往返，并自动回写命中率与耗时统计。
 */
export async function executeAnchorClick(params: {
  library: KnowledgeLibraryPort;
  bridge: DesktopBridge | undefined;
  settings: DesktopControlSettings | undefined;
  windowScope?: string;
  bookId: string;
  anchorIdOrKey: string;
  windowQuery?: string;
  button?: "left" | "right" | "middle";
  clicks?: number;
  skipRecordOutcome?: boolean;
}): Promise<AnchorClickExecutionResult> {
  const startedAt = Date.now();
  const book = params.library.getFullBook(params.bookId);
  if (!book) {
    return {
      ok: false,
      bookId: params.bookId,
      anchorKey: params.anchorIdOrKey,
      durationMs: Date.now() - startedAt,
      error: `book_not_found: 未找到知识书「${params.bookId}」`,
    };
  }
  const resolved = resolveAnchorRef(params.library, book, params.anchorIdOrKey);
  if (!resolved) {
    return {
      ok: false,
      bookId: book.bookId,
      anchorKey: params.anchorIdOrKey,
      durationMs: Date.now() - startedAt,
      error: `anchor_not_found: 知识书「${book.bookId}」中不存在锚点「${params.anchorIdOrKey}」`,
    };
  }
  const { book: anchorBook, anchor } = resolved;
  const scope = params.windowScope?.trim() || params.settings?.defaultWindowScope?.trim() || "";
  const baseErr = checkDesktopGuard(params.bridge, params.settings, scope);
  if (baseErr || !params.bridge) {
    return {
      ok: false,
      bookId: anchorBook.bookId,
      anchorKey: anchor.key,
      durationMs: Date.now() - startedAt,
      error: baseErr ?? "desktop_bridge_unavailable",
    };
  }

  const winQuery = params.windowQuery?.trim() || anchor.windowTitlePattern || anchorBook.windowTitlePattern;
  const procName = anchor.processName || anchorBook.appProcess;
  const targetWin = await resolveTargetWindow(params.bridge, {
    ...(winQuery ? { windowQuery: winQuery } : {}),
    ...(procName ? { processName: procName } : {}),
    ...(scope ? { scope } : {}),
  });
  if (!targetWin) {
    const durationMs = Date.now() - startedAt;
    if (!params.skipRecordOutcome) {
      params.library.recordOutcome({ bookId: anchorBook.bookId, kind: "anchor", idOrKey: anchor.key, ok: false, durationMs });
    }
    return {
      ok: false,
      bookId: anchorBook.bookId,
      anchorKey: anchor.key,
      durationMs,
      error: `window_not_found: 未找到匹配窗口（process=${procName ?? "*"}, title=${winQuery ?? "*"}）`,
      recoveryHint: "请先启动或切换目标软件窗口，或调用 desktop_list_windows 查看当前真实窗口标题后用 kb_record 校准锚点。",
    };
  }

  const scopeErr = checkDesktopGuard(params.bridge, params.settings, scope, targetWin);
  if (scopeErr) {
    return {
      ok: false,
      bookId: anchorBook.bookId,
      anchorKey: anchor.key,
      durationMs: Date.now() - startedAt,
      error: scopeErr,
    };
  }

  if (!targetWin.isForeground) {
    await params.bridge.focusWindow(targetWin.title || targetWin.processName);
  }

  const button = params.button ?? anchor.defaultButton ?? "left";
  const clicks = params.clicks ?? anchor.defaultClicks ?? 1;

  // Priority 1: UIA 语义定位（抗缩放/抗位移）
  if (anchor.automationId || anchor.uiName || anchor.uiRole) {
    try {
      const tree = await params.bridge.getUiTree({
        windowTitle: targetWin.title,
        maxElements: 120,
        maxDepth: 6,
      });
      const hitEl = matchUiElement(tree.elements ?? [], anchor);
      if (hitEl) {
        const cx = Math.round(hitEl.x + hitEl.width / 2);
        const cy = Math.round(hitEl.y + hitEl.height / 2);
        const clickRes = await params.bridge.click({ x: cx, y: cy, button, clicks });
        const durationMs = Date.now() - startedAt;
        if (!params.skipRecordOutcome) {
          params.library.recordOutcome({
            bookId: anchorBook.bookId,
            kind: "anchor",
            idOrKey: anchor.key,
            ok: clickRes.ok,
            durationMs,
          });
        }
        return {
          ok: clickRes.ok,
          bookId: anchorBook.bookId,
          anchorKey: anchor.key,
          resolvedBy: "uia",
          clickedAt: { x: cx, y: cy },
          matchedWindow: {
            title: targetWin.title,
            processName: targetWin.processName,
            x: targetWin.x,
            y: targetWin.y,
            width: targetWin.width,
            height: targetWin.height,
          },
          matchedElement: {
            controlType: hitEl.controlType,
            name: hitEl.name,
            ...(hitEl.automationId ? { automationId: hitEl.automationId } : {}),
          },
          durationMs,
          ...(clickRes.error ? { error: clickRes.error } : {}),
        };
      }
    } catch {
      /* UIA 不可用或超时，平滑降级到窗口归一化相对坐标 */
    }
  }

  // Priority 2: 窗口归一化相对坐标 (rx, ry) → 实时像素反算
  if (typeof anchor.rx === "number" && typeof anchor.ry === "number") {
    const cx = Math.round(targetWin.x + anchor.rx * targetWin.width);
    const cy = Math.round(targetWin.y + anchor.ry * targetWin.height);
    const clickRes = await params.bridge.click({ x: cx, y: cy, button, clicks });
    const durationMs = Date.now() - startedAt;
    if (!params.skipRecordOutcome) {
      params.library.recordOutcome({
        bookId: anchorBook.bookId,
        kind: "anchor",
        idOrKey: anchor.key,
        ok: clickRes.ok,
        durationMs,
      });
    }
    return {
      ok: clickRes.ok,
      bookId: anchorBook.bookId,
      anchorKey: anchor.key,
      resolvedBy: "relative_ratio",
      clickedAt: { x: cx, y: cy },
      matchedWindow: {
        title: targetWin.title,
        processName: targetWin.processName,
        x: targetWin.x,
        y: targetWin.y,
        width: targetWin.width,
        height: targetWin.height,
      },
      durationMs,
      ...(clickRes.error ? { error: clickRes.error } : {}),
    };
  }

  const durationMs = Date.now() - startedAt;
  if (!params.skipRecordOutcome) {
    params.library.recordOutcome({ bookId: anchorBook.bookId, kind: "anchor", idOrKey: anchor.key, ok: false, durationMs });
  }
  return {
    ok: false,
    bookId: anchorBook.bookId,
    anchorKey: anchor.key,
    durationMs,
    error: "anchor_unresolvable: UIA 未匹配且缺少归一化相对坐标 (rx, ry)",
    recoveryHint: "请用 desktop_observe 观察当前界面并点击成功后，调 kb_record 补充该锚点的 (rx, ry) 或新 UIA 特征。",
  };
}

/**
 * 单次高速确定性执行 L2 多步动作配方（快捷键 + 锚点点击 + 文本输入 + 窗口验真）。
 * 任意一步失败立即中止、记录统计，并返回失败步诊断信息供操控师视觉兜底与原地校准。
 */
export async function executeActionRecipe(params: {
  library: KnowledgeLibraryPort;
  bridge: DesktopBridge | undefined;
  settings: DesktopControlSettings | undefined;
  windowScope?: string;
  bookId: string;
  recipeIdOrKey: string;
  /** 可选文本参数插槽，替换 type 步骤中的 {{param}} 占位符（如 {{filename}}）。 */
  vars?: Record<string, string>;
}): Promise<RecipeExecutionResult> {
  const startedAt = Date.now();
  const book = params.library.getFullBook(params.bookId);
  if (!book) {
    return {
      ok: false,
      bookId: params.bookId,
      recipeKey: params.recipeIdOrKey,
      completedSteps: 0,
      totalSteps: 0,
      durationMs: Date.now() - startedAt,
      traces: [],
      error: `book_not_found: 未找到知识书「${params.bookId}」`,
    };
  }
  const needle = params.recipeIdOrKey.trim().toLowerCase();
  const recipe: ActionRecipeEntry | undefined = book.recipes.find(
    (r) => r.id.toLowerCase() === needle || r.key.toLowerCase() === needle,
  );
  if (!recipe) {
    return {
      ok: false,
      bookId: book.bookId,
      recipeKey: params.recipeIdOrKey,
      completedSteps: 0,
      totalSteps: 0,
      durationMs: Date.now() - startedAt,
      traces: [],
      error: `recipe_not_found: 知识书「${book.bookId}」中不存在配方「${params.recipeIdOrKey}」`,
    };
  }

  const scope = params.windowScope?.trim() || params.settings?.defaultWindowScope?.trim() || "";
  const baseErr = checkDesktopGuard(params.bridge, params.settings, scope);
  if (baseErr || !params.bridge) {
    return {
      ok: false,
      bookId: book.bookId,
      recipeKey: recipe.key,
      completedSteps: 0,
      totalSteps: recipe.steps.length,
      durationMs: Date.now() - startedAt,
      traces: [],
      error: baseErr ?? "desktop_bridge_unavailable",
      ...(recipe.fallbackHint ? { fallbackHint: recipe.fallbackHint } : {}),
    };
  }

  const interpolate = (text: string): string => {
    if (!params.vars) return text;
    return text.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_, k: string) => params.vars?.[k] ?? `{{${k}}}`);
  };

  const traces: RecipeStepTrace[] = [];
  let activeWin: DesktopWindowInfo | null = null;

  for (let i = 0; i < recipe.steps.length; i += 1) {
    const step = recipe.steps[i]!;
    const stepStart = Date.now();
    const guardErr = checkDesktopGuard(params.bridge, params.settings, scope);
    if (guardErr) {
      traces.push({ index: i, action: step.action, ok: false, durationMs: Date.now() - stepStart, error: guardErr });
      const totalMs = Date.now() - startedAt;
      params.library.recordOutcome({ bookId: book.bookId, kind: "recipe", idOrKey: recipe.key, ok: false, durationMs: totalMs });
      return {
        ok: false,
        bookId: book.bookId,
        recipeKey: recipe.key,
        completedSteps: i,
        totalSteps: recipe.steps.length,
        durationMs: totalMs,
        traces,
        failedStepIndex: i,
        error: guardErr,
        ...(recipe.fallbackHint ? { fallbackHint: recipe.fallbackHint } : {}),
      };
    }

    try {
      if (step.action === "focus_window") {
        const res = await params.bridge.focusWindow(interpolate(step.windowQuery));
        if (!res.ok) throw new Error(res.error || `无法聚焦窗口「${step.windowQuery}」`);
        if (res.window) {
          const scopeErr = checkDesktopGuard(params.bridge, params.settings, scope, res.window);
          if (scopeErr) throw new Error(scopeErr);
          activeWin = res.window;
        }
        traces.push({ index: i, action: step.action, ok: true, durationMs: Date.now() - stepStart, detail: res.window?.title ?? step.windowQuery });
        continue;
      }

      if (step.action === "hotkey") {
        const res = await params.bridge.hotkey(step.keys);
        if (!res.ok) throw new Error(res.error || `快捷键 ${step.keys.join("+")} 执行失败`);
        traces.push({ index: i, action: step.action, ok: true, durationMs: Date.now() - stepStart, detail: step.keys.join("+") });
        continue;
      }

      if (step.action === "click_anchor") {
        const res = await executeAnchorClick({
          library: params.library,
          bridge: params.bridge,
          settings: params.settings,
          ...(scope ? { windowScope: scope } : {}),
          bookId: book.bookId,
          anchorIdOrKey: step.anchorKey,
          ...(step.button ? { button: step.button } : {}),
          ...(step.clicks ? { clicks: step.clicks } : {}),
        });
        if (!res.ok) throw new Error(res.error || `锚点 ${step.anchorKey} 点击失败`);
        if (res.matchedWindow) {
          activeWin = {
            handle: (activeWin as DesktopWindowInfo | null)?.handle ?? "",
            title: res.matchedWindow.title,
            processName: res.matchedWindow.processName,
            pid: (activeWin as DesktopWindowInfo | null)?.pid ?? 0,
            x: res.matchedWindow.x,
            y: res.matchedWindow.y,
            width: res.matchedWindow.width,
            height: res.matchedWindow.height,
            isForeground: true,
            isMinimized: false,
          };
        }
        traces.push({
          index: i,
          action: step.action,
          ok: true,
          durationMs: Date.now() - stepStart,
          detail: `${step.anchorKey} (${res.resolvedBy} @ ${res.clickedAt?.x},${res.clickedAt?.y})`,
        });
        continue;
      }

      if (step.action === "click_ratio") {
        const win: DesktopWindowInfo | null =
          (step.windowQuery
            ? await resolveTargetWindow(params.bridge, { windowQuery: interpolate(step.windowQuery), ...(scope ? { scope } : {}) })
            : activeWin) ??
          (await resolveTargetWindow(params.bridge, {
            ...(recipe.windowTitlePattern ? { windowQuery: recipe.windowTitlePattern } : {}),
            ...(recipe.processName || book.appProcess ? { processName: recipe.processName || book.appProcess } : {}),
            ...(scope ? { scope } : {}),
          }));
        if (!win) throw new Error("未找到目标窗口以换算相对坐标");
        activeWin = win;
        const cx = Math.round(win.x + step.rx * win.width);
        const cy = Math.round(win.y + step.ry * win.height);
        const res = await params.bridge.click({
          x: cx,
          y: cy,
          ...(step.button ? { button: step.button } : {}),
          ...(step.clicks ? { clicks: step.clicks } : {}),
        });
        if (!res.ok) throw new Error(res.error || "相对坐标点击失败");
        traces.push({ index: i, action: step.action, ok: true, durationMs: Date.now() - stepStart, detail: `(${cx},${cy})` });
        continue;
      }

      if (step.action === "type") {
        const text = interpolate(step.text);
        const res = await params.bridge.typeText(text);
        if (!res.ok) throw new Error(res.error || "文本输入失败");
        traces.push({ index: i, action: step.action, ok: true, durationMs: Date.now() - stepStart, detail: `${text.length} chars` });
        continue;
      }

      if (step.action === "scroll") {
        let sx: number | undefined;
        let sy: number | undefined;
        if (typeof step.rx === "number" && typeof step.ry === "number" && activeWin) {
          sx = Math.round(activeWin.x + step.rx * activeWin.width);
          sy = Math.round(activeWin.y + step.ry * activeWin.height);
        }
        const res = await params.bridge.scroll({ delta: step.delta, ...(sx !== undefined ? { x: sx } : {}), ...(sy !== undefined ? { y: sy } : {}) });
        if (!res.ok) throw new Error(res.error || "滚轮操作失败");
        traces.push({ index: i, action: step.action, ok: true, durationMs: Date.now() - stepStart, detail: `delta=${step.delta}` });
        continue;
      }

      if (step.action === "wait_stable") {
        if (params.bridge.waitForVisualStability) {
          await params.bridge.waitForVisualStability({
            ...(activeWin?.title ? { windowTitle: activeWin.title } : {}),
            timeoutMs: step.timeoutMs ?? 2000,
          });
        } else {
          await new Promise((r) => setTimeout(r, Math.min(step.timeoutMs ?? 250, 300)));
        }
        traces.push({ index: i, action: step.action, ok: true, durationMs: Date.now() - stepStart });
        continue;
      }

      if (step.action === "wait_change") {
        if (params.bridge.waitForVisualStability) {
          await params.bridge.waitForVisualStability({
            ...(activeWin?.title ? { windowTitle: activeWin.title } : {}),
            timeoutMs: step.timeoutMs ?? 1500,
          });
        } else {
          await new Promise((r) => setTimeout(r, Math.min(step.timeoutMs ?? 150, 250)));
        }
        traces.push({ index: i, action: step.action, ok: true, durationMs: Date.now() - stepStart });
        continue;
      }

      if (step.action === "verify_window") {
        const win = await resolveTargetWindow(params.bridge, {
          ...(step.expectTitleContains ? { windowQuery: interpolate(step.expectTitleContains) } : {}),
          ...(step.expectProcess ? { processName: interpolate(step.expectProcess) } : {}),
          ...(scope ? { scope } : {}),
        });
        if (!win) {
          throw new Error(
            `verify_window_failed: 未检测到预期窗口 (title~="${step.expectTitleContains ?? "*"}", process~="${step.expectProcess ?? "*"}")`,
          );
        }
        activeWin = win;
        traces.push({ index: i, action: step.action, ok: true, durationMs: Date.now() - stepStart, detail: win.title });
        continue;
      }

      if (step.action === "sleep") {
        const ms = Math.min(5000, Math.max(0, Math.round(step.ms)));
        await new Promise((r) => setTimeout(r, ms));
        traces.push({ index: i, action: step.action, ok: true, durationMs: Date.now() - stepStart, detail: `${ms}ms` });
        continue;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      traces.push({ index: i, action: step.action, ok: false, durationMs: Date.now() - stepStart, error: msg });
      const totalMs = Date.now() - startedAt;
      params.library.recordOutcome({ bookId: book.bookId, kind: "recipe", idOrKey: recipe.key, ok: false, durationMs: totalMs });
      return {
        ok: false,
        bookId: book.bookId,
        recipeKey: recipe.key,
        completedSteps: i,
        totalSteps: recipe.steps.length,
        durationMs: totalMs,
        traces,
        failedStepIndex: i,
        error: msg,
        ...(recipe.fallbackHint ? { fallbackHint: recipe.fallbackHint } : {}),
      };
    }
  }

  const totalMs = Date.now() - startedAt;
  params.library.recordOutcome({ bookId: book.bookId, kind: "recipe", idOrKey: recipe.key, ok: true, durationMs: totalMs });
  return {
    ok: true,
    bookId: book.bookId,
    recipeKey: recipe.key,
    completedSteps: recipe.steps.length,
    totalSteps: recipe.steps.length,
    durationMs: totalMs,
    traces,
  };
}

/**
 * 构建全局知识图书馆渐进披露工具集（含可选的高速桌面操控执行器）。
 */
export function buildKnowledgeLibraryTools(ctx: KnowledgeToolsContext): ToolDefinition[] {
  const promptFor = (toolId: string, fallback: string): string =>
    resolveEffectiveToolAiPrompt({
      toolKey: toolId,
      defaultPrompt: fallback,
      ...(ctx.globalToolOverrides ? { globalOverrides: ctx.globalToolOverrides } : {}),
      ...(ctx.nodeToolOverrides ? { nodeOverrides: ctx.nodeToolOverrides } : {}),
    });

  const tools: ToolDefinition[] = [
    defineTool({
      name: "kb_catalog",
      label: "知识图书馆总目",
      description: promptFor(
        "kb_catalog",
        "Level-1 catalog of the Global Knowledge Library. Lists books (title, appProcess, counts) without full bodies.",
      ),
      parameters: Type.Object({
        domain: Type.Optional(Type.String({ description: "Optional domain filter (e.g. software, workflow)" })),
        appProcess: Type.Optional(Type.String({ description: "Optional process/app name filter (e.g. blender, chrome)" })),
        query: Type.Optional(Type.String({ description: "Optional keyword filter" })),
      }),
      async execute(_toolCallId, params) {
        const books = ctx.library.listCatalog({
          ...(params.domain ? { domain: params.domain } : {}),
          ...(params.appProcess ? { appProcess: params.appProcess } : {}),
          ...(params.query ? { query: params.query } : {}),
        });
        return jsonToolResult({ ok: true, level: 1, totalBooks: books.length, books });
      },
    }),

    defineTool({
      name: "kb_open_book",
      label: "翻看知识书目录",
      description: promptFor(
        "kb_open_book",
        "Level-2 table of contents of one book. Returns compact keys, titles, window patterns, and success rates.",
      ),
      parameters: Type.Object({
        bookId: Type.String({ description: "Target bookId from kb_catalog" }),
        kind: Type.Optional(Type.Union([Type.Literal("anchor"), Type.Literal("recipe"), Type.Literal("rule")])),
        windowTitle: Type.Optional(Type.String({ description: "Current active window title to prioritize matching entries" })),
      }),
      async execute(_toolCallId, params) {
        const toc = ctx.library.openBook(params.bookId, {
          ...(params.kind ? { kind: params.kind } : {}),
          ...(params.windowTitle ? { windowTitle: params.windowTitle } : {}),
        });
        if (!toc) return jsonToolResult({ ok: false, error: `book_not_found: ${params.bookId}` });
        return jsonToolResult({ ok: true, level: 2, ...toc });
      },
    }),

    defineTool({
      name: "kb_search",
      label: "跨书检索索引",
      description: promptFor(
        "kb_search",
        "Cross-book search returning compact index pointers (bookId, key, title, health). Read details via kb_read_entry.",
      ),
      parameters: Type.Object({
        query: Type.String({ description: "Search keywords (app, UI element, task, or error)" }),
        bookId: Type.Optional(Type.String()),
        kind: Type.Optional(Type.Union([Type.Literal("anchor"), Type.Literal("recipe"), Type.Literal("rule")])),
        appProcess: Type.Optional(Type.String()),
        limit: Type.Optional(Type.Number()),
      }),
      async execute(_toolCallId, params) {
        const hits = ctx.library.search(params.query, {
          ...(params.bookId ? { bookId: params.bookId } : {}),
          ...(params.kind ? { kind: params.kind } : {}),
          ...(params.appProcess ? { appProcess: params.appProcess } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        });
        return jsonToolResult({ ok: true, level: 2, count: hits.length, hits });
      },
    }),

    defineTool({
      name: "kb_read_entry",
      label: "读取知识正文",
      description: promptFor(
        "kb_read_entry",
        "Level-3 fetch full details for specific entry IDs or keys inside a book.",
      ),
      parameters: Type.Object({
        bookId: Type.String({ description: "Target bookId" }),
        idsOrKeys: Type.Array(Type.String(), { minItems: 1, description: "List of entry IDs or semantic keys to read" }),
      }),
      async execute(_toolCallId, params) {
        const res = ctx.library.readEntries(params.bookId, params.idsOrKeys);
        if (!res) return jsonToolResult({ ok: false, error: `book_not_found: ${params.bookId}` });
        return jsonToolResult({ ok: true, level: 3, ...res });
      },
    }),
  ];

  if (!ctx.readOnly) {
    tools.push(
      defineTool({
        name: "kb_record",
        label: "动态记录知识",
        description: promptFor(
          "kb_record",
          "Dynamically create or recalibrate a book, L1 UI anchor, L2 action recipe, or L3 rule in the Global Knowledge Library (no human approval needed). Same key updates in place.",
        ),
        parameters: Type.Object({
          kind: Type.Union([
            Type.Literal("book"),
            Type.Literal("anchor"),
            Type.Literal("recipe"),
            Type.Literal("rule"),
          ]),
          bookId: Type.String({ description: "Book slug/ID (auto-created if missing)" }),
          title: Type.String({ description: "Book or entry title" }),
          key: Type.Optional(Type.String({ description: "Stable semantic key for in-place recalibration" })),
          domain: Type.Optional(Type.String()),
          appProcess: Type.Optional(Type.String()),
          windowTitlePattern: Type.Optional(Type.String()),
          summary: Type.Optional(Type.String()),
          // L1 Anchor fields
          uiRole: Type.Optional(Type.String()),
          uiName: Type.Optional(Type.String()),
          automationId: Type.Optional(Type.String()),
          rx: Type.Optional(Type.Number({ description: "Normalized X ratio inside target window (0..1)" })),
          ry: Type.Optional(Type.Number({ description: "Normalized Y ratio inside target window (0..1)" })),
          defaultButton: Type.Optional(Type.Union([Type.Literal("left"), Type.Literal("right"), Type.Literal("middle")])),
          defaultClicks: Type.Optional(Type.Number()),
          notes: Type.Optional(Type.String()),
          // L2 Recipe fields
          goal: Type.Optional(Type.String()),
          preconditions: Type.Optional(Type.Array(Type.String())),
          steps: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
          fallbackHint: Type.Optional(Type.String()),
          // L3 Rule fields
          content: Type.Optional(Type.String()),
          avoidRule: Type.Optional(Type.String()),
          appliesTo: Type.Optional(Type.String()),
          tags: Type.Optional(Type.Array(Type.String())),
        }),
        async execute(_toolCallId, params) {
          if (params.kind === "book") {
            const meta = ctx.library.upsertBook({
              bookId: params.bookId,
              title: params.title,
              ...(params.domain ? { domain: params.domain } : {}),
              ...(params.appProcess ? { appProcess: params.appProcess } : {}),
              ...(params.windowTitlePattern ? { windowTitlePattern: params.windowTitlePattern } : {}),
              ...(params.summary ? { summary: params.summary } : {}),
              ...(params.tags ? { tags: params.tags } : {}),
            });
            return jsonToolResult({ ok: true, kind: "book", book: meta });
          }

          if (params.kind === "anchor") {
            const res = ctx.library.upsertEntry({
              kind: "anchor",
              bookId: params.bookId,
              title: params.title,
              ...(params.key ? { key: params.key } : {}),
              ...(params.appProcess ? { processName: params.appProcess } : {}),
              ...(params.windowTitlePattern ? { windowTitlePattern: params.windowTitlePattern } : {}),
              ...(params.uiRole ? { uiRole: params.uiRole } : {}),
              ...(params.uiName ? { uiName: params.uiName } : {}),
              ...(params.automationId ? { automationId: params.automationId } : {}),
              ...(params.rx !== undefined ? { rx: params.rx } : {}),
              ...(params.ry !== undefined ? { ry: params.ry } : {}),
              ...(params.defaultButton ? { defaultButton: params.defaultButton } : {}),
              ...(params.defaultClicks !== undefined ? { defaultClicks: params.defaultClicks } : {}),
              ...(params.notes ? { notes: params.notes } : {}),
              ...(params.tags ? { tags: params.tags } : {}),
              ...(ctx.agentLabel ? { updatedBy: ctx.agentLabel } : {}),
            });
            return jsonToolResult({ ok: true, ...res });
          }

          if (params.kind === "recipe") {
            const res = ctx.library.upsertEntry({
              kind: "recipe",
              bookId: params.bookId,
              title: params.title,
              goal: params.goal || params.title,
              ...(params.key ? { key: params.key } : {}),
              ...(params.appProcess ? { processName: params.appProcess } : {}),
              ...(params.windowTitlePattern ? { windowTitlePattern: params.windowTitlePattern } : {}),
              ...(params.preconditions ? { preconditions: params.preconditions } : {}),
              steps: (params.steps ?? []) as unknown as RecipeStep[],
              ...(params.fallbackHint ? { fallbackHint: params.fallbackHint } : {}),
              ...(params.tags ? { tags: params.tags } : {}),
              ...(ctx.agentLabel ? { updatedBy: ctx.agentLabel } : {}),
            });
            return jsonToolResult({ ok: true, ...res });
          }

          const res = ctx.library.upsertEntry({
            kind: "rule",
            bookId: params.bookId,
            title: params.title,
            content: params.content || params.summary || params.title,
            ...(params.key ? { key: params.key } : {}),
            ...(params.avoidRule ? { avoidRule: params.avoidRule } : {}),
            ...(params.appliesTo ? { appliesTo: params.appliesTo } : {}),
            ...(params.tags ? { tags: params.tags } : {}),
            ...(ctx.agentLabel ? { updatedBy: ctx.agentLabel } : {}),
          });
          return jsonToolResult({ ok: true, ...res });
        },
      }),
    );

    if (ctx.enableDesktopExecution && ctx.desktopBridge) {
      tools.push(
        defineTool({
          name: "kb_click_anchor",
          label: "高速锚点点击",
          description: promptFor(
            "kb_click_anchor",
            "High-speed click on a recorded L1 UI anchor (UIA match first, then normalized window rx/ry). Auto-updates success stats.",
          ),
          parameters: Type.Object({
            bookId: Type.String(),
            anchorIdOrKey: Type.String({ description: "Anchor ID or semantic key" }),
            windowQuery: Type.Optional(Type.String({ description: "Optional override window title query" })),
            button: Type.Optional(Type.Union([Type.Literal("left"), Type.Literal("right"), Type.Literal("middle")])),
            clicks: Type.Optional(Type.Number()),
          }),
          async execute(_toolCallId, params) {
            const res = await executeAnchorClick({
              library: ctx.library,
              bridge: ctx.desktopBridge,
              settings: ctx.getDesktopSettings?.(),
              ...(ctx.desktopConfig?.windowScope ? { windowScope: ctx.desktopConfig.windowScope } : {}),
              bookId: params.bookId,
              anchorIdOrKey: params.anchorIdOrKey,
              ...(params.windowQuery ? { windowQuery: params.windowQuery } : {}),
              ...(params.button ? { button: params.button } : {}),
              ...(params.clicks !== undefined ? { clicks: params.clicks } : {}),
            });
            return jsonToolResult(res as unknown as Record<string, unknown>);
          },
        }),

        defineTool({
          name: "kb_run_recipe",
          label: "高速执行配方",
          description: promptFor(
            "kb_run_recipe",
            "Deterministically execute a multi-step L2 software control recipe in one fast call (focus, hotkeys, anchor clicks, typing, verification).",
          ),
          parameters: Type.Object({
            bookId: Type.String(),
            recipeIdOrKey: Type.String({ description: "Recipe ID or semantic key" }),
            vars: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Optional {{var}} substitutions for type steps" })),
          }),
          async execute(_toolCallId, params) {
            const res = await executeActionRecipe({
              library: ctx.library,
              bridge: ctx.desktopBridge,
              settings: ctx.getDesktopSettings?.(),
              ...(ctx.desktopConfig?.windowScope ? { windowScope: ctx.desktopConfig.windowScope } : {}),
              bookId: params.bookId,
              recipeIdOrKey: params.recipeIdOrKey,
              ...(params.vars ? { vars: params.vars } : {}),
            });
            return jsonToolResult(res as unknown as Record<string, unknown>);
          },
        }),
      );
    }
  }

  return tools;
}
