/**
 * UX-P2-4 · Upstream Connected Port & Blackboard State Binding Bar.
 * Mounted above System Prompt & Media Prompt editors so users can see live wired inputs
 * and insert variable/state references in 1 click.
 */
import { useMemo } from "react";
import { UiIcon } from "../../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import type { Prefab, Topology } from "../../../types.ts";

export interface UpstreamBindingBarProps {
  nodeUid: string;
  topology: Topology;
  prefabs?: readonly Prefab[];
  locale: LocaleId;
  onInsertToken: (token: string) => void;
  onOpenBlackboard?: () => void;
}

export function UpstreamBindingBar({
  nodeUid,
  topology,
  prefabs = [],
  locale,
  onInsertToken,
  onOpenBlackboard,
}: UpstreamBindingBarProps) {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const upstreamChips = useMemo(() => {
    const out: Array<{ key: string; label: string; token: string; toPort?: string }> = [];
    const seen = new Set<string>();
    for (const edge of Object.values(topology.edges)) {
      if (!edge.enabled || edge.to !== nodeUid) continue;
      const src = topology.nodes[edge.from];
      const srcPrefab = src?.prefabId ? prefabs.find((p) => p.id === src.prefabId) : undefined;
      const srcLabel = String(src?.overrides?.label || srcPrefab?.name || edge.from);
      const portSuffix = edge.fromPort ? `.${edge.fromPort}` : "";
      const key = `${edge.from}:${edge.fromPort ?? "out"}:${edge.toPort ?? "in"}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        key,
        label: edge.toPort ? `${srcLabel}${portSuffix} -> ${edge.toPort}` : `${srcLabel}${portSuffix}`,
        token: edge.toPort ? `{{input.${edge.toPort}}}` : `{{${edge.from}${portSuffix}}}`,
        ...(edge.toPort ? { toPort: edge.toPort } : {}),
      });
    }
    return out;
  }, [topology.edges, topology.nodes, nodeUid, prefabs]);

  const blackboardKeys = useMemo(() => Object.keys(topology.blackboard ?? {}), [topology.blackboard]);

  if (upstreamChips.length === 0 && blackboardKeys.length === 0) return null;

  return (
    <div className="ux2-upstream-bar" data-testid="inspector-upstream-binding-bar">
      <div className="ux2-upstream-head">
        <span>
          {L("已接入上游与状态槽（点击插入引用）", "Wired Upstreams & State Slots (click to insert)")}
        </span>
        {onOpenBlackboard && (
          <button
            type="button"
            className="link"
            data-testid="upstream-bar-open-bb-btn"
            onClick={onOpenBlackboard}
          >
            <UiIcon name="database" size={10} /> {L("状态槽", "State")}
          </button>
        )}
      </div>
      <div className="ux2-upstream-chips">
        {upstreamChips.map((chip) => (
          <button
            key={chip.key}
            type="button"
            className="ux2-upstream-chip mono"
            data-testid={`upstream-chip-${chip.key}`}
            title={L(`插入 ${chip.token}`, `Insert ${chip.token}`)}
            onClick={() => onInsertToken(chip.token)}
          >
            <UiIcon name="cable" size={10} />
            <span>{chip.label}</span>
          </button>
        ))}
        {blackboardKeys.map((bbKey) => (
          <button
            key={`bb:${bbKey}`}
            type="button"
            className="ux2-upstream-chip is-state mono"
            data-testid={`upstream-bb-chip-${bbKey}`}
            title={L(`插入状态变量 {{blackboard.${bbKey}}}`, `Insert state variable {{blackboard.${bbKey}}}`)}
            onClick={() => onInsertToken(`{{blackboard.${bbKey}}}`)}
          >
            <UiIcon name="database" size={10} />
            <span>${bbKey}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
