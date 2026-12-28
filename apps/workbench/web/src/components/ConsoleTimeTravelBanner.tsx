/**
 * Wave B (UX-2) · BottomConsole synchronized Time-Travel indicator bar.
 *
 * Displayed above Step Outputs / Timing & Cost panes whenever the user scrubs
 * the canvas TimelineScrubber into historical replay mode.
 */
import { pickLocale, type LocaleId } from "../lib/i18n.ts";
import { IconPlay, UiIcon } from "./icons.tsx";

export interface ConsoleTimeTravelBannerProps {
  seq: number;
  stepNodeLabel?: string | null;
  locale: LocaleId;
  onReplayFromStep?: () => void;
  onExitTimeTravel?: () => void;
}

export function ConsoleTimeTravelBanner({
  seq,
  stepNodeLabel,
  locale,
  onReplayFromStep,
  onExitTimeTravel,
}: ConsoleTimeTravelBannerProps) {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  return (
    <div
      className="ux-timetravel-console-bar"
      data-testid="console-timetravel-banner"
      role="status"
    >
      <span className="ux-timetravel-console-copy">
        <UiIcon name="clock" size={12} />
        <strong>{L(`历史回放 · 第 ${seq} 步`, `Time Travel · Step #${seq}`)}</strong>
        {stepNodeLabel ? (
          <span className="ux-timetravel-console-node">{stepNodeLabel}</span>
        ) : null}
      </span>
      <span className="ux-timetravel-console-actions">
        {onReplayFromStep ? (
          <button
            type="button"
            className="btn tiny primary"
            data-testid="console-timetravel-replay-btn"
            onClick={onReplayFromStep}
          >
            <IconPlay size={10} /> {L(`从第 ${seq} 步复跑`, `Replay From #${seq}`)}
          </button>
        ) : null}
        {onExitTimeTravel ? (
          <button
            type="button"
            className="btn tiny"
            data-testid="console-timetravel-live-btn"
            onClick={onExitTimeTravel}
          >
            {L("回到实时", "Back to Live")}
          </button>
        ) : null}
      </span>
    </div>
  );
}
