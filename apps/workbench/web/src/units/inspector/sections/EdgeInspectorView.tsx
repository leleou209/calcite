/**
 * UX-P2-1 · Unified Edge Inspector (kind / conditionRoute / label / returnPolicy).
 * Zero native select elements (uses CalciteSelect), zero bare hex literals, commitMode: "draft".
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { DaemonTransport } from "../../../api/transport.ts";
import { CalciteSelect } from "../../../components/CalciteUi.tsx";
import { UiIcon } from "../../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import { formatEdgeKind } from "../../../lib/ui-labels.ts";
import { serverTruth } from "../../../store/index.ts";
import type { EdgeDef, EdgeKind, Prefab, Topology } from "../../../types.ts";

export interface UpstreamPeekEntry {
  entry?: number;
  status?: string;
  output?: { content?: string; route?: string; verdict?: string; error?: string };
}

export type UpstreamPeekRpcResult =
  | UpstreamPeekEntry[]
  | { entries?: UpstreamPeekEntry[] }
  | null
  | undefined;

export function extractUpstreamPeekEntries(res: UpstreamPeekRpcResult): UpstreamPeekEntry[] {
  return Array.isArray(res) ? res : (Array.isArray(res?.entries) ? res.entries : []);
}

const MAX_PEEK_PREVIEW_CHARS = 2400;

export interface EdgeInspectorViewProps {
  edge: EdgeDef;
  topology: Topology;
  prefabs?: readonly Prefab[];
  branchId?: string | null;
  transport: DaemonTransport;
  locale: LocaleId;
  notify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
  onTopologyApplied?: (next: Topology) => void;
  onDraftDirty?: () => void;
  onClose?: () => void;
}

const EDGE_KIND_OPTIONS: ReadonlyArray<{ value: EdgeKind; zh: string; en: string }> = [
  { value: "required", zh: "正常流转 (required)", en: "Required Flow" },
  { value: "optional", zh: "可选参考 (optional)", en: "Optional Context" },
  { value: "conditional", zh: "条件路由 (conditional)", en: "Conditional Route" },
  { value: "return", zh: "回环重入 (return)", en: "Return Loop" },
  { value: "reject", zh: "打回重做 (reject)", en: "Reject / Rework" },
  { value: "error", zh: "出错兜底 (error)", en: "On Error" },
];

export function EdgeInspectorView({
  edge,
  topology,
  prefabs = [],
  branchId,
  transport,
  locale,
  notify,
  onTopologyApplied,
  onDraftDirty,
  onClose,
}: EdgeInspectorViewProps) {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [kind, setKind] = useState<EdgeKind>(edge.kind);
  const [label, setLabel] = useState(edge.label ?? "");
  const [conditionRoute, setConditionRoute] = useState(edge.conditionRoute ?? "");
  const [resetMode, setResetMode] = useState<"warm" | "cold">(edge.returnPolicy?.resetMode ?? "warm");
  const [maxIterations, setMaxIterations] = useState<string>(
    edge.returnPolicy?.maxIterations !== undefined ? String(edge.returnPolicy.maxIterations) : "8",
  );
  const [cooldownMs, setCooldownMs] = useState<string>(
    edge.returnPolicy?.cooldownMs !== undefined ? String(edge.returnPolicy.cooldownMs) : "0",
  );
  const [continuous, setContinuous] = useState<boolean>(Boolean(edge.returnPolicy?.continuous));
  const [saving, setSaving] = useState(false);
  const [peekOpen, setPeekOpen] = useState(false);
  const [peekLoading, setPeekLoading] = useState(false);
  const [peekEntry, setPeekEntry] = useState<UpstreamPeekEntry | null>(null);
  const [peekError, setPeekError] = useState<string | null>(null);
  const [peekCopied, setPeekCopied] = useState(false);

  const effectiveBranchId = branchId ?? serverTruth.getSnapshot().activeBranchId ?? undefined;

  const fetchUpstreamPeek = useCallback(async (): Promise<void> => {
    setPeekLoading(true);
    setPeekError(null);
    try {
      const res = await transport.rpc<UpstreamPeekRpcResult>("archive.list_entries", {
        graphId: topology.id,
        ...(effectiveBranchId ? { branchId: effectiveBranchId } : {}),
        nodeUid: edge.from,
      });
      const list = extractUpstreamPeekEntries(res);
      setPeekEntry(list.length > 0 ? (list[list.length - 1] ?? null) : null);
    } catch (err) {
      setPeekEntry(null);
      setPeekError((err as Error).message || L("读取上游输出失败", "Failed to load upstream output"));
    } finally {
      setPeekLoading(false);
    }
  }, [edge.from, effectiveBranchId, locale, topology.id, transport]);

  useEffect(() => {
    setPeekEntry(null);
    setPeekError(null);
    setPeekCopied(false);
  }, [edge.id, edge.from, topology.id]);

  useEffect(() => {
    if (!peekOpen) return;
    let active = true;
    setPeekLoading(true);
    setPeekError(null);
    void transport
      .rpc<UpstreamPeekRpcResult>("archive.list_entries", {
        graphId: topology.id,
        ...(effectiveBranchId ? { branchId: effectiveBranchId } : {}),
        nodeUid: edge.from,
      })
      .then((res) => {
        if (!active) return;
        const list = extractUpstreamPeekEntries(res);
        setPeekEntry(list.length > 0 ? (list[list.length - 1] ?? null) : null);
      })
      .catch((err) => {
        if (!active) return;
        setPeekEntry(null);
        setPeekError((err as Error).message || L("读取上游输出失败", "Failed to load upstream output"));
      })
      .finally(() => {
        if (active) setPeekLoading(false);
      });
    return () => {
      active = false;
    };
  }, [edge.from, effectiveBranchId, locale, peekOpen, topology.id, transport]);

  const peekText = (peekEntry?.output?.content ?? peekEntry?.output?.error ?? "").trim();
  const peekPreview =
    peekText.length > MAX_PEEK_PREVIEW_CHARS
      ? `${peekText.slice(0, MAX_PEEK_PREVIEW_CHARS)}\n…`
      : peekText;
  const peekTokens = peekText.length > 0 ? Math.max(1, Math.round(peekText.length / 2.6)) : 0;

  const copyUpstreamPeek = async (): Promise<void> => {
    if (!peekText) return;
    try {
      await navigator.clipboard?.writeText(peekText);
      setPeekCopied(true);
      notify(L("已复制上游最新输出", "Copied latest upstream output"), "info");
      window.setTimeout(() => setPeekCopied(false), 1600);
    } catch (err) {
      setPeekCopied(false);
      notify(
        L(`复制失败：${(err as Error).message}`, `Copy failed: ${(err as Error).message}`),
        "warn",
      );
    }
  };

  useEffect(() => {
    setKind(edge.kind);
    setLabel(edge.label ?? "");
    setConditionRoute(edge.conditionRoute ?? "");
    setResetMode(edge.returnPolicy?.resetMode ?? "warm");
    setMaxIterations(
      edge.returnPolicy?.maxIterations !== undefined ? String(edge.returnPolicy.maxIterations) : "8",
    );
    setCooldownMs(
      edge.returnPolicy?.cooldownMs !== undefined ? String(edge.returnPolicy.cooldownMs) : "0",
    );
    setContinuous(Boolean(edge.returnPolicy?.continuous));
  }, [edge.id, edge.kind, edge.label, edge.conditionRoute, edge.returnPolicy]);

  const fromNode = topology.nodes[edge.from];
  const toNode = topology.nodes[edge.to];
  const fromPrefab = fromNode?.prefabId ? prefabs.find((p) => p.id === fromNode.prefabId) : undefined;
  const toPrefab = toNode?.prefabId ? prefabs.find((p) => p.id === toNode.prefabId) : undefined;
  const fromLabel = String(fromNode?.overrides?.label || fromPrefab?.name || edge.from);
  const toLabel = String(toNode?.overrides?.label || toPrefab?.name || edge.to);

  const routeSuggestions = useMemo(() => {
    const out = new Set<string>();
    const contractRoutes = fromNode?.overrides?.outputContract?.routes ?? fromPrefab?.defaults?.outputContract?.routes;
    if (Array.isArray(contractRoutes)) {
      for (const r of contractRoutes) {
        if (typeof r === "string" && r.trim()) out.add(r.trim());
      }
    }
    const ports = fromNode?.overrides?.ports?.outputs ?? fromPrefab?.defaults?.ports?.outputs ?? [];
    for (const p of ports) {
      if (p.routeKey && p.routeKey.trim()) out.add(p.routeKey.trim());
      else if (p.role === "route" && p.id) out.add(p.id);
    }
    if (edge.fromPort && !["required", "pass", "out"].includes(edge.fromPort)) {
      out.add(edge.fromPort);
    }
    return [...out];
  }, [fromNode, fromPrefab, edge.fromPort]);

  const saveEdge = async (): Promise<void> => {
    if (saving) return;
    setSaving(true);
    try {
      const parsedMax = Number(maxIterations);
      const parsedCooldown = Number(cooldownMs);
      const patch: Record<string, unknown> = {
        kind,
        label: label.trim() || undefined,
      };
      if (kind === "conditional") {
        patch.conditionRoute = conditionRoute.trim() || routeSuggestions[0] || "*";
      } else {
        patch.conditionRoute = undefined;
      }
      if (kind === "return") {
        patch.returnPolicy = {
          resetMode,
          ...(continuous
            ? { continuous: true }
            : {
                continuous: false,
                maxIterations: Number.isFinite(parsedMax) && parsedMax >= 1 ? Math.floor(parsedMax) : 8,
              }),
          cooldownMs: Number.isFinite(parsedCooldown) && parsedCooldown >= 0 ? Math.floor(parsedCooldown) : 0,
        };
      }
      const res = await transport.rpc<{ ok?: boolean; graph?: Topology; message?: string }>("graph.apply", {
        graphId: topology.id,
        baseVersion: topology.version,
        idempotencyKey: `edge-${edge.id}-${Date.now()}`,
        commitMode: "draft",
        ops: [{ op: "update_edge", id: edge.id, patch }],
      });
      if (res?.ok === false) {
        throw new Error(res.message ?? L("保存连线设置被拒绝", "Edge update rejected"));
      }
      if (res?.graph) onTopologyApplied?.(res.graph);
      onDraftDirty?.();
      notify(L("连线设置已保存", "Edge settings saved"), "success");
    } catch (err) {
      notify(
        L(`保存连线设置失败：${(err as Error).message}`, `Failed to save edge settings: ${(err as Error).message}`),
        "error",
      );
    } finally {
      setSaving(false);
    }
  };

  const deleteEdge = async (): Promise<void> => {
    if (saving) return;
    setSaving(true);
    try {
      const res = await transport.rpc<{ ok?: boolean; graph?: Topology; message?: string }>("graph.apply", {
        graphId: topology.id,
        baseVersion: topology.version,
        idempotencyKey: `edge-del-${edge.id}-${Date.now()}`,
        commitMode: "draft",
        ops: [{ op: "remove_edge", id: edge.id }],
      });
      if (res?.ok === false) {
        throw new Error(res.message ?? L("断开连线失败", "Failed to delete edge"));
      }
      if (res?.graph) onTopologyApplied?.(res.graph);
      onDraftDirty?.();
      notify(L("已断开连线", "Edge removed"), "info");
      onClose?.();
    } catch (err) {
      notify(L(`断开连线失败：${(err as Error).message}`, `Failed to remove edge: ${(err as Error).message}`), "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="insp-body" data-testid="edge-inspector-panel">
      <div className="ux2-edge-inspector">
        <div className="ux2-edge-head">
          <div className="ux2-edge-head-left">
            <UiIcon name="cable" size={14} />
            <strong>{L("连线属性与回环策略", "Edge & Loop Policy")}</strong>
            <span className="ux2-edge-kind-badge" data-testid="edge-inspector-kind-badge">
              {formatEdgeKind(kind)}
            </span>
          </div>
          {onClose && (
            <button
              type="button"
              className="icon-btn lite"
              data-testid="inspector-close-btn"
              aria-label={L("关闭属性栏", "Close Inspector")}
              onClick={onClose}
            >
              <UiIcon name="close" size={12} />
            </button>
          )}
        </div>

        <div className="ux2-edge-route-pill mono" data-testid="edge-inspector-endpoints">
          <span>{fromLabel}{edge.fromPort ? `.${edge.fromPort}` : ""}</span>
          <UiIcon name="chevron-right" size={11} />
          <span>{toLabel}{edge.toPort ? `.${edge.toPort}` : ""}</span>
        </div>

        <div className="ux2-edge-subbox" data-testid="edge-inspector-peek-card" style={{ gap: 7 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
            <button
              type="button"
              className="btn tiny"
              data-testid="edge-inspector-peek-toggle"
              aria-expanded={peekOpen}
              onClick={() => setPeekOpen((prev) => !prev)}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                flex: 1,
                justifyContent: "flex-start",
                background: "transparent",
                border: "none",
                padding: "2px 0",
                color: "var(--text-1)",
                fontWeight: 700,
                fontSize: 11.5,
                cursor: "pointer",
              }}
            >
              <UiIcon name={peekOpen ? "chevron-down" : "chevron-right"} size={11} />
              <UiIcon name="eye" size={12} />
              <span>{L("上游输出窥视", "Live Upstream Output")}</span>
              {peekEntry?.entry !== undefined && (
                <span className="ux2-edge-kind-badge mono" style={{ marginLeft: "auto" }}>
                  {L(`第 ${peekEntry.entry} 轮`, `R#${peekEntry.entry}`)}
                </span>
              )}
            </button>
            {peekOpen && (
              <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <button
                  type="button"
                  className="icon-btn lite"
                  data-testid="edge-inspector-peek-refresh"
                  title={L("刷新上游输出", "Refresh upstream output")}
                  aria-label={L("刷新上游输出", "Refresh upstream output")}
                  disabled={peekLoading}
                  onClick={() => void fetchUpstreamPeek()}
                >
                  <UiIcon name="refresh" size={11} />
                </button>
                <button
                  type="button"
                  className="btn tiny"
                  data-testid="edge-inspector-peek-copy"
                  disabled={!peekText}
                  onClick={() => void copyUpstreamPeek()}
                >
                  <UiIcon name={peekCopied ? "check" : "copy"} size={10} />
                  <span>{peekCopied ? L("已复制", "Copied") : L("复制", "Copy")}</span>
                </button>
              </div>
            )}
          </div>
          {peekOpen && (
            <div data-testid="edge-inspector-peek-body" style={{ display: "grid", gap: 6 }}>
              {peekLoading ? (
                <div className="muted" style={{ fontSize: 11 }}>
                  {L("正在读取上游最新输出…", "Loading latest upstream output…")}
                </div>
              ) : peekError ? (
                <div className="muted" style={{ fontSize: 11 }}>
                  {L(`读取失败：${peekError}`, `Failed to load: ${peekError}`)}
                </div>
              ) : peekText ? (
                <>
                  <div
                    className="muted mono"
                    style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 10.5 }}
                  >
                    <span>{fromLabel}</span>
                    {peekEntry?.output?.route && <span>route: {peekEntry.output.route}</span>}
                    {peekEntry?.output?.verdict && <span>{peekEntry.output.verdict}</span>}
                    <span>{L(`${peekText.length} 字 · ~${peekTokens} tok`, `${peekText.length} chars · ~${peekTokens} tok`)}</span>
                  </div>
                  <pre
                    className="mono"
                    data-testid="edge-inspector-peek-preview"
                    style={{
                      margin: 0,
                      maxHeight: 160,
                      overflowY: "auto",
                      padding: "7px 9px",
                      borderRadius: 7,
                      background: "var(--surface-1)",
                      border: "1px solid var(--border)",
                      color: "var(--text-1)",
                      fontSize: 11,
                      lineHeight: 1.45,
                      whiteSpace: "pre-wrap",
                      wordBreak: "break-word",
                    }}
                  >
                    {peekPreview}
                  </pre>
                </>
              ) : (
                <div className="muted" style={{ fontSize: 11 }}>
                  {L(
                    "上游节点暂无运行输出；运行产线后可在此实时查看最新流转内容。",
                    "No upstream output recorded yet; run the pipeline to inspect live payload here.",
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="ux2-edge-field">
          <span>{L("连线语义类型", "Edge Kind")}</span>
          <CalciteSelect
            testId="edge-inspector-kind-select"
            ariaLabel={L("连线语义类型", "Edge Kind")}
            value={kind}
            onValueChange={(next) => {
              const nextKind = next as EdgeKind;
              setKind(nextKind);
              if (nextKind === "conditional" && !conditionRoute.trim() && routeSuggestions[0]) {
                setConditionRoute(routeSuggestions[0]);
              }
            }}
            options={EDGE_KIND_OPTIONS.map((opt) => ({ value: opt.value, label: L(opt.zh, opt.en) }))}
          />
        </div>

        {kind === "conditional" && (
          <div className="ux2-edge-subbox" data-testid="edge-inspector-route-box">
            <label className="ux2-edge-field">
              <span>{L("条件路由键（conditionRoute）", "Condition Route Key")}</span>
              <input
                type="text"
                className="input mono"
                data-testid="edge-inspector-route-input"
                value={conditionRoute}
                placeholder={L("如 tool_calls / final / *", "e.g. tool_calls / final / *")}
                onChange={(e) => setConditionRoute(e.target.value)}
              />
            </label>
            {routeSuggestions.length > 0 && (
              <div className="ux2-edge-chips">
                {routeSuggestions.map((routeKey) => (
                  <button
                    key={routeKey}
                    type="button"
                    className={`ux2-chip-btn mono${conditionRoute === routeKey ? " is-active" : ""}`}
                    data-testid={`edge-route-chip-${routeKey}`}
                    onClick={() => setConditionRoute(routeKey)}
                  >
                    {routeKey}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {kind === "return" && (
          <div className="ux2-edge-subbox" data-testid="edge-inspector-return-policy">
            <strong style={{ fontSize: 12 }}>{L("回环策略（returnPolicy）", "Return Loop Policy")}</strong>
            <div className="ux2-edge-field">
              <span>{L("重置模式", "Reset Mode")}</span>
              <CalciteSelect
                testId="edge-inspector-reset-mode"
                ariaLabel={L("重置模式", "Reset Mode")}
                value={resetMode}
                onValueChange={(v) => setResetMode(v === "cold" ? "cold" : "warm")}
                options={[
                  { value: "warm", label: L("warm · 热重入（保留会话与常驻服务）", "warm · Keep session & services") },
                  { value: "cold", label: L("cold · 冷重启（停机并重置状态）", "cold · Stop & cold restart") },
                ]}
              />
            </div>

            <label className="check-row" style={{ fontSize: 11.5 }}>
              <input
                type="checkbox"
                data-testid="edge-inspector-continuous"
                checked={continuous}
                onChange={(e) => setContinuous(e.target.checked)}
              />
              <span>{L("持续常驻回环（不设上限）", "Continuous loop (unbounded)")}</span>
            </label>

            <div className="ux2-edge-grid-2">
              {!continuous && (
                <label className="ux2-edge-field">
                  <span>{L("最大迭代次数", "Max Iterations")}</span>
                  <input
                    type="number"
                    min={1}
                    max={10000}
                    className="input"
                    data-testid="edge-inspector-max-iterations"
                    value={maxIterations}
                    onChange={(e) => setMaxIterations(e.target.value)}
                  />
                </label>
              )}
              <label className="ux2-edge-field">
                <span>{L("冷却间隔 (ms)", "Cooldown (ms)")}</span>
                <input
                  type="number"
                  min={0}
                  max={3600000}
                  className="input"
                  data-testid="edge-inspector-cooldown"
                  value={cooldownMs}
                  onChange={(e) => setCooldownMs(e.target.value)}
                />
              </label>
            </div>
          </div>
        )}

        <label className="ux2-edge-field">
          <span>{L("连线标签", "Edge Label")}</span>
          <input
            type="text"
            className="input"
            data-testid="edge-inspector-label-input"
            value={label}
            placeholder={L("可选说明文字", "Optional edge label")}
            onChange={(e) => setLabel(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                void saveEdge();
              }
            }}
          />
        </label>

        <div className="ux2-edge-actions">
          <button
            type="button"
            className="btn small primary"
            data-testid="edge-inspector-save-btn"
            disabled={saving}
            onClick={() => void saveEdge()}
          >
            <UiIcon name="save" size={12} />
            <span>{saving ? L("保存中…", "Saving…") : L("保存连线设置", "Save Edge")}</span>
          </button>
          <button
            type="button"
            className="btn small danger"
            data-testid="edge-inspector-delete-btn"
            disabled={saving}
            onClick={() => void deleteEdge()}
          >
            <UiIcon name="trash" size={12} />
            <span>{L("断开连线", "Delete")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
