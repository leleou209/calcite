/**
 * 运行目录的只读查询：列出 run、读最新检查点、读事件流。
 * 只做读，不改；写由运行时/runner 负责。
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { assertSafeId, type RuntimeEvent } from "@calcite/contract";

export interface RunSummary {
  runId: string;
  graphId?: string;
  status: string;
  seq: number;
  updatedAt: number;
}

export interface RunStatus {
  runId: string;
  graphId?: string;
  seq: number;
  timestamp: number;
  status: string;
  loops: Record<string, number>;
  outputs: Record<string, string>;
}

export interface RunCatalog {
  list(): RunSummary[];
  status(runId: string): RunStatus | undefined;
  events(runId: string, limit?: number): RuntimeEvent[];
}

interface StateFile {
  seq: number;
  timestamp: number;
  state: {
    status: string;
    loops?: Record<string, number>;
    outputs?: Record<string, string>;
  };
}

export class WorkspaceRunCatalog implements RunCatalog {
  private readonly dir: string;

  constructor(workspace: string) {
    this.dir = join(workspace, "runs");
  }

  private runDir(runId: string): string {
    return join(this.dir, runId);
  }

  private readState(runId: string): (RunStatus & { graphId?: string }) | undefined {
    const file = join(this.runDir(runId), "state.json");
    if (!existsSync(file)) return undefined;
    // 损坏不静默：查询接口也如实报错。
    const raw = JSON.parse(readFileSync(file, "utf8")) as StateFile;
    if (!raw || !raw.state) throw new Error(`检查点损坏：${file}`);
    return {
      runId,
      graphId: this.readGraphId(runId),
      seq: raw.seq,
      timestamp: raw.timestamp,
      status: raw.state.status,
      loops: raw.state.loops ?? {},
      outputs: raw.state.outputs ?? {},
    };
  }

  /** 从事件流首行取 graphId（run_started 携带 graph）。 */
  private readGraphId(runId: string): string | undefined {
    const file = join(this.runDir(runId), "events.jsonl");
    if (!existsSync(file)) return undefined;
    try {
      const first = readFileSync(file, "utf8").split("\n", 1)[0];
      const e = JSON.parse(first) as RuntimeEvent;
      return (e.data?.graph as string) ?? undefined;
    } catch {
      return undefined;
    }
  }

  list(): RunSummary[] {
    if (!existsSync(this.dir)) return [];
    const out: RunSummary[] = [];
    for (const runId of readdirSync(this.dir)) {
      // 列表是概览：单个损坏的 run 不该让整个列表不可用（status/events 仍会如实报错）。
      try {
        const st = this.readState(runId);
        if (st) out.push({ runId, graphId: st.graphId, status: st.status, seq: st.seq, updatedAt: st.timestamp });
      } catch {
        out.push({ runId, status: "corrupt", seq: 0, updatedAt: 0 });
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  status(runId: string): RunStatus | undefined {
    assertSafeId(runId, "runId");
    return this.readState(runId);
  }

  events(runId: string, limit?: number): RuntimeEvent[] {
    assertSafeId(runId, "runId");
    const file = join(this.runDir(runId), "events.jsonl");
    if (!existsSync(file)) return [];
    const lines = readFileSync(file, "utf8").split("\n").filter((l) => l.trim());
    const out: RuntimeEvent[] = [];
    for (const line of lines) {
      try {
        out.push(JSON.parse(line) as RuntimeEvent);
      } catch {
        throw new Error(`事件行无法解析：${line.slice(0, 80)}`);
      }
    }
    return limit && limit > 0 ? out.slice(-limit) : out;
  }
}
