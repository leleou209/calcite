/**
 * Route B Stage 1 · Compact IDE Fusion Strip rendered at top of embedded VS Code views.
 *
 * Keeps outer workspace chrome off-screen while giving 1-click access to the 4 IDE modes
 * (`canvas` / `split` / `missions` / `code`) and Plugin/Settings quick launch.
 */
import { ideSwitchMode, type IdeFusionMode } from "../api/ide-host-bridge.ts";
import { UiIcon } from "../components/icons.tsx";
import { pickLocale, type LocaleId } from "../lib/i18n.ts";

export interface IdeFusionStripProps {
  locale: LocaleId;
  activeMode: IdeFusionMode;
  title?: string | null;
  readinessOk?: boolean;
  blockingCount?: number;
  onSelectCanvas?: () => void;
  onOpenPlugins?: () => void;
}

const FUSION_MODES: readonly { id: IdeFusionMode; zh: string; en: string }[] = [
  { id: "canvas", zh: "画布", en: "Canvas" },
  { id: "split", zh: "分屏协同", en: "Split" },
  { id: "missions", zh: "作战室", en: "Missions" },
  { id: "code", zh: "纯代码", en: "Code" },
];

export function IdeFusionStrip({
  locale,
  activeMode,
  title,
  readinessOk,
  blockingCount = 0,
  onSelectCanvas,
  onOpenPlugins,
}: IdeFusionStripProps) {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  return (
    <header
      className="ide-fusion-strip"
      data-testid="ide-fusion-strip"
      data-ide-mode={activeMode}
    >
      <div className="ide-fusion-brand">
        <span className="ide-fusion-badge">
          <UiIcon name="sparkles" size={12} />
          <span>Calcite IDE</span>
        </span>
        {title ? (
          <span className="ide-fusion-title" title={title}>
            {title}
          </span>
        ) : null}
        {typeof readinessOk === "boolean" ? (
          <span
            className={`ide-fusion-readiness ${readinessOk ? "is-ok" : "is-warn"}`}
            data-testid="ide-fusion-readiness"
          >
            {readinessOk
              ? L("就绪", "Ready")
              : L(`${blockingCount} 项待处理`, `${blockingCount} issue(s)`)}
          </span>
        ) : null}
      </div>

      <nav
        className="ide-fusion-mode-group"
        aria-label={L("IDE 融合模式切换", "IDE Fusion Modes")}
      >
        {FUSION_MODES.map((mode) => {
          const active = activeMode === mode.id;
          return (
            <button
              key={mode.id}
              type="button"
              className={`ide-fusion-mode-btn${active ? " is-active" : ""}`}
              data-testid={`ide-mode-btn-${mode.id}`}
              aria-pressed={active}
              onClick={() => {
                if (mode.id === "canvas") onSelectCanvas?.();
                ideSwitchMode(mode.id);
              }}
            >
              {L(mode.zh, mode.en)}
            </button>
          );
        })}
      </nav>

      <div className="ide-fusion-actions">
        {onOpenPlugins ? (
          <button
            type="button"
            className="btn tiny"
            data-testid="ide-fusion-plugins-btn"
            onClick={onOpenPlugins}
          >
            <UiIcon name="plug" size={11} />
            <span>{L("插件与扩展", "Plugins")}</span>
          </button>
        ) : null}
      </div>
    </header>
  );
}
