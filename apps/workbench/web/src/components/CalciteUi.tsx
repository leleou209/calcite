/**
 * Wave 7 · W7-3 暖纸明镜统一 Radix 控件层（零原生蓝色 select，零 Tailwind 依赖）。
 *
 * 仅依赖 2 个轻量 MIT 原语：`@radix-ui/react-select` + `@radix-ui/react-dropdown-menu`。
 * - Portal 挂至 document.body（z-index: 200），绝不被节点/面板 overflow 裁切；
 * - 透明映射空值 "" ↔ 内部哨兵，彻底规避 Radix Select 空字符串崩溃；
 * - 保留 data-testid / data-value / aria-label 透传，兼容所有自动化检测。
 */
import * as Select from "@radix-ui/react-select";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import type { CSSProperties, ReactNode } from "react";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { UiIcon } from "./icons.tsx";

const EMPTY_SENTINEL = "__calcite_empty__";

export interface CalciteSelectOption {
  value: string;
  label: string;
  hint?: string;
  disabled?: boolean;
  /** 可选的图标节点（统一使用 UiIcon / ElementIcon 渲染，禁止 emoji）。 */
  icon?: ReactNode;
}

export interface CalciteSelectGroup {
  label: string;
  options: CalciteSelectOption[];
}

export interface CalciteSelectProps {
  value: string;
  onValueChange: (value: string) => void;
  options?: CalciteSelectOption[];
  groups?: CalciteSelectGroup[];
  placeholder?: string;
  disabled?: boolean;
  ariaLabel?: string;
  title?: string;
  className?: string;
  style?: CSSProperties;
  compact?: boolean;
  testId?: string;
  /** 兼容直接透传 `<CalciteSelect data-testid="...">` 的旧静态契约。 */
  "data-testid"?: string;
}

const toRadixValue = (v: string): string => (v === "" ? EMPTY_SENTINEL : v);
const fromRadixValue = (v: string): string => (v === EMPTY_SENTINEL ? "" : v);

export function CalciteSelect(props: CalciteSelectProps) {
  const [locale] = useLocale();
  const fallbackPlaceholder = pickLocale(locale, "请选择", "Select…");
  const flatOptions = props.options ?? [];
  const groups = props.groups ?? [];
  const allOptions: CalciteSelectOption[] = [
    ...flatOptions,
    ...groups.flatMap((g) => g.options),
  ];
  const current = allOptions.find((o) => o.value === props.value);
  const radixVal = toRadixValue(props.value);

  return (
    <Select.Root
      value={radixVal}
      onValueChange={(next) => props.onValueChange(fromRadixValue(next))}
      disabled={props.disabled}
    >
      <Select.Trigger
        className={`calcite-select-trigger${props.compact ? " compact" : ""}${props.className ? ` ${props.className}` : ""}`}
        style={props.style}
        aria-label={props.ariaLabel}
        title={props.title ?? current?.label ?? props.placeholder}
        data-testid={props["data-testid"] ?? props.testId}
        data-value={props.value}
      >
        <span className="calcite-select-value">
          {current?.icon ? <span className="calcite-select-icon" aria-hidden="true">{current.icon}</span> : null}
          <Select.Value placeholder={props.placeholder ?? fallbackPlaceholder}>
            {current?.label ?? (props.value || props.placeholder || fallbackPlaceholder)}
          </Select.Value>
        </span>
        <Select.Icon className="calcite-select-caret" aria-hidden="true">
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
            <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </Select.Icon>
      </Select.Trigger>

      <Select.Portal>
        <Select.Content
          className="calcite-select-content"
          position="popper"
          sideOffset={5}
          align="start"
          collisionPadding={8}
          avoidCollisions
        >
          <Select.Viewport className="calcite-select-viewport">
            {flatOptions.map((opt) => (
              <Select.Item
                key={opt.value || EMPTY_SENTINEL}
                value={toRadixValue(opt.value)}
                disabled={opt.disabled}
                className="calcite-select-item"
                data-option-value={opt.value}
              >
                <Select.ItemIndicator className="calcite-select-check"><UiIcon name="check" size={12} /></Select.ItemIndicator>
                {opt.icon ? <span className="calcite-select-icon" aria-hidden="true">{opt.icon}</span> : null}
                <Select.ItemText>{opt.label}</Select.ItemText>
                {opt.hint && <span className="calcite-select-hint">{opt.hint}</span>}
              </Select.Item>
            ))}

            {groups.map((group) => (
              <Select.Group key={group.label} className="calcite-select-group">
                <Select.Label className="calcite-select-group-label">{group.label}</Select.Label>
                {group.options.map((opt) => (
                  <Select.Item
                    key={`${group.label}::${opt.value || EMPTY_SENTINEL}`}
                    value={toRadixValue(opt.value)}
                    disabled={opt.disabled}
                    className="calcite-select-item"
                    data-option-value={opt.value}
                  >
                    <Select.ItemIndicator className="calcite-select-check"><UiIcon name="check" size={12} /></Select.ItemIndicator>
                    {opt.icon ? <span className="calcite-select-icon" aria-hidden="true">{opt.icon}</span> : null}
                    <Select.ItemText>{opt.label}</Select.ItemText>
                    {opt.hint && <span className="calcite-select-hint">{opt.hint}</span>}
                  </Select.Item>
                ))}
              </Select.Group>
            ))}
          </Select.Viewport>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  );
}

export interface CalciteMenuTrailingAction {
  testId?: string;
  label?: string;
  title: string;
  dot?: boolean;
  stopped?: boolean;
  onClick: () => void;
}

export type CalciteMenuItem =
  | {
      kind?: "item";
      key: string;
      label: string;
      hint?: string;
      danger?: boolean;
      disabled?: boolean;
      icon?: ReactNode;
      testId?: string;
      keepOpen?: boolean;
      trailingAction?: CalciteMenuTrailingAction;
      onSelect: () => void;
    }
  | { kind: "separator"; key: string }
  | { kind: "label"; key: string; label: string };

export interface CalciteMenuProps {
  trigger: ReactNode;
  items: CalciteMenuItem[];
  align?: "start" | "center" | "end";
  side?: "top" | "right" | "bottom" | "left";
  testId?: string;
}

export function CalciteMenu(props: CalciteMenuProps) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>{props.trigger}</DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="calcite-menu-content"
          sideOffset={6}
          align={props.align ?? "end"}
          side={props.side ?? "bottom"}
          collisionPadding={8}
          avoidCollisions
          data-testid={props.testId}
        >
          {props.items.map((item) => {
            if (item.kind === "separator") {
              return <DropdownMenu.Separator key={item.key} className="calcite-menu-sep" />;
            }
            if (item.kind === "label") {
              return (
                <DropdownMenu.Label key={item.key} className="calcite-menu-label">
                  {item.label}
                </DropdownMenu.Label>
              );
            }
            if (item.trailingAction) {
              const trailing = item.trailingAction;
              return (
                <div key={item.key} className="calcite-menu-row">
                  <DropdownMenu.Item
                    className={`calcite-menu-item calcite-menu-item-row-main${item.danger ? " danger" : ""}`}
                    disabled={item.disabled}
                    data-testid={item.testId}
                    onSelect={(event) => {
                      if (item.keepOpen) event.preventDefault();
                      item.onSelect();
                    }}
                  >
                    {item.icon ? <span className="calcite-menu-icon" aria-hidden="true">{item.icon}</span> : null}
                    <span>{item.label}</span>
                    {item.hint && <span className="calcite-menu-hint">{item.hint}</span>}
                  </DropdownMenu.Item>
                  <button
                    type="button"
                    className={`calcite-menu-estop-dot-btn${trailing.stopped ? " stopped" : ""}`}
                    data-testid={trailing.testId}
                    title={trailing.title}
                    aria-label={trailing.title}
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      trailing.onClick();
                    }}
                  >
                    {trailing.dot !== false && <i className="calcite-menu-estop-dot" aria-hidden="true" />}
                    {trailing.label && <span>{trailing.label}</span>}
                  </button>
                </div>
              );
            }
            return (
              <DropdownMenu.Item
                key={item.key}
                className={`calcite-menu-item${item.danger ? " danger" : ""}`}
                disabled={item.disabled}
                data-testid={item.testId}
                onSelect={(event) => {
                  if (item.keepOpen) event.preventDefault();
                  item.onSelect();
                }}
              >
                {item.icon ? <span className="calcite-menu-icon" aria-hidden="true">{item.icon}</span> : null}
                <span>{item.label}</span>
                {item.hint && <span className="calcite-menu-hint">{item.hint}</span>}
              </DropdownMenu.Item>
            );
          })}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
