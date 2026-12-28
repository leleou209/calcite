import { createElement, type ComponentPropsWithRef, type ReactNode } from "react";

/**
 * Semantic status pill with soft tint background, optional leading dot,
 * expanding radar pulse halo for live states, icon slot, or compact count display.
 */

export type StatusBadgeTone = "neutral" | "info" | "success" | "warning" | "danger" | "purple";

export type StatusBadgeIconTuple = readonly (readonly [
  string,
  { readonly [key: string]: string | number },
])[];

export type StatusBadgeProps = ComponentPropsWithRef<"span"> & {
  /** Semantic color tone (default: neutral) */
  tone?: StatusBadgeTone;
  /** sm: 20px height / 11px text; md: 22px height / 12px text */
  size?: "sm" | "md";
  /** Show a small tinted status dot before the label */
  dot?: boolean;
  /** Animate an expanding radar halo around the dot for live/running states */
  live?: boolean;
  /** Optional leading icon element or SVG tuple array */
  icon?: ReactNode | StatusBadgeIconTuple;
  /** Render a compact round numeric count pill (displays `${max}+` when exceeded) */
  count?: number;
  /** Maximum count shown in full before capping with `+` (default: 99) */
  max?: number;
};

const TONES: readonly StatusBadgeTone[] = [
  "neutral",
  "info",
  "success",
  "warning",
  "danger",
  "purple",
];

const ICON_STROKE_WIDTH = 2;

/**
 * Formats a badge count as a localized non-negative whole number,
 * appending `+` when `count` exceeds `max`.
 */
export function formatBadgeCount(count: number, max = 99): string {
  const n = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  const top = Math.max(0, Math.floor(Number.isFinite(max) ? max : 99));
  const fmt = (v: number) => new Intl.NumberFormat().format(v);
  return n > top ? `${fmt(top)}+` : fmt(n);
}

const isIconTuple = (icon: unknown): icon is StatusBadgeIconTuple =>
  Array.isArray(icon) &&
  icon.length > 0 &&
  icon.every((part) => Array.isArray(part) && typeof part[0] === "string");

function BadgeGlyph({ icon }: { icon: ReactNode | StatusBadgeIconTuple }) {
  if (!isIconTuple(icon)) return <>{icon}</>;
  return (
    <svg viewBox="0 0 24 24" fill="none" focusable="false">
      {icon.map(([tag, { key, ...attrs }], i) =>
        createElement(tag, {
          ...attrs,
          key: String(key ?? i),
          ...("strokeWidth" in attrs ? { strokeWidth: ICON_STROKE_WIDTH } : null),
        }),
      )}
    </svg>
  );
}

export function StatusBadge({
  tone = "neutral",
  size = "sm",
  dot,
  live,
  icon,
  count,
  max = 99,
  className,
  children,
  ...rest
}: StatusBadgeProps) {
  const hue: StatusBadgeTone = TONES.includes(tone) ? tone : "neutral";
  const scale = size === "md" ? "md" : "sm";
  const isCount = typeof count === "number" && Number.isFinite(count);
  const lead = isCount ? null : live || dot ? "dot" : icon != null && icon !== false ? "icon" : null;
  const empty = !isCount && !lead && (children == null || children === false || children === "");
  if (empty) return null;

  return (
    <span
      className={["calcite-bdg", className].filter(Boolean).join(" ")}
      data-tone={hue}
      data-size={scale}
      data-count={isCount ? "" : undefined}
      data-lead={lead ?? undefined}
      {...rest}
    >
      {lead === "dot" && (
        <span className="calcite-bdg__dot" data-live={live ? "" : undefined} aria-hidden="true" />
      )}
      {lead === "icon" && (
        <span className="calcite-bdg__icon" aria-hidden="true">
          <BadgeGlyph icon={icon} />
        </span>
      )}
      {isCount ? (
        formatBadgeCount(count, max)
      ) : (
        <span className="calcite-bdg__label">{children}</span>
      )}
    </span>
  );
}
