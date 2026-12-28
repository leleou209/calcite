/**
 * @calcite/desktop —— 内嵌 WebView 浏览器 DOM 脚本构建器与安全解析工具（AR-2 拆分）。
 *
 * 纯构建模块（零 Electron 运行时依赖），使用 `node:vm` 只编译不执行的 `Script` 做语法判定，
 * 彻底消除主进程 `new Function(...)` 调用。
 */
import { Script } from "node:vm";

export const DEFAULT_ENSURE_OPEN_TIMEOUT_MS = 4_000;
export const DEFAULT_NAVIGATE_TIMEOUT_MS = 20_000;
export const MAX_WAIT_MS = 15_000;
export const DEFAULT_SNAPSHOT_MAX_CHARS = 24_000;
export const DEFAULT_SNAPSHOT_MAX_ELEMENTS = 80;
export const DEFAULT_SNAPSHOT_MAX_LINKS = 60;
export const MAX_EVAL_SCRIPT_CHARS = 64_000;

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function validateHttpUrl(rawUrl: string): { ok: true; href: string } | { ok: false; error: string } {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) {
    return { ok: false, error: "URL 不能为空。" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `无效的 URL：${trimmed}` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: `仅允许 http:// 或 https:// 协议，已拒绝：${parsed.protocol}` };
  }
  return { ok: true, href: parsed.href };
}

export function buildFlashHighlightHelper(): string {
  return `const flashHighlight = (el) => {
    try {
      const prevOutline = el.style.outline;
      const prevOffset = el.style.outlineOffset;
      const prevShadow = el.style.boxShadow;
      const prevTransition = el.style.transition;
      el.style.transition = "outline-color 180ms ease, box-shadow 180ms ease";
      el.style.outline = "2px solid #F59E0B";
      el.style.outlineOffset = "2px";
      el.style.boxShadow = "0 0 0 4px rgba(245, 158, 11, 0.25)";
      window.setTimeout(() => {
        try {
          el.style.outline = prevOutline;
          el.style.outlineOffset = prevOffset;
          el.style.boxShadow = prevShadow;
          el.style.transition = prevTransition;
        } catch {}
      }, 700);
    } catch {}
  };`;
}

/**
 * 判断输入脚本是否为单表达式并包装为可在 guest WebView 中安全执行的 async IIFE。
 * 使用 `vm.Script` 仅做静态语法编译探测（从不调用 runIn*，且杜绝主进程 `new Function` / `eval`）。
 */
export function wrapEvalScript(script: string): string {
  const trimmed = script.trim();
  let isExpr = false;
  if (trimmed.length > 0 && trimmed.length <= MAX_EVAL_SCRIPT_CHARS) {
    try {
      // 仅解析语法（绝不执行），判断是否为合法单个表达式
      void new Script(`(async () => (${trimmed}))`, { filename: "calcite-eval-probe.js" });
      isExpr = true;
    } catch {
      isExpr = false;
    }
  }
  const body = isExpr ? `return (${trimmed});` : trimmed;
  return `(async () => {
    try {
      const __raw = await (async () => { ${body} })();
      if (__raw === undefined) return { ok: true, value: null };
      try {
        return { ok: true, value: JSON.parse(JSON.stringify(__raw)) };
      } catch {
        return { ok: true, value: String(__raw) };
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  })()`;
}

export function buildSnapshotScript(maxChars: number, maxElements: number, maxLinks: number): string {
  return `(() => {
    const MAX_CHARS = ${Math.floor(maxChars)};
    const MAX_ELEMENTS = ${Math.floor(maxElements)};
    const MAX_LINKS = ${Math.floor(maxLinks)};

    const norm = (s) => String(s || "").replace(/[\\u00A0\\s]+/g, " ").trim();
    const isVisible = (el) => {
      if (!el || !(el instanceof Element)) return false;
      if (el.hasAttribute("hidden")) return false;
      const tag = el.tagName.toLowerCase();
      if (tag === "input" && (el.getAttribute("type") || "").toLowerCase() === "hidden") return false;
      const style = window.getComputedStyle(el);
      if (!style) return false;
      if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity || "1") <= 0.01) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    // 清理旧标注，确保 data-calcite-ref 与本轮快照 1:1 对齐
    for (const prev of document.querySelectorAll("[data-calcite-ref]")) {
      prev.removeAttribute("data-calcite-ref");
    }

    const INTERACTIVE_SELECTOR = [
      "a[href]",
      "button",
      "input",
      "textarea",
      "select",
      '[role="button"]',
      '[role="link"]',
      '[role="textbox"]',
      '[role="tab"]',
      '[contenteditable="true"]',
    ].join(", ");

    const elements = [];
    const seen = new Set();
    const candidates = document.querySelectorAll(INTERACTIVE_SELECTOR);
    for (const el of candidates) {
      if (elements.length >= MAX_ELEMENTS) break;
      if (seen.has(el)) continue;
      if (!isVisible(el)) continue;
      if (el.closest("script, style, noscript, template")) continue;
      seen.add(el);

      const ref = elements.length + 1;
      el.setAttribute("data-calcite-ref", String(ref));

      const tag = el.tagName.toLowerCase();
      const role = norm(el.getAttribute("role")) || undefined;
      const placeholder = norm(el.getAttribute("placeholder")) || undefined;
      const type = norm(el.getAttribute("type")) || undefined;
      const disabled = Boolean(el.disabled || el.getAttribute("aria-disabled") === "true") || undefined;

      let href;
      if (tag === "a" && typeof el.href === "string" && el.href) {
        href = el.href;
      } else {
        const rawHref = el.getAttribute("href");
        if (rawHref) href = rawHref;
      }

      const ariaLabel = norm(el.getAttribute("aria-label"));
      const titleAttr = norm(el.getAttribute("title"));
      const altImg = el.querySelector("img[alt]")?.getAttribute("alt");
      const rawVal = (tag === "input" || tag === "textarea") && type !== "password" ? norm(el.value) : "";
      const inner = norm(el.innerText || el.textContent);
      const label = (ariaLabel || inner || rawVal || norm(altImg) || titleAttr || placeholder || "").slice(0, 160);

      const rect = el.getBoundingClientRect();
      const item = {
        ref,
        tag,
        text: label,
        rect: {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
      };
      if (role) item.role = role;
      if (placeholder) item.placeholder = placeholder;
      if (href) item.href = href;
      if (type) item.type = type;
      if (disabled) item.disabled = true;
      elements.push(item);
    }

    // 抽取干净的页面 Markdown（标题、段落、列表、表格、代码块，过滤 script/style/noscript）
    const SKIP_TAGS = new Set(["script", "style", "noscript", "svg", "template", "iframe", "canvas"]);
    const mdParts = [];

    const isHiddenNode = (el) => {
      if (el.hasAttribute("hidden")) return true;
      const st = window.getComputedStyle(el);
      return Boolean(st && (st.display === "none" || st.visibility === "hidden"));
    };

    const serializeTable = (tableEl) => {
      const rows = Array.from(tableEl.querySelectorAll("tr")).filter((tr) => !isHiddenNode(tr));
      if (rows.length === 0) return "";
      const lines = [];
      for (let r = 0; r < rows.length; r += 1) {
        const cells = Array.from(rows[r].children)
          .filter((c) => c.tagName === "TH" || c.tagName === "TD")
          .map((c) => norm(c.innerText || c.textContent).replace(/\\|/g, "\\\\|"));
        if (cells.length === 0) continue;
        lines.push("| " + cells.join(" | ") + " |");
        if (lines.length === 1) {
          lines.push("| " + cells.map(() => "---").join(" | ") + " |");
        }
      }
      return lines.join("\\n");
    };

    const walkMd = (node) => {
      if (!node) return;
      if (node.nodeType === Node.TEXT_NODE) {
        const t = norm(node.nodeValue);
        if (t) mdParts.push(t + " ");
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node;
      const tag = el.tagName.toLowerCase();
      if (SKIP_TAGS.has(tag) || isHiddenNode(el)) return;

      if (/^h[1-6]$/.test(tag)) {
        const level = Number(tag.slice(1));
        const t = norm(el.innerText || el.textContent);
        if (t) mdParts.push("\\n\\n" + "#".repeat(level) + " " + t + "\\n\\n");
        return;
      }
      if (tag === "pre") {
        const code = String(el.innerText || el.textContent || "").trim();
        if (code) mdParts.push("\\n\\n\`\`\`\\n" + code + "\\n\`\`\`\\n\\n");
        return;
      }
      if (tag === "table") {
        const tbl = serializeTable(el);
        if (tbl) mdParts.push("\\n\\n" + tbl + "\\n\\n");
        return;
      }
      if (tag === "li") {
        const t = norm(el.innerText || el.textContent);
        if (t) mdParts.push("\\n- " + t);
        return;
      }
      if (tag === "blockquote") {
        const t = norm(el.innerText || el.textContent);
        if (t) mdParts.push("\\n\\n> " + t + "\\n\\n");
        return;
      }
      if (tag === "p") {
        const t = norm(el.innerText || el.textContent);
        if (t) mdParts.push("\\n\\n" + t + "\\n\\n");
        return;
      }
      if (tag === "br") {
        mdParts.push("\\n");
        return;
      }
      if (tag === "hr") {
        mdParts.push("\\n\\n---\\n\\n");
        return;
      }
      if (tag === "ul" || tag === "ol") {
        mdParts.push("\\n");
        for (const child of el.children) walkMd(child);
        mdParts.push("\\n\\n");
        return;
      }

      const isBlock =
        tag === "div" ||
        tag === "section" ||
        tag === "article" ||
        tag === "main" ||
        tag === "header" ||
        tag === "footer" ||
        tag === "nav" ||
        tag === "aside" ||
        tag === "dl" ||
        tag === "dt" ||
        tag === "dd" ||
        tag === "figcaption";

      if (isBlock) mdParts.push("\\n");
      for (const child of el.childNodes) walkMd(child);
      if (isBlock) mdParts.push("\\n");
    };

    if (document.body) {
      walkMd(document.body);
    }

    let markdown = mdParts
      .join("")
      .replace(/[ \\t]+\\n/g, "\\n")
      .replace(/\\n[ \\t]+/g, "\\n")
      .replace(/\\n{3,}/g, "\\n\\n")
      .trim();

    if (markdown.length > MAX_CHARS) {
      markdown = markdown.slice(0, MAX_CHARS) + "\\n\\n...[truncated]";
    }

    // 抽取顶部有效链接（去重，上限 MAX_LINKS）
    const links = [];
    const seenHref = new Set();
    for (const a of document.querySelectorAll("a[href]")) {
      if (links.length >= MAX_LINKS) break;
      if (!isVisible(a)) continue;
      const href = typeof a.href === "string" ? a.href.trim() : "";
      if (!href || (!href.startsWith("http://") && !href.startsWith("https://"))) continue;
      if (seenHref.has(href)) continue;
      seenHref.add(href);
      const text = norm(a.innerText || a.textContent || a.getAttribute("aria-label") || a.getAttribute("title") || href).slice(0, 140);
      links.push({ text: text || href, href });
    }

    return {
      url: window.location.href || "",
      title: document.title || "",
      markdown,
      elements,
      links,
      capturedAt: Date.now(),
    };
  })()`;
}

export function buildClickScript(target: { ref?: number; selector?: string; text?: string }): string {
  const payload = JSON.stringify({
    ref: target.ref ?? null,
    selector: target.selector ?? null,
    text: target.text ?? null,
  });
  return `(() => {
    const target = ${payload};
    const norm = (s) => String(s || "").replace(/[\\u00A0\\s]+/g, " ").trim();
    const isVisible = (el) => {
      if (!el || !(el instanceof Element)) return false;
      const st = window.getComputedStyle(el);
      if (!st || st.display === "none" || st.visibility === "hidden") return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    ${buildFlashHighlightHelper()}

    let el = null;
    if (target.ref !== null && target.ref !== undefined) {
      el = document.querySelector('[data-calcite-ref="' + String(target.ref) + '"]');
    } else if (target.selector) {
      try {
        el = document.querySelector(target.selector);
      } catch (err) {
        return { ok: false, error: "无效的 CSS 选择器：" + (err instanceof Error ? err.message : String(err)) };
      }
    } else if (target.text) {
      const needle = norm(target.text).toLowerCase();
      const interactive = Array.from(document.querySelectorAll(
        'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="tab"], [contenteditable="true"]'
      )).filter(isVisible);
      const getText = (n) => norm(n.getAttribute("aria-label") || n.innerText || n.textContent || n.value || "").toLowerCase();
      el = interactive.find((n) => getText(n) === needle)
        || interactive.find((n) => getText(n).includes(needle));
      if (!el) {
        const all = Array.from(document.querySelectorAll("span, div, label, li, p, h1, h2, h3, h4")).filter(isVisible);
        el = all.find((n) => norm(n.innerText || n.textContent).toLowerCase() === needle)
          || all.find((n) => norm(n.innerText || n.textContent).toLowerCase().includes(needle));
      }
    }

    if (!el) {
      return { ok: false, error: "未找到目标元素（建议先调用 browser_snapshot 获取最新 ref）。" };
    }

    el.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
    flashHighlight(el);
    if (typeof el.focus === "function") {
      try { el.focus({ preventScroll: true }); } catch { try { el.focus(); } catch {} }
    }
    const rect = el.getBoundingClientRect();
    const cx = Math.round(rect.left + rect.width / 2);
    const cy = Math.round(rect.top + rect.height / 2);
    const mouseInit = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy };
    try {
      el.dispatchEvent(new PointerEvent("pointerdown", mouseInit));
      el.dispatchEvent(new MouseEvent("mousedown", mouseInit));
      el.dispatchEvent(new PointerEvent("pointerup", mouseInit));
      el.dispatchEvent(new MouseEvent("mouseup", mouseInit));
    } catch {}
    if (typeof el.click === "function") {
      el.click();
    } else {
      el.dispatchEvent(new MouseEvent("click", mouseInit));
    }
    return {
      ok: true,
      text: norm(el.getAttribute("aria-label") || el.innerText || el.textContent || el.value || "").slice(0, 140),
    };
  })()`;
}

export function buildTypeScript(target: {
  ref?: number;
  selector?: string;
  text: string;
  clear?: boolean;
  pressEnter?: boolean;
}): string {
  const payload = JSON.stringify({
    ref: target.ref ?? null,
    selector: target.selector ?? null,
    text: String(target.text ?? ""),
    clear: Boolean(target.clear),
    pressEnter: Boolean(target.pressEnter),
  });
  return `(() => {
    const opts = ${payload};
    ${buildFlashHighlightHelper()}

    let el = null;
    if (opts.ref !== null && opts.ref !== undefined) {
      el = document.querySelector('[data-calcite-ref="' + String(opts.ref) + '"]');
    } else if (opts.selector) {
      try {
        el = document.querySelector(opts.selector);
      } catch (err) {
        return { ok: false, error: "无效的 CSS 选择器：" + (err instanceof Error ? err.message : String(err)) };
      }
    }
    if (!el) {
      return { ok: false, error: "未找到目标输入元素（建议先调用 browser_snapshot 获取最新 ref）。" };
    }

    el.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
    flashHighlight(el);
    if (typeof el.focus === "function") {
      try { el.focus({ preventScroll: true }); } catch { try { el.focus(); } catch {} }
    }

    let finalValue = "";
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      const proto = el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      const nativeSetter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      const nextValue = opts.clear ? opts.text : String(el.value ?? "") + opts.text;
      if (nativeSetter) {
        nativeSetter.call(el, nextValue);
      } else {
        el.value = nextValue;
      }
      try {
        el.setSelectionRange(nextValue.length, nextValue.length);
      } catch {}
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      finalValue = nextValue;
    } else if (el.isContentEditable) {
      const nextValue = opts.clear ? opts.text : String(el.textContent ?? "") + opts.text;
      el.textContent = nextValue;
      try {
        el.dispatchEvent(new InputEvent("input", { bubbles: true, data: opts.text, inputType: "insertText" }));
      } catch {
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
      el.dispatchEvent(new Event("change", { bubbles: true }));
      finalValue = nextValue;
    } else {
      return { ok: false, error: "目标元素不可输入（非 input / textarea / contenteditable）。" };
    }

    if (opts.pressEnter) {
      const enterInit = {
        key: "Enter",
        code: "Enter",
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true,
      };
      const kdNotCanceled = el.dispatchEvent(new KeyboardEvent("keydown", enterInit));
      el.dispatchEvent(new KeyboardEvent("keypress", enterInit));
      el.dispatchEvent(new KeyboardEvent("keyup", enterInit));
      if (kdNotCanceled && el.form) {
        try {
          if (typeof el.form.requestSubmit === "function") {
            el.form.requestSubmit();
          } else {
            el.form.submit();
          }
        } catch {}
      }
    }

    return { ok: true, value: finalValue };
  })()`;
}

export function buildSelectScript(target: { ref?: number; selector?: string; value: string }): string {
  const payload = JSON.stringify({
    ref: target.ref ?? null,
    selector: target.selector ?? null,
    value: String(target.value ?? ""),
  });
  return `(() => {
    const opts = ${payload};
    const norm = (s) => String(s || "").replace(/[\\u00A0\\s]+/g, " ").trim();
    ${buildFlashHighlightHelper()}

    let el = null;
    if (opts.ref !== null && opts.ref !== undefined) {
      el = document.querySelector('[data-calcite-ref="' + String(opts.ref) + '"]');
    } else if (opts.selector) {
      try {
        el = document.querySelector(opts.selector);
      } catch (err) {
        return { ok: false, error: "无效的 CSS 选择器：" + (err instanceof Error ? err.message : String(err)) };
      }
    }
    if (!el || el.tagName.toLowerCase() !== "select") {
      return { ok: false, error: "未找到目标 <select> 下拉框元素。" };
    }

    const options = Array.from(el.options || []);
    const want = norm(opts.value);
    const wantLower = want.toLowerCase();
    const matched =
      options.find((o) => o.value === opts.value) ||
      options.find((o) => norm(o.textContent) === want) ||
      options.find((o) => o.value.toLowerCase() === wantLower || norm(o.textContent).toLowerCase() === wantLower) ||
      options.find((o) => norm(o.textContent).toLowerCase().includes(wantLower));

    if (!matched) {
      return { ok: false, error: "下拉框中未匹配到选项：" + opts.value };
    }

    el.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
    flashHighlight(el);
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
    if (nativeSetter) {
      nativeSetter.call(el, matched.value);
    } else {
      el.value = matched.value;
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));

    return { ok: true, value: matched.value, text: norm(matched.textContent) };
  })()`;
}

export function buildScrollScript(cfg: { direction: string; amount: number; ref?: number }): string {
  const payload = JSON.stringify({
    direction: cfg.direction,
    amount: cfg.amount,
    ref: cfg.ref ?? null,
  });
  return `(() => {
    const cfg = ${payload};
    if (cfg.ref !== null && cfg.ref !== undefined) {
      const el = document.querySelector('[data-calcite-ref="' + String(cfg.ref) + '"]');
      if (!el) return { ok: false, error: "未找到 ref=" + cfg.ref + " 对应的可滚动元素。" };
      if (cfg.direction === "top") el.scrollTo({ top: 0, behavior: "instant" });
      else if (cfg.direction === "bottom") el.scrollTo({ top: el.scrollHeight, behavior: "instant" });
      else if (cfg.direction === "up") el.scrollBy({ top: -cfg.amount, behavior: "instant" });
      else el.scrollBy({ top: cfg.amount, behavior: "instant" });
      return {
        ok: true,
        value: {
          scrollTop: Math.round(el.scrollTop),
          scrollHeight: Math.round(el.scrollHeight),
          clientHeight: Math.round(el.clientHeight),
        },
      };
    }

    const root = document.scrollingElement || document.documentElement || document.body;
    if (cfg.direction === "top") window.scrollTo({ top: 0, behavior: "instant" });
    else if (cfg.direction === "bottom") window.scrollTo({ top: root.scrollHeight, behavior: "instant" });
    else if (cfg.direction === "up") window.scrollBy({ top: -cfg.amount, behavior: "instant" });
    else window.scrollBy({ top: cfg.amount, behavior: "instant" });

    return {
      ok: true,
      value: {
        scrollY: Math.round(window.scrollY || root.scrollTop || 0),
        scrollHeight: Math.round(root.scrollHeight || 0),
        clientHeight: Math.round(window.innerHeight || root.clientHeight || 0),
      },
    };
  })()`;
}

export function buildWaitCheckScript(cond: { selector?: string; text?: string }): string {
  const payload = JSON.stringify({
    selector: cond.selector ?? null,
    text: cond.text ?? null,
  });
  return `(() => {
    const cond = ${payload};
    let selectorOk = true;
    if (cond.selector) {
      try {
        selectorOk = Boolean(document.querySelector(cond.selector));
      } catch (err) {
        return { matched: false, invalid: err instanceof Error ? err.message : String(err) };
      }
    }
    let textOk = true;
    if (cond.text) {
      const bodyText = String(document.body?.innerText || document.body?.textContent || "");
      textOk = bodyText.includes(cond.text);
    }
    return { matched: selectorOk && textOk };
  })()`;
}
