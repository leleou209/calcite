/**
 * @calcite/rpc v2 —— 留档 / 节点会话 / 运行控制域模块。
 */
import { RpcNotConfiguredError } from "../protocol-v2.ts";
import { S, need } from "./schemas.ts";
import type { RpcDomainModule } from "./types.ts";

export const runsAndArchiveRpcModule: RpcDomainModule = {
  domain: "runs_and_archive",
  methods: {
    // ── archive ──
    "archive.staleness": {
      schema: { graphId: S.graphId, branchId: { ...S.branchId, optional: true } },
      handler: (p, deps) =>
        need("archive", deps.archive).staleness(p.graphId as string, p.branchId as string | undefined),
    },
    "archive.plan_partial": {
      schema: {
        graphId: S.graphId,
        target: { type: "object" },
        branchId: { ...S.branchId, optional: true },
      },
      handler: (p, deps) =>
        need("archive", deps.archive).planPartial(
          p.graphId as string,
          p.target,
          p.branchId as string | undefined,
        ),
    },
    "archive.get_slot": {
      schema: {
        graphId: S.graphId,
        nodeUid: S.nodeUid,
        entry: S.entry,
        branchId: { ...S.branchId, optional: true },
      },
      handler: (p, deps) =>
        need("archive", deps.archive).getSlot(
          p.graphId as string,
          p.nodeUid as string,
          p.entry as number | undefined,
          p.branchId as string | undefined,
        ),
    },
    "archive.get_entry": {
      schema: {
        graphId: S.graphId,
        nodeUid: S.nodeUid,
        entry: S.entry,
        branchId: { ...S.branchId, optional: true },
      },
      handler: (p, deps) =>
        need("archive", deps.archive).getEntry(
          p.graphId as string,
          p.nodeUid as string,
          p.entry as number | undefined,
          p.branchId as string | undefined,
        ),
    },
    "archive.get_slots_batch": {
      schema: {
        graphId: S.graphId,
        branchId: { ...S.branchId, optional: true },
        nodeUids: { type: "array", optional: true },
      },
      handler: (p, deps) =>
        need("archive", deps.archive).getSlotsBatch(
          p.graphId as string,
          p.branchId as string | undefined,
          p.nodeUids as string[] | undefined,
        ),
    },
    "archive.list_entries": {
      schema: {
        graphId: S.graphId,
        nodeUid: S.nodeUid,
        branchId: { ...S.branchId, optional: true },
      },
      handler: (p, deps) =>
        need("archive", deps.archive).listEntries(
          p.graphId as string,
          p.nodeUid as string,
          p.branchId as string | undefined,
        ),
    },
    "archive.pin": {
      schema: {
        graphId: S.graphId,
        nodeUid: S.nodeUid,
        payload: { type: "object" },
        sourceEntry: S.entry,
        branchId: { ...S.branchId, optional: true },
      },
      handler: (p, deps) =>
        need("archive", deps.archive).pin(
          p.graphId as string,
          p.nodeUid as string,
          p.payload,
          p.note as string | undefined,
          p.sourceEntry as number | undefined,
          p.branchId as string | undefined,
        ),
    },
    "archive.unpin": {
      schema: {
        graphId: S.graphId,
        nodeUid: S.nodeUid,
        branchId: { ...S.branchId, optional: true },
      },
      handler: (p, deps) =>
        need("archive", deps.archive).unpin(
          p.graphId as string,
          p.nodeUid as string,
          p.branchId as string | undefined,
        ),
    },
    "archive.clear_nodes": {
      schema: {
        graphId: S.graphId,
        nodeUids: { type: "array" },
        branchId: { ...S.branchId, optional: true },
      },
      handler: (p, deps) =>
        need("archive", deps.archive).clearNodes(
          p.graphId as string,
          p.nodeUids as string[],
          p.options,
          p.branchId as string | undefined,
        ),
    },
    "archive.clear_all": {
      schema: {
        graphId: S.graphId,
        branchId: { ...S.branchId, optional: true },
      },
      handler: (p, deps) =>
        need("archive", deps.archive).clearAll(p.graphId as string, p.branchId as string | undefined),
    },

    // ── node ──
    "node.reset_session": {
      schema: {
        graphId: S.graphId,
        nodeUid: S.nodeUid,
        branchId: { ...S.branchId, optional: true },
      },
      handler: (p, deps) => {
        const port = need("archive", deps.archive);
        if (!port.resetNodeSession) throw new RpcNotConfiguredError("node.reset_session");
        return port.resetNodeSession(
          p.graphId as string,
          p.nodeUid as string,
          p.branchId as string | undefined,
        );
      },
    },

    // ── run ──
    "run.start": {
      schema: {},
      handler: (p, deps) => need("run", deps.run).start(p),
    },
    "run.pause": {
      schema: { runId: S.runId },
      handler: (p, deps) => need("run", deps.run).pause(p.runId as string),
    },
    "run.resume": {
      schema: { runId: S.runId, grantExtraBudgetUsd: { type: "number", optional: true } },
      handler: (p, deps) =>
        need("run", deps.run).resume(p.runId as string, p.grantExtraBudgetUsd as number | undefined),
    },
    "run.cancel": {
      schema: { runId: S.runId },
      handler: (p, deps) => need("run", deps.run).cancel(p.runId as string),
    },
    "run.stop": {
      schema: { runId: S.runId },
      handler: (p, deps) => {
        const port = need("run", deps.run);
        return port.stop ? port.stop(p.runId as string) : port.cancel(p.runId as string);
      },
    },
    "run.emit_signal": {
      schema: {
        runId: S.runId,
        nodeUid: S.nodeUid,
        kind: { type: "string" },
        route: { type: "string", optional: true },
        content: { type: "string", optional: true },
        meta: { type: "object", optional: true },
      },
      handler: (p, deps) => {
        const port = need("run", deps.run);
        if (!port.emitSignal) throw new RpcNotConfiguredError("run.emit_signal");
        return port.emitSignal(p.runId as string, p);
      },
    },
    "run.list": {
      schema: {},
      handler: (_p, deps) => need("run", deps.run).list(),
    },
    "run.view": {
      schema: { runId: S.runId, asOfSeq: S.afterSeq },
      handler: (p, deps) =>
        need("run", deps.run).view(p.runId as string, p.asOfSeq as number | undefined),
    },
    "run.events": {
      schema: { runId: S.runId, afterSeq: S.afterSeq, limit: S.limit },
      handler: (p, deps) =>
        need("run", deps.run).events(
          p.runId as string,
          p.afterSeq as number | undefined,
          p.limit as number | undefined,
        ),
    },
    "run.tools": {
      schema: { runId: S.runId },
      handler: (p, deps) => need("run", deps.run).tools(p.runId as string),
    },
    "run.cost": {
      schema: { runId: S.runId },
      handler: (p, deps) => need("run", deps.run).cost(p.runId as string),
    },
    "run.debug_in_editor": {
      schema: {
        runId: { ...S.runId, optional: true },
        sourceRunId: { ...S.runId, optional: true },
        focusNodeUid: { ...S.nodeUid, optional: true },
      },
      handler: (p, deps) =>
        need("run", deps.run).debugInEditor(
          (p.runId ?? p.sourceRunId) as string,
          p.focusNodeUid as string | undefined,
        ),
    },
    "run.metrics": {
      schema: { runId: S.runId },
      handler: (p, deps) => need("run", deps.run).metrics(p.runId as string),
    },
  },
};
