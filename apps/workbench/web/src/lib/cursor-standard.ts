/**
 * 鼠标指针统一标准的运行时部分（规范见 UI_GUIDELINES.md §12，样式见 styles/cursor-standard.css）。
 *
 * 问题：拖分割条 / 缩放面板 / 拉节点连线时，鼠标一旦移出起手元素（6px 宽的分割条、节点边缘），
 * 指针就会闪回箭头或变成别的元素的 pointer / text，用户失去“我正在拖拽”的反馈。
 *
 * 方案：在文档级捕获 pointerdown，读取按下目标的“计算后指针”——
 *   resize 类 / grab / move / crosshair → 视为拖拽型按压，给 <html> 打上 data-cursor-lock，
 *   整个按压期间全站指针锁定为该语义（grab 锁定为 grabbing）；松手 / 取消 / 失焦立即释放。
 * 这样所有现有与未来的拖拽入口都不用再各自写 mousedown + body.style.cursor。
 */

export type LockedCursor =
  | "col-resize"
  | "row-resize"
  | "ew-resize"
  | "ns-resize"
  | "nesw-resize"
  | "nwse-resize"
  | "move"
  | "crosshair"
  | "grabbing";

const RESIZE_KINDS = new Set<string>(["col-resize", "row-resize", "ew-resize", "ns-resize", "nesw-resize", "nwse-resize"]);

/** 按下目标的计算后指针 → 需要锁定的指针；不属于拖拽型语义（pointer / text / default…）返回 null。 */
export function cursorForPress(computedCursor: string | null | undefined): LockedCursor | null {
  if (!computedCursor) return null;
  // 计算值可能是 `url(...) 4 4, grab` 之类：取最后的关键字回退值。
  const keyword = computedCursor.trim().toLowerCase().split(/[\s,]+/).filter(Boolean).pop() ?? "";
  if (RESIZE_KINDS.has(keyword)) return keyword as LockedCursor;
  if (keyword === "grab" || keyword === "grabbing") return "grabbing";
  if (keyword === "move") return "move";
  if (keyword === "crosshair") return "crosshair";
  return null;
}

/** 只依赖 DOM 的最小接口，便于在 node 测试里用假对象验证。 */
export interface CursorLockRoot {
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  style: { setProperty(name: string, value: string): void; removeProperty(name: string): void };
}

export interface CursorLock {
  /** 申请锁定；返回释放函数（幂等）。多个并发锁以最后申请者为准，全部释放后恢复。 */
  acquire(kind: LockedCursor): () => void;
  readonly current: LockedCursor | null;
}

export function createCursorLock(root: CursorLockRoot): CursorLock {
  const stack: Array<{ kind: LockedCursor }> = [];
  const apply = (): void => {
    const top = stack[stack.length - 1];
    if (!top) {
      root.removeAttribute("data-cursor-lock");
      root.style.removeProperty("--cursor-lock");
      return;
    }
    root.setAttribute("data-cursor-lock", top.kind);
    root.style.setProperty("--cursor-lock", top.kind);
  };
  return {
    acquire(kind) {
      const entry = { kind };
      stack.push(entry);
      apply();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const index = stack.indexOf(entry);
        if (index >= 0) stack.splice(index, 1);
        apply();
      };
    },
    get current() {
      return stack[stack.length - 1]?.kind ?? null;
    },
  };
}

/** 安装文档级按压锁定；返回卸载函数。应用入口调用一次即可。 */
export function installCursorStandard(doc: Document = document): () => void {
  const win = doc.defaultView;
  if (!win) return () => undefined;
  const lock = createCursorLock(doc.documentElement);
  let release: (() => void) | null = null;
  const end = (): void => {
    release?.();
    release = null;
  };
  const onDown = (event: PointerEvent): void => {
    end();
    if (event.button !== 0 && event.button !== 1) return;
    const target = event.target;
    if (!(target instanceof win.Element)) return;
    const kind = cursorForPress(win.getComputedStyle(target).cursor);
    if (kind) release = lock.acquire(kind);
  };
  // 兜底：松手事件在窗口外丢失时，只要检测到没有按键按下就释放，避免指针“卡死”。
  const onMove = (event: PointerEvent): void => {
    if (release && event.buttons === 0) end();
  };
  const onVisibility = (): void => {
    if (doc.visibilityState === "hidden") end();
  };
  doc.addEventListener("pointerdown", onDown, true);
  doc.addEventListener("pointermove", onMove, true);
  doc.addEventListener("pointerup", end, true);
  doc.addEventListener("mouseup", end, true);
  doc.addEventListener("pointercancel", end, true);
  doc.addEventListener("contextmenu", end, true);
  doc.addEventListener("dragend", end, true);
  doc.addEventListener("visibilitychange", onVisibility);
  win.addEventListener("blur", end);
  return () => {
    end();
    doc.removeEventListener("pointerdown", onDown, true);
    doc.removeEventListener("pointermove", onMove, true);
    doc.removeEventListener("pointerup", end, true);
    doc.removeEventListener("mouseup", end, true);
    doc.removeEventListener("pointercancel", end, true);
    doc.removeEventListener("contextmenu", end, true);
    doc.removeEventListener("dragend", end, true);
    doc.removeEventListener("visibilitychange", onVisibility);
    win.removeEventListener("blur", end);
  };
}
