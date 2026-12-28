/**
 * RunStore —— 单次运行的事件流 / 检查点 / 节点消息（CheckpointStore 实现）。
 *
 * 布局：
 *   <dir>/events.jsonl     只追加事件流（零截断、可重放）
 *   <dir>/messages.jsonl   节点交接消息（零截断）
 *   <dir>/state.json       最新检查点（原子写，幂等覆盖）
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assertSafeId, type CheckpointStore, type NodeMessage, type RuntimeEvent, type RuntimeStateSnapshot } from "@calcite/contract";
import { EventLog } from "./event-log.ts";
import { writeFileAtomic } from "./atomic.ts";

interface CheckpointFile {
  seq: number;
  timestamp: number;
  state: RuntimeStateSnapshot;
}

export class RunStore implements CheckpointStore {
  readonly dir: string;
  private readonly events: EventLog;
  private readonly messagesFile: string;
  private readonly stateFile: string;

  constructor(dir: string, runId?: string) {
    if (runId !== undefined) assertSafeId(runId, "runId");
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    this.events = new EventLog(join(dir, "events.jsonl"));
    this.messagesFile = join(dir, "messages.jsonl");
    this.stateFile = join(dir, "state.json");
  }

  emit(event: RuntimeEvent): void {
    this.events.append(event);
  }

  /** O(1) 读取当前最大 seq（避免每次 checkpoint 全量重读 events.jsonl）。 */
  lastSeq(): number {
    return this.events.size;
  }

  list(): RuntimeEvent[] {
    return this.events.readAll();
  }

  checkpoint(state: RuntimeStateSnapshot, seq: number): void {
    const payload: CheckpointFile = { seq, timestamp: Date.now(), state };
    writeFileAtomic(this.stateFile, JSON.stringify(payload, null, 2));
  }

  latestCheckpoint(): { seq: number; state: RuntimeStateSnapshot } | undefined {
    if (!existsSync(this.stateFile)) return undefined;
    // 损坏不静默：宁可报错，也不假装「没有检查点」而重跑。
    const raw = JSON.parse(readFileSync(this.stateFile, "utf8")) as CheckpointFile;
    if (typeof raw.seq !== "number" || !raw.state) throw new Error(`检查点结构损坏：${this.stateFile}`);
    return { seq: raw.seq, state: raw.state };
  }

  appendMessage(msg: NodeMessage): void {
    appendFileSync(this.messagesFile, JSON.stringify(msg) + "\n", "utf8");
  }

  listMessages(): NodeMessage[] {
    if (!existsSync(this.messagesFile)) return [];
    const out: NodeMessage[] = [];
    for (const line of readFileSync(this.messagesFile, "utf8").split("\n")) {
      const t = line.trim();
      if (!t) continue;
      try {
        out.push(JSON.parse(t) as NodeMessage);
      } catch {
        throw new Error(`消息日志出现无法解析的行：${t.slice(0, 80)}`);
      }
    }
    return out;
  }
}
