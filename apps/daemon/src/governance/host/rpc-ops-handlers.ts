/**
 * Extended Governance RPC handlers wired into `bootstrap.ts`'s `router.dispatch`
 * while preserving the exact `RPC_V2_METHODS` discovery count (251).
 */
import type { Governance as G } from "@calcite/contract";
import { RpcNotConfiguredError, type RpcV2ParamSchema } from "@calcite/rpc";
import {
  isExtendedGovernanceRpc,
  type GovernanceChanged,
  type GovernanceRpcService,
} from "../../governance-rpc.ts";
import type {
  OrderWorktreeLandResult,
  WorktreeDiffReport,
  WorktreeLandHostResult,
  WorktreeLandOptions,
} from "./host-types.ts";
import type { openTeam } from "./index.ts";
type Team = Awaited<ReturnType<typeof openTeam>>;
import {
  conflict,
  GovernanceRpcError,
  messageOf,
  notFound,
  paramsOf,
  parseWorktreeDiff,
  parseWorktreeLandOrder,
  parseWorktreeOp,
  requireOrder,
  translateHostError,
  unprocessable,
} from "./rpc-parsers.ts";

export type GovernanceOpsHandlerMap = Record<
  string,
  { schema: RpcV2ParamSchema; run: (p: unknown) => Promise<unknown> }
>;

type BaseGovernanceOpsPort = Pick<
  GovernanceRpcService,
  "reconcileModelCall" | "timeline" | "steer" | "boardPost" | "amendOrder" | "landWorktree" | "discardWorktree"
> & {
  worktreeDiff?: (raw: unknown) => Promise<G.Domain & WorktreeDiffReport>;
};

export interface GovernanceWorktreeRpcDeps {
  teamFor(domain: G.Domain): Promise<Team>;
  hasGraph(rootGraphId: string): boolean;
  publish?(event: GovernanceChanged): void;
}

/**
 * GV-1：为治理 RPC 端口补充 `worktreeDiff` 预览并透传 `landMode` / `branchName` /
 * `commitMessage` / `forceOverrideOwnedPaths` 到 `Team.landWorktree` / `Team.landOrderWorktrees`，
 * 同时保持 `RPC_V2_METHODS` 总数不变且无需修改 `governance-rpc.ts`。
 */
export function withGovernanceWorktreeRpc<T extends BaseGovernanceOpsPort>(
  basePort: T,
  deps: GovernanceWorktreeRpcDeps,
): T & {
  worktreeDiff(raw: unknown): Promise<G.Domain & WorktreeDiffReport>;
  landWorktree(raw: unknown): Promise<G.Domain & WorktreeLandHostResult>;
  landOrderWorktrees(raw: unknown): Promise<G.Domain & OrderWorktreeLandResult>;
} {
  async function resolveTeam(domain: G.Domain): Promise<Team> {
    let exists = false;
    try {
      exists = deps.hasGraph(domain.rootGraphId);
    } catch (err) {
      throw unprocessable(`无法读取根图：${messageOf(err)}`);
    }
    if (!exists) throw notFound(`根图不存在或不属于当前工作区：${domain.rootGraphId}`);
    try {
      return await deps.teamFor(domain);
    } catch (err) {
      if (err instanceof GovernanceRpcError) throw err;
      const message = messageOf(err);
      if (/不存在|请重新选择|已切换/.test(message)) throw notFound(message);
      if (/写入权|其他工作区实例/.test(message)) throw conflict(message);
      throw err;
    }
  }

  function extractLandOpts(p: WorktreeLandOptions): WorktreeLandOptions {
    return {
      ...(p.landMode !== undefined ? { landMode: p.landMode } : {}),
      ...(p.branchName !== undefined ? { branchName: p.branchName } : {}),
      ...(p.commitMessage !== undefined ? { commitMessage: p.commitMessage } : {}),
      ...(p.forceOverrideOwnedPaths !== undefined ? { forceOverrideOwnedPaths: p.forceOverrideOwnedPaths } : {}),
    };
  }

  return {
    ...basePort,
    async landWorktree(raw: unknown): Promise<G.Domain & WorktreeLandHostResult> {
      const p = parseWorktreeOp(paramsOf(raw), "governance.land_worktree");
      const team = await resolveTeam(p);
      try {
        const res = await team.landWorktree(p.runId, extractLandOpts(p));
        deps.publish?.({
          rootGraphId: p.rootGraphId,
          branchId: p.branchId,
          seq: team.snapshot().receipts.size,
          orderId: res.orderId ?? "__worktree__",
          revision: 0,
        });
        return { rootGraphId: p.rootGraphId, branchId: p.branchId, ...res };
      } catch (err) {
        throw translateHostError(err);
      }
    },

    async landOrderWorktrees(raw: unknown): Promise<G.Domain & OrderWorktreeLandResult> {
      const p = parseWorktreeLandOrder(paramsOf(raw));
      const team = await resolveTeam(p);
      const state = team.snapshot();
      if (p.orderId !== undefined) requireOrder(state, p.orderId);
      for (const id of p.orderIds ?? []) requireOrder(state, id);
      try {
        const res = await team.landOrderWorktrees({
          ...(p.orderId !== undefined ? { orderId: p.orderId } : {}),
          ...(p.orderIds !== undefined ? { orderIds: p.orderIds } : {}),
          ...extractLandOpts(p),
        });
        const targetId = p.orderId ?? p.orderIds?.[0] ?? "__worktree__";
        const targetRev = state.orders.get(targetId)?.order.revision ?? 0;
        deps.publish?.({
          rootGraphId: p.rootGraphId,
          branchId: p.branchId,
          seq: team.snapshot().receipts.size,
          orderId: targetId,
          revision: targetRev,
        });
        return { rootGraphId: p.rootGraphId, branchId: p.branchId, ...res };
      } catch (err) {
        throw translateHostError(err);
      }
    },

    async worktreeDiff(raw: unknown): Promise<G.Domain & WorktreeDiffReport> {
      const p = parseWorktreeDiff(paramsOf(raw));
      const team = await resolveTeam(p);
      const state = team.snapshot();
      if (p.orderId !== undefined) requireOrder(state, p.orderId);
      for (const id of p.orderIds ?? []) requireOrder(state, id);
      try {
        const report = await team.collectWorktreeDiff({
          ...(p.runId !== undefined ? { runId: p.runId } : {}),
          ...(p.orderId !== undefined ? { orderId: p.orderId } : {}),
          ...(p.orderIds !== undefined ? { orderIds: p.orderIds } : {}),
          ...(p.maxPatchBytes !== undefined ? { maxPatchBytes: p.maxPatchBytes } : {}),
        });
        return { rootGraphId: p.rootGraphId, branchId: p.branchId, ...report };
      } catch (err) {
        throw translateHostError(err);
      }
    },
  };
}

export function createGovernanceOpsHandlers(governancePort: BaseGovernanceOpsPort): GovernanceOpsHandlerMap {
  const domainSchema = {
    rootGraphId: { type: "string" as const },
    branchId: { type: "string" as const },
  };
  const worktreeLandOptSchema: RpcV2ParamSchema = {
    landMode: { type: "string", optional: true },
    branchName: { type: "string", optional: true },
    commitMessage: { type: "string", optional: true },
    forceOverrideOwnedPaths: { type: "boolean", optional: true },
  };
  const worktreeSchema: RpcV2ParamSchema = { ...domainSchema, runId: { type: "string" } };

  return {
    "governance.reconcile_model_call": {
      schema: {
        ...domainSchema,
        callId: { type: "string" },
        resolution: { type: "string", optional: true },
        actualCostMicros: { type: "number", optional: true },
        actualMicros: { type: "number", optional: true },
        usage: { type: "object", optional: true },
        note: { type: "string", optional: true },
        reason: { type: "string", optional: true },
      },
      run: (p) => governancePort.reconcileModelCall(p),
    },
    "governance.timeline": {
      schema: { ...domainSchema, orderId: { type: "string", optional: true }, limit: { type: "number", optional: true } },
      run: (p) => governancePort.timeline(p),
    },
    "governance.steer": {
      schema: { ...domainSchema, orderId: { type: "string" }, message: { type: "string" } },
      run: (p) => governancePort.steer(p),
    },
    "governance.board_post": {
      schema: {
        ...domainSchema,
        orderId: { type: "string", optional: true },
        kind: { type: "string", optional: true },
        body: { type: "string" },
        mentions: { type: "array", optional: true, item: { type: "string" } },
        attachments: { type: "array", optional: true, item: { type: "object" } },
        idempotencyKey: { type: "string", optional: true },
      },
      run: (p) => governancePort.boardPost(p),
    },
    "governance.amend_order": {
      schema: {
        ...domainSchema,
        orderId: { type: "string" },
        note: { type: "string" },
        expectedRevision: { type: "number", optional: true },
        idempotencyKey: { type: "string", optional: true },
      },
      run: (p) => governancePort.amendOrder(p),
    },
    "governance.land_worktree": {
      schema: { ...worktreeSchema, ...worktreeLandOptSchema },
      run: (p) => governancePort.landWorktree(p),
    },
    "governance.discard_worktree": { schema: worktreeSchema, run: (p) => governancePort.discardWorktree(p) },
    "governance.worktree_diff": {
      schema: {
        ...domainSchema,
        runId: { type: "string", optional: true },
        orderId: { type: "string", optional: true },
        orderIds: { type: "array", optional: true, item: { type: "string" } },
        maxPatchBytes: { type: "number", optional: true },
      },
      run: (p) => {
        if (typeof governancePort.worktreeDiff !== "function") {
          return Promise.reject(new RpcNotConfiguredError("governance.worktree_diff"));
        }
        return governancePort.worktreeDiff(p);
      },
    },
    "governance.worktree_land_order": {
      schema: {
        ...domainSchema,
        orderId: { type: "string", optional: true },
        orderIds: { type: "array", optional: true, item: { type: "string" } },
        ...worktreeLandOptSchema,
      },
      run: (p) => {
        if (!isExtendedGovernanceRpc(governancePort)) {
          return Promise.reject(new RpcNotConfiguredError("governance.worktree_land_order"));
        }
        return governancePort.landOrderWorktrees(p);
      },
    },
    "governance.mission_vault_read": {
      schema: {
        ...domainSchema,
        orderId: { type: "string" },
        file: { type: "string", optional: true },
      },
      run: (p) => {
        if (!isExtendedGovernanceRpc(governancePort)) {
          return Promise.reject(new RpcNotConfiguredError("governance.mission_vault_read"));
        }
        return governancePort.missionVaultRead(p);
      },
    },
    "governance.mission_vault_update": {
      schema: {
        ...domainSchema,
        orderId: { type: "string" },
        file: { type: "string" },
        content: { type: "string", optional: true },
        appendText: { type: "string", optional: true },
        mode: { type: "string", optional: true },
        expectedRevision: { type: "number", optional: true },
      },
      run: (p) => {
        if (!isExtendedGovernanceRpc(governancePort)) {
          return Promise.reject(new RpcNotConfiguredError("governance.mission_vault_update"));
        }
        return governancePort.missionVaultUpdate(p);
      },
    },
  };
}
