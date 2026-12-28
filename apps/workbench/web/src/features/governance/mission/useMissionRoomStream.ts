import { useEffect } from "react";
import type { Governance } from "@calcite/contract";
import type { DaemonTransport } from "../../../api/transport.ts";
import type { LocaleId } from "../../../lib/i18n.ts";
import {
  parseMissionStreamEvent,
  type MissionLiveStreamItem,
} from "./MissionBoardFeed.tsx";
import type { MissionOrderUsageSummary } from "./mission-types.ts";

export interface UseMissionRoomStreamInput {
  domain: Governance.Domain | null;
  transport: DaemonTransport;
  locale: LocaleId;
  onRefresh: () => Promise<void>;
  onToolUpdate: (actor: string, toolName: string | null) => void;
  onUsageDelta: (delta: { orderId: string; inputTokens: number; outputTokens: number; estimatedUsd: number }) => void;
  onStreamItem: (item: MissionLiveStreamItem, mergeDelta: boolean) => void;
}

export function useMissionRoomStream({
  domain,
  transport,
  locale,
  onRefresh,
  onToolUpdate,
  onUsageDelta,
  onStreamItem,
}: UseMissionRoomStreamInput): void {
  useEffect(() => {
    if (!domain) return;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = (): void => {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => void onRefresh(), 150);
    };
    const sub = transport.subscribeGraph(
      domain.rootGraphId,
      (event) => {
        if (event.type === "governance_changed" || event.type === "governance_board_posted") {
          scheduleRefresh();
        }
      },
      {
        onEphemeralEvent: (event) => {
          const parsed = parseMissionStreamEvent(event, locale);
          if (!parsed) return;
          if (parsed.toolUpdate) {
            onToolUpdate(parsed.toolUpdate.actor, parsed.toolUpdate.toolName);
          }
          if (parsed.usageDelta) {
            onUsageDelta(parsed.usageDelta);
          }
          if (parsed.streamItem) {
            onStreamItem(parsed.streamItem, Boolean(parsed.mergeDelta));
          }
          if (parsed.shouldRefresh) scheduleRefresh();
        },
      },
    );
    return () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      sub.close();
    };
  }, [domain, transport, locale, onRefresh, onToolUpdate, onUsageDelta, onStreamItem]);
}

export function applyOrderUsageDelta(
  prev: Record<string, MissionOrderUsageSummary>,
  delta: { orderId: string; inputTokens: number; outputTokens: number; estimatedUsd: number },
): Record<string, MissionOrderUsageSummary> {
  const cur = prev[delta.orderId] ?? { inputTokens: 0, outputTokens: 0, estimatedUsd: 0 };
  return {
    ...prev,
    [delta.orderId]: {
      inputTokens: cur.inputTokens + delta.inputTokens,
      outputTokens: cur.outputTokens + delta.outputTokens,
      estimatedUsd: cur.estimatedUsd + delta.estimatedUsd,
    },
  };
}
