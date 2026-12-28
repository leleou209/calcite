/**
 * U06 assistant —— 5 档权限切换弹出菜单。
 */
import type { AssistantPermissionTier } from "../../api/transport.ts";
import { IconClose, UiIcon } from "../../components/icons.tsx";
import { TIER_HINT_COPY, TIER_TEST_IDS } from "./assistant-formatters.ts";
import { ASSISTANT_PERMISSION_TIERS } from "./hud-helpers.ts";

export interface AssistantPermissionPopoverProps {
  L: (zh: string, en: string) => string;
  permissionTier: AssistantPermissionTier;
  onSelect: (tier: AssistantPermissionTier) => void;
  onClose: () => void;
}

export function AssistantPermissionPopover(props: AssistantPermissionPopoverProps) {
  const { L, permissionTier } = props;
  return (
    <div className="assistant-composer-popover" data-testid="assistant-tier-popover" role="menu" aria-label={L("AI 助手权限档位", "AI Assistant Permission Tier")}>
      <div className="media-picker-head">
        <b>{L("切换 AI 助手权限等级", "Switch Permission Level")}</b>
        <button type="button" className="icon-btn lite" aria-label={L("关闭权限菜单", "Close permission menu")} onClick={props.onClose}>
          <IconClose size={12} />
        </button>
      </div>
      <div className="assistant-tier-popover-list" role="radiogroup">
        {ASSISTANT_PERMISSION_TIERS.map((tier) => {
          const active = permissionTier === tier.id;
          const copy = TIER_HINT_COPY[tier.id];
          return (
            <button
              key={tier.id}
              type="button"
              role="radio"
              aria-checked={active}
              className={`assistant-tier-option ${active ? "active" : ""}`}
              data-testid={TIER_TEST_IDS[tier.id]}
              title={L(copy.zh, copy.en)}
              onClick={() => props.onSelect(tier.id)}
            >
              <span style={{ paddingTop: 2, flex: "none" }}>
                <UiIcon name={tier.icon} size={13} />
              </span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <b style={{ fontSize: 11.5 }}>{L(tier.label, tier.labelEn)}</b>
                  <span className="tag mono" style={{ fontSize: 8.5 }}>{tier.code}</span>
                  {active && <UiIcon name="check" size={11} />}
                </div>
                <div className="hint" style={{ margin: "2px 0 0", fontSize: 9.5, lineHeight: 1.4 }}>
                  {L(tier.title, tier.titleEn)}
                </div>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
