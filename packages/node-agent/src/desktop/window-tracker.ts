/**
 * @calcite/node-agent/desktop —— 窗口追踪与作用域锁校验器（WindowTracker）。
 *
 * 严格约束：
 * - 未授权窗口不得进入模型视觉上下文；
 * - 统一封装 `matchesWindowScope` 与窗口查询解析，避免不同工具各自实现出现口径偏差。
 */
import type { DesktopBridge, DesktopFrameWindowMeta, DesktopWindowInfo } from "@calcite/contract";

/**
 * 判断窗口（标题 / 进程名）是否命中给定的窗口作用域规则。
 * 空规则返回 `true`；支持逗号分隔多关键词、大小写不敏感子串、`/pattern/flags` 正则或普通正则匹配。
 */
export function matchesDesktopWindowScope(
  win: { title?: string; processName?: string } | null | undefined,
  scope?: string,
): boolean {
  const trimmed = (scope ?? "").trim();
  if (!trimmed) return true;
  if (!win) return false;

  const title = (win.title ?? "").trim();
  const proc = (win.processName ?? "").trim();
  const combined = `${proc} ${title}`.trim();
  if (!combined) return false;

  // 支持显式 /pattern/flags 语法
  const slashMatch = trimmed.match(/^\/(.+)\/([gimsuy]*)$/);
  if (slashMatch) {
    try {
      const flags = slashMatch[2]?.includes("i") ? slashMatch[2] : `${slashMatch[2] ?? ""}i`;
      const re = new RegExp(slashMatch[1]!, flags);
      return re.test(title) || re.test(proc) || re.test(combined);
    } catch {
      return false;
    }
  }

  // 支持逗号分隔多个关键词（如 "Notepad, Chrome"）
  const tokens = trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const token of tokens.length > 0 ? tokens : [trimmed]) {
    const needle = token.toLowerCase();
    if (
      title.toLowerCase().includes(needle) ||
      proc.toLowerCase().includes(needle) ||
      combined.toLowerCase().includes(needle)
    ) {
      return true;
    }
    try {
      const re = new RegExp(token, "i");
      if (re.test(title) || re.test(proc) || re.test(combined)) {
        return true;
      }
    } catch {
      /* ignore invalid regex fragment */
    }
  }
  return false;
}

export function normalizeWindowMeta(
  raw: Partial<DesktopWindowInfo & DesktopFrameWindowMeta> | null | undefined,
): DesktopFrameWindowMeta | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const title = String(raw.title ?? "").trim();
  const handle = String(raw.handle ?? "").trim();
  const processName = String(raw.processName ?? "").trim();
  if (!title && !handle && !processName) return undefined;
  return {
    handle: handle || "unknown",
    title,
    processName,
    processId: Number(raw.processId ?? raw.pid ?? 0),
    isForeground: Boolean(raw.isForeground),
    isMinimized: Boolean(raw.isMinimized),
  };
}

export class WindowTracker {
  private readonly bridge: DesktopBridge;
  private readonly windowScope?: string;

  constructor(bridge: DesktopBridge, windowScope?: string) {
    this.bridge = bridge;
    this.windowScope = windowScope?.trim() || undefined;
  }

  getScope(): string | undefined {
    return this.windowScope;
  }

  async listAuthorizedWindows(): Promise<DesktopWindowInfo[]> {
    const all = await this.bridge.listWindows();
    if (!this.windowScope) return all;
    return all.filter((w) => matchesDesktopWindowScope(w, this.windowScope));
  }

  async findWindow(query?: string): Promise<DesktopWindowInfo | null> {
    const all = await this.bridge.listWindows();
    if (!query || !query.trim()) {
      return all.find((w) => w.isForeground) ?? null;
    }
    const q = query.trim().toLowerCase();
    return (
      all.find((w) => w.handle.toLowerCase() === q) ??
      all.find((w) => w.title.toLowerCase().includes(q) || w.processName.toLowerCase().includes(q)) ??
      null
    );
  }

  /**
   * 解析严格目标窗口：
   * - 指定 `windowTitle` 时必须真实命中且符合 `windowScope`；
   * - 未指定 `windowTitle` 但配置了 `windowScope` 时，优先前景匹配窗口，其次第一个授权可见窗口，否则拒绝！
   */
  async resolveTargetWindow(windowTitle?: string): Promise<{
    ok: boolean;
    window?: DesktopWindowInfo;
    query?: string;
    error?: string;
    message?: string;
  }> {
    const trimmedTitle = windowTitle?.trim();
    if (trimmedTitle) {
      const target = await this.findWindow(trimmedTitle);
      if (!target) {
        return {
          ok: false,
          error: "window_not_found",
          message: `No visible window matching "${trimmedTitle}". Refusing to fall back to full screen.`,
        };
      }
      if (this.windowScope && !matchesDesktopWindowScope(target, this.windowScope)) {
        return {
          ok: false,
          error: "desktop_window_scope_violation",
          message: `Target window "${target.title}" is outside windowScope "${this.windowScope}".`,
        };
      }
      return { ok: true, window: target, query: target.handle || target.title };
    }

    if (this.windowScope) {
      const authorized = await this.listAuthorizedWindows();
      const fg = authorized.find((w) => w.isForeground) ?? authorized[0];
      if (!fg) {
        return {
          ok: false,
          error: "desktop_window_scope_violation",
          message: `No visible window satisfies windowScope "${this.windowScope}". Refusing to capture full screen.`,
        };
      }
      return { ok: true, window: fg, query: fg.handle || fg.title };
    }

    const fg = await this.findWindow();
    return { ok: true, ...(fg ? { window: fg } : {}) };
  }
}
