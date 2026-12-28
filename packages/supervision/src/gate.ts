/**
 * 预检门：开工前逐条向人类提问，全部应答才放行。
 * 已应答的问题跳过（可重入）；无人值守时由 Supervisor 的 autoAnswer 兜底。
 */
import type { Preflight } from "./domain.ts";
import { answerPreflight } from "./domain.ts";
import type { Supervisor } from "@calcite/contract";

export class PreflightGate {
  private readonly supervisor: Supervisor;

  constructor(supervisor: Supervisor) {
    this.supervisor = supervisor;
  }

  async run(pf: Preflight): Promise<Preflight> {
    let current = pf;
    for (const q of pf.questions) {
      if (current.questions.find((x) => x.id === q.id)?.answer) continue;
      const answer = await this.supervisor.ask({ nodeId: "preflight", text: q.question });
      current = answerPreflight(current, q.id, answer);
    }
    return current;
  }
}
