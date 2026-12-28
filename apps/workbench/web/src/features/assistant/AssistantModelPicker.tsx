/**
 * U06 assistant —— 按厂商分组的模型切换弹出菜单。
 */
import { IconClose, UiIcon } from "../../components/icons.tsx";
import { ModelClassBadges } from "../../components/ModelClassBadges.tsx";
import { modelClassKey, type buildModelClassMap } from "../../lib/model-class-view.ts";
import type { AssistantModelProviderGroup, EffectiveAssistantModel } from "./hud-helpers.ts";

export interface AssistantModelPickerProps {
  L: (zh: string, en: string) => string;
  selectableModelGroups: AssistantModelProviderGroup[];
  activeModelDisplay: EffectiveAssistantModel | null;
  modelClassMap: ReturnType<typeof buildModelClassMap>;
  switchingModel: boolean;
  onSelectModel: (providerId: string, modelId: string) => void;
  onOpenSettings: () => void;
  onClose: () => void;
}

export function AssistantModelPicker(props: AssistantModelPickerProps) {
  const { L, selectableModelGroups, activeModelDisplay, modelClassMap, switchingModel } = props;
  return (
    <div className="assistant-composer-popover" data-testid="assistant-model-popover" role="menu" aria-label={L("切换助手模型", "Switch Assistant Model")}>
      <div className="media-picker-head">
        <b>{L("选择 AI 助手模型", "Select Assistant Model")}</b>
        <button
          type="button"
          className="btn tiny ghost"
          style={{ marginLeft: "auto" }}
          onClick={() => {
            props.onClose();
            props.onOpenSettings();
          }}
        >
          {L("模型设置", "Settings")}
        </button>
        <button type="button" className="icon-btn lite" aria-label={L("关闭模型列表", "Close model list")} onClick={props.onClose}>
          <IconClose size={12} />
        </button>
      </div>
      <div className="assistant-model-popover-scroll">
        {selectableModelGroups.length === 0 ? (
          <p className="hint" style={{ margin: 6 }}>
            {L("暂无已载入对话模型，请先前往「设置 → 模型与路由」接入提供商或登录账号。", "No loaded chat models yet. Configure a provider in Settings.")}
          </p>
        ) : (
          selectableModelGroups.map((group) => (
            <div key={group.providerId} style={{ display: "flex", flexDirection: "column", gap: 3 }}>
              <div className="assistant-model-group-head">{group.providerName}</div>
              {group.models.map((m) => {
                const isActive =
                  activeModelDisplay?.providerId === group.providerId && activeModelDisplay?.modelId === m.id;
                return (
                  <button
                    key={`${group.providerId}::${m.id}`}
                    type="button"
                    className={`assistant-model-option ${isActive ? "active" : ""}`}
                    data-testid={`assistant-model-option-${m.id}`}
                    disabled={switchingModel}
                    onClick={() => props.onSelectModel(group.providerId, m.id)}
                  >
                    <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      <b>{m.name}</b>
                    </span>
                    <ModelClassBadges view={modelClassMap.get(modelClassKey(group.providerId, m.id))} compact />
                    {m.reasoning && <span className="tag yellow" style={{ fontSize: 8 }}>R</span>}
                    {isActive && <UiIcon name="check" size={11} />}
                  </button>
                );
              })}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
