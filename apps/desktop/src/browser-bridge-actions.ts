/**
 * @calcite/desktop —— 内嵌 WebView 浏览器动作执行器（AR-2 拆分）。
 *
 * 收敛 click / type / select / scroll / wait / evaluate / navigate / history 动作编排，
 * 由 `browser-bridge.ts` 委托调用，100% 保持原契约与错误提示。
 */
import type { BrowserActionResult } from "@calcite/contract";
import type { GuestWebContentsLike } from "./browser-bridge.ts";
import {
  DEFAULT_NAVIGATE_TIMEOUT_MS,
  MAX_EVAL_SCRIPT_CHARS,
  MAX_WAIT_MS,
  buildClickScript,
  buildScrollScript,
  buildSelectScript,
  buildTypeScript,
  buildWaitCheckScript,
  clamp,
  sleep,
  validateHttpUrl,
  wrapEvalScript,
} from "./browser-bridge-scripts.ts";

export interface BrowserBridgeActionHost {
  getGuest(): GuestWebContentsLike | null;
  ensureOpen(opts?: { url?: string }): Promise<boolean>;
  withActivity<T>(action: string, detail: string | undefined, fn: () => Promise<T>): Promise<T>;
  waitForLoadEvent(
    guest: GuestWebContentsLike,
    loadEvent: "did-finish-load" | "dom-ready",
    timeoutMs: number,
    trigger: () => Promise<void> | void,
    alsoAcceptInPage?: boolean,
  ): Promise<{ ok: boolean; error?: string }>;
}

export function readCanGoBack(guest: GuestWebContentsLike): boolean {
  if (guest.navigationHistory && typeof guest.navigationHistory.canGoBack === "function") {
    return Boolean(guest.navigationHistory.canGoBack());
  }
  return Boolean(guest.canGoBack?.());
}

export function readCanGoForward(guest: GuestWebContentsLike): boolean {
  if (guest.navigationHistory && typeof guest.navigationHistory.canGoForward === "function") {
    return Boolean(guest.navigationHistory.canGoForward());
  }
  return Boolean(guest.canGoForward?.());
}

export async function executeBrowserNavigate(
  host: BrowserBridgeActionHost,
  url: string,
  opts?: { waitUntil?: "load" | "domcontentloaded"; timeoutMs?: number },
): Promise<BrowserActionResult> {
  const validated = validateHttpUrl(url);
  if (!validated.ok) {
    return { ok: false, action: "navigate", error: validated.error };
  }
  const targetUrl = validated.href;

  return await host.withActivity("navigate", targetUrl, async () => {
    const opened = await host.ensureOpen({ url: targetUrl });
    const guest = host.getGuest();
    if (!opened || !guest) {
      return {
        ok: false,
        action: "navigate",
        error: "内嵌浏览器面板未就绪，请先打开工作台内置浏览器侧栏。",
      };
    }

    const timeoutMs = clamp(opts?.timeoutMs ?? DEFAULT_NAVIGATE_TIMEOUT_MS, 1_000, 60_000);
    const loadEvent = opts?.waitUntil === "domcontentloaded" ? "dom-ready" : "did-finish-load";
    const outcome = await host.waitForLoadEvent(guest, loadEvent, timeoutMs, () => guest.loadURL(targetUrl));
    const aliveGuest = host.getGuest();
    const currentUrl = aliveGuest?.getURL() || targetUrl;
    const currentTitle = aliveGuest?.getTitle() || "";
    if (!outcome.ok) {
      return { ok: false, action: "navigate", url: currentUrl, title: currentTitle, error: outcome.error };
    }
    return { ok: true, action: "navigate", url: currentUrl, title: currentTitle };
  });
}

export async function executeBrowserClick(
  host: BrowserBridgeActionHost,
  target: { ref?: number; selector?: string; text?: string },
): Promise<BrowserActionResult> {
  const detail =
    target.ref !== undefined
      ? `ref=#${target.ref}`
      : target.selector
        ? target.selector
        : target.text
          ? `text="${target.text.slice(0, 40)}"`
          : undefined;

  return await host.withActivity("click", detail, async () => {
    const guest = host.getGuest();
    if (!guest) {
      return { ok: false, action: "click", error: "内嵌浏览器未附加页面。" };
    }
    if (target.ref === undefined && !target.selector && !target.text) {
      return { ok: false, action: "click", error: "click 至少需要提供 ref、selector 或 text 之一。" };
    }
    try {
      const res = await guest.executeJavaScript<{ ok: boolean; text?: string; error?: string }>(
        buildClickScript(target),
        true,
      );
      const alive = host.getGuest();
      if (!res?.ok) {
        return {
          ok: false,
          action: "click",
          url: alive?.getURL() || "",
          title: alive?.getTitle() || "",
          error: res?.error || "点击执行失败。",
        };
      }
      return {
        ok: true,
        action: "click",
        url: alive?.getURL() || "",
        title: alive?.getTitle() || "",
        ...(res.text ? { text: res.text } : {}),
      };
    } catch (err) {
      return { ok: false, action: "click", error: err instanceof Error ? err.message : String(err) };
    }
  });
}

export async function executeBrowserType(
  host: BrowserBridgeActionHost,
  target: {
    ref?: number;
    selector?: string;
    text: string;
    clear?: boolean;
    pressEnter?: boolean;
  },
): Promise<BrowserActionResult> {
  const detail = target.ref !== undefined ? `ref=#${target.ref}` : target.selector;
  return await host.withActivity("type", detail, async () => {
    const guest = host.getGuest();
    if (!guest) {
      return { ok: false, action: "type", error: "内嵌浏览器未附加页面。" };
    }
    if (target.ref === undefined && !target.selector) {
      return { ok: false, action: "type", error: "type 需要提供 ref 或 selector。" };
    }
    try {
      const res = await guest.executeJavaScript<{ ok: boolean; value?: string; error?: string }>(
        buildTypeScript(target),
        true,
      );
      const alive = host.getGuest();
      if (!res?.ok) {
        return {
          ok: false,
          action: "type",
          url: alive?.getURL() || "",
          title: alive?.getTitle() || "",
          error: res?.error || "输入执行失败。",
        };
      }
      return {
        ok: true,
        action: "type",
        url: alive?.getURL() || "",
        title: alive?.getTitle() || "",
        value: res.value,
      };
    } catch (err) {
      return { ok: false, action: "type", error: err instanceof Error ? err.message : String(err) };
    }
  });
}

export async function executeBrowserSelect(
  host: BrowserBridgeActionHost,
  target: { ref?: number; selector?: string; value: string },
): Promise<BrowserActionResult> {
  const detail = target.ref !== undefined ? `ref=#${target.ref}` : target.selector;
  return await host.withActivity("select", detail, async () => {
    const guest = host.getGuest();
    if (!guest) {
      return { ok: false, action: "select", error: "内嵌浏览器未附加页面。" };
    }
    if (target.ref === undefined && !target.selector) {
      return { ok: false, action: "select", error: "select 需要提供 ref 或 selector。" };
    }
    try {
      const res = await guest.executeJavaScript<{ ok: boolean; value?: string; text?: string; error?: string }>(
        buildSelectScript(target),
        true,
      );
      const alive = host.getGuest();
      if (!res?.ok) {
        return {
          ok: false,
          action: "select",
          url: alive?.getURL() || "",
          title: alive?.getTitle() || "",
          error: res?.error || "下拉选择失败。",
        };
      }
      return {
        ok: true,
        action: "select",
        url: alive?.getURL() || "",
        title: alive?.getTitle() || "",
        value: res.value,
        ...(res.text ? { text: res.text } : {}),
      };
    } catch (err) {
      return { ok: false, action: "select", error: err instanceof Error ? err.message : String(err) };
    }
  });
}

export async function executeBrowserScroll(
  host: BrowserBridgeActionHost,
  opts: { direction?: "up" | "down" | "top" | "bottom"; amount?: number; ref?: number },
): Promise<BrowserActionResult> {
  const direction = opts.direction ?? "down";
  const amount = clamp(opts.amount ?? 600, 50, 5_000);
  return await host.withActivity("scroll", direction, async () => {
    const guest = host.getGuest();
    if (!guest) {
      return { ok: false, action: "scroll", error: "内嵌浏览器未附加页面。" };
    }
    try {
      const res = await guest.executeJavaScript<{ ok: boolean; value?: unknown; error?: string }>(
        buildScrollScript({ direction, amount, ref: opts.ref }),
        true,
      );
      const alive = host.getGuest();
      if (!res?.ok) {
        return {
          ok: false,
          action: "scroll",
          url: alive?.getURL() || "",
          title: alive?.getTitle() || "",
          error: res?.error || "滚动执行失败。",
        };
      }
      return {
        ok: true,
        action: "scroll",
        url: alive?.getURL() || "",
        title: alive?.getTitle() || "",
        value: res.value,
      };
    } catch (err) {
      return { ok: false, action: "scroll", error: err instanceof Error ? err.message : String(err) };
    }
  });
}

export async function executeBrowserWait(
  host: BrowserBridgeActionHost,
  opts: { ms?: number; selector?: string; text?: string; timeoutMs?: number },
): Promise<BrowserActionResult> {
  const detail = opts.selector
    ? `selector=${opts.selector}`
    : opts.text
      ? `text="${opts.text.slice(0, 32)}"`
      : opts.ms !== undefined
        ? `${clamp(opts.ms, 0, MAX_WAIT_MS)}ms`
        : undefined;

  return await host.withActivity("wait", detail, async () => {
    if (!opts.selector && !opts.text) {
      const delay = clamp(opts.ms ?? 500, 0, MAX_WAIT_MS);
      await sleep(delay);
      const alive = host.getGuest();
      return {
        ok: true,
        action: "wait",
        url: alive?.getURL() || "",
        title: alive?.getTitle() || "",
        value: { waitedMs: delay },
      };
    }

    const guest = host.getGuest();
    if (!guest) {
      return { ok: false, action: "wait", error: "内嵌浏览器未附加页面。" };
    }

    const timeoutMs = clamp(opts.timeoutMs ?? opts.ms ?? 10_000, 200, MAX_WAIT_MS);
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    const checkScript = buildWaitCheckScript({ selector: opts.selector, text: opts.text });

    while (true) {
      const currentGuest = host.getGuest();
      if (!currentGuest) {
        return { ok: false, action: "wait", error: "等待期间内嵌浏览器已关闭。" };
      }
      try {
        const check = await currentGuest.executeJavaScript<{ matched: boolean; invalid?: string }>(checkScript, false);
        if (check?.invalid) {
          return {
            ok: false,
            action: "wait",
            url: currentGuest.getURL() || "",
            title: currentGuest.getTitle() || "",
            error: `无效的 CSS 选择器：${check.invalid}`,
          };
        }
        if (check?.matched) {
          return {
            ok: true,
            action: "wait",
            url: currentGuest.getURL() || "",
            title: currentGuest.getTitle() || "",
            value: { matched: true, elapsedMs: Date.now() - startedAt },
          };
        }
      } catch {
        /* 页面可能正在跳转，继续轮询直至超时 */
      }

      if (Date.now() >= deadline) {
        const alive = host.getGuest();
        return {
          ok: false,
          action: "wait",
          url: alive?.getURL() || "",
          title: alive?.getTitle() || "",
          error: `等待条件超时（${timeoutMs}ms）`,
        };
      }
      await sleep(200);
    }
  });
}

export async function executeBrowserEvaluate(
  host: BrowserBridgeActionHost,
  script: string,
): Promise<BrowserActionResult> {
  return await host.withActivity("evaluate", undefined, async () => {
    const guest = host.getGuest();
    if (!guest) {
      return { ok: false, action: "evaluate", error: "内嵌浏览器未附加页面。" };
    }
    if (typeof script !== "string" || !script.trim()) {
      return { ok: false, action: "evaluate", error: "evaluate 的脚本内容不能为空。" };
    }
    if (script.length > MAX_EVAL_SCRIPT_CHARS) {
      return { ok: false, action: "evaluate", error: `脚本长度超出上限（${MAX_EVAL_SCRIPT_CHARS} 字符）。` };
    }

    const wrapped = wrapEvalScript(script);
    try {
      type EvalPayload = { ok: boolean; value?: unknown; error?: string };
      const res = await Promise.race<EvalPayload>([
        guest.executeJavaScript<EvalPayload>(wrapped, false),
        sleep(MAX_WAIT_MS).then((): EvalPayload => ({ ok: false, error: `脚本执行超时（${MAX_WAIT_MS}ms）` })),
      ]);
      const alive = host.getGuest();
      if (!res?.ok) {
        return {
          ok: false,
          action: "evaluate",
          url: alive?.getURL() || "",
          title: alive?.getTitle() || "",
          error: res?.error || "脚本执行失败。",
        };
      }
      return {
        ok: true,
        action: "evaluate",
        url: alive?.getURL() || "",
        title: alive?.getTitle() || "",
        value: res.value,
      };
    } catch (err) {
      return { ok: false, action: "evaluate", error: err instanceof Error ? err.message : String(err) };
    }
  });
}

export async function executeBrowserHistoryNav(
  host: BrowserBridgeActionHost,
  direction: "goBack" | "goForward" | "reload",
): Promise<BrowserActionResult> {
  return await host.withActivity(direction, undefined, async () => {
    const guest = host.getGuest();
    if (!guest) {
      return { ok: false, action: direction, error: "内嵌浏览器未附加页面。" };
    }
    if (direction === "goBack" && !readCanGoBack(guest)) {
      return {
        ok: false,
        action: "goBack",
        url: guest.getURL() || "",
        title: guest.getTitle() || "",
        error: "当前没有可后退的浏览历史。",
      };
    }
    if (direction === "goForward" && !readCanGoForward(guest)) {
      return {
        ok: false,
        action: "goForward",
        url: guest.getURL() || "",
        title: guest.getTitle() || "",
        error: "当前没有可前进的浏览历史。",
      };
    }
    const timeoutMs = direction === "reload" ? DEFAULT_NAVIGATE_TIMEOUT_MS : 10_000;
    const outcome = await host.waitForLoadEvent(
      guest,
      "did-finish-load",
      timeoutMs,
      () => {
        if (direction === "reload") {
          guest.reload();
        } else if (direction === "goBack") {
          if (guest.navigationHistory && typeof guest.navigationHistory.goBack === "function") {
            guest.navigationHistory.goBack();
          } else {
            guest.goBack?.();
          }
        } else {
          if (guest.navigationHistory && typeof guest.navigationHistory.goForward === "function") {
            guest.navigationHistory.goForward();
          } else {
            guest.goForward?.();
          }
        }
      },
      direction !== "reload",
    );
    const alive = host.getGuest();
    return {
      ok: outcome.ok,
      action: direction,
      url: alive?.getURL() || "",
      title: alive?.getTitle() || "",
      ...(outcome.error ? { error: outcome.error } : {}),
    };
  });
}
