import type { OperatorConfirmation, RunPhase6ExperimentInput } from "../../scripts/phase6-harness/launch-phase6.ts";

/** 模拟外部确认记录。引用首次落库后不能重绑，读取不会产生新确认。 */
export function operatorFixture(credentialRef: string, reason?: string) {
  const records = new Map<string, OperatorConfirmation>();
  return {
    humanSignOff: async ({ checks, reviewDigest }) => {
      if (checks.ok && !records.has(credentialRef)) {
        records.set(credentialRef, { credentialRef, reviewDigest, approved: true });
      }
      return { approved: checks.ok, source: "operator", credentialRef, reason };
    },
    readOperatorConfirmation: async (ref) => records.get(ref) ?? null,
  } satisfies Pick<RunPhase6ExperimentInput, "humanSignOff" | "readOperatorConfirmation">;
}
