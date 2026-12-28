/**
 * 零静默异常看门狗（TB-01 至 TB-04，Stage 0B / D-29 · Cycle 1 T03 强化版）。
 *
 * - TB-01：零未捕获前端异常（pageerror / console.error / crash / React ErrorBoundary，含页内 MutationObserver 瞬时捕获）；
 * - TB-02：零非预期 HTTP >= 400、requestfailed、HTTP 200 `/rpc` error 载荷、以及页面瞬时/终态裸内部错误串；
 * - TB-03：零死按钮（clickAndVerifyReaction — 彻底封堵 activeElement 焦点漏洞，要求真实语义状态变化或 RPC+verify）
 *          与双击连点重入防护（doubleClickReentryGuard — delta === 0 判死按钮，delta > maxWrites 判重入违背）；
 * - TB-04：真实 F5 硬刷新与状态核验（reloadAndVerify，刷新前自动回收瞬时 DOM 异常）。
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ConsoleMessage, Locator, Page, Request, Response } from "playwright-core";

export interface WatchdogViolation {
  detector: "TB-01" | "TB-02" | "TB-03" | "TB-04";
  kind:
    | "pageerror"
    | "console_error"
    | "page_crash"
    | "error_boundary"
    | "http_error"
    | "request_failed"
    | "rpc_error"
    | "raw_internal_error"
    | "dead_button"
    | "reentry_violation"
    | "reload_mismatch"
    | "expected_error_unmatched";
  message: string;
  url?: string;
  status?: number;
  timestamp: number;
}

export interface PageWatchdogOptions {
  /** 失败截图输出目录（可选）。 */
  screenshotDir?: string;
  /** 忽略匹配的 console.error / pageerror 文本（极少数浏览器环境噪声）。 */
  ignoreConsolePatterns?: RegExp[];
  /** 允许的 HTTP >= 400 / requestfailed URL 模式（默认空，保持严格）。 */
  ignoreHttpUrlPatterns?: RegExp[];
  /** 页面可见文本中禁止暴露的裸内部错误串。 */
  rawInternalErrorPatterns?: RegExp[];
}

export interface ExpectedErrorOptions {
  /** 可选：仅豁免消息匹配此正则的预期错误；不匹配的其他真实错误仍会被捕获！ */
  match?: RegExp;
  /** 若设为 true，则块结束时若未捕获到任何匹配的预期错误则报错。 */
  requireMatch?: boolean;
}

export interface WatchdogSummary {
  tb01Count: number;
  tb02Count: number;
  tb03Count: number;
  tb04Count: number;
  totalViolations: number;
  clicksVerified: number;
  reloadsVerified: number;
  expectedErrorsMatched: number;
  screenshots: string[];
  violations: WatchdogViolation[];
}

const DEFAULT_RAW_ERROR_PATTERNS: RegExp[] = [
  /\bENOENT\b/,
  /\bECONNREFUSED\b/,
  /\bnode_failed\b/,
  /\bEACCES\b/,
  /\bEPERM\b/,
  /\bTypeError:/,
  /\bReferenceError:/,
  /Cannot read properties/,
  /\[object Object\]/,
  /\bHTTP 500\b/,
  /\bat\s+[A-Za-z0-9_$.<>]+\s+\([^)]+:\d+:\d+\)/,
];

export interface ClickReactionOptions {
  label: string;
  /** 自定义验证回调（返回 true 或不抛错即认为产生真实 UI/状态反应）。 */
  verify?: () => Promise<boolean | void> | boolean | void;
  /** 期望完成的 RPC 方法名（如 `"workspace.create_graph"`）；若同时提供 `verify`，两者均须满足！ */
  expectRpcMethod?: string;
  /** 等待反应超时（默认 5_000ms）。 */
  timeoutMs?: number;
}

export interface DoubleClickGuardOptions {
  label: string;
  /** 统计本次双击窗口内实际发出的写请求次数（如 RPC 拦截或故障桩请求数）。 */
  countWrites: () => number | Promise<number>;
  /** 允许的最大写请求数（默认 1）。 */
  maxWrites?: number;
  /** 两次点击后等待在途请求收敛时间（默认 400ms）。 */
  settleMs?: number;
  /** 可选：断言在途期间按钮进入 disabled 或 aria-busy="true"。 */
  expectDisabledDuringFlight?: boolean;
}

interface ExpectedErrorScope {
  match?: RegExp;
  matchedCount: number;
  matchedMessages: string[];
}

interface TransientDomHit {
  kind: "error_boundary" | "raw_internal_error";
  message: string;
  at: number;
  duringExpected?: boolean;
}

const TRANSIENT_OBSERVER_INIT_FN = (patternSources: Array<{ source: string; flags: string }>) => {
  const g = globalThis as Record<string, any>;
  if (g.__calciteWatchdogObserverInstalled) return;
  g.__calciteWatchdogObserverInstalled = true;
  g.__calciteWatchdogTransientHits = [] as Array<{
    kind: "error_boundary" | "raw_internal_error";
    message: string;
    at: number;
    duringExpected: boolean;
  }>;
  g.__calciteWatchdogExpectedDepth = 0;
  const seenKeys = new Set<string>();
  const rawRegexes = patternSources.map((p) => new RegExp(p.source, p.flags));
  const ebSelector = '[data-testid="app-error-boundary"], [data-testid="pane-error-boundary"], .calcite-error-boundary';

  const isVisibleEl = (el: any): boolean => {
    if (!el || el.nodeType !== 1) return false;
    try {
      const st = g.window.getComputedStyle(el);
      return st.display !== "none" && st.visibility !== "hidden" && Number(st.opacity) !== 0;
    } catch {
      return false;
    }
  };

  const recordHit = (kind: "error_boundary" | "raw_internal_error", message: string): void => {
    const key = `${kind}:${message}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    g.__calciteWatchdogTransientHits.push({
      kind,
      message,
      at: Date.now(),
      duringExpected: Number(g.__calciteWatchdogExpectedDepth || 0) > 0,
    });
  };

  const scanElement = (el: any): void => {
    if (!el || el.nodeType !== 1) return;
    const tag = String(el.tagName || "").toUpperCase();
    if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEXTAREA" || tag === "INPUT") return;

    if (el.matches?.(ebSelector) && isVisibleEl(el)) {
      const txt = String(el.textContent ?? "").trim().slice(0, 240);
      recordHit("error_boundary", `检测到瞬时 React ErrorBoundary 降级界面：${txt || "(empty)"}`);
    }
    const nestedEbs = el.querySelectorAll?.(ebSelector);
    if (nestedEbs) {
      for (const eb of Array.from(nestedEbs) as any[]) {
        if (isVisibleEl(eb)) {
          const txt = String(eb.textContent ?? "").trim().slice(0, 240);
          recordHit("error_boundary", `检测到瞬时 React ErrorBoundary 降级界面：${txt || "(empty)"}`);
        }
      }
    }

    if (!isVisibleEl(el)) return;
    // Skip code editor internals where user-authored code may live
    if (el.closest?.(".cm-content, .xterm")) return;
    const text = String(el.innerText ?? el.textContent ?? "");
    if (!text || text.length > 20_000) return;
    for (const re of rawRegexes) {
      const m = re.exec(text);
      if (m) {
        const start = Math.max(0, m.index - 24);
        const end = Math.min(text.length, m.index + m[0].length + 40);
        const snippet = text.slice(start, end).replace(/\s+/g, " ").trim();
        recordHit("raw_internal_error", `瞬时 DOM 暴露裸内部错误串：${m[0]}（上下文："${snippet}"）`);
      }
    }
  };

  const installObserver = (): void => {
    const root = g.document?.documentElement;
    if (!root || typeof g.MutationObserver !== "function") return;
    const observer = new g.MutationObserver((mutations: any[]) => {
      for (const mut of mutations) {
        if (mut.type === "childList") {
          for (const node of Array.from(mut.addedNodes ?? []) as any[]) {
            if (node.nodeType === 1) scanElement(node);
            else if (node.nodeType === 3 && node.parentElement) scanElement(node.parentElement);
          }
        } else if (mut.type === "characterData" && mut.target?.parentElement) {
          scanElement(mut.target.parentElement);
        } else if (mut.type === "attributes" && mut.target?.nodeType === 1) {
          scanElement(mut.target);
        }
      }
    });
    observer.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["class", "style", "data-testid", "role"],
    });
  };

  if (g.document?.readyState === "loading") {
    g.document.addEventListener("DOMContentLoaded", installObserver, { once: true });
  } else {
    installObserver();
  }
};

export class PageWatchdog {
  private readonly page: Page;
  private readonly opts: PageWatchdogOptions;
  private readonly rawPatterns: RegExp[];
  private readonly violations: WatchdogViolation[] = [];
  private readonly screenshots: string[] = [];
  private readonly rpcRequestsSeen: string[] = [];
  private readonly rpcResponsesSeen: string[] = [];
  private readonly expectedScopes: ExpectedErrorScope[] = [];
  private readonly pendingResponseChecks = new Set<Promise<void>>();
  private readonly seenTransientViolationKeys = new Set<string>();
  private clicksVerified = 0;
  private reloadsVerified = 0;
  private expectedErrorsMatched = 0;
  private reloading = false;
  private disposed = false;

  private readonly onPageError: (err: Error) => void;
  private readonly onConsole: (msg: ConsoleMessage) => void;
  private readonly onResponse: (res: Response) => void;
  private readonly onRequestFailed: (req: Request) => void;
  private readonly onCrash: () => void;

  constructor(page: Page, opts: PageWatchdogOptions = {}) {
    this.page = page;
    this.opts = opts;
    this.rawPatterns = opts.rawInternalErrorPatterns ?? DEFAULT_RAW_ERROR_PATTERNS;

    const serializedPatterns = this.rawPatterns.map((re) => ({ source: re.source, flags: re.flags.replace(/g/g, "") }));
    void this.page.addInitScript(TRANSIENT_OBSERVER_INIT_FN, serializedPatterns).catch(() => {});
    // 若页面已加载，也立即挂载页内观察器
    void this.page.evaluate(TRANSIENT_OBSERVER_INIT_FN, serializedPatterns).catch(() => {});

    this.onPageError = (err) => {
      const msg = err.stack ?? err.message ?? String(err);
      if (this.matchesIgnoreConsole(msg)) return;
      if (this.tryConsumeExpectedError(msg)) return;
      this.violations.push({
        detector: "TB-01",
        kind: "pageerror",
        message: msg,
        timestamp: Date.now(),
      });
    };

    this.onConsole = (msg) => {
      if (msg.type() !== "error") return;
      const text = msg.text();
      if (this.matchesIgnoreConsole(text)) return;
      if (this.tryConsumeExpectedError(text)) return;
      this.violations.push({
        detector: "TB-01",
        kind: "console_error",
        message: text,
        url: msg.location().url || undefined,
        timestamp: Date.now(),
      });
    };

    this.onCrash = () => {
      const msg = "浏览器渲染进程发生崩溃（page crash）";
      if (this.tryConsumeExpectedError(msg)) return;
      this.violations.push({
        detector: "TB-01",
        kind: "page_crash",
        message: msg,
        timestamp: Date.now(),
      });
    };

    this.onRequestFailed = (req) => {
      if (this.disposed) return;
      const url = req.url();
      const failureText = req.failure()?.errorText ?? "unknown_failure";
      if (/\/favicon\.ico(\?|$)/.test(url)) return;
      if (this.opts.ignoreHttpUrlPatterns?.some((re) => re.test(url))) return;
      // 仅忽略故意重载/导航或 SSE 事件流在页面切换/卸载时的正常 ERR_ABORTED
      const isAborted = /ERR_ABORTED|NS_BINDING_ABORTED|cancelled|canceled/i.test(failureText);
      if (isAborted && (this.reloading || /\/events\b/i.test(url))) return;
      const message = `Request failed (${failureText}): ${req.method()} ${url}`;
      if (this.tryConsumeExpectedError(message)) return;
      this.violations.push({
        detector: "TB-02",
        kind: "request_failed",
        message,
        url,
        timestamp: Date.now(),
      });
    };

    this.onResponse = (res) => {
      const url = res.url();
      const status = res.status();
      const isRpcPost = url.includes("/rpc") && res.request().method() === "POST";
      let rpcMethod: string | undefined;
      if (isRpcPost) {
        try {
          const post = res.request().postData();
          if (post) {
            const parsed = JSON.parse(post) as { method?: unknown };
            if (typeof parsed.method === "string") {
              rpcMethod = parsed.method;
              this.rpcRequestsSeen.push(parsed.method);
            }
          }
        } catch {
          /* ignore non-JSON rpc body */
        }
      }

      if (isRpcPost && status >= 200 && status < 300) {
        const inspectTask = (async () => {
          let payload: unknown = null;
          try {
            payload = await res.json();
          } catch {
            payload = null;
          }
          if (rpcMethod) {
            this.rpcResponsesSeen.push(rpcMethod);
          }
          if (payload && typeof payload === "object" && "error" in payload && (payload as { error?: unknown }).error) {
            const rpcErr = (payload as { error?: { code?: unknown; message?: unknown } }).error;
            const errMsg =
              rpcErr && typeof rpcErr === "object" && "message" in rpcErr
                ? String(rpcErr.message)
                : JSON.stringify(rpcErr);
            const fullMsg = `RPC ${rpcMethod ?? "unknown"} 返回错误载荷 (HTTP ${status}): ${errMsg}`;
            if (this.opts.ignoreHttpUrlPatterns?.some((re) => re.test(url))) return;
            if (this.tryConsumeExpectedError(fullMsg)) return;
            this.violations.push({
              detector: "TB-02",
              kind: "rpc_error",
              message: fullMsg,
              url,
              status,
              timestamp: Date.now(),
            });
          }
        })();
        this.pendingResponseChecks.add(inspectTask);
        void inspectTask.finally(() => {
          this.pendingResponseChecks.delete(inspectTask);
        });
        return;
      }

      if (status < 400) return;
      if (rpcMethod) {
        this.rpcResponsesSeen.push(rpcMethod);
      }
      if (this.opts.ignoreHttpUrlPatterns?.some((re) => re.test(url))) return;
      if (/\/favicon\.ico(\?|$)/.test(url) && status === 404) return;
      const msg = `HTTP ${status} ${res.request().method()} ${url}${rpcMethod ? ` [rpc:${rpcMethod}]` : ""}`;
      if (this.tryConsumeExpectedError(msg)) return;
      this.violations.push({
        detector: "TB-02",
        kind: "http_error",
        message: msg,
        url,
        status,
        timestamp: Date.now(),
      });
    };

    this.page.on("pageerror", this.onPageError);
    this.page.on("console", this.onConsole);
    this.page.on("response", this.onResponse);
    this.page.on("requestfailed", this.onRequestFailed);
    this.page.on("crash", this.onCrash);
  }

  private matchesIgnoreConsole(text: string): boolean {
    return Boolean(this.opts.ignoreConsolePatterns?.some((re) => re.test(text)));
  }

  private tryConsumeExpectedError(message: string): boolean {
    for (let i = this.expectedScopes.length - 1; i >= 0; i--) {
      const scope = this.expectedScopes[i]!;
      if (!scope.match || scope.match.test(message)) {
        scope.matchedCount++;
        scope.matchedMessages.push(message);
        this.expectedErrorsMatched++;
        return true;
      }
    }
    return false;
  }

  private async syncPageExpectedDepth(): Promise<void> {
    const depth = this.expectedScopes.length;
    await this.page
      .evaluate((d) => {
        const g = globalThis as Record<string, any>;
        g.__calciteWatchdogExpectedDepth = d;
      }, depth)
      .catch(() => {});
  }

  private async flushPendingResponseChecks(): Promise<void> {
    if (this.pendingResponseChecks.size === 0) return;
    await Promise.allSettled([...this.pendingResponseChecks]);
  }

  /** 回收页内 MutationObserver 捕获的瞬时 ErrorBoundary 与裸内部错误。 */
  async drainTransientDomHits(): Promise<TransientDomHit[]> {
    let hits: TransientDomHit[] = [];
    try {
      hits = await this.page.evaluate(() => {
        const g = globalThis as Record<string, any>;
        const list = Array.isArray(g.__calciteWatchdogTransientHits) ? g.__calciteWatchdogTransientHits : [];
        g.__calciteWatchdogTransientHits = [];
        return list as TransientDomHit[];
      });
    } catch {
      return [];
    }
    for (const hit of hits) {
      if (hit.duringExpected && this.tryConsumeExpectedError(hit.message)) continue;
      if (this.tryConsumeExpectedError(hit.message)) continue;
      const dedupeKey = `${hit.kind}:${hit.message}`;
      if (this.seenTransientViolationKeys.has(dedupeKey)) continue;
      this.seenTransientViolationKeys.add(dedupeKey);
      this.violations.push({
        detector: hit.kind === "error_boundary" ? "TB-01" : "TB-02",
        kind: hit.kind,
        message: hit.message,
        timestamp: hit.at || Date.now(),
      });
    }
    return hits;
  }

  /**
   * 局部豁免块：仅用于明确“故意触发报错”的对抗反例。
   * 支持 `opts.match` 精准限定豁免模式，未匹配的其他错误仍将被看门狗捕获；
   * 支持 `opts.requireMatch` 断言预期错误确实发生。
   */
  async allowExpectedError<T>(fn: () => Promise<T>, opts: ExpectedErrorOptions = {}): Promise<T> {
    await this.flushPendingResponseChecks();
    await this.drainTransientDomHits();
    const scope: ExpectedErrorScope = {
      match: opts.match,
      matchedCount: 0,
      matchedMessages: [],
    };
    this.expectedScopes.push(scope);
    await this.syncPageExpectedDepth();
    try {
      const result = await fn();
      await this.flushPendingResponseChecks();
      await this.drainTransientDomHits();
      if (opts.requireMatch && scope.matchedCount === 0) {
        const msg = `allowExpectedError 预期触发错误${opts.match ? ` (${opts.match})` : ""}，但实际未捕获到任何匹配错误`;
        this.violations.push({
          detector: "TB-02",
          kind: "expected_error_unmatched",
          message: msg,
          timestamp: Date.now(),
        });
        throw new Error(msg);
      }
      return result;
    } finally {
      const idx = this.expectedScopes.lastIndexOf(scope);
      if (idx >= 0) this.expectedScopes.splice(idx, 1);
      await this.syncPageExpectedDepth();
    }
  }

  /** TB-01：检测 React ErrorBoundary 降级界面（含瞬时记录回收）。 */
  async checkErrorBoundary(): Promise<string[]> {
    await this.drainTransientDomHits();
    const found = await this.page.evaluate(() => {
      const g = globalThis as Record<string, any>;
      const nodes = Array.from(
        g.document.querySelectorAll(
          '[data-testid="app-error-boundary"], [data-testid="pane-error-boundary"], .calcite-error-boundary',
        ),
      ) as any[];
      return nodes
        .filter((el) => {
          const style = g.window.getComputedStyle(el);
          return style.display !== "none" && style.visibility !== "hidden";
        })
        .map((el) => String(el.textContent ?? "").trim().slice(0, 240));
    });
    for (const text of found) {
      const msg = `检测到 React ErrorBoundary 降级界面：${text || "(empty)"}`;
      if (!this.tryConsumeExpectedError(msg)) {
        this.violations.push({
          detector: "TB-01",
          kind: "error_boundary",
          message: msg,
          timestamp: Date.now(),
        });
      }
    }
    return found;
  }

  /** TB-02：扫描页面可见文本是否泄露裸内部错误串（含瞬时记录回收）。 */
  async checkRawInternalErrors(): Promise<string[]> {
    await this.drainTransientDomHits();
    const bodyText = await this.page.evaluate(() => {
      const g = globalThis as Record<string, any>;
      return String(g.document.body?.innerText ?? "");
    });
    const hits: string[] = [];
    for (const re of this.rawPatterns) {
      const m = re.exec(bodyText);
      if (m) {
        const start = Math.max(0, m.index - 24);
        const end = Math.min(bodyText.length, m.index + m[0].length + 40);
        const snippet = bodyText.slice(start, end).replace(/\s+/g, " ").trim();
        hits.push(`${m[0]} => "${snippet}"`);
        const msg = `可见 DOM 暴露裸内部错误串：${m[0]}（上下文："${snippet}"）`;
        if (!this.tryConsumeExpectedError(msg)) {
          this.violations.push({
            detector: "TB-02",
            kind: "raw_internal_error",
            message: msg,
            timestamp: Date.now(),
          });
        }
      }
    }
    return hits;
  }

  private async captureSemanticSnapshot(): Promise<{
    url: string;
    dialogs: number;
    tabStates: string;
    structuralSig: string;
  }> {
    return this.page.evaluate(() => {
      const g = globalThis as Record<string, any>;
      const doc = g.document;
      const win = g.window;
      const isVisible = (el: any): boolean => {
        if (!el) return false;
        const st = win.getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const dialogEls = Array.from(
        doc.querySelectorAll(
          '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], .modal, [data-radix-popper-content-wrapper]',
        ),
      ).filter(isVisible);

      const tabStates = Array.from(doc.querySelectorAll('[role="tab"]'))
        .map((el: any) => `${el.getAttribute("data-testid") ?? ""}:${el.getAttribute("aria-selected") ?? ""}`)
        .join("|");

      const visiblePanels = Array.from(doc.querySelectorAll("[data-testid]"))
        .filter(isVisible)
        .map((el: any) => el.getAttribute("data-testid"))
        .slice(0, 120)
        .join(",");

      // Strip transient clock / relative-time ticks so unrelated time ticks never spoof a click reaction
      const rawText = String(doc.body?.innerText ?? "")
        .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, "<T>")
        .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/gi, "<D>")
        .replace(/\s+/g, " ")
        .trim();

      let hash = 2166136261;
      for (let i = 0; i < rawText.length; i++) {
        hash ^= rawText.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      return {
        url: String(g.location.href),
        dialogs: dialogEls.length,
        tabStates,
        structuralSig: `${doc.querySelectorAll("*").length}#${visiblePanels}#${hash >>> 0}`,
      };
    });
  }

  private async captureTargetState(locator: Locator): Promise<string> {
    try {
      return await locator.evaluate((el: any) => {
        const attrs = [
          "aria-selected",
          "aria-expanded",
          "aria-pressed",
          "aria-checked",
          "data-state",
          "data-active",
          "aria-current",
        ];
        const parts = attrs.map((a) => `${a}=${el.getAttribute(a) ?? ""}`);
        const cls = String(el.className ?? "")
          .split(/\s+/)
          .filter((c) => /^(active|is-open|selected|checked|expanded|open)$/.test(c))
          .sort()
          .join(".");
        return `${parts.join(";")}|cls=${cls}`;
      });
    } catch {
      return "__DETACHED__";
    }
  }

  /**
   * TB-03：点击关键操作按钮并验证产生真实语义状态反应。
   * - 严禁把 `document.activeElement` 焦点变化当成有效 UI 反应；
   * - 若指定 `expectRpcMethod`，等待该 RPC 完成响应，且若同时指定 `verify` 仍须满足 `verify`；
   * - 否则要求 URL、浮层/菜单/弹窗、目标语义属性、Tab 选中态、或去时钟化 DOM 结构发生真实变化。
   */
  async clickAndVerifyReaction(locator: Locator, opts: ClickReactionOptions): Promise<void> {
    const timeoutMs = opts.timeoutMs ?? 5_000;
    const beforeRpcRespLen = this.rpcResponsesSeen.length;
    const beforeSnapshot = await this.captureSemanticSnapshot();
    const beforeTargetState = await this.captureTargetState(locator);

    await locator.click({ timeout: timeoutMs });

    const deadline = Date.now() + timeoutMs;
    let reacted = false;
    let rpcMatched = !opts.expectRpcMethod;
    let lastVerifyErr: unknown;

    while (Date.now() < deadline) {
      if (opts.expectRpcMethod && !rpcMatched) {
        const slice = this.rpcResponsesSeen.slice(beforeRpcRespLen);
        if (slice.includes(opts.expectRpcMethod)) {
          rpcMatched = true;
        }
      }

      if (opts.expectRpcMethod) {
        if (rpcMatched) {
          if (opts.verify) {
            try {
              const result = await opts.verify();
              if (result !== false) {
                reacted = true;
                break;
              }
            } catch (err) {
              lastVerifyErr = err;
            }
          } else {
            reacted = true;
            break;
          }
        }
      } else if (opts.verify) {
        try {
          const result = await opts.verify();
          if (result !== false) {
            reacted = true;
            break;
          }
        } catch (err) {
          lastVerifyErr = err;
        }
      } else {
        const afterSnapshot = await this.captureSemanticSnapshot();
        const afterTargetState = await this.captureTargetState(locator);
        if (
          afterSnapshot.url !== beforeSnapshot.url ||
          afterSnapshot.dialogs !== beforeSnapshot.dialogs ||
          afterSnapshot.tabStates !== beforeSnapshot.tabStates ||
          afterTargetState !== beforeTargetState ||
          afterSnapshot.structuralSig !== beforeSnapshot.structuralSig
        ) {
          reacted = true;
          break;
        }
      }
      await this.page.waitForTimeout(80);
    }

    if (!reacted) {
      const reasonDetail =
        opts.expectRpcMethod && !rpcMatched
          ? `未观测到 RPC "${opts.expectRpcMethod}" 响应`
          : lastVerifyErr
            ? String(lastVerifyErr)
            : "无真实语义 DOM/状态/RPC 反应";
      const msg = `死按钮检测失败 [${opts.label}]：点击后 ${timeoutMs}ms 内${reasonDetail}`;
      this.violations.push({
        detector: "TB-03",
        kind: "dead_button",
        message: msg,
        timestamp: Date.now(),
      });
      await this.saveFailureScreenshot(`tb03-${opts.label.replace(/[^a-zA-Z0-9_-]/g, "_")}`);
      throw new Error(msg);
    }
    this.clicksVerified++;
  }

  /** TB-03：双击/连点重入防护校验，断言产生恰好 1..maxWrites 次写请求（delta===0 判死按钮，delta>maxWrites 判重入）。 */
  async doubleClickReentryGuard(locator: Locator, opts: DoubleClickGuardOptions): Promise<void> {
    const before = await opts.countWrites();
    const maxWrites = opts.maxWrites ?? 1;
    let observedDisabledOrBusy = false;

    if (opts.expectDisabledDuringFlight) {
      await locator.click();
      observedDisabledOrBusy = await locator
        .evaluate((el: any) => Boolean(el.disabled || el.getAttribute("aria-disabled") === "true" || el.getAttribute("aria-busy") === "true"))
        .catch(() => false);
      await locator.click({ force: true, timeout: 1_500 }).catch(() => {});
    } else {
      await locator.dblclick();
    }

    await this.page.waitForTimeout(opts.settleMs ?? 400);
    const after = await opts.countWrites();
    const delta = after - before;

    if (delta === 0) {
      const msg = `连点重入校验失败（死按钮）[${opts.label}]：双击后实际产生 0 次写请求`;
      this.violations.push({
        detector: "TB-03",
        kind: "dead_button",
        message: msg,
        timestamp: Date.now(),
      });
      await this.saveFailureScreenshot(`tb03-dead-${opts.label.replace(/[^a-zA-Z0-9_-]/g, "_")}`);
      throw new Error(msg);
    }

    if (delta > maxWrites) {
      const msg = `连点重入违背 [${opts.label}]：期望最多 ${maxWrites} 次写请求，实际 ${delta} 次`;
      this.violations.push({
        detector: "TB-03",
        kind: "reentry_violation",
        message: msg,
        timestamp: Date.now(),
      });
      await this.saveFailureScreenshot(`tb03-reentry-${opts.label.replace(/[^a-zA-Z0-9_-]/g, "_")}`);
      throw new Error(msg);
    }

    if (opts.expectDisabledDuringFlight && !observedDisabledOrBusy) {
      const msg = `连点重入防护缺少在途禁用态 [${opts.label}]：点击后按钮未置为 disabled 或 aria-busy="true"`;
      this.violations.push({
        detector: "TB-03",
        kind: "reentry_violation",
        message: msg,
        timestamp: Date.now(),
      });
      await this.saveFailureScreenshot(`tb03-busy-${opts.label.replace(/[^a-zA-Z0-9_-]/g, "_")}`);
      throw new Error(msg);
    }

    this.clicksVerified++;
  }

  /** TB-04：执行真实 F5 硬刷新，并核对刷新后页面状态与持久化真相一致。 */
  async reloadAndVerify(label: string, verify: () => Promise<void>): Promise<void> {
    await this.flushPendingResponseChecks();
    await this.drainTransientDomHits();
    this.reloading = true;
    try {
      await this.page.reload({ waitUntil: "domcontentloaded" });
      await this.page.waitForLoadState("networkidle").catch(() => {});
    } finally {
      this.reloading = false;
    }
    try {
      await verify();
      this.reloadsVerified++;
    } catch (err) {
      const msg = `TB-04 硬刷新核验失败 [${label}]：${err instanceof Error ? err.message : String(err)}`;
      this.violations.push({
        detector: "TB-04",
        kind: "reload_mismatch",
        message: msg,
        timestamp: Date.now(),
      });
      await this.saveFailureScreenshot(`tb04-${label.replace(/[^a-zA-Z0-9_-]/g, "_")}`);
      throw new Error(msg);
    }
  }

  async saveFailureScreenshot(label: string): Promise<string | undefined> {
    if (!this.opts.screenshotDir) return undefined;
    try {
      mkdirSync(this.opts.screenshotDir, { recursive: true });
      const filePath = join(this.opts.screenshotDir, `${Date.now()}-${label}.png`);
      await this.page.screenshot({ path: filePath, fullPage: false });
      this.screenshots.push(filePath);
      return filePath;
    } catch {
      return undefined;
    }
  }

  getSummary(): WatchdogSummary {
    return {
      tb01Count: this.violations.filter((v) => v.detector === "TB-01").length,
      tb02Count: this.violations.filter((v) => v.detector === "TB-02").length,
      tb03Count: this.violations.filter((v) => v.detector === "TB-03").length,
      tb04Count: this.violations.filter((v) => v.detector === "TB-04").length,
      totalViolations: this.violations.length,
      clicksVerified: this.clicksVerified,
      reloadsVerified: this.reloadsVerified,
      expectedErrorsMatched: this.expectedErrorsMatched,
      screenshots: [...this.screenshots],
      violations: [...this.violations],
    };
  }

  async assertClean(opts: { label?: string; skipDomScans?: boolean } = {}): Promise<void> {
    await this.flushPendingResponseChecks();
    if (!opts.skipDomScans) {
      await this.checkErrorBoundary();
      await this.checkRawInternalErrors();
    } else {
      await this.drainTransientDomHits();
    }
    if (this.violations.length === 0) return;
    const shot = await this.saveFailureScreenshot(`watchdog-fail-${opts.label ?? "assertClean"}`);
    const lines = this.violations.map(
      (v, i) => `  ${i + 1}. [${v.detector}/${v.kind}] ${v.message}${v.url ? ` (${v.url})` : ""}`,
    );
    throw new Error(
      `PageWatchdog 捕获 ${this.violations.length} 条违背${shot ? `（截图：${shot}）` : ""}:\n${lines.join("\n")}`,
    );
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.page.off("pageerror", this.onPageError);
    this.page.off("console", this.onConsole);
    this.page.off("response", this.onResponse);
    this.page.off("requestfailed", this.onRequestFailed);
    this.page.off("crash", this.onCrash);
  }
}

export function attachPageWatchdog(page: Page, opts: PageWatchdogOptions = {}): PageWatchdog {
  return new PageWatchdog(page, opts);
}
