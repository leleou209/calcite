/**
 * DemoDaemon 的 Wave 28 触发器与定时任务内存仿真器（10 个 trigger.* RPC 与 Live 1:1 对齐）。
 */
import { groupTriggersByUnitLocal, resolveTriggerUnitLocal } from "../lib/triggers-tree.ts";
import type {
  CronPreviewResult,
  ScheduleTriggerConfig,
  Topology,
  TriggerConcurrencyPolicy,
  TriggerFailurePolicy,
  TriggerHistoryRecord,
  TriggerKind,
  TriggerRuntimeState,
  TriggerTarget,
  WorkspaceTriggerItem,
} from "../types.ts";

export interface DemoTriggersHost {
  listGraphs(): Array<{ graphId: string; name: string }>;
  getTopology(graphId: string): Topology | undefined;
  updateCanvasTriggerNode(graphId: string, nodeUid: string, patch: Record<string, unknown>): void;
  startGraphRun(graphId: string): Promise<{ runId: string }>;
  emitTriggersChanged(triggerId?: string): void;
}

interface StandaloneDemoRecord {
  id: string;
  name: string;
  description?: string;
  kind: TriggerKind;
  enabled: boolean;
  schedule?: ScheduleTriggerConfig;
  fileWatch?: WorkspaceTriggerItem["fileWatch"];
  webhook?: WorkspaceTriggerItem["webhook"];
  target: TriggerTarget;
  concurrencyPolicy: TriggerConcurrencyPolicy;
  maxQueueDepth?: number;
  onFailure: TriggerFailurePolicy;
  failureEscalateThreadId?: string;
  payloadTemplate?: string;
  createdAt: number;
  updatedAt: number;
}

function demoSecret(): string {
  const hex = Math.random().toString(16).slice(2).padEnd(16, "a") + Date.now().toString(16);
  return `cal_wh_${hex}`;
}

function maskSecret(s: string): string {
  if (s.length <= 12) return "••••";
  return `${s.slice(0, 7)}••••${s.slice(-4)}`;
}

function demoPreviewCron(input: Record<string, unknown>): CronPreviewResult {
  const mode = (input.mode as ScheduleTriggerConfig["mode"]) ?? "cron";
  const tz = typeof input.timezone === "string" && input.timezone && input.timezone !== "local"
    ? input.timezone
    : Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const count = Math.max(1, Math.min(10, Number(input.count ?? 5)));
  const now = Date.now();
  if (mode === "interval") {
    const sec = Number(input.intervalSec ?? 60);
    if (!Number.isFinite(sec) || sec < 10) {
      return { valid: false, error: "固定间隔不得小于 10 秒", timezone: tz, nextRuns: [] };
    }
    const nextRuns = Array.from({ length: count }, (_, i) => now + (i + 1) * sec * 1000);
    return { valid: true, timezone: tz, descriptionZh: `每 ${sec} 秒`, descriptionEn: `Every ${sec}s`, nextRuns };
  }
  if (mode === "once") {
    const iso = String(input.onceAtIso ?? "").trim();
    const ts = Date.parse(iso);
    if (!iso || !Number.isFinite(ts)) {
      return { valid: false, error: "请输入有效的 ISO 时间", timezone: tz, nextRuns: [] };
    }
    return { valid: true, timezone: tz, descriptionZh: `一次性 ${iso}`, descriptionEn: `Once ${iso}`, nextRuns: ts > now ? [ts] : [] };
  }
  const cron = String(input.cron ?? "").trim();
  const parts = cron.split(/\s+/);
  if (parts.length !== 5 && !cron.startsWith("@")) {
    return { valid: false, error: "Cron 必须为 5 段（分 时 日 月 周）", timezone: tz, nextRuns: [] };
  }
  const baseMin = Math.ceil(now / 60_000) * 60_000;
  const stepMs = cron.startsWith("*/") ? Math.max(1, Number.parseInt(cron.slice(2), 10) || 5) * 60_000 : 3_600_000;
  const nextRuns = Array.from({ length: count }, (_, i) => baseMin + (i + 1) * stepMs);
  return { valid: true, timezone: tz, descriptionZh: `Cron · ${cron}`, descriptionEn: `Cron · ${cron}`, nextRuns };
}

export class DemoTriggersEngine {
  private readonly host: DemoTriggersHost;
  private standalone: StandaloneDemoRecord[] = [];
  private readonly states = new Map<string, TriggerRuntimeState>();
  private readonly secrets = new Map<string, string>();
  private readonly historyRecords: TriggerHistoryRecord[] = [];
  private seq = 1;

  constructor(host: DemoTriggersHost) {
    this.host = host;
    const now = Date.now();
    const firstGraph = host.listGraphs()[0];
    if (firstGraph) {
      this.standalone.push({
        id: "task_demo_daily_digest",
        name: "每日代码巡检摘要",
        description: "每日 09:00 自动运行主流程并输出最新巡检报告",
        kind: "schedule",
        enabled: true,
        schedule: { mode: "cron", cron: "0 9 * * *", timezone: "local", misfirePolicy: "skip" },
        target: { kind: "graph_run", graphId: firstGraph.graphId, branchId: "main", runMode: "full" },
        concurrencyPolicy: "skip",
        maxQueueDepth: 5,
        onFailure: "escalate_assistant",
        createdAt: now - 86_400_000,
        updatedAt: now - 3_600_000,
      });
    }
    this.standalone.push({
      id: "task_demo_assistant_standup",
      name: "AI 助手工作日晨报提醒",
      description: "每个工作日 09:30 自动向 AI 助手发起风险与待办梳理",
      kind: "schedule",
      enabled: false,
      schedule: { mode: "cron", cron: "30 9 * * 1-5", timezone: "local", misfirePolicy: "skip" },
      target: {
        kind: "assistant_message",
        promptTemplate: "请整理今日工作区最新改动与待验收风险点。",
        permissionTier: "copilot",
      },
      concurrencyPolicy: "skip",
      maxQueueDepth: 5,
      onFailure: "notify",
      createdAt: now - 43_200_000,
      updatedAt: now - 1_800_000,
    });
  }

  private collectItems(): WorkspaceTriggerItem[] {
    const graphs = this.host.listGraphs();
    const graphMap = new Map(graphs.map((g) => [g.graphId, g.name]));
    const items: WorkspaceTriggerItem[] = [];

    for (const g of graphs) {
      const topo = this.host.getTopology(g.graphId);
      if (!topo) continue;
      for (const node of Object.values(topo.nodes)) {
        if (node.lifecycle !== "active") continue;
        const trig = node.overrides?.trigger;
        if (!trig) continue;
        const id = `node:${g.graphId}:${node.uid}`;
        const enabled = Boolean(trig.enabled) && node.execMode === "active";
        const target: TriggerTarget = {
          kind: "graph_run",
          graphId: g.graphId,
          branchId: trig.branchId || "main",
          entryNodeUid: node.uid,
          runMode: trig.runMode ?? "from_trigger",
          ...(trig.goalTemplate ? { goalTemplate: trig.goalTemplate } : {}),
        };
        const unit = resolveTriggerUnitLocal(target, graphMap, g.graphId);
        items.push({
          id,
          source: "canvas_node",
          graphId: g.graphId,
          nodeUid: node.uid,
          ...(node.prefabId ? { prefabId: node.prefabId } : {}),
          name: String(node.overrides.label || node.uid),
          kind: trig.kind,
          enabled,
          ...(trig.schedule ? { schedule: trig.schedule } : {}),
          ...(trig.fileWatch ? { fileWatch: trig.fileWatch } : {}),
          ...(trig.webhook ? { webhook: trig.webhook } : {}),
          target,
          concurrencyPolicy: trig.concurrencyPolicy ?? "skip",
          maxQueueDepth: trig.maxQueueDepth ?? 5,
          onFailure: trig.onFailure ?? "notify",
          ...(trig.payloadTemplate ? { payloadTemplate: trig.payloadTemplate } : {}),
          unitType: unit.unitType,
          unitId: unit.unitId,
          unitName: unit.unitName,
          runtime: this.runtimeFor(id, trig.kind, enabled, trig.schedule),
        });
      }
    }

    for (const def of this.standalone) {
      const unit = resolveTriggerUnitLocal(def.target, graphMap);
      items.push({
        id: def.id,
        source: "standalone",
        name: def.name,
        ...(def.description ? { description: def.description } : {}),
        kind: def.kind,
        enabled: def.enabled,
        ...(def.schedule ? { schedule: def.schedule } : {}),
        ...(def.fileWatch ? { fileWatch: def.fileWatch } : {}),
        ...(def.webhook ? { webhook: def.webhook } : {}),
        target: def.target,
        concurrencyPolicy: def.concurrencyPolicy,
        maxQueueDepth: def.maxQueueDepth,
        onFailure: def.onFailure,
        ...(def.failureEscalateThreadId ? { failureEscalateThreadId: def.failureEscalateThreadId } : {}),
        ...(def.payloadTemplate ? { payloadTemplate: def.payloadTemplate } : {}),
        unitType: unit.unitType,
        unitId: unit.unitId,
        unitName: unit.unitName,
        createdAt: def.createdAt,
        updatedAt: def.updatedAt,
        runtime: this.runtimeFor(def.id, def.kind, def.enabled, def.schedule),
      });
    }
    return items;
  }

  private runtimeFor(
    id: string,
    kind: TriggerKind,
    enabled: boolean,
    schedule?: ScheduleTriggerConfig,
  ): TriggerRuntimeState {
    const prev = this.states.get(id) ?? {
      status: enabled ? "armed" : "paused",
      activeFireCount: 0,
      queuedCount: 0,
      totalFireCount: 0,
      consecutiveFailures: 0,
    };
    const next: TriggerRuntimeState = {
      ...prev,
      status: enabled ? (prev.status === "running" ? "running" : "armed") : "paused",
    };
    if (kind === "schedule" && enabled && schedule) {
      const p = demoPreviewCron(schedule as unknown as Record<string, unknown>);
      next.nextFireAt = p.nextRuns[0];
    } else {
      delete next.nextFireAt;
    }
    if (kind === "webhook") {
      let sec = this.secrets.get(id);
      if (!sec) {
        sec = demoSecret();
        this.secrets.set(id, sec);
      }
      next.webhookUrl = `http://127.0.0.1:19421/api/webhooks/${encodeURIComponent(id)}`;
      next.webhookSecretMasked = maskSecret(sec);
    }
    this.states.set(id, next);
    return next;
  }

  async dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "trigger.list": {
        const items = this.collectItems();
        const folders = groupTriggersByUnitLocal(items, this.host.listGraphs(), {
          includeEmptyGraphs: Boolean(params.includeEmptyGraphs),
          includeEmptyAssistant: Boolean(params.includeEmptyAssistant),
        });
        return {
          items,
          folders,
          summary: {
            total: items.length,
            enabled: items.filter((x) => x.enabled).length,
            active: items.filter((x) => x.runtime.status === "running" || x.runtime.status === "queued").length,
            error: items.filter((x) => x.runtime.status === "error" || x.runtime.lastStatus === "failed").length,
            waiting: items.filter((x) => x.runtime.status === "waiting_approval").length,
          },
        };
      }
      case "trigger.get": {
        const id = String(params.triggerId ?? "");
        const item = this.collectItems().find((x) => x.id === id);
        if (!item) throw new Error(`触发器不存在：${id}`);
        return { item, history: this.historyRecords.filter((h) => h.triggerId === id).slice(0, 30) };
      }
      case "trigger.create": {
        const now = Date.now();
        const id = `task_demo_${this.seq++}_${now.toString(36)}`;
        const kind = (params.kind as TriggerKind) ?? "schedule";
        const rec: StandaloneDemoRecord = {
          id,
          name: String(params.name ?? "未命名定时任务").trim(),
          ...(typeof params.description === "string" && params.description.trim()
            ? { description: params.description.trim() }
            : {}),
          kind,
          enabled: params.enabled !== false,
          ...(params.schedule ? { schedule: params.schedule as ScheduleTriggerConfig } : {}),
          ...(params.fileWatch ? { fileWatch: params.fileWatch as WorkspaceTriggerItem["fileWatch"] } : {}),
          ...(params.webhook ? { webhook: params.webhook as WorkspaceTriggerItem["webhook"] } : {}),
          target: params.target as TriggerTarget,
          concurrencyPolicy: (params.concurrencyPolicy as TriggerConcurrencyPolicy) ?? "skip",
          maxQueueDepth: Number(params.maxQueueDepth ?? 5),
          onFailure: (params.onFailure as TriggerFailurePolicy) ?? "notify",
          ...(typeof params.payloadTemplate === "string" ? { payloadTemplate: params.payloadTemplate } : {}),
          createdAt: now,
          updatedAt: now,
        };
        this.standalone.push(rec);
        let webhookSecret: string | undefined;
        if (kind === "webhook") {
          webhookSecret = demoSecret();
          this.secrets.set(id, webhookSecret);
        }
        this.host.emitTriggersChanged(id);
        const item = this.collectItems().find((x) => x.id === id)!;
        return { item, ...(webhookSecret ? { webhookSecret } : {}) };
      }
      case "trigger.update":
      case "trigger.toggle": {
        const id = String(params.triggerId ?? "");
        const patch = method === "trigger.toggle" ? { enabled: Boolean(params.enabled) } : params;
        if (id.startsWith("node:")) {
          const rest = id.slice(5);
          const sep = rest.indexOf(":");
          const graphId = rest.slice(0, sep);
          const nodeUid = rest.slice(sep + 1);
          this.host.updateCanvasTriggerNode(graphId, nodeUid, patch);
          this.host.emitTriggersChanged(id);
          const item = this.collectItems().find((x) => x.id === id)!;
          return { item };
        }
        const rec = this.standalone.find((x) => x.id === id);
        if (!rec) throw new Error(`触发器不存在：${id}`);
        if (typeof patch.name === "string" && patch.name.trim()) rec.name = patch.name.trim();
        if (typeof patch.description === "string") rec.description = patch.description.trim() || undefined;
        if (typeof patch.enabled === "boolean") rec.enabled = patch.enabled;
        if (patch.schedule) rec.schedule = patch.schedule as ScheduleTriggerConfig;
        if (patch.fileWatch) rec.fileWatch = patch.fileWatch as WorkspaceTriggerItem["fileWatch"];
        if (patch.webhook) rec.webhook = patch.webhook as WorkspaceTriggerItem["webhook"];
        if (patch.target) rec.target = patch.target as TriggerTarget;
        if (typeof patch.concurrencyPolicy === "string") {
          rec.concurrencyPolicy = patch.concurrencyPolicy as TriggerConcurrencyPolicy;
        }
        if (typeof patch.onFailure === "string") rec.onFailure = patch.onFailure as TriggerFailurePolicy;
        if (typeof patch.payloadTemplate === "string") rec.payloadTemplate = patch.payloadTemplate;
        rec.updatedAt = Date.now();
        this.host.emitTriggersChanged(id);
        const item = this.collectItems().find((x) => x.id === id)!;
        return { item };
      }
      case "trigger.delete": {
        const id = String(params.triggerId ?? "");
        if (id.startsWith("node:")) {
          throw new Error("画布触发器节点归属于对应图谱，请在画布中归档或删除该节点。");
        }
        this.standalone = this.standalone.filter((x) => x.id !== id);
        this.states.delete(id);
        this.secrets.delete(id);
        this.host.emitTriggersChanged(id);
        return { deleted: true, triggerId: id };
      }
      case "trigger.fire_now": {
        const id = String(params.triggerId ?? "");
        const item = this.collectItems().find((x) => x.id === id);
        if (!item) throw new Error(`触发器不存在：${id}`);
        const now = Date.now();
        const fireId = `fire_demo_${this.seq++}`;
        let runId: string | undefined;
        if (item.target.kind === "graph_run") {
          const r = await this.host.startGraphRun(item.target.graphId);
          runId = r.runId;
        }
        const st = this.runtimeFor(id, item.kind, item.enabled, item.schedule);
        st.lastFiredAt = now;
        st.lastCompletedAt = now;
        st.lastStatus = "succeeded";
        st.totalFireCount += 1;
        if (runId) st.lastRunId = runId;
        this.states.set(id, st);
        this.historyRecords.unshift({
          fireId,
          triggerId: id,
          triggerName: item.name,
          source: item.source,
          kind: item.kind,
          unitType: item.unitType,
          unitId: item.unitId,
          unitName: item.unitName,
          targetKind: item.target.kind,
          reason: "manual",
          status: "succeeded",
          firedAt: now,
          completedAt: now,
          durationMs: 120,
          ...(runId ? { runId, graphId: item.target.kind === "graph_run" ? item.target.graphId : undefined } : {}),
          payloadPreview: typeof params.payload === "string" && params.payload ? params.payload : `[试跑] ${item.name}`,
        });
        this.host.emitTriggersChanged(id);
        return { fireId, status: "succeeded", ...(runId ? { runId } : {}) };
      }
      case "trigger.history": {
        const limit = Math.max(1, Math.min(200, Number(params.limit ?? 50)));
        const records = this.historyRecords
          .filter((r) => {
            if (typeof params.triggerId === "string" && r.triggerId !== params.triggerId) return false;
            if (typeof params.unitType === "string" && r.unitType !== params.unitType) return false;
            if (typeof params.unitId === "string" && r.unitId !== params.unitId) return false;
            if (typeof params.status === "string" && r.status !== params.status) return false;
            return true;
          })
          .slice(0, limit);
        return { records };
      }
      case "trigger.preview_cron":
        return demoPreviewCron(params);
      case "trigger.rotate_secret": {
        const id = String(params.triggerId ?? "");
        const item = this.collectItems().find((x) => x.id === id);
        if (!item) throw new Error(`触发器不存在：${id}`);
        const secret =
          params.revealOnly && this.secrets.get(id) ? this.secrets.get(id)! : demoSecret();
        this.secrets.set(id, secret);
        const webhookUrl = `http://127.0.0.1:19421/api/webhooks/${encodeURIComponent(id)}`;
        this.host.emitTriggersChanged(id);
        return {
          triggerId: id,
          secret,
          secretMasked: maskSecret(secret),
          webhookUrl,
          curlExample: `curl -X POST "${webhookUrl}" -H "Authorization: Bearer ${secret}" -H "Content-Type: application/json" -d '{"event":"ping"}'`,
        };
      }
      default:
        throw new Error(`未知触发器方法：${method}`);
    }
  }
}
