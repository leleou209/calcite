/**
 * 应用专员控屏舞台的临时画面功能批注（点标 / 框选）数据结构与派单提示词拼接。
 *
 * 所有坐标均为窗口内归一化相对坐标 [0, 1]，与 `AppSpecialistInteractInput` 的 `(rx, ry)` 坐标系完全一致。
 */

export type CanvasAnnotationKind = "pin" | "box";

export interface CanvasAnnotation {
  id: string;
  kind: CanvasAnnotationKind;
  /** 标点或框选中心归一化 X [0, 1] */
  rx: number;
  /** 标点或框选中心归一化 Y [0, 1] */
  ry: number;
  /** 框选左上角 X [0, 1]（仅 box 有效） */
  x?: number;
  /** 框选左上角 Y [0, 1]（仅 box 有效） */
  y?: number;
  /** 框选归一化宽度 [0, 1]（仅 box 有效） */
  w?: number;
  /** 框选归一化高度 [0, 1]（仅 box 有效） */
  h?: number;
  /** 用户填写的功能说明（如「消息输入框」「发送按钮」） */
  note: string;
  createdAt: number;
}

export function clampUnit(v: number): number {
  if (!Number.isFinite(v)) return 0.5;
  return Math.max(0.005, Math.min(0.995, v));
}

export function fmtCoord(v: number): string {
  return clampUnit(v).toFixed(3);
}

export function fmtPct(v: number): string {
  return `${Math.round(clampUnit(v) * 100)}%`;
}

/**
 * 将用户输入的任务文本与画面上的临时功能批注拼合成带精确归一化坐标的派单指令。
 * 若无批注则原样返回用户输入，不产生冗余包装。
 */
export function buildAnnotatedDispatchTask(
  rawTask: string,
  annotations: CanvasAnnotation[],
  windowTitle?: string,
): string {
  const base = rawTask.trim();
  if (annotations.length === 0) return base;

  const lines = annotations.map((ann, idx) => {
    const tag = `#${idx + 1}`;
    const note = ann.note.trim();
    if (ann.kind === "box" && ann.x !== undefined && ann.y !== undefined && ann.w !== undefined && ann.h !== undefined) {
      return `- ${tag} [框选区域] rect=(x:${fmtCoord(ann.x)}, y:${fmtCoord(ann.y)}, w:${ann.w.toFixed(3)}, h:${ann.h.toFixed(3)}) center=(rx:${fmtCoord(ann.rx)}, ry:${fmtCoord(ann.ry)})${note ? ` · 说明：${note}` : ""}`;
    }
    return `- ${tag} [标点位置] point=(rx:${fmtCoord(ann.rx)}, ry:${fmtCoord(ann.ry)})${note ? ` · 说明：${note}` : ""}`;
  });

  const header = windowTitle
    ? `[画面功能批注 · 归一化相对坐标 0~1 · 参照窗口「${windowTitle}」]`
    : `[画面功能批注 · 归一化相对坐标 0~1]`;

  if (!base) {
    return `${header}\n${lines.join("\n")}`;
  }
  return `${base}\n\n${header}\n${lines.join("\n")}`;
}
