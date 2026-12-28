/**
 * Thin facade preserving 100% export compatibility for `governance/host.ts`.
 * Implementation is decomposed under `./host/`:
 * - `host-types.ts` — shared contracts, constants, receipt helpers
 * - `host-queries.ts` — view projection, members, references, artifacts, evidence
 * - `host-recovery.ts` — reconcile, park/idle state tracking, budget settlement
 * - `host-mutations.ts` — start/issue/amend/stop/review/request/resolve/policy
 * - `host-control.ts` — pause/resume/stop/takeover/setDeadline, lease renew, model calls
 * - `index.ts` — `openTeam` coordinator wiring + `TeamRegistry`
 */
export {
  openTeam,
  TeamRegistry,
  type GovernanceSignReceipt,
  type TeamTurn,
  type TurnBudgetDecision,
  type TurnBudgetInput,
  type TurnMeter,
  type TurnTimelineEvent,
} from "./host/index.ts";
