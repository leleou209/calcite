/**
 * 多视口几何、遮挡、裂图与中英文泄露审计门禁（TB-05，Stage 0B / D-29 · Cycle 1 T03 强化版）。
 *
 * 在指定视口列表（默认 1440×900 / 1200×800 / 390×844）逐一检查：
 * 1. 页面零横向溢出（`documentElement.scrollWidth <= clientWidth + 1`）；
 * 2. 顶栏零裁切（`navScrollW <= navClientW + 1`）；
 * 3. 已展开的 Radix Portal / Popover / Menu / Dialog 不超出视口边界；
 * 4. 分区采样所有关键可见按钮（顶栏 + 浮动控制坞 + 弹窗/抽屉/菜单 + 可见标签页 + 主区域）：
 *    - 绝不静默跳过折叠成 <12px（`button_collapsed`）或被推出视口外（`button_offscreen`）的可见控件！
 *    - 仅跳过真正隐藏（display:none / visibility:hidden / opacity:0 / aria-hidden="true"）
 *      或位于可滚动容器可见区域之外的列表项；固定/顶栏/浮动/浮层控件永不豁免；
 *    - 检查中心点 `document.elementFromPoint(cx, cy)` 无遮挡（`button_occluded`）；
 *    - 检查可见按钮内部可见 `<svg>` 非零尺寸（`zero_size_svg`）；
 * 5. 检查所有可见 `<img>` 无裂图（`img.complete && img.naturalWidth === 0` → `broken_image`）；
 * 6. 默认 `throwOnIssues: true` 严格阻断；
 * 7. 导出 `auditTextCjkLeaks(page, opts?)` 检测 `en-US` 模式下残留的未翻译中文 UI 文案。
 */
import type { Page } from "playwright-core";

export interface ViewportSpec {
  width: number;
  height: number;
  label?: string;
}

export const DEFAULT_AUDIT_VIEWPORTS: ViewportSpec[] = [
  { width: 1440, height: 900, label: "desktop-1440" },
  { width: 1200, height: 800, label: "laptop-1200" },
  { width: 390, height: 844, label: "mobile-390" },
];

export type GeometryIssueKind =
  | "horizontal_overflow"
  | "topbar_clipping"
  | "portal_out_of_bounds"
  | "button_occluded"
  | "button_collapsed"
  | "button_offscreen"
  | "broken_image"
  | "zero_size_svg";

export interface GeometryIssue {
  viewport: string;
  kind: GeometryIssueKind;
  message: string;
  detail?: Record<string, unknown>;
}

export interface ViewportAuditResult {
  viewport: string;
  width: number;
  height: number;
  scrollWidth: number;
  clientWidth: number;
  topbarScrollWidth: number | null;
  topbarClientWidth: number | null;
  portalsChecked: number;
  buttonsChecked: number;
  imagesChecked: number;
  issues: GeometryIssue[];
}

export interface GeometryAuditReport {
  ok: boolean;
  totalIssues: number;
  results: ViewportAuditResult[];
}

export interface GeometryAuditOptions {
  /** 待检查的主按钮选择器列表（默认按区域分区采样：顶栏 / 底栏 / 浮动坞 / 弹窗抽屉菜单 / 可见 Tab / 主内容区）。 */
  buttonSelectors?: string[];
  /** 每个区域最多检查的按钮数（默认总上限 96，避免 12 个后全丢弃）。 */
  maxButtons?: number;
  /** 切换视口后等待布局稳定的毫秒数（默认 180ms）。 */
  settleMs?: number;
  /** 发现问题时是否直接抛错（Cycle 1 T03 起默认 true，严格阻断！）。 */
  throwOnIssues?: boolean;
  /**
   * 是否显式豁免“被主动打开的弹窗/菜单浮层遮挡的背景按钮”（默认 false，严格模式）。
   * 仅应在专门测试已展开菜单/弹窗浮层的场景中显式开启；即便开启，也绝不豁免
   * `overlay` / `custom` 区域按钮或浮层内部按钮的自遮挡。
   */
  allowOpenOverlayOcclusion?: boolean;
}

export async function auditViewportGeometry(
  page: Page,
  viewports: ViewportSpec[] = DEFAULT_AUDIT_VIEWPORTS,
  opts: GeometryAuditOptions = {},
): Promise<GeometryAuditReport> {
  const originalSize = page.viewportSize();
  const settleMs = opts.settleMs ?? 180;
  const maxButtons = opts.maxButtons ?? 96;
  const throwOnIssues = opts.throwOnIssues ?? true;
  const allowOpenOverlayOcclusion = opts.allowOpenOverlayOcclusion ?? false;
  const results: ViewportAuditResult[] = [];

  try {
    for (const vp of viewports) {
      const vpLabel = vp.label ?? `${vp.width}x${vp.height}`;
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.waitForTimeout(settleMs);

      const snapshot = await page.evaluate(
        ({ buttonSelectors, maxButtons, allowOpenOverlayOcclusion }) => {
          const g = globalThis as Record<string, any>;
          const doc = g.document;
          const win = g.window;
          const HtmlEl = g.HTMLElement;
          const SvgEl = g.SVGElement;
          const issues: Array<{
            kind:
              | "horizontal_overflow"
              | "topbar_clipping"
              | "portal_out_of_bounds"
              | "button_occluded"
              | "button_collapsed"
              | "button_offscreen"
              | "broken_image"
              | "zero_size_svg";
            message: string;
            detail?: Record<string, unknown>;
          }> = [];

          const vw = doc.documentElement.clientWidth as number;
          const vh = doc.documentElement.clientHeight as number;
          const scrollWidth = doc.documentElement.scrollWidth as number;

          if (scrollWidth > vw + 1) {
            issues.push({
              kind: "horizontal_overflow",
              message: `页面出现横向溢出：scrollWidth=${scrollWidth} > clientWidth=${vw}`,
              detail: { scrollWidth, clientWidth: vw },
            });
          }

          // 1. 顶栏裁切检测
          const topbar = doc.querySelector('[data-testid="app-topbar"], header, nav[role="navigation"]');
          let topbarScrollWidth: number | null = null;
          let topbarClientWidth: number | null = null;
          if (topbar instanceof HtmlEl) {
            const sw = topbar.scrollWidth as number;
            const cw = topbar.clientWidth as number;
            topbarScrollWidth = sw;
            topbarClientWidth = cw;
            if (sw > cw + 1) {
              issues.push({
                kind: "topbar_clipping",
                message: `顶栏内容发生裁切：scrollWidth=${sw} > clientWidth=${cw}`,
                detail: { topbarScrollWidth: sw, topbarClientWidth: cw },
              });
            }
          }

          // 判断元素或其任意祖先是否被显式隐藏（display:none / visibility:hidden / opacity:0 / aria-hidden）
          const isGenuinelyHidden = (el: any): boolean => {
            let cur: any = el;
            while (cur && cur.nodeType === 1) {
              if (cur.hasAttribute?.("hidden") || cur.getAttribute?.("aria-hidden") === "true") return true;
              const st = win.getComputedStyle(cur);
              if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) return true;
              if (cur === doc.body || cur === doc.documentElement) break;
              cur = cur.parentElement;
            }
            return false;
          };

          // 判断是否属于固定/顶栏/底栏/浮动/弹窗区域（这些区域的控件绝不允许被推到视口外）
          const isPinnedChrome = (el: any): boolean => {
            if (
              el.closest?.(
                '[data-testid="app-topbar"], [data-testid="global-bottom-dock"], [data-testid="canvas-floating-dock"], .react-flow__panel, [role="dialog"], [role="alertdialog"], [role="menu"], [data-radix-popper-content-wrapper]',
              )
            ) {
              return true;
            }
            let cur: any = el;
            while (cur && cur.nodeType === 1 && cur !== doc.body) {
              const pos = win.getComputedStyle(cur).position;
              if (pos === "fixed" || pos === "sticky") return true;
              cur = cur.parentElement;
            }
            return false;
          };

          // 仅对非固定区域列表项（以及显式水平滚动的顶栏/文档栏/Dockview页签条内已滚出可视区的页签），判断其是否滚出可滚动父容器视窗
          const isScrolledOutOfScrollParent = (el: any, rect: any): boolean => {
            const inTabStrip = Boolean(el.closest?.(".wb-tabbar-strip, .editor-doc-strip-tabs, .dv-tabs-container"));
            if (isPinnedChrome(el) && !inTabStrip) return false;
            let cur: any = el.parentElement;
            while (cur && cur.nodeType === 1 && cur !== doc.body && cur !== doc.documentElement) {
              const st = win.getComputedStyle(cur);
              const overflowY = st.overflowY;
              const overflowX = st.overflowX;
              const scrollsY =
                (overflowY === "auto" || overflowY === "scroll" || overflowY === "hidden" || overflowY === "clip") &&
                cur.scrollHeight > cur.clientHeight + 2;
              const scrollsX =
                (overflowX === "auto" || overflowX === "scroll" || overflowX === "hidden" || overflowX === "clip") &&
                cur.scrollWidth > cur.clientWidth + 2;
              if (scrollsY || scrollsX) {
                const pr = cur.getBoundingClientRect();
                if (scrollsY && (rect.bottom <= pr.top + 1 || rect.top >= pr.bottom - 1)) return true;
                if (scrollsX) {
                  if (rect.right <= pr.left + 1 || rect.left >= pr.right - 1) return true;
                  if (
                    inTabStrip &&
                    (cur.classList?.contains?.("wb-tabbar-strip") ||
                      cur.classList?.contains?.("editor-doc-strip-tabs") ||
                      cur.classList?.contains?.("dv-tabs-container"))
                  ) {
                    if (rect.left < pr.left - 1 || rect.right > pr.right + 1) return true;
                  }
                }
              }
              cur = cur.parentElement;
            }
            return false;
          };

          // 2. 已展开 Radix Portal / Popover / Menu / Dialog 边界检测
          const portalEls = (
            Array.from(
              doc.querySelectorAll(
                '[data-radix-popper-content-wrapper], [role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"], .calcite-menu-content',
              ),
            ) as any[]
          ).filter((el) => {
            if (!(el instanceof HtmlEl)) return false;
            if (isGenuinelyHidden(el)) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });

          const seenPortals = new Set<any>();
          for (const el of portalEls) {
            if (seenPortals.has(el)) continue;
            seenPortals.add(el);
            const r = el.getBoundingClientRect();
            if (r.left < -1 || r.top < -1 || r.right > vw + 1 || r.bottom > vh + 1) {
              issues.push({
                kind: "portal_out_of_bounds",
                message: `浮层/菜单超出视口边界：rect=(${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.right)},${Math.round(r.bottom)}) viewport=${vw}x${vh}`,
                detail: {
                  testId: el.getAttribute("data-testid"),
                  role: el.getAttribute("role"),
                  left: Math.round(r.left),
                  top: Math.round(r.top),
                  right: Math.round(r.right),
                  bottom: Math.round(r.bottom),
                },
              });
            }
          }

          // 3. 分区采样可见按钮：顶栏 + 浮动坞 + 弹窗/抽屉/菜单 + 可见标签页 + 主内容区
          const candidates: Array<{ el: any; region: string }> = [];
          const seenBtns = new Set<any>();

          const describeEl = (el: any): string =>
            el.getAttribute("data-testid") ||
            el.getAttribute("aria-label") ||
            String(el.textContent ?? "").trim().slice(0, 32) ||
            String(el.tagName);

          const collectFromSelector = (sel: string, region: string, regionCap: number): void => {
            let added = 0;
            for (const el of Array.from(doc.querySelectorAll(sel)) as any[]) {
              if (candidates.length >= maxButtons || added >= regionCap) break;
              if (!(el instanceof HtmlEl) || seenBtns.has(el)) continue;
              if (isGenuinelyHidden(el)) continue;
              const st = win.getComputedStyle(el);
              if (st.pointerEvents === "none") continue;
              const r = el.getBoundingClientRect();
              if (isScrolledOutOfScrollParent(el, r)) continue;
              seenBtns.add(el);
              candidates.push({ el, region });
              added++;
            }
          };

          if (buttonSelectors && buttonSelectors.length > 0) {
            for (const sel of buttonSelectors) {
              collectFromSelector(sel, "custom", maxButtons);
            }
          } else {
            collectFromSelector('[data-testid="app-topbar"] button, [data-testid="wb-tabbar"] [role="tab"]', "topbar", 24);
            collectFromSelector('[data-testid="global-bottom-dock"] button', "bottom-dock", 16);
            collectFromSelector('[data-testid="canvas-floating-dock"] button, .react-flow__panel button', "floating", 16);
            collectFromSelector(
              '[role="dialog"] button, [role="alertdialog"] button, [role="menu"] button, [data-testid="ai-assistant-drawer"].is-open button, [data-testid="inspector-panel"] button',
              "overlay",
              16,
            );
            collectFromSelector('[role="tab"], main button[data-testid], button[data-testid*="btn"]', "main", 32);
          }

          for (const { el: btn, region } of candidates) {
            const label = describeEl(btn);
            const r = btn.getBoundingClientRect();
            const isDisabled = btn.hasAttribute("disabled") || btn.getAttribute("aria-disabled") === "true";

            // (a) 塌陷检测：可见按钮绝不应缩到 <12px！
            if (r.width < 12 || r.height < 12) {
              issues.push({
                kind: "button_collapsed",
                message: `[${region}] 按钮 "${label}" 尺寸塌陷：${Math.round(r.width)}×${Math.round(r.height)}px`,
                detail: { region, button: label, width: Math.round(r.width), height: Math.round(r.height) },
              });
              continue;
            }

            // (b) 出界检测：可见顶栏/浮动/浮层/主按钮绝不应被推到视口外！
            const outOfX = r.left < -1 || r.right > vw + 1;
            const outOfY = r.top < -1 || r.bottom > vh + 1;
            if (outOfX || (isPinnedChrome(btn) && outOfY)) {
              issues.push({
                kind: "button_offscreen",
                message: `[${region}] 按钮 "${label}" 超出视口边界：rect=(${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.right)},${Math.round(r.bottom)}) viewport=${vw}x${vh}`,
                detail: {
                  region,
                  button: label,
                  left: Math.round(r.left),
                  top: Math.round(r.top),
                  right: Math.round(r.right),
                  bottom: Math.round(r.bottom),
                },
              });
              continue;
            }

            // (c) 可见按钮内部 <svg> 零尺寸检测
            for (const svg of Array.from(btn.querySelectorAll("svg")) as any[]) {
              if (!(svg instanceof SvgEl)) continue;
              const sst = win.getComputedStyle(svg);
              if (sst.display === "none" || sst.visibility === "hidden" || parseFloat(sst.opacity) === 0) continue;
              const sr = svg.getBoundingClientRect();
              if (sr.width < 1 || sr.height < 1) {
                issues.push({
                  kind: "zero_size_svg",
                  message: `[${region}] 按钮 "${label}" 内存在零尺寸 <svg>（${Math.round(sr.width)}×${Math.round(sr.height)}px）`,
                  detail: { region, button: label, svgWidth: sr.width, svgHeight: sr.height },
                });
                break;
              }
            }

            // (d) 遮挡检测（仅针对在视口内且未禁用的可点击控件）
            if (isDisabled || outOfY) continue;
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            const hit = doc.elementFromPoint(cx, cy);
            if (!hit || (hit !== btn && !btn.contains(hit))) {
              const OVERLAY_SEL =
                '[role="menu"], [role="dialog"], [role="alertdialog"], [data-radix-popper-content-wrapper], .calcite-menu-content';
              // Only waive background elements underneath an intentionally open popup menu/dialog when explicitly opted in;
              // intra-overlay self-occlusion, custom-targeted buttonSelectors, sidebars, drawers, docks, and headers are NEVER waived.
              if (
                allowOpenOverlayOcclusion &&
                region !== "overlay" &&
                region !== "custom" &&
                !btn.closest?.(OVERLAY_SEL) &&
                hit?.closest?.(OVERLAY_SEL)
              ) {
                continue;
              }
              const hitLabel = hit
                ? `${String(hit.tagName).toLowerCase()}${hit.getAttribute("data-testid") ? `[${hit.getAttribute("data-testid")}]` : ""}${hit.className && typeof hit.className === "string" ? `.${hit.className.split(/\s+/).slice(0, 2).join(".")}` : ""}`
                : "null";
              issues.push({
                kind: "button_occluded",
                message: `[${region}] 按钮 "${label}" 中心点 (${Math.round(cx)},${Math.round(cy)}) 被 ${hitLabel} 遮挡`,
                detail: { region, button: label, hit: hitLabel, cx: Math.round(cx), cy: Math.round(cy) },
              });
            }
          }

          // 4. 可见 <img> 裂图检测
          const visibleImgs = (Array.from(doc.querySelectorAll("img")) as any[]).filter((img) => {
            if (!(img instanceof HtmlEl)) return false;
            if (isGenuinelyHidden(img)) return false;
            const src = String(img.getAttribute("src") ?? "").trim();
            return src.length > 0;
          });
          for (const img of visibleImgs) {
            if (img.complete && img.naturalWidth === 0) {
              issues.push({
                kind: "broken_image",
                message: `可见图片加载失败（naturalWidth=0）：src="${String(img.getAttribute("src") ?? "").slice(0, 120)}"`,
                detail: {
                  src: String(img.getAttribute("src") ?? "").slice(0, 200),
                  alt: String(img.getAttribute("alt") ?? ""),
                  testId: img.getAttribute("data-testid"),
                },
              });
            }
          }

          return {
            scrollWidth,
            clientWidth: vw,
            topbarScrollWidth,
            topbarClientWidth,
            portalsChecked: seenPortals.size,
            buttonsChecked: candidates.length,
            imagesChecked: visibleImgs.length,
            issues,
          };
        },
        { buttonSelectors: opts.buttonSelectors, maxButtons, allowOpenOverlayOcclusion },
      );

      results.push({
        viewport: vpLabel,
        width: vp.width,
        height: vp.height,
        scrollWidth: snapshot.scrollWidth,
        clientWidth: snapshot.clientWidth,
        topbarScrollWidth: snapshot.topbarScrollWidth,
        topbarClientWidth: snapshot.topbarClientWidth,
        portalsChecked: snapshot.portalsChecked,
        buttonsChecked: snapshot.buttonsChecked,
        imagesChecked: snapshot.imagesChecked,
        issues: snapshot.issues.map((item) => ({ ...item, viewport: vpLabel })),
      });
    }
  } finally {
    if (originalSize) {
      await page.setViewportSize(originalSize).catch(() => {});
    }
  }

  const totalIssues = results.reduce((sum, r) => sum + r.issues.length, 0);
  const report: GeometryAuditReport = {
    ok: totalIssues === 0,
    totalIssues,
    results,
  };

  if (throwOnIssues && totalIssues > 0) {
    const lines = results.flatMap((r) => r.issues.map((i) => `  - [${i.viewport}/${i.kind}] ${i.message}`));
    throw new Error(`TB-05 几何与遮挡审计发现 ${totalIssues} 项问题：\n${lines.join("\n")}`);
  }
  return report;
}

export interface CjkLeakItem {
  text: string;
  selector: string;
  snippet: string;
}

export interface CjkLeakAuditOptions {
  /** 允许出现的用户数据/种子名称白名单（字符串或正则）。 */
  allowlist?: Array<string | RegExp>;
  /** 默认忽略语言切换器本身标示中文语言的按钮 `[data-testid="locale-btn-zh-CN"]`（默认 true）。 */
  ignoreLocaleSwitchLabel?: boolean;
  /** 可选限定扫描的根选择器（默认 `body`）。 */
  rootSelector?: string;
  /** 发现泄露时是否直接抛错（默认 true）。 */
  throwOnLeaks?: boolean;
  /** 报错标签（如 `"canvas-context-menu"`）。 */
  label?: string;
}

export interface CjkLeakAuditReport {
  ok: boolean;
  leaks: CjkLeakItem[];
}

/**
 * 扫描 `en-US` 模式下页面可见 DOM 文本中的未翻译 CJK 汉字泄露。
 * 自动排除 `<script>`/`<style>`/隐藏元素/输入控件以及白名单中的用户种子数据名。
 */
export async function auditTextCjkLeaks(
  page: Page,
  opts: CjkLeakAuditOptions = {},
): Promise<CjkLeakAuditReport> {
  const rootSelector = opts.rootSelector ?? "body";
  const ignoreLocaleSwitchLabel = opts.ignoreLocaleSwitchLabel ?? true;
  const throwOnLeaks = opts.throwOnLeaks ?? true;

  const evalResult = await page.evaluate(
    ({ rootSelector, ignoreLocaleSwitchLabel }) => {
      const g = globalThis as Record<string, any>;
      const doc = g.document;
      const win = g.window;
      const root = doc.querySelector(rootSelector);
      if (!root) {
        return {
          rootFound: false,
          items: [] as Array<{ text: string; selector: string; snippet: string }>,
        };
      }

      const isHidden = (el: any): boolean => {
        let cur: any = el;
        while (cur && cur.nodeType === 1) {
          if (cur.hasAttribute?.("hidden") || cur.getAttribute?.("aria-hidden") === "true") return true;
          const st = win.getComputedStyle(cur);
          if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) return true;
          if (cur === doc.body || cur === doc.documentElement) break;
          cur = cur.parentElement;
        }
        return false;
      };

      const describeNode = (el: any): string => {
        const tag = String(el.tagName || "").toLowerCase();
        const tid = el.getAttribute?.("data-testid");
        if (tid) return `${tag}[data-testid="${tid}"]`;
        const parentTid = el.closest?.("[data-testid]")?.getAttribute?.("data-testid");
        return parentTid ? `${tag} (in [data-testid="${parentTid}"])` : tag;
      };

      const results: Array<{ text: string; selector: string; snippet: string }> = [];
      const seen = new Set<string>();
      const cjkRe = /[\u4E00-\u9FFF\u3400-\u4DBF]+/g;
      const walker = doc.createTreeWalker(root, g.NodeFilter.SHOW_TEXT);
      let node: any = walker.nextNode();
      while (node) {
        const parent = node.parentElement;
        if (parent) {
          const tag = String(parent.tagName || "").toUpperCase();
          if (
            tag !== "SCRIPT" &&
            tag !== "STYLE" &&
            tag !== "NOSCRIPT" &&
            tag !== "TEXTAREA" &&
            tag !== "INPUT" &&
            !parent.closest?.(".cm-content, .xterm") &&
            !(ignoreLocaleSwitchLabel && parent.closest?.('[data-testid="locale-btn-zh-CN"]')) &&
            !isHidden(parent)
          ) {
            const raw = String(node.nodeValue ?? "").trim();
            if (raw && cjkRe.test(raw)) {
              cjkRe.lastIndex = 0;
              const matches = raw.match(cjkRe) ?? [];
              const selector = describeNode(parent);
              for (const m of matches) {
                const key = `${selector}::${m}`;
                if (seen.has(key)) continue;
                seen.add(key);
                results.push({
                  text: m,
                  selector,
                  snippet: raw.replace(/\s+/g, " ").slice(0, 120),
                });
              }
            }
          }
        }
        node = walker.nextNode();
      }
      return { rootFound: true, items: results };
    },
    { rootSelector, ignoreLocaleSwitchLabel },
  );

  if (!evalResult.rootFound) {
    throw new Error(
      `auditTextCjkLeaks${opts.label ? ` [${opts.label}]` : ""}：rootSelector "${rootSelector}" 未匹配到任何 DOM 元素`,
    );
  }
  const rawItems = evalResult.items;

  const allowlist = opts.allowlist ?? [];
  const isAllowed = (item: CjkLeakItem): boolean =>
    allowlist.some((rule) =>
      typeof rule === "string"
        ? item.text === rule || item.snippet.includes(rule)
        : rule.test(item.text) || rule.test(item.snippet),
    );

  const leaks = rawItems.filter((item) => !isAllowed(item));
  const report: CjkLeakAuditReport = { ok: leaks.length === 0, leaks };

  if (throwOnLeaks && leaks.length > 0) {
    const lines = leaks
      .slice(0, 20)
      .map((l, i) => `  ${i + 1}. "${l.text}" @ ${l.selector} (context: "${l.snippet}")`);
    throw new Error(
      `en-US 文案 CJK 泄露审计失败${opts.label ? ` [${opts.label}]` : ""}：发现 ${leaks.length} 处未翻译中文：\n${lines.join("\n")}`,
    );
  }
  return report;
}
