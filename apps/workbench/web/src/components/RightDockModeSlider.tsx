import { useEffect, useRef, useState } from "react";
import { IconShield, IconSliders, IconSpark } from "./icons.tsx";
import { useLocale } from "../lib/i18n.ts";
import { serverTruth } from "../store/index.ts";
import { useServerTruthSelector } from "../store/hooks.ts";

export type RightDockMode = "assistant" | "governance" | "context";

export interface RightDockModeSliderProps {
  mode: RightDockMode;
  onChange: (mode: RightDockMode) => void;
  /** SW-3：治理待处理数（缺省自动订阅 serverTruth.governancePendingCount）。 */
  governancePendingCount?: number;
}

const MODE_ORDER: Readonly<Record<RightDockMode, number>> = {
  assistant: 0,
  governance: 1,
  context: 2,
};

/**
 * 统一右侧边栏顶部的三态滑动切换器：在同一个抽屉容器内平滑切换「AI 助手」「治理」与「上下文（子智能体与上下文管理）」。
 */
export function RightDockModeSlider(props: RightDockModeSliderProps) {
  const [locale] = useLocale();
  const isEn = locale === "en-US";
  const { mode, onChange } = props;
  const storePendingCount = useServerTruthSelector(serverTruth, (s) => s.governancePendingCount);
  const pendingCount = props.governancePendingCount ?? storePendingCount;
  const prevModeRef = useRef<RightDockMode>(mode);
  const [dir, setDir] = useState<"right" | "left" | null>(null);
  const [pressed, setPressed] = useState(false);

  useEffect(() => {
    if (prevModeRef.current !== mode) {
      setDir(MODE_ORDER[mode] > MODE_ORDER[prevModeRef.current] ? "right" : "left");
      prevModeRef.current = mode;
    }
  }, [mode]);

  const endPress = () => setPressed(false);

  return (
    <div
      className="right-dock-slider"
      data-active={mode}
      data-dir={dir ?? undefined}
      data-pressed={pressed || undefined}
      data-testid="right-dock-mode-slider"
      role="tablist"
      aria-label={isEn ? "Right dock panel switch" : "右侧栏模式切换"}
      onPointerDown={() => setPressed(true)}
      onPointerUp={endPress}
      onPointerLeave={endPress}
      onPointerCancel={endPress}
    >
      <span className="right-dock-slider-thumb" data-dir={dir ?? undefined} aria-hidden="true" />
      <button
        type="button"
        role="tab"
        aria-selected={mode === "assistant"}
        className={`right-dock-slider-btn ${mode === "assistant" ? "active" : ""}`}
        data-testid="dock-tab-assistant"
        onClick={() => onChange("assistant")}
        title={isEn ? "Switch to AI Assistant" : "切换到 AI 助手"}
      >
        <IconSpark size={12} />
        <span>{isEn ? "AI" : "AI 助手"}</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={mode === "governance"}
        className={`right-dock-slider-btn ${mode === "governance" ? "active" : ""}`}
        data-testid="dock-tab-governance"
        onClick={() => onChange("governance")}
        title={isEn ? "Switch to Governance" : "切换到治理"}
      >
        <IconShield size={12} />
        <span>{isEn ? "Governance" : "治理"}</span>
        {pendingCount > 0 && (
          <span
            className="dock-gov-pending-badge"
            data-testid="dock-gov-pending-badge"
            aria-label={
              isEn
                ? `${pendingCount} pending governance item${pendingCount === 1 ? "" : "s"}`
                : `${pendingCount} 项治理待处理`
            }
          >
            {pendingCount > 99 ? "99+" : pendingCount}
          </span>
        )}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={mode === "context"}
        className={`right-dock-slider-btn ${mode === "context" ? "active" : ""}`}
        data-testid="dock-tab-context"
        onClick={() => onChange("context")}
        title={isEn ? "Context Management & Assistant Subagents" : "上下文管理与助手子智能体配置"}
      >
        <IconSliders size={12} />
        <span>{isEn ? "Context" : "上下文"}</span>
      </button>
    </div>
  );
}
