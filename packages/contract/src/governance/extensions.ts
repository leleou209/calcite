/**
 * Additive, backward-compatible governance contract type extensions
 * (ephemeral worker dispatch, peer commander board posts, mission Knowledge Rack,
 * and view/telemetry projections).
 */

export type EphemeralStepSpec = {
  prefabId: string
  label: string
  model?: string
  provider?: string
  ownedPaths?: string[]
  workerId?: string
}

export type MissionCabinetFileInfo = {
  name: string
  path: string
  digest?: string
  updatedAt?: number
}

export type MissionCabinetInfo = {
  orderId?: string
  cabinetId?: string
  cabinetRef: string
  folderPath: string
  title?: string
  writable?: boolean
  files?: readonly MissionCabinetFileInfo[]
  constraintsExcerpt?: string
  constraintsDigest?: string
}

export type EphemeralWorkerSummary = {
  workerId: string
  orderId: string
  stepId?: string
  prefabId: string
  label: string
  model?: string
  provider?: string
  ownedPaths?: string[]
  status: "idle" | "working" | "waiting" | "done" | "retired"
  createdAt: number
  updatedAt: number
  currentTool?: string
  worktreePath?: string
  retiredReason?: string
  ephemeral: true
}

export type BoardPostKind = "brief" | "update" | "handoff" | "steer" | "question" | "verdict"

export type BoardAttachment = {
  kind: "file" | "diff" | "selection" | "run" | "proof"
  ref: string
  label?: string
}

export type BoardPostInput = {
  body: string
  kind?: BoardPostKind
  mentions?: readonly string[]
  attachments?: readonly BoardAttachment[]
}

export type BoardPostResult = {
  message: unknown
  wokenOrderIds: string[]
  seq: number
}

export type OrderCostSummary = {
  orderId: string
  spentMicros: number
  estimatedUsd: number
  maxCostMicros: number | null
  exceeded: boolean
  budgetMode: "legacy_double_ledger" | "metered"
}

/** Optional additive methods implemented by Swarm-enabled governance hosts without intersecting `CommanderPort`. */
export type CommanderPortExtensions = {
  postBoardMessage?(
    ctx: { actor: unknown; orderId: string; attempt: number; lease: number; revision: number; actionId: string },
    input: BoardPostInput,
  ): Promise<BoardPostResult>
  spawnEphemeralWorker?(
    ctx: { actor: unknown; orderId: string; attempt: number; lease: number; revision: number; actionId: string },
    spec: EphemeralStepSpec & { stepId?: string },
  ): Promise<{ worker: EphemeralWorkerSummary; memberRef: string }>
}
