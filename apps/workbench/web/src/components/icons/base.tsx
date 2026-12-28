/**
 * 图标基座：全站唯一 SVG 口径。
 *
 * 铁律：
 * - 24×24 viewBox、1.7 圆头描边、currentColor；不得引入第三方图标包；
 * - 图标必须是「结构图形」，禁止用 emoji / 颜文字 / Windows 字体符号充当图标；
 * - 所有图标默认 aria-hidden，语义由按钮的 aria-label / title 承担。
 */
import type { ReactNode, SVGProps } from "react";

export type IconProps = Omit<SVGProps<SVGSVGElement>, "name"> & {
  size?: number;
  strokeWidth?: number;
};

export function IconSvg({
  size = 18,
  strokeWidth = 1.7,
  children,
  ...rest
}: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {children}
    </svg>
  );
}

