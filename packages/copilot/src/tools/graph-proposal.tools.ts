/**
 * @calcite/copilot —— 图修改提案应用、室编辑/封装、布局排版、节点态控制、知识沉淀与闸门治理工具组。
 *
 * 从 tools.ts 拆分而来（U06 · AG-06）。
 */
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { GraphOp, GraphTopologyDef } from "@calcite/contract";
import { GraphEditor } from "@calcite/graph";
import {
  errorResult,
  graphOpToolParamSchema,
  proposalNeedsLayout,
  READONLY_BLOCK_MESSAGE,
  textResult,
  unavailable,
  withSuggestedPrefabs,
  type AssistantPermissionTier,
  type AssistantToolDeps,
  type BuildCopilotToolsOptions,
} from "./tool-helpers.ts";

/**
 * 提交前自动补分层排版（代码层强制，而非只靠 prompt）：
 * - 用 GraphEditor 内存模拟 ops 后的拓扑，找出尚未落盘的新增节点；
 * - 通过 arrangeLayout(proposedTopology, onlyMissing=true) 仅为「缺失 layout 条目」的节点补坐标。
 */
export function createPrepareSubmitProposalLayout(
  deps: AssistantToolDeps,
  permissionTier: AssistantPermissionTier,
): NonNullable<BuildCopilotToolsOptions["prepareSubmitProposal"]> {
  return async (proposal) => {
    if (!proposalNeedsLayout(proposal.ops)) return undefined;
    if (permissionTier === "readonly") {
      return {
        layoutApplied: false,
        layoutWarning: "只读顾问模式不自动排版（不写 layout.json）；应用提案后请一键排版",
      };
    }
    if (!deps.inspect?.arrangeLayout) {
      return {
        layoutApplied: false,
        layoutWarning: "未接入 arrange_layout 端口：提案未自动分层；应用后请手动一键排版",
      };
    }
    const editor = new GraphEditor({
      store: deps.store,
      prefabs:
        proposal.suggestedPrefabs && proposal.suggestedPrefabs.length > 0
          ? withSuggestedPrefabs(deps.prefabs, proposal.suggestedPrefabs)
          : deps.prefabs,
      now: deps.now,
    });
    let preview: GraphTopologyDef | undefined;
    try {
      const validation = editor.validate(deps.graphId, proposal.ops);
      if (!validation.ok || validation.preview === undefined) return { layoutSkipped: true };
      preview = validation.preview;
    } catch {
      return { layoutSkipped: true };
    }
    const current = deps.store.loadTopology(deps.graphId);
    const newUids = Object.keys(preview.nodes).filter(
      (uid) => preview!.nodes[uid]?.lifecycle === "active" && current?.nodes[uid] === undefined,
    );
    try {
      const res = await deps.inspect.arrangeLayout({
        graphId: deps.graphId,
        action: "auto_layout",
        proposedTopology: preview,
        onlyMissing: true,
      });
      const rec =
        res !== null && typeof res === "object" && !Array.isArray(res)
          ? (res as Record<string, unknown>)
          : {};
      return {
        layoutApplied: true,
        ...(typeof rec.updatedNodeCount === "number" ? { layoutUpdatedNodeCount: rec.updatedNodeCount } : {}),
        ...(newUids.length > 0 ? { layoutNodeUids: newUids } : {}),
      };
    } catch (err) {
      return {
        layoutApplied: false,
        layoutWarning: `提交前排版失败：${err instanceof Error ? err.message : String(err)}；应用提案后请一键排版`,
      };
    }
  };
}

export interface GraphProposalToolGroup {
  applyProposal: ToolDefinition;
  editChamber: ToolDefinition;
  wrapIntoChamber: ToolDefinition;
  arrangeLayout: ToolDefinition;
  controlNodeState: ToolDefinition;
  updateKnowledge: ToolDefinition;
  manageWorkbenchAssets: ToolDefinition;
  listToolsAndMcp: ToolDefinition;
  managePendingGates: ToolDefinition;
}

export function buildGraphProposalTools(
  deps: AssistantToolDeps,
  permissionTier: AssistantPermissionTier,
): GraphProposalToolGroup {
  const applyProposal = defineTool({
    name: "apply_proposal",
    label: "应用提案落盘",
    description:
      "Apply a proposal in draft/minor mode. Prefer passing proposalId alone (resolved from session cache without repeating ops[]), or pass full proposal:{ ops[] }. Requires confirm=true in copilot mode; blocked in readonly.",
    parameters: Type.Object({
      proposalId: Type.Optional(Type.String()),
      proposal: Type.Optional(
        Type.Object({
          id: Type.Optional(Type.String()),
          summary: Type.Optional(Type.String()),
          ops: Type.Optional(Type.Array(Type.Any())),
          baseVersion: Type.Optional(Type.Number()),
          baseHash: Type.Optional(Type.String()),
        }),
      ),
      confirm: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params) {
      if (permissionTier === "readonly") return errorResult(READONLY_BLOCK_MESSAGE);
      if (permissionTier === "copilot" && params.confirm !== true) {
        return errorResult("等待用户确认：请用户明确同意后以 confirm=true 重试（绝不静默落盘）");
      }
      if (!deps.inspect?.applyProposal) return errorResult(unavailable("apply_proposal"));

      const requestedId =
        (typeof params.proposalId === "string" && params.proposalId.trim()) ||
        (typeof params.proposal?.id === "string" && params.proposal.id.trim()) ||
        undefined;
      let resolvedProposal: Record<string, unknown> | undefined = params.proposal
        ? { ...params.proposal }
        : undefined;

      if (!Array.isArray(resolvedProposal?.ops)) {
        const cached =
          (requestedId ? deps.sink.getById?.(requestedId) ?? deps.resolveProposalById?.(requestedId) : undefined) ??
          (!requestedId && !params.proposal ? deps.sink.latest() : undefined);
        if (!cached) {
          return errorResult(
            requestedId
              ? `未找到提案 ${requestedId}（可能已过期或不属于当前线程）；请重新调用 build_graph_patch / submit_proposal 或显式传入 proposal.ops`
              : "缺少 proposalId 或 proposal.ops，无法应用提案",
          );
        }
        resolvedProposal = {
          id: cached.id,
          summary: cached.summary,
          ops: cached.ops,
          ...(params.proposal?.baseVersion !== undefined ? { baseVersion: params.proposal.baseVersion } : {}),
          ...(params.proposal?.baseHash !== undefined ? { baseHash: params.proposal.baseHash } : {}),
        };
      }

      const effectiveId =
        typeof resolvedProposal.id === "string" && resolvedProposal.id.length > 0
          ? resolvedProposal.id
          : requestedId;
      try {
        const res = await deps.inspect.applyProposal({
          graphId: deps.graphId,
          proposal: resolvedProposal,
          confirm: true,
        });
        if (effectiveId && res && typeof res === "object" && !Array.isArray(res)) {
          return textResult({ ...(res as Record<string, unknown>), proposalId: effectiveId });
        }
        return textResult(res);
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  });

  const editChamber = defineTool({
    name: "edit_chamber",
    label: "编辑子流程内部图",
    description:
      "Apply GraphOp[] inside a nested chamber (chamberPath) and auto-sync bus pins in draft mode. Requires confirm=true in copilot; blocked in readonly.",
    parameters: Type.Object({
      chamberPath: Type.Array(Type.String()),
      ops: Type.Array(graphOpToolParamSchema),
      confirm: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params) {
      if (permissionTier === "readonly") return errorResult(READONLY_BLOCK_MESSAGE);
      if (permissionTier === "copilot" && params.confirm !== true) {
        return errorResult("等待用户确认：请用户明确同意后以 confirm=true 重试（绝不静默修改子流程）");
      }
      if (!deps.inspect?.editChamber) return errorResult(unavailable("edit_chamber"));
      if (!Array.isArray(params.chamberPath) || params.chamberPath.length === 0) {
        return errorResult("chamberPath 必须是非空字符串数组");
      }
      if (!Array.isArray(params.ops) || params.ops.length === 0) {
        return errorResult("ops 必须是非空 GraphOp 数组");
      }
      try {
        return textResult(await deps.inspect.editChamber({
          graphId: deps.graphId,
          chamberPath: params.chamberPath,
          ops: params.ops as GraphOp[],
          confirm: true,
        }));
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  });

  const wrapIntoChamber = defineTool({
    name: "wrap_into_chamber",
    label: "封装为子流程",
    description:
      "Wrap active nodeUids into an inline chamber with auto-inferred boundary bus pins. Requires confirm=true in copilot; blocked in readonly.",
    parameters: Type.Object({
      nodeUids: Type.Array(Type.String()),
      chamberUid: Type.String(),
      chamberLabel: Type.Optional(Type.String()),
      confirm: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params) {
      if (permissionTier === "readonly") return errorResult(READONLY_BLOCK_MESSAGE);
      if (permissionTier === "copilot" && params.confirm !== true) {
        return errorResult("等待用户确认：请用户明确同意后以 confirm=true 重试（绝不静默封装子流程）");
      }
      if (!deps.inspect?.wrapIntoChamber) return errorResult(unavailable("wrap_into_chamber"));
      if (!Array.isArray(params.nodeUids) || params.nodeUids.length === 0) {
        return errorResult("nodeUids 必须是非空节点 UID 数组");
      }
      try {
        return textResult(await deps.inspect.wrapIntoChamber({
          graphId: deps.graphId,
          nodeUids: params.nodeUids,
          chamberUid: params.chamberUid,
          ...(typeof params.chamberLabel === "string" ? { chamberLabel: params.chamberLabel } : {}),
          confirm: true,
        }));
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  });

  const arrangeLayout = defineTool({
    name: "arrange_layout",
    label: "编排画布视觉布局",
    description:
      "Visual-only canvas layout (layout.json, no version bump): auto_layout, set_node_presentation, upsert_group, remove_group, collapse_nodes. Blocked in readonly.",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("auto_layout"),
        Type.Literal("set_node_presentation"),
        Type.Literal("upsert_group"),
        Type.Literal("remove_group"),
        Type.Literal("collapse_nodes"),
      ]),
      nodeUids: Type.Optional(Type.Array(Type.String())),
      nodeUid: Type.Optional(Type.String()),
      orientation: Type.Optional(
        Type.Union([Type.Literal(0), Type.Literal(90), Type.Literal(180), Type.Literal(270)]),
      ),
      collapsed: Type.Optional(Type.Boolean()),
      groupId: Type.Optional(Type.String()),
      groupLabel: Type.Optional(Type.String()),
      groupColor: Type.Optional(Type.String()),
      viewport: Type.Optional(
        Type.Object({
          width: Type.Optional(Type.Number()),
          height: Type.Optional(Type.Number()),
          margin: Type.Optional(Type.Number()),
          bottomInset: Type.Optional(Type.Number()),
          topMargin: Type.Optional(Type.Number()),
        }),
      ),
    }),
    async execute(_id, params) {
      if (permissionTier === "readonly") return errorResult(READONLY_BLOCK_MESSAGE);
      if (!deps.inspect?.arrangeLayout) return errorResult(unavailable("arrange_layout"));
      try {
        return textResult(await deps.inspect.arrangeLayout({
          graphId: deps.graphId,
          action: params.action,
          ...(Array.isArray(params.nodeUids) ? { nodeUids: params.nodeUids } : {}),
          ...(typeof params.nodeUid === "string" ? { nodeUid: params.nodeUid } : {}),
          ...(params.orientation !== undefined ? { orientation: params.orientation } : {}),
          ...(typeof params.collapsed === "boolean" ? { collapsed: params.collapsed } : {}),
          ...(typeof params.groupId === "string" ? { groupId: params.groupId } : {}),
          ...(typeof params.groupLabel === "string" ? { groupLabel: params.groupLabel } : {}),
          ...(typeof params.groupColor === "string" ? { groupColor: params.groupColor } : {}),
          ...(params.viewport !== undefined
            ? {
                viewport: {
                  ...(typeof params.viewport.width === "number" ? { width: params.viewport.width } : {}),
                  ...(typeof params.viewport.height === "number" ? { height: params.viewport.height } : {}),
                  ...(typeof params.viewport.margin === "number" ? { margin: params.viewport.margin } : {}),
                  ...(typeof params.viewport.bottomInset === "number" ? { bottomInset: params.viewport.bottomInset } : {}),
                  ...(typeof params.viewport.topMargin === "number" ? { topMargin: params.viewport.topMargin } : {}),
                },
              }
            : {}),
        }));
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  });

  const controlNodeState = defineTool({
    name: "control_node_state",
    label: "控制节点运行态",
    description:
      "Node runtime state control: reset_session, pin_output, unpin_output, attach_asset. Blocked in readonly.",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("reset_session"),
        Type.Literal("pin_output"),
        Type.Literal("unpin_output"),
        Type.Literal("attach_asset"),
      ]),
      nodeUid: Type.String(),
      branchId: Type.Optional(Type.String()),
      entry: Type.Optional(Type.Number()),
      assetUri: Type.Optional(Type.String()),
      assetName: Type.Optional(Type.String()),
      confirm: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params) {
      if (permissionTier === "readonly") return errorResult(READONLY_BLOCK_MESSAGE);
      if (!deps.inspect?.controlNodeState) return errorResult(unavailable("control_node_state"));
      try {
        return textResult(await deps.inspect.controlNodeState({
          graphId: deps.graphId,
          action: params.action,
          nodeUid: params.nodeUid,
          ...(typeof params.branchId === "string" ? { branchId: params.branchId } : {}),
          ...(typeof params.entry === "number" ? { entry: params.entry } : {}),
          ...(typeof params.assetUri === "string" ? { assetUri: params.assetUri } : {}),
          ...(typeof params.assetName === "string" ? { assetName: params.assetName } : {}),
          ...(typeof params.confirm === "boolean" ? { confirm: params.confirm } : {}),
        }));
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  });

  const updateKnowledge = defineTool({
    name: "update_knowledge",
    label: "沉淀知识与避坑规则",
    description:
      "Append structured knowledge entry to a knowledge_node or .calcite/environment.md. Requires confirm=true in copilot; blocked in readonly.",
    parameters: Type.Object({
      target: Type.Union([Type.Literal("knowledge_node"), Type.Literal("environment_md")]),
      nodeUid: Type.Optional(Type.String()),
      title: Type.String(),
      content: Type.String(),
      avoidRule: Type.Optional(Type.String()),
      tags: Type.Optional(Type.Array(Type.String())),
      confirm: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params) {
      if (permissionTier === "readonly") return errorResult(READONLY_BLOCK_MESSAGE);
      if (permissionTier === "copilot" && params.confirm !== true) {
        return errorResult("等待用户确认：请用户明确同意后以 confirm=true 重试（绝不静默写入知识库或环境文档）");
      }
      if (!deps.inspect?.updateKnowledge) return errorResult(unavailable("update_knowledge"));
      try {
        return textResult(await deps.inspect.updateKnowledge({
          graphId: deps.graphId,
          target: params.target,
          ...(typeof params.nodeUid === "string" ? { nodeUid: params.nodeUid } : {}),
          title: params.title,
          content: params.content,
          ...(typeof params.avoidRule === "string" ? { avoidRule: params.avoidRule } : {}),
          ...(Array.isArray(params.tags) ? { tags: params.tags } : {}),
          confirm: true,
        }));
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  });

  const manageWorkbenchAssets = defineTool({
    name: "manage_workbench_assets",
    label: "管理工作台资产",
    description:
      "Manage graph versions/branches/prefabs. Read-only: list_versions, diff_versions, list_branches, diff_branch. Write (confirm=true except bypass): create_snapshot, restore_version, fork_branch, create_graph, clone_graph, save_prefab_from_node.",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("create_graph"),
        Type.Literal("clone_graph"),
        Type.Literal("save_prefab_from_node"),
        Type.Literal("create_snapshot"),
        Type.Literal("diff_versions"),
        Type.Literal("list_versions"),
        Type.Literal("restore_version"),
        Type.Literal("list_branches"),
        Type.Literal("fork_branch"),
        Type.Literal("diff_branch"),
      ]),
      targetGraphId: Type.Optional(Type.String()),
      name: Type.Optional(Type.String()),
      nodeUid: Type.Optional(Type.String()),
      prefabId: Type.Optional(Type.String()),
      message: Type.Optional(Type.String()),
      versionA: Type.Optional(Type.Number()),
      versionB: Type.Optional(Type.Number()),
      targetVersion: Type.Optional(Type.Number()),
      fromBranchId: Type.Optional(Type.String()),
      atNodeUid: Type.Optional(Type.String()),
      branchA: Type.Optional(Type.String()),
      branchB: Type.Optional(Type.String()),
      confirm: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params) {
      const isReadOnlyAction =
        params.action === "diff_versions" ||
        params.action === "list_versions" ||
        params.action === "list_branches" ||
        params.action === "diff_branch";
      if (!isReadOnlyAction) {
        if (permissionTier === "readonly") return errorResult(READONLY_BLOCK_MESSAGE);
        if (permissionTier !== "bypass" && params.confirm !== true) {
          return errorResult(
            "等待用户确认：创建快照/恢复版本/拉出分支/新建图/克隆图/另存预制件在副驾驶与自主模式下均需用户明确同意后以 confirm=true 重试（全自主 bypass 模式可直接执行）",
          );
        }
      }
      if (!deps.inspect?.manageWorkbenchAssets) return errorResult(unavailable("manage_workbench_assets"));
      try {
        return textResult(await deps.inspect.manageWorkbenchAssets({
          graphId: deps.graphId,
          action: params.action,
          ...(typeof params.targetGraphId === "string" ? { targetGraphId: params.targetGraphId } : {}),
          ...(typeof params.name === "string" ? { name: params.name } : {}),
          ...(typeof params.nodeUid === "string" ? { nodeUid: params.nodeUid } : {}),
          ...(typeof params.prefabId === "string" ? { prefabId: params.prefabId } : {}),
          ...(typeof params.message === "string" ? { message: params.message } : {}),
          ...(typeof params.versionA === "number" ? { versionA: params.versionA } : {}),
          ...(typeof params.versionB === "number" ? { versionB: params.versionB } : {}),
          ...(typeof params.targetVersion === "number" ? { targetVersion: params.targetVersion } : {}),
          ...(typeof params.fromBranchId === "string" ? { fromBranchId: params.fromBranchId } : {}),
          ...(typeof params.atNodeUid === "string" ? { atNodeUid: params.atNodeUid } : {}),
          ...(typeof params.branchA === "string" ? { branchA: params.branchA } : {}),
          ...(typeof params.branchB === "string" ? { branchB: params.branchB } : {}),
          ...(!isReadOnlyAction ? { confirm: true } : {}),
        }));
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  });

  const listToolsAndMcp = defineTool({
    name: "list_tools_and_mcp",
    label: "列出内置工具与 MCP 服务",
    description: "Read-only list of MCP servers, CLI tool kits, and built-in node tool catalog (secrets redacted).",
    parameters: Type.Object({}),
    async execute() {
      if (!deps.inspect?.listToolsAndMcp) return errorResult(unavailable("list_tools_and_mcp"));
      try {
        return textResult(await deps.inspect.listToolsAndMcp());
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  });

  const managePendingGates = defineTool({
    name: "manage_pending_gates",
    label: "查看与处理人工闸门",
    description:
      "List or resolve pending human gates/interrupts (list read-only; approve/reject/route/grant_budget require confirm=true except bypass).",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("list"),
        Type.Literal("approve"),
        Type.Literal("reject"),
        Type.Literal("route"),
        Type.Literal("grant_budget"),
      ]),
      gateId: Type.Optional(Type.String()),
      reason: Type.Optional(Type.String()),
      route: Type.Optional(Type.String()),
      editedPayload: Type.Optional(Type.String()),
      editedState: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      extraBudgetUsd: Type.Optional(Type.Number()),
      confirm: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params) {
      const isReadOnlyAction = params.action === "list";
      if (!isReadOnlyAction) {
        if (permissionTier === "readonly") return errorResult(READONLY_BLOCK_MESSAGE);
        if (permissionTier !== "bypass" && params.confirm !== true) {
          return errorResult(
            "等待用户确认：闸门放行/驳回/路由/追加预算在副驾驶与自主模式下均需用户明确同意后以 confirm=true 重试（全自主 bypass 模式可直接执行）",
          );
        }
      }
      if (!deps.inspect?.managePendingGates) return errorResult(unavailable("manage_pending_gates"));
      try {
        return textResult(await deps.inspect.managePendingGates({
          graphId: deps.graphId,
          action: params.action,
          ...(typeof params.gateId === "string" ? { gateId: params.gateId } : {}),
          ...(typeof params.reason === "string" ? { reason: params.reason } : {}),
          ...(typeof params.route === "string" ? { route: params.route } : {}),
          ...(typeof params.editedPayload === "string" ? { editedPayload: params.editedPayload } : {}),
          ...(params.editedState && typeof params.editedState === "object" && !Array.isArray(params.editedState)
            ? { editedState: params.editedState as Record<string, unknown> }
            : {}),
          ...(typeof params.extraBudgetUsd === "number" ? { extraBudgetUsd: params.extraBudgetUsd } : {}),
          ...(!isReadOnlyAction ? { confirm: true } : {}),
        }));
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  });

  return {
    applyProposal,
    editChamber,
    wrapIntoChamber,
    arrangeLayout,
    controlNodeState,
    updateKnowledge,
    manageWorkbenchAssets,
    listToolsAndMcp,
    managePendingGates,
  };
}
