import { useEffect, type ReactNode } from "react";
import type { DaemonTransport, ProjectListResult } from "../../api/transport.ts";
import type { InteractionStore } from "../../store/interaction-store.ts";
import type { ServerTruthState } from "../../store/server-truth.ts";
import type { Prefab, RunView, Topology } from "../../types.ts";
import { IconClose } from "../../components/icons.tsx";
import { resolveNodeDisplayName } from "../../lib/ui-labels.ts";
import { pickLocale, useLocale } from "../../lib/i18n.ts";

export function nodeLabelOf(
  topology: Topology | null | undefined,
  uid: string,
  prefabs?: readonly Prefab[] | Record<string, Prefab>,
): string {
  return resolveNodeDisplayName(uid, topology, prefabs);
}

export interface ModalHostProps {
  transport: DaemonTransport;
  server: ServerTruthState;
  interactionStore: InteractionStore;
  project?: ProjectListResult | null;
  onRefresh: () => Promise<void>;
  onGraphChange: (graphId: string) => void;
  onConnect: (baseUrl: string, token: string) => Promise<boolean>;
  onRunStarted: (run: RunView) => void;
}

export function Modal(props: {
  title: string;
  subtitle?: string;
  subtitleTitle?: string;
  subtitleTestId?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  sideDock?: boolean;
}) {
  const [locale] = useLocale();
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") props.onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props.onClose]);
  return (
    <div
      className={`modal-layer modal-backdrop ${props.sideDock ? "side-dock" : ""}`}
      role="presentation"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <div className="modal" role="dialog" aria-modal="true" aria-label={props.title}>
        <header className="modal-head">
          <div>
            <h2>{props.title}</h2>
            {props.subtitle && (
              <p title={props.subtitleTitle} data-testid={props.subtitleTestId}>
                {props.subtitle}
              </p>
            )}
          </div>
          <button
            className="icon-btn"
            onClick={props.onClose}
            aria-label={pickLocale(locale, "关闭", "Close")}
          >
            <IconClose size={15} />
          </button>
        </header>
        <div className="modal-body">{props.children}</div>
        {props.footer && <footer className="modal-foot">{props.footer}</footer>}
      </div>
    </div>
  );
}
