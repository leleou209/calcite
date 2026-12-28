/**
 * 监督存储：JSONL 追加（每个集合一个文件）。
 * 同一 id 的多次保存 = 版本追加；读取时「最后一条胜」（last-wins），与事件流一致。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { GateRequest, GateStatus, Intervention, Plan, Preflight } from "./domain.ts";

interface CollectionCache {
  mtimeMs: number;
  size: number;
  latestById: Map<string, { id: string }>;
}

export class SupervisionStore {
  private readonly dir: string;
  private readonly cache = new Map<string, CollectionCache>();

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
  }

  private file(name: string): string {
    return join(this.dir, `${name}.jsonl`);
  }

  private append<T extends { id: string }>(name: string, record: T): void {
    const file = this.file(name);
    const serialized = JSON.stringify(record) + "\n";
    const lineBytes = Buffer.byteLength(serialized, "utf8");
    const cached = this.cache.get(name);
    appendFileSync(file, serialized, "utf8");
    if (cached) {
      try {
        const st = statSync(file);
        if (st.size === cached.size + lineBytes) {
          cached.latestById.set(record.id, structuredClone(record));
          cached.size = st.size;
          cached.mtimeMs = st.mtimeMs;
          return;
        }
      } catch {
        /* fall through to invalidate */
      }
      this.cache.delete(name);
    }
  }

  private latestById<T extends { id: string }>(name: string): Map<string, T> {
    const file = this.file(name);
    if (!existsSync(file)) {
      this.cache.delete(name);
      return new Map();
    }
    const st = statSync(file);
    const cached = this.cache.get(name);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.latestById as Map<string, T>;
    }

    const raw = readFileSync(file, "utf8");
    const hasTrailingNewline = raw.endsWith("\n");
    const lines = raw.split("\n");
    let lastContentIndex = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i]!.trim() !== "") {
        lastContentIndex = i;
        break;
      }
    }

    const map = new Map<string, T>();
    let sawPartialTail = false;
    for (let i = 0; i <= lastContentIndex; i++) {
      const line = lines[i]!;
      if (line.trim() === "") continue;
      try {
        const rec = JSON.parse(line) as T;
        map.set(rec.id, rec);
      } catch {
        if (!hasTrailingNewline && i === lastContentIndex) {
          // 并发追加尚未刷出换行符的尾部半截行：安全跳过且不缓存半态，下次读取继续收敛。
          sawPartialTail = true;
          break;
        }
        throw new Error(`监督存储出现无法解析的行（${name}）：${line.slice(0, 80)}`);
      }
    }

    if (!sawPartialTail) {
      this.cache.set(name, {
        mtimeMs: st.mtimeMs,
        size: st.size,
        latestById: map as unknown as Map<string, { id: string }>,
      });
    } else {
      this.cache.delete(name);
    }
    return map;
  }

  // ── 计划 ──
  savePlan(plan: Plan): void {
    this.append("plans", plan);
  }
  listPlans(): Plan[] {
    return [...this.latestById<Plan>("plans").values()];
  }
  getPlan(id: string): Plan | undefined {
    return this.latestById<Plan>("plans").get(id);
  }

  // ── 预检 ──
  savePreflight(pf: Preflight): void {
    this.append("preflights", pf);
  }
  listPreflights(): Preflight[] {
    return [...this.latestById<Preflight>("preflights").values()];
  }
  getPreflight(id: string): Preflight | undefined {
    return this.latestById<Preflight>("preflights").get(id);
  }
  getPreflightByGraph(graphId: string): Preflight | undefined {
    return this.listPreflights().find((p) => p.graphId === graphId);
  }

  // ── 干预 ──
  saveIntervention(iv: Intervention): void {
    this.append("interventions", iv);
  }
  listInterventions(runId?: string): Intervention[] {
    const all = [...this.latestById<Intervention>("interventions").values()];
    return runId ? all.filter((i) => i.runId === runId) : all;
  }
  getIntervention(id: string): Intervention | undefined {
    return this.latestById<Intervention>("interventions").get(id);
  }

  // ── 闸门 ──
  saveGate(gate: GateRequest): void {
    this.append("gates", gate);
  }
  getGate(gateId: string): GateRequest | undefined {
    return this.latestById<GateRequest>("gates").get(gateId);
  }
  listGates(filter: { runId?: string; status?: GateStatus } = {}): GateRequest[] {
    const all = [...this.latestById<GateRequest>("gates").values()];
    return all.filter(
      (g) =>
        (filter.runId === undefined || g.runId === filter.runId) &&
        (filter.status === undefined || g.status === filter.status),
    );
  }
  /** W21-3：按 (runId, nodeUid, entry) 查找尚未被消费的最新已应答闸门。 */
  findAnsweredGate(runId: string, nodeUid: string, entry?: number): GateRequest | undefined {
    const all = [...this.latestById<GateRequest>("gates").values()];
    let best: GateRequest | undefined;
    let bestTs = -Infinity;
    for (const g of all) {
      if (g.runId !== runId || g.nodeUid !== nodeUid) continue;
      if (g.status !== "answered" || g.consumedAt !== undefined) continue;
      if (entry !== undefined && g.entry !== undefined && g.entry !== entry) continue;
      const ts = g.decision?.decidedAt ?? g.answeredAt ?? g.requestedAt;
      if (ts >= bestTs) {
        bestTs = ts;
        best = g;
      }
    }
    return best;
  }
  /** W21-3：标记闸门已被幂等消费（追加版本，last-wins）。 */
  markGateConsumed(gateId: string, now?: number): void {
    const gate = this.getGate(gateId);
    if (!gate) return;
    this.append("gates", { ...gate, consumedAt: now ?? Date.now() });
  }
  /** W21-R4 P1-1：按 (runId, nodeUid, entry?) 查找尚未关闭的 pending 闸门，供重启续跑幂等复用。 */
  findPendingGate(
    runId: string,
    nodeUid: string,
    entry?: number,
  ): GateRequest | undefined {
    const candidates = this.listGates({ runId, status: "pending" }).filter(
      (g) => g.nodeUid === nodeUid,
    );
    if (candidates.length === 0) return undefined;
    if (entry !== undefined) {
      const exact = candidates.find((g) => g.entry === entry);
      if (exact) return exact;
    }
    return candidates[0];
  }
  /** W21-3：将指定运行的全部 pending 闸门标为 expired，返回过期数量。 */
  expirePendingGatesByRun(runId: string, now?: number): number {
    const ts = now ?? Date.now();
    const pending = this.listGates({ runId, status: "pending" });
    for (const g of pending) {
      this.append("gates", { ...g, status: "expired", answeredAt: ts });
    }
    return pending.length;
  }
}
