/**
 * Wave 28 · 前端触发器与定时任务纯逻辑（零 React 依赖，可独立单测）。
 *
 * 与 `@calcite/contract/triggers.ts` 保持 100% 同源语义：
 * - 按触发对象所属单位文件夹式管理（各产线文件夹 / AI 助手与监督治理文件夹 / 异常待修复文件夹）；
 * - 可视化 Cron 预设、简明规则摘要与下次触发相对时间格式化（中/英双语）。
 */
import type {
  ScheduleTriggerConfig,
  TriggerFolderGroup,
  TriggerLiveStatus,
  TriggerTarget,
  TriggerUnitType,
  WorkspaceTriggerItem,
} from "../types.ts";

export interface CronVisualPreset {
  id: string;
  labelZh: string;
  labelEn: string;
  cron: string;
  mode?: "cron" | "interval";
  intervalSec?: number;
}

export const CRON_VISUAL_PRESETS: readonly CronVisualPreset[] = Object.freeze([
  { id: "every-5m", labelZh: "每 5 分钟", labelEn: "Every 5 min", cron: "*/5 * * * *" },
  { id: "every-15m", labelZh: "每 15 分钟", labelEn: "Every 15 min", cron: "*/15 * * * *" },
  { id: "hourly", labelZh: "每小时整点", labelEn: "Hourly (:00)", cron: "0 * * * *" },
  { id: "daily-9", labelZh: "每日 09:00", labelEn: "Daily 09:00", cron: "0 9 * * *" },
  { id: "daily-18", labelZh: "每日 18:00", labelEn: "Daily 18:00", cron: "0 18 * * *" },
  { id: "weekdays-9", labelZh: "工作日 09:00", labelEn: "Weekdays 09:00", cron: "0 9 * * 1-5" },
  { id: "weekly-mon-9", labelZh: "每周一 09:00", labelEn: "Mon 09:00", cron: "0 9 * * 1" },
  { id: "monthly-1-9", labelZh: "每月 1 日 09:00", labelEn: "1st 09:00", cron: "0 9 1 * *" },
]);

export function resolveTriggerUnitLocal(
  target: TriggerTarget,
  graphNameMap: ReadonlyMap<string, string>,
  sourceGraphId?: string,
): { unitType: TriggerUnitType; unitId: string; unitName: string } {
  if (target.kind === "assistant_message" || target.kind === "governance_start") {
    return {
      unitType: "assistant",
      unitId: "assistant",
      unitName: "AI 助手与监督治理",
    };
  }
  const gid = target.graphId || sourceGraphId || "";
  const gName = gid ? graphNameMap.get(gid) : undefined;
  if (gid && gName !== undefined) {
    return { unitType: "graph", unitId: gid, unitName: gName };
  }
  return {
    unitType: "orphan",
    unitId: gid ? `missing:${gid}` : "missing",
    unitName: gid ? `已移除产线 (${gid})` : "未绑定目标",
  };
}

/**
 * 项目触发器按触发对象所属单位聚合为文件夹树：
 * - 产线文件夹（汇聚该产线的画布触发节点 + 指向该产线的独立任务）
 * - AI 助手与监督治理文件夹（汇聚指向 AI 助手会话 / 监督治理开单的独立任务）
 * - 异常待修复文件夹（仅存在已删产线孤儿任务时展示）
 */
export function groupTriggersByUnitLocal(
  items: readonly WorkspaceTriggerItem[],
  graphs: ReadonlyArray<{ graphId: string; name: string }>,
  options?: { includeEmptyGraphs?: boolean; includeEmptyAssistant?: boolean },
): TriggerFolderGroup[] {
  const graphOrder = new Map<string, number>();
  const graphNameMap = new Map<string, string>();
  graphs.forEach((g, idx) => {
    graphOrder.set(g.graphId, idx);
    graphNameMap.set(g.graphId, g.name);
  });

  const bucketMap = new Map<string, TriggerFolderGroup>();
  const ensure = (unitType: TriggerUnitType, unitId: string, unitName: string): TriggerFolderGroup => {
    const key = `${unitType}:${unitId}`;
    let b = bucketMap.get(key);
    if (!b) {
      b = {
        unitType,
        unitId,
        unitName,
        items: [],
        totalCount: 0,
        enabledCount: 0,
        activeCount: 0,
        errorCount: 0,
        waitingCount: 0,
      };
      bucketMap.set(key, b);
    }
    return b;
  };

  if (options?.includeEmptyGraphs) {
    for (const g of graphs) ensure("graph", g.graphId, g.name);
  }
  if (options?.includeEmptyAssistant) {
    ensure("assistant", "assistant", "AI 助手与监督治理");
  }

  for (const item of items) {
    const u = resolveTriggerUnitLocal(item.target, graphNameMap, item.graphId);
    const b = ensure(u.unitType, u.unitId, u.unitName);
    b.items.push({ ...item, unitType: u.unitType, unitId: u.unitId, unitName: u.unitName });
  }

  const folders = Array.from(bucketMap.values());
  for (const f of folders) {
    f.items.sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      if (a.source !== b.source) return a.source === "canvas_node" ? -1 : 1;
      return a.name.localeCompare(b.name, "zh-CN");
    });
    f.totalCount = f.items.length;
    f.enabledCount = f.items.filter((x) => x.enabled).length;
    f.activeCount = f.items.filter((x) => x.runtime.status === "running" || x.runtime.status === "queued").length;
    f.errorCount = f.items.filter((x) => x.runtime.status === "error" || x.runtime.lastStatus === "failed").length;
    f.waitingCount = f.items.filter((x) => x.runtime.status === "waiting_approval").length;
  }

  const rank = (u: TriggerUnitType): number => (u === "graph" ? 0 : u === "assistant" ? 1 : 2);
  folders.sort((a, b) => {
    const r = rank(a.unitType) - rank(b.unitType);
    if (r !== 0) return r;
    if (a.unitType === "graph" && b.unitType === "graph") {
      const ia = graphOrder.get(a.unitId) ?? Number.MAX_SAFE_INTEGER;
      const ib = graphOrder.get(b.unitId) ?? Number.MAX_SAFE_INTEGER;
      if (ia !== ib) return ia - ib;
    }
    return a.unitName.localeCompare(b.unitName, "zh-CN");
  });

  return folders;
}

export function formatScheduleSummary(s: ScheduleTriggerConfig | undefined, isZh: boolean): string {
  if (!s) return isZh ? "未设规则" : "Unset";
  if (s.mode === "interval") {
    const sec = Math.max(1, Math.round(s.intervalSec ?? 60));
    if (sec % 86400 === 0) return isZh ? `每 ${sec / 86400} 天` : `Every ${sec / 86400}d`;
    if (sec % 3600 === 0) return isZh ? `每 ${sec / 3600} 小时` : `Every ${sec / 3600}h`;
    if (sec % 60 === 0) return isZh ? `每 ${sec / 60} 分钟` : `Every ${sec / 60}m`;
    return isZh ? `每 ${sec} 秒` : `Every ${sec}s`;
  }
  if (s.mode === "once") {
    const iso = (s.onceAtIso ?? "").trim();
    if (!iso) return isZh ? "一次性定时" : "One-shot";
    return isZh ? `单次 ${iso.slice(5, 16).replace("T", " ")}` : `Once ${iso.slice(5, 16).replace("T", " ")}`;
  }
  const expr = (s.cron ?? "").trim();
  const preset = CRON_VISUAL_PRESETS.find((p) => p.cron === expr);
  if (preset) return isZh ? preset.labelZh : preset.labelEn;
  const parts = expr.split(/\s+/);
  if (parts.length === 5) {
    const [min, hour, dom, month, dow] = parts as [string, string, string, string, string];
    if (min.startsWith("*/") && hour === "*" && dom === "*" && month === "*" && dow === "*") {
      return isZh ? `每 ${min.slice(2)} 分钟` : `Every ${min.slice(2)}m`;
    }
    if (/^\d+$/.test(min) && /^\d+$/.test(hour) && dom === "*" && month === "*") {
      const hhmm = `${hour.padStart(2, "0")}:${min.padStart(2, "0")}`;
      if (dow === "*") return isZh ? `每日 ${hhmm}` : `Daily ${hhmm}`;
      if (dow === "1-5") return isZh ? `工作日 ${hhmm}` : `Weekdays ${hhmm}`;
    }
  }
  return expr || (isZh ? "未设 Cron" : "Unset Cron");
}

export function formatTriggerRuleShort(
  item: Pick<WorkspaceTriggerItem, "kind" | "schedule" | "fileWatch" | "webhook">,
  isZh: boolean,
): string {
  if (item.kind === "schedule") return formatScheduleSummary(item.schedule, isZh);
  if (item.kind === "file_watch") {
    const fw = item.fileWatch;
    const root = fw?.watchRoot === "mount" ? `@${fw.mountAlias || "mount"}` : (fw?.subpath || (isZh ? "工作区" : "Workspace"));
    const glob = fw?.includeGlobs?.[0] && fw.includeGlobs[0] !== "**/*" ? ` · ${fw.includeGlobs[0]}` : "";
    return `${root}${glob}`;
  }
  const auth = item.webhook?.authMode ?? "bearer";
  const authTag = auth === "hmac_sha256" ? "HMAC" : auth === "header_token" ? "Header" : "Bearer";
  return `Webhook · ${authTag}`;
}

export function formatNextFireRelative(nextFireAt: number | undefined, isZh: boolean, nowMs = Date.now()): string {
  if (typeof nextFireAt !== "number" || !Number.isFinite(nextFireAt)) return "—";
  const diffSec = Math.round((nextFireAt - nowMs) / 1000);
  if (diffSec <= 0) return isZh ? "即将触发" : "Due now";
  if (diffSec < 60) return isZh ? `${diffSec} 秒后` : `in ${diffSec}s`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return isZh ? `${diffMin} 分钟后` : `in ${diffMin}m`;
  const diffHour = Math.round(diffMin / 60);
  if (diffHour < 24) return isZh ? `${diffHour} 小时后` : `in ${diffHour}h`;
  const d = new Date(nextFireAt);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function formatTriggerStatusLabel(status: TriggerLiveStatus, isZh: boolean): string {
  switch (status) {
    case "armed":
      return isZh ? "已启用" : "Armed";
    case "running":
      return isZh ? "执行中" : "Running";
    case "queued":
      return isZh ? "排队中" : "Queued";
    case "waiting_approval":
      return isZh ? "待审批" : "Needs Approval";
    case "error":
      return isZh ? "异常" : "Error";
    case "completed":
      return isZh ? "已完成" : "Completed";
    case "paused":
      return isZh ? "已暂停" : "Paused";
    case "idle":
    default:
      return isZh ? "空闲" : "Idle";
  }
}

export function formatFolderUnitName(folder: Pick<TriggerFolderGroup, "unitType" | "unitName">, isZh: boolean): string {
  if (folder.unitType === "assistant") {
    return isZh ? "AI 助手与监督治理" : "AI Assistant & Governance";
  }
  if (folder.unitType === "orphan") {
    return isZh
      ? folder.unitName.replace("已移除图谱", "已移除产线")
      : folder.unitName
          .replace("已移除产线", "Deleted Pipeline")
          .replace("已移除图谱", "Deleted Pipeline")
          .replace("未绑定目标", "Unbound Target");
  }
  return folder.unitName;
}
