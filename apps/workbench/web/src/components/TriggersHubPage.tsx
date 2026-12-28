/**
 * TriggersHubPage —— Wave 28 独立「触发器与定时任务」工作台总控中心。
 *
 * Thin orchestration shell composing split panes under `../features/triggers/*`.
 * Preserves 100% of exports and `data-testid`s (zero native select elements).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CronPreviewResult,
  FileWatchEventType,
  MountEntry,
  MountListResult,
  TriggerFolderGroup,
  TriggerHistoryRecord,
  TriggerKind,
  TriggerListResult,
  TriggerTarget,
  WorkspaceTriggerItem,
} from "../types.ts";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { formatNextFireRelative, formatTriggerStatusLabel } from "../lib/triggers-tree.ts";
import { CalciteSelect } from "./CalciteUi.tsx";
import { useConfirmDialog } from "./ConfirmAction.tsx";
import { IconPlus, UiIcon } from "./icons.tsx";
import {
  TriggerFolderTreePane,
  TriggerHistoryPane,
  TriggerSourceConfigCards,
  TriggerTargetAndPolicyCards,
  draftFromItem,
  makeCreateDraft,
  type EditorDraft,
  type TriggersHubInitialFocus,
  type TriggersHubPageProps,
} from "../features/triggers/index.ts";

export type { TriggersHubInitialFocus, TriggersHubPageProps };

export function buildWebhookCurlExample(
  webhookUrl: string,
  secret: string,
  authMode: string,
  secretHeader?: string,
): string {
  const body = '{"event":"ping"}';
  if (authMode === "header_token") {
    const header = secretHeader?.trim() || "x-calcite-token";
    return `curl -X POST "${webhookUrl}" -H "${header}: ${secret}" -H "Content-Type: application/json" -d '${body}'`;
  }
  if (authMode === "hmac_sha256") {
    const header = secretHeader?.trim() || "x-calcite-signature";
    return `BODY='${body}'; SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "${secret}" | awk '{print $NF}'); curl -X POST "${webhookUrl}" -H "${header}: sha256=$SIG" -H "Content-Type: application/json" -d "$BODY"`;
  }
  return `curl -X POST "${webhookUrl}" -H "Authorization: Bearer ${secret}" -H "Content-Type: application/json" -d '${body}'`;
}

export function TriggersHubPage(props: TriggersHubPageProps) {
  const { transport, graphs, activeGraphId, initialFocus, onLocateCanvasTrigger, onOpenGraphRun, onOpenAssistantThread } =
    props;
  const [locale] = useLocale();
  const isZh = locale === "zh-CN";
  const L = (zh: string, en: string) => pickLocale(locale, zh, en);
  const confirmDialog = useConfirmDialog();
  const handledFocusNonceRef = useRef<number | null>(null);

  const [listData, setListData] = useState<TriggerListResult | null>(null);
  const [history, setHistory] = useState<TriggerHistoryRecord[]>([]);
  const [mounts, setMounts] = useState<MountEntry[]>([]);
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<"all" | TriggerKind>("all");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<EditorDraft>(() => makeCreateDraft(graphs, activeGraphId));
  const [cronPreview, setCronPreview] = useState<CronPreviewResult | null>(null);
  const [revealedSecret, setRevealedSecret] = useState<{ secret: string; curl: string } | null>(null);
  const [banner, setBanner] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const loadAll = useCallback(
    async (focusId?: string | null) => {
      try {
        const res = await transport.rpc<TriggerListResult>("trigger.list", {
          includeEmptyGraphs: true,
          includeEmptyAssistant: true,
        });
        setListData(res);
        const effId = focusId !== undefined ? focusId : selectedId;
        if (effId) {
          const found = res.items.find((x) => x.id === effId);
          if (found) {
            setSelectedId(found.id);
            const hRes = await transport.rpc<{ records: TriggerHistoryRecord[] }>("trigger.history", {
              triggerId: found.id,
              limit: 30,
            });
            setHistory(hRes.records ?? []);
            return;
          }
        }
        const hRes = await transport.rpc<{ records: TriggerHistoryRecord[] }>("trigger.history", { limit: 30 });
        setHistory(hRes.records ?? []);
      } catch (err) {
        setBanner({ tone: "error", text: err instanceof Error ? err.message : String(err) });
      }
    },
    [transport, selectedId],
  );

  useEffect(() => {
    void loadAll();
    void transport
      .rpc<{ mounts: MountEntry[] }>("mounts.list", {})
      .then((r) => setMounts(r.mounts ?? []))
      .catch(() => setMounts([]));
  }, [transport]);

  useEffect(() => {
    const onChanged = (): void => {
      void loadAll();
    };
    window.addEventListener("calcite:triggers-changed", onChanged);
    return () => window.removeEventListener("calcite:triggers-changed", onChanged);
  }, [loadAll]);

  // 仅当存在运行中/排队中的触发记录时短周期轮询收口（空闲态零网络请求）
  const hasInFlightFire = useMemo(
    () =>
      history.some((h) => h.status === "running") ||
      (listData?.items.some((it) => it.runtime.status === "running" || it.runtime.status === "queued") ?? false),
    [history, listData],
  );
  useEffect(() => {
    if (!hasInFlightFire) return;
    const timer = window.setInterval(() => {
      void loadAll();
    }, 650);
    return () => window.clearInterval(timer);
  }, [hasInFlightFire, loadAll]);

  useEffect(() => {
    if (!initialFocus) return;
    if (handledFocusNonceRef.current === initialFocus.nonce) return;
    if (initialFocus.createForUnit) {
      handledFocusNonceRef.current = initialFocus.nonce;
      setBanner(null);
      setRevealedSecret(null);
      setSelectedId(null);
      setDraft(makeCreateDraft(graphs, activeGraphId, initialFocus.createForUnit));
      return;
    }
    if (initialFocus.selectedId && listData) {
      handledFocusNonceRef.current = initialFocus.nonce;
      const found = listData.items.find((x) => x.id === initialFocus.selectedId);
      if (found) {
        setBanner(null);
        setRevealedSecret(null);
        setSelectedId(found.id);
        setDraft(draftFromItem(found, activeGraphId || graphs[0]?.graphId || ""));
        void loadAll(found.id);
      }
    }
  }, [initialFocus, listData, graphs, activeGraphId, loadAll]);

  // 定时规则实时预览
  useEffect(() => {
    if (draft.kind !== "schedule") return;
    let alive = true;
    void transport
      .rpc<CronPreviewResult>("trigger.preview_cron", {
        mode: draft.scheduleMode,
        cron: draft.cron,
        intervalSec: draft.intervalSec,
        onceAtIso: draft.onceAtIso,
        timezone: draft.timezone,
        count: 5,
      })
      .then((r) => {
        if (alive) setCronPreview(r);
      })
      .catch(() => {
        if (alive) setCronPreview(null);
      });
    return () => {
      alive = false;
    };
  }, [transport, draft.kind, draft.scheduleMode, draft.cron, draft.intervalSec, draft.onceAtIso, draft.timezone]);

  const selectedItem = useMemo(
    () => (selectedId ? listData?.items.find((x) => x.id === selectedId) ?? null : null),
    [listData, selectedId],
  );

  const filteredFolders = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (listData?.folders ?? []).map((f) => ({
      ...f,
      items: f.items.filter((item) => {
        if (kindFilter !== "all" && item.kind !== kindFilter) return false;
        if (!q) return true;
        return (
          item.name.toLowerCase().includes(q) ||
          item.unitName.toLowerCase().includes(q) ||
          item.id.toLowerCase().includes(q) ||
          (item.description ?? "").toLowerCase().includes(q)
        );
      }),
    }));
  }, [listData, query, kindFilter]);

  const selectItem = (item: WorkspaceTriggerItem): void => {
    setSelectedId(item.id);
    setDraft(draftFromItem(item, activeGraphId || graphs[0]?.graphId || ""));
    setRevealedSecret(null);
    setBanner(null);
    void loadAll(item.id);
  };

  const startCreate = (unit?: { unitType: "graph" | "assistant"; unitId: string }): void => {
    setSelectedId(null);
    setDraft(makeCreateDraft(graphs, activeGraphId, unit));
    setRevealedSecret(null);
    setBanner(null);
  };

  const buildPayloadFromDraft = (): Record<string, unknown> => {
    const target: TriggerTarget =
      draft.targetKind === "graph_run"
        ? {
            kind: "graph_run",
            graphId: draft.targetGraphId,
            branchId: draft.targetBranchId || "main",
            runMode: draft.targetRunMode,
            ...(draft.targetGoalTemplate.trim() ? { goalTemplate: draft.targetGoalTemplate.trim() } : {}),
          }
        : draft.targetKind === "assistant_message"
          ? {
              kind: "assistant_message",
              ...(draft.targetGraphId ? { graphId: draft.targetGraphId } : {}),
              newThreadEachRun: draft.targetNewThreadEachRun,
              promptTemplate: draft.targetPromptTemplate.trim(),
              permissionTier: draft.targetPermissionTier,
            }
          : {
              kind: "governance_start",
              ...(draft.targetGraphId ? { graphId: draft.targetGraphId } : {}),
              branchId: draft.targetBranchId || "main",
              objectiveTemplate: draft.targetObjectiveTemplate.trim(),
              mode: draft.targetGovMode,
              humanFinalReview: draft.targetHumanFinalReview,
            };

    return {
      name: draft.name.trim(),
      description: draft.description.trim(),
      kind: draft.kind,
      enabled: draft.enabled,
      ...(draft.kind === "schedule"
        ? {
            schedule: {
              mode: draft.scheduleMode,
              cron: draft.cron.trim(),
              intervalSec: draft.intervalSec,
              onceAtIso: draft.onceAtIso.trim(),
              timezone: draft.timezone,
              misfirePolicy: draft.misfirePolicy,
            },
          }
        : {}),
      ...(draft.kind === "file_watch"
        ? {
            fileWatch: {
              watchRoot: draft.watchRoot,
              ...(draft.watchRoot === "mount" ? { mountAlias: draft.mountAlias } : {}),
              subpath: draft.subpath.trim(),
              includeGlobs: draft.includeGlobs
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean),
              excludeGlobs: draft.excludeGlobs
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean),
              events: draft.watchEvents,
              debounceMs: draft.debounceMs,
              cooldownMs: draft.cooldownMs,
            },
          }
        : {}),
      ...(draft.kind === "webhook"
        ? {
            webhook: {
              authMode: draft.authMode,
              ...(draft.secretHeader.trim() ? { secretHeader: draft.secretHeader.trim() } : {}),
              allowedMethods: draft.allowedMethods,
              maxBodyBytes: draft.maxBodyBytes,
              rateLimitPerMin: draft.rateLimitPerMin,
              responseMode: draft.responseMode,
              ...(draft.responseMode !== "async_202"
                ? {
                    syncTimeoutMs: draft.syncTimeoutMs,
                    ...(draft.responseNodeUid.trim() ? { responseNodeUid: draft.responseNodeUid.trim() } : {}),
                    ...(draft.responseBlackboardKey.trim()
                      ? { responseBlackboardKey: draft.responseBlackboardKey.trim() }
                      : {}),
                  }
                : {}),
            },
          }
        : {}),
      target,
      concurrencyPolicy: draft.concurrencyPolicy,
      maxQueueDepth: draft.maxQueueDepth,
      onFailure: draft.onFailure,
      payloadTemplate: draft.payloadTemplate,
    };
  };

  const handleSave = async (): Promise<void> => {
    if (!draft.name.trim()) {
      setBanner({ tone: "error", text: L("请填写任务名称", "Please enter a task name") });
      return;
    }
    setBusy(true);
    setBanner(null);
    try {
      const payload = buildPayloadFromDraft();
      if (draft.mode === "create") {
        const res = await transport.rpc<{ item: WorkspaceTriggerItem; webhookSecret?: string; curlExample?: string }>(
          "trigger.create",
          payload,
        );
        setSelectedId(res.item.id);
        setDraft(draftFromItem(res.item, activeGraphId || graphs[0]?.graphId || ""));
        if (res.webhookSecret && res.item.runtime.webhookUrl) {
          const effectiveAuthMode = res.item.webhook?.authMode ?? draft.authMode;
          const effectiveHeader = res.item.webhook?.secretHeader ?? draft.secretHeader;
          setRevealedSecret({
            secret: res.webhookSecret,
            curl:
              res.curlExample ||
              buildWebhookCurlExample(res.item.runtime.webhookUrl, res.webhookSecret, effectiveAuthMode, effectiveHeader),
          });
        }
        setBanner({ tone: "ok", text: L(`已创建任务「${res.item.name}」`, `Created "${res.item.name}"`) });
        window.dispatchEvent(new CustomEvent("calcite:triggers-changed", { detail: { triggerId: res.item.id } }));
        await loadAll(res.item.id);
      } else if (draft.id) {
        const { kind: _ignoredKind, ...updatePatch } = payload;
        const res = await transport.rpc<{ item: WorkspaceTriggerItem }>("trigger.update", {
          triggerId: draft.id,
          ...updatePatch,
        });
        setDraft(draftFromItem(res.item, activeGraphId || graphs[0]?.graphId || ""));
        setBanner({ tone: "ok", text: L(`已保存「${res.item.name}」`, `Saved "${res.item.name}"`) });
        window.dispatchEvent(new CustomEvent("calcite:triggers-changed", { detail: { triggerId: res.item.id } }));
        await loadAll(res.item.id);
      }
    } catch (err) {
      setBanner({ tone: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (): Promise<void> => {
    if (!draft.id || draft.source === "canvas_node") return;
    setBusy(true);
    setBanner(null);
    try {
      await transport.rpc("trigger.delete", { triggerId: draft.id });
      setBanner({ tone: "ok", text: L("已删除该定时/触发任务", "Trigger deleted") });
      startCreate();
      window.dispatchEvent(new CustomEvent("calcite:triggers-changed"));
      await loadAll(null);
    } catch (err) {
      setBanner({ tone: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const requestDelete = (): void => {
    if (!draft.id || draft.source === "canvas_node") return;
    confirmDialog.ask({
      title: L("确认删除触发任务？", "Delete Trigger?"),
      message: L(
        `将永久删除「${draft.name || draft.id}」并停止其定时/监听调度，此操作无法撤销。`,
        `Permanently delete "${draft.name || draft.id}" and stop its schedule or watcher.`,
      ),
      confirmLabel: L("确认删除", "Delete"),
      cancelLabel: L("取消", "Cancel"),
      tone: "danger",
      onConfirm: handleDelete,
    });
  };
  const handleFireNow = async (id: string): Promise<void> => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await transport.rpc<{ fireId: string; status: string; runId?: string; orderId?: string }>(
        "trigger.fire_now",
        { triggerId: id },
      );
      setBanner({
        tone: "ok",
        text: res.runId
          ? L(`已立即触发运行：${res.runId}`, `Triggered run: ${res.runId}`)
          : res.orderId
            ? L(`已发起治理订单：${res.orderId}`, `Started governance order: ${res.orderId}`)
            : L(`触发已受理（状态：${res.status}）`, `Triggered (${res.status})`),
      });
      window.dispatchEvent(new CustomEvent("calcite:triggers-changed", { detail: { triggerId: id } }));
      await loadAll(id);
    } catch (err) {
      setBanner({ tone: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleToggle = async (item: WorkspaceTriggerItem): Promise<void> => {
    setBusy(true);
    try {
      const res = await transport.rpc<{ item: WorkspaceTriggerItem }>("trigger.toggle", {
        triggerId: item.id,
        enabled: !item.enabled,
      });
      if (draft.id === item.id) {
        setDraft((prev) => ({ ...prev, enabled: res.item.enabled }));
      }
      window.dispatchEvent(new CustomEvent("calcite:triggers-changed", { detail: { triggerId: item.id } }));
      await loadAll(selectedId);
    } catch (err) {
      setBanner({ tone: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSecret = async (revealOnly: boolean): Promise<void> => {
    if (!draft.id) return;
    setBusy(true);
    try {
      const res = await transport.rpc<{ secret: string; curlExample: string }>("trigger.rotate_secret", {
        triggerId: draft.id,
        revealOnly,
      });
      setRevealedSecret({ secret: res.secret, curl: res.curlExample });
      setBanner({
        tone: "ok",
        text: revealOnly ? L("已显示密钥", "Secret revealed") : L("已轮换新密钥，请同步更新调用方", "Secret rotated"),
      });
      await loadAll(draft.id);
    } catch (err) {
      setBanner({ tone: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const copyText = async (text: string, label: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setBanner({ tone: "ok", text: L(`已复制 ${label}`, `Copied ${label}`) });
    } catch {
      setBanner({ tone: "error", text: L("复制受限，请手动选择复制", "Clipboard unavailable") });
    }
  };

  const toggleWatchEvent = (ev: FileWatchEventType): void => {
    setDraft((prev) => {
      const next = new Set(prev.watchEvents);
      if (next.has(ev)) {
        if (next.size > 1) next.delete(ev);
      } else {
        next.add(ev);
      }
      return { ...prev, watchEvents: Array.from(next) };
    });
  };

  const summary = listData?.summary ?? { total: 0, enabled: 0, active: 0, error: 0, waiting: 0 };


  return (
    <div className="triggers-hub-page" data-testid="triggers-hub-page">
      {confirmDialog.dialog}
      {/* 标准零漂移中心页头 */}
      <div className="page-head hub-page-head">
        <div className="hub-head-bar">
          <div>
            <span className="eyebrow">AUTOMATION · WORKSPACE SCHEDULER</span>
            <h1>{L("定时任务与触发器中心", "Scheduled Tasks & Triggers")}</h1>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button
              type="button"
              className="btn small ghost"
              data-testid="triggers-hub-refresh-btn"
              onClick={() => void loadAll()}
            >
              <UiIcon name="refresh" size={13} /> {L("刷新", "Refresh")}
            </button>
            <button
              type="button"
              className="btn small primary"
              data-testid="triggers-hub-create-btn"
              onClick={() => startCreate()}
            >
              <IconPlus size={13} /> {L("新建定时 / 触发任务", "New Trigger / Schedule")}
            </button>
          </div>
        </div>
      </div>

      {/* KPI 总览条 */}
      <div className="triggers-hub-kpis">
        <div className="triggers-kpi-card">
          <span>{L("工作区总任务", "Total")}</span>
          <b data-testid="triggers-kpi-total">{summary.total}</b>
        </div>
        <div className="triggers-kpi-card">
          <span>{L("已启用", "Armed")}</span>
          <b data-testid="triggers-kpi-enabled">{summary.enabled}</b>
        </div>
        <div className="triggers-kpi-card">
          <span>{L("执行 / 排队", "Active")}</span>
          <b>{summary.active}</b>
        </div>
        <div className="triggers-kpi-card">
          <span>{L("待人工审批", "Waiting Approval")}</span>
          <b>{summary.waiting}</b>
        </div>
        <div className="triggers-kpi-card">
          <span>{L("异常", "Errors")}</span>
          <b>{summary.error}</b>
        </div>
      </div>

      {/* 主体两栏：左（按触发对象所属单位文件夹树）+ 右（配置与历史） */}
      <div className="triggers-hub-body">

        <TriggerFolderTreePane
          locale={locale}
          isZh={isZh}
          query={query}
          setQuery={setQuery}
          kindFilter={kindFilter}
          setKindFilter={setKindFilter}
          filteredFolders={filteredFolders}
          collapsed={collapsed}
          setCollapsed={setCollapsed}
          selectedId={selectedId}
          busy={busy}
          selectItem={selectItem}
          handleToggle={handleToggle}
          startCreate={startCreate}
        />
        <section className="triggers-hub-detail-pane" data-testid="triggers-hub-detail-pane">
          <div className="triggers-detail-header">
            <div className="triggers-detail-title-col">
              <h2>
                {draft.mode === "create"
                  ? L("新建定时任务 / 触发器", "New Trigger / Scheduled Task")
                  : draft.name || L("编辑触发器", "Edit Trigger")}
              </h2>
              <span style={{ fontSize: 11.5, color: "var(--text-3)" }}>
                {draft.mode === "create"
                  ? L("独立任务将按目标所属单位自动归入左侧边栏文件夹", "Standalone tasks group automatically under their target folder")
                  : `${selectedItem?.unitName ?? ""} · ${
                      draft.source === "canvas_node" ? L("画布触发器节点", "Canvas Trigger Node") : L("工作区独立任务", "Standalone Task")
                    }${selectedItem?.runtime.nextFireAt ? ` · ${L("下次：", "Next: ")}${formatNextFireRelative(selectedItem.runtime.nextFireAt, isZh)}` : ""}`}
              </span>
            </div>
            <div className="triggers-detail-actions">
              {draft.mode === "edit" && selectedItem?.source === "canvas_node" && selectedItem.graphId && selectedItem.nodeUid && (
                <button
                  type="button"
                  className="btn small ghost"
                  onClick={() => onLocateCanvasTrigger(selectedItem.graphId!, selectedItem.nodeUid!)}
                >
                  <UiIcon name="target" size={12} /> {L("定位画布节点", "Locate Node")}
                </button>
              )}
              {draft.mode === "edit" && draft.id && (
                <button
                  type="button"
                  className="btn small"
                  data-testid="hub-fire-now-btn"
                  disabled={busy}
                  onClick={() => void handleFireNow(draft.id!)}
                >
                  <UiIcon name="play" size={12} /> {L("立即试跑", "Run Now")}
                </button>
              )}
              <button
                type="button"
                className="btn small primary"
                data-testid="hub-save-trigger-btn"
                disabled={busy}
                onClick={() => void handleSave()}
              >
                <UiIcon name="save" size={12} /> {draft.mode === "create" ? L("创建并保存", "Create") : L("保存改动", "Save")}
              </button>
              {draft.mode === "edit" && draft.source === "standalone" && (
                <button
                  type="button"
                  className="btn small danger"
                  data-testid="hub-delete-trigger-btn"
                  disabled={busy}
                  onClick={requestDelete}
                >
                  <UiIcon name="trash" size={12} /> {L("删除", "Delete")}
                </button>
              )}
            </div>
          </div>

          {banner && (
            <div
              className={`triggers-banner-msg ${banner.tone === "error" ? "is-error" : "is-ok"}`}
              data-testid="triggers-hub-banner"
            >
              {banner.text}
            </div>
          )}

          {/* 基础信息 */}
          <div className="triggers-section-card">
            <div className="triggers-section-title">
              <span>{L("1. 基础信息与触发类型", "1. Identity & Trigger Type")}</span>
              <label className="triggers-check-label">
                <span>{draft.enabled ? L("已启用", "Enabled") : L("已暂停", "Paused")}</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={draft.enabled}
                  className={`trigger-mini-switch ${draft.enabled ? "is-on" : ""}`}
                  onClick={() => setDraft((prev) => ({ ...prev, enabled: !prev.enabled }))}
                />
              </label>
            </div>
            <div className="triggers-form-grid">
              <div className="triggers-form-field">
                <label>{L("任务名称", "Name")}</label>
                <input
                  className="triggers-input"
                  data-testid="hub-trigger-name-input"
                  value={draft.name}
                  onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
                  placeholder={L("例如：每日 09:00 巡检工作流", "e.g. Daily 09:00 Audit")}
                />
              </div>
              <div className="triggers-form-field">
                <label>{L("触发器类型", "Trigger Kind")}</label>
                <CalciteSelect
                  value={draft.kind}
                  disabled={draft.mode === "edit"}
                  onValueChange={(v) => setDraft((prev) => ({ ...prev, kind: v as TriggerKind }))}
                  ariaLabel={L("触发器类型", "Trigger Kind")}
                  testId="hub-trigger-kind-select"
                  compact
                  options={[
                    { value: "schedule", label: L("定时调度（Cron / 间隔 / 单次）", "Schedule (Cron / Interval / Once)") },
                    { value: "file_watch", label: L("文件系统监听（工作区 / 挂载目录）", "File System Watch") },
                    { value: "webhook", label: L("本地 HTTP Webhook（受密钥/HMAC 保护）", "Local HTTP Webhook") },
                  ]}
                />
              </div>
              <div className="triggers-form-field full">
                <label>{L("备注说明（可选）", "Description (optional)")}</label>
                <input
                  className="triggers-input"
                  value={draft.description}
                  onChange={(e) => setDraft((prev) => ({ ...prev, description: e.target.value }))}
                  placeholder={L("说明该自动化任务的用途与负责人", "Describe what this automation does")}
                />
              </div>
            </div>
          </div>


          <TriggerSourceConfigCards
            locale={locale}
            isZh={isZh}
            draft={draft}
            setDraft={setDraft}
            selectedItem={selectedItem}
            cronPreview={cronPreview}
            mounts={mounts}
            revealedSecret={revealedSecret}
            busy={busy}
            toggleWatchEvent={toggleWatchEvent}
            handleSecret={handleSecret}
            copyText={copyText}
          />

          <TriggerTargetAndPolicyCards
            locale={locale}
            draft={draft}
            setDraft={setDraft}
            graphs={graphs}
          />

          <TriggerHistoryPane
            locale={locale}
            isZh={isZh}
            selectedItem={selectedItem}
            history={history}
            onOpenGraphRun={onOpenGraphRun}
            onOpenAssistantThread={onOpenAssistantThread}
          />
        </section>
      </div>
    </div>
  );
}
