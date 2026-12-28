/**
 * U03 Node card semantic CSS variable tokens (AG-02 compliant: zero hardcoded
 * raw white/black light/dark hex literals).
 */
import type { FlowNodeData } from "../../lib/flow-graph.ts";

export const INK = "var(--node-text-1, var(--text-1, #17171A))";
export const LINE = "var(--node-border, var(--border, #E4DEC9))";
export const MUTED = "var(--node-text-2, var(--text-2, #57534E))";
export const PAPER = "var(--node-preview-bg, var(--surface-2, #FAF8F3))";
export const NODE_BG = "var(--node-bg, var(--surface-1))";
export const CHIP_BG = "var(--node-chip-bg, var(--surface-2, #F6F3EB))";
export const DIVIDER = "var(--node-divider, var(--border, #EFEAE0))";

export const tintBg = (accent: string, pct = 15, base = NODE_BG): string =>
  `color-mix(in srgb, ${accent} ${pct}%, ${base})`;
export const tintFg = (accent: string, pct = 36, base = INK): string =>
  `color-mix(in srgb, ${accent} ${pct}%, ${base})`;
export const tintBorder = (accent: string, pct = 38, base = LINE): string =>
  `color-mix(in srgb, ${accent} ${pct}%, ${base})`;

export const STATUS_TONES: Record<FlowNodeData["runState"], { bg: string; fg: string; border: string }> = {
  ready: { bg: CHIP_BG, fg: MUTED, border: LINE },
  pending: { bg: CHIP_BG, fg: MUTED, border: LINE },
  running: { bg: tintBg("#F59E0B", 16), fg: tintFg("#D97706", 36), border: tintBorder("#F59E0B", 48) },
  sustained: { bg: tintBg("var(--green)", 16), fg: tintFg("var(--green)", 42), border: tintBorder("var(--green)", 54) },
  waiting: { bg: tintBg("#F97316", 16), fg: tintFg("#EA580C", 36), border: tintBorder("#FB923C", 48) },
  complete: { bg: tintBg("#10B981", 16), fg: tintFg("#059669", 36), border: tintBorder("#10B981", 44) },
  failed: { bg: tintBg("#EF4444", 16), fg: tintFg("#DC2626", 36), border: tintBorder("#EF4444", 46) },
  skipped: { bg: CHIP_BG, fg: MUTED, border: LINE },
};

export const DIFF_TONES = {
  modified: { bg: tintBg("#0EA5E9", 14), fg: tintFg("#0369A1", 36), border: tintBorder("#0EA5E9", 50) },
  added: { bg: tintBg("#10B981", 14), fg: tintFg("#047857", 36), border: tintBorder("#10B981", 50) },
  deleted: { bg: tintBg("#EF4444", 14), fg: tintFg("#B91C1C", 36), border: tintBorder("#EF4444", 48) },
} as const;

export const WEB_SURFACE = "var(--surface, var(--node-bg, var(--surface-1)))";
export const WEB_SURFACE_2 = "var(--surface-2, var(--node-preview-bg))";
export const WEB_INK = "var(--ink, var(--node-text-1, var(--text-1)))";
export const WEB_MUTED = "var(--muted, var(--node-text-2, var(--text-2)))";
export const WEB_LINE = "var(--line, var(--node-border, var(--border)))";
export const WEB_ACCENT = "var(--accent, var(--theme-accent))";

/** 当卡片顶边距视口顶部小于此阈值时，悬停快捷条自动翻转至卡片底侧，避免被顶部 HUD 遮挡。 */
export const QUICKBAR_TOP_FLIP_THRESHOLD = 108;
