/**
 * 本地监督器：持有待应答问题，桥接「节点提问」与「外部应答」。
 *
 * 若提供 autoAnswer，则 ask() 立即以该答案返回（无人值守/自动化场景）；
 * 否则挂起，直到外部调用 answer()。RPC 层通过 list()/answer() 暴露。
 */
import type { Question, Supervisor } from "@calcite/contract";

export class LocalSupervisor implements Supervisor {
  private seq = 0;
  private readonly pending = new Map<string, Question>();
  private readonly resolvers = new Map<string, (answer: string) => void>();
  private readonly autoAnswer?: (q: Question) => string;

  constructor(autoAnswer?: (q: Question) => string) {
    this.autoAnswer = autoAnswer;
  }

  list(): Question[] {
    return [...this.pending.values()];
  }

  async ask(question: Omit<Question, "id" | "timestamp">): Promise<string> {
    const q: Question = {
      ...question,
      id: `q-${++this.seq}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: Date.now(),
    };
    if (this.autoAnswer) return this.autoAnswer(q);
    this.pending.set(q.id, q);
    try {
      return await new Promise<string>((resolve) => this.resolvers.set(q.id, resolve));
    } finally {
      this.pending.delete(q.id);
      this.resolvers.delete(q.id);
    }
  }

  /** 外部应答；找不到待应答问题则抛错（不静默）。 */
  answer(id: string, text: string): void {
    const resolve = this.resolvers.get(id);
    if (!resolve) throw new Error(`无待应答问题：${id}`);
    resolve(text);
  }
}
