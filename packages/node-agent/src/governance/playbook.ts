/**
 * Commander & Root Operational Playbook (shared single source of truth).
 *
 * Concise, token-efficient operational guidance covering:
 * 1. Exact `governance_dispatch_batch` call recipes (Depth-1 ephemeral fan-out, review+advance, plan+review).
 * 2. Task Depth & Zero-Conflict Sharding Heuristic.
 * 3. Knowledge Rack 3-Step Governance SOP (`missions/<orderId>/{brief,contracts,constraints}.md`).
 * 4. 4 Verification & Evidence Rules.
 *
 * Prompt-rendered forms intentionally avoid hardcoded prefab literals (`builtin:...`) so models
 * always pick authorized prefabIds from capabilities/view, and stay ultra-compact for Turn-1 budgets.
 */

export interface BatchCallRecipe {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  /** Exact valid `governance_dispatch_batch` payload (placeholder `<prefabId>` / `<runId>`). */
  readonly payload: Readonly<Record<string, unknown>>;
}

export const COMMANDER_BATCH_RECIPES: readonly BatchCallRecipe[] = [
  {
    id: "depth1_ephemeral_fanout",
    title: "Depth-1 Plan + 2 Parallel Ephemeral Workers + 1 Dependent Test Step",
    description:
      "Plan disjoint file/module steps and launch parallel ephemeral workers in ONE turn without mutating the permanent canvas.",
    payload: {
      actions: [
        {
          action: "updatePlan",
          args: {
            goals: [{ id: "g1", title: "Implement modules and verify" }],
            steps: [
              { id: "s_a", goalId: "g1", needs: [], expected: "Module A", assigneeRef: "ephemeral:mod-a" },
              { id: "s_b", goalId: "g1", needs: [], expected: "Module B", assigneeRef: "ephemeral:mod-b" },
              { id: "s_test", goalId: "g1", needs: ["s_a", "s_b"], expected: "All tests pass", assigneeRef: "ephemeral:tests" },
            ],
          },
        },
        {
          action: "runStep",
          args: {
            stepId: "s_a",
            target: {
              ephemeral: { prefabId: "<prefabId>", label: "mod-a", ownedPaths: ["src/a.ts"] },
              references: [{ source: "vault", ref: "missions/<orderId>/contracts.md" }],
            },
          },
        },
        {
          action: "runStep",
          args: {
            stepId: "s_b",
            target: {
              ephemeral: { prefabId: "<prefabId>", label: "mod-b", ownedPaths: ["src/b.ts"] },
              references: [{ source: "vault", ref: "missions/<orderId>/contracts.md" }],
            },
          },
        },
      ],
    },
  },
  {
    id: "review_and_advance",
    title: "Review Completed Upstream Steps + Launch Dependent Test Step",
    description:
      "Accept verified upstream runs and immediately launch the downstream integration/test step in ONE turn.",
    payload: {
      actions: [
        { action: "reviewStep", args: { stepId: "s_a", runId: "<runId_a>", decision: { kind: "accept" } } },
        { action: "reviewStep", args: { stepId: "s_b", runId: "<runId_b>", decision: { kind: "accept" } } },
        {
          action: "runStep",
          args: {
            stepId: "s_test",
            target: {
              ephemeral: { prefabId: "<prefabId>", label: "tests", ownedPaths: ["test/"] },
            },
          },
        },
      ],
    },
  },
  {
    id: "plan_handoff_and_review",
    title: "Update Plan Handoff + Review Step",
    description:
      "Record a milestone handoff decision while accepting or reworking a completed step in ONE batch.",
    payload: {
      actions: [
        {
          action: "updatePlan",
          args: { handoff: { decision: "Accept s_a, rework s_b edge case", next: "Re-run s_b then s_test" } },
        },
        { action: "reviewStep", args: { stepId: "s_a", runId: "<runId_a>", decision: { kind: "accept" } } },
        {
          action: "reviewStep",
          args: {
            stepId: "s_b",
            runId: "<runId_b>",
            decision: { kind: "rework", reason: "Handle empty input edge case", criterionIds: ["c1"] },
          },
        },
      ],
    },
  },
];

export const DEPTH_SHARDING_RULES: readonly string[] = [
  "Depth-1 优先：1–4 个独立文件/模块改动直接用临时工人（assigneeRef: \"ephemeral:<label>\" + runStep.target.ephemeral）一次批量下发，不改永久画布、不加多余子指挥中转。",
  "Depth-2+ 仅在跨独立子系统且需要隔离上下文/独立验收时委派子指挥官（issueOrder / delegate）。",
  "零冲突分片：每个可写步骤必须声明互不重叠的 ownedPaths；下游联调/测试步骤通过 needs 声明前置依赖，自动在叠加集成 Worktree 中验证。",
];

export const KNOWLEDGE_RACK_SOP: readonly string[] = [
  "1) 扇出前：先把简短接口/边界契约写入 missions/<orderId>/contracts.md。",
  "2) 派工时：通过 references 传 vault://missions/<orderId>/contracts.md 引用，不把长文重复复制到每个工人提示词。",
  "3) 遇 @all 纠偏：先核对/更新 missions/<orderId>/constraints.md，再唤醒或重派受影响工人。",
];

export const VERIFICATION_EVIDENCE_RULES: readonly string[] = [
  "1) 真实证据：仅凭真实 runId、命令退出码与 Diff 摘要验收，严禁在仓库根目录创建 delivery-evidence.txt 等临时证据文件。",
  "2) 逐条核对：accept 前必须逐条核对冻结 criteria 与 missions/<orderId>/constraints.md。",
  "3) 最小返工：rework 给出可定位的失败点与最小修复口径；单步最多重试 2 次，仍失败则升级求助或重派。",
  "4) 横向优先：同级接口/边界问题先用 boardPost（@sibling）横向协商，确需越权或裁决时再纵向升级。",
];

export const COMMANDER_OPERATIONAL_PLAYBOOK = Object.freeze({
  recipes: COMMANDER_BATCH_RECIPES,
  depthSharding: DEPTH_SHARDING_RULES,
  knowledgeRackSop: KNOWLEDGE_RACK_SOP,
  verificationEvidence: VERIFICATION_EVIDENCE_RULES,
});

export interface RenderPlaybookOptions {
  /**
   * - `"commander"`: compact prompt form safe for commander governance turns
   *   (avoids hardcoded prefab prefixes and avoids prefilled quoted plan keys).
   * - `"root"`: ultra-compact prompt form for root assistant governance turns (Turn-1 token budget friendly).
   * - `"full"`: complete reference including full multi-line JSON recipes.
   */
  target?: "commander" | "root" | "full";
}

/**
 * Render the Commander Operational Playbook into a concise, actionable prompt section.
 */
export function renderCommanderPlaybook(options: RenderPlaybookOptions = {}): string {
  const target = options.target ?? "commander";
  if (target === "full") {
    const recipeBlocks = COMMANDER_BATCH_RECIPES.map(
      (r, idx) => `${idx + 1}. ${r.title}\n\`\`\`json\n${JSON.stringify(r.payload)}\n\`\`\``,
    );
    return [
      "### 指挥官作战手册",
      "**深度与零冲突分片**：",
      ...DEPTH_SHARDING_RULES.map((line) => `- ${line}`),
      "**任务知识架 3 步 SOP**：",
      ...KNOWLEDGE_RACK_SOP.map((line) => `- ${line}`),
      "**4 条验收与证据铁律**：",
      ...VERIFICATION_EVIDENCE_RULES.map((line) => `- ${line}`),
      "**批量调用范式（governance_dispatch_batch）**：",
      ...recipeBlocks,
    ].join("\n");
  }

  if (target === "root") {
    const fanoutRecipe = JSON.stringify(COMMANDER_BATCH_RECIPES[0]!.payload);
    const reviewRecipe = JSON.stringify(COMMANDER_BATCH_RECIPES[1]!.payload);
    return [
      "### 作战手册",
      "- 分层与分片：1–4 个独立模块改动优先 Depth-1 扁平临时工人并发（assigneeRef `ephemeral:<label>` + `runStep.target.ephemeral`，声明互斥 `ownedPaths`，不改永久画布）；跨独立子系统才派 Depth-2+ 子指挥。下游测试用 `needs` 接前置步骤。",
      "- 知识架 SOP：(1) 扇出前写短契约至 `missions/<orderId>/contracts.md`；(2) 派工传 `vault://missions/<orderId>/contracts.md` 引用而非复制长文；(3) 收到 `@all` 纠偏先核对/更新 `constraints.md` 再唤醒工人。",
      "- 验收铁律：仅凭真实 `runId`/退出码/Diff（严禁创建根目录 `delivery-evidence.txt`）；逐条核对冻结 criteria + `constraints.md`；最小返工最多 2 次后升级/重派；同级先 `governance_board_post`（`@sibling`）横向协商。",
      `- 批派范式 1（计划+并发临时工人）：\`${fanoutRecipe}\``,
      `- 批派范式 2（验收+推进下游）：\`${reviewRecipe}\``,
    ].join("\n");
  }

  // target === "commander": ultra-compact + compliant with commander prompt invariants
  // (no hardcoded prefab literals, no quoted plan-prefill keys in system prompt).
  const parallelRunRecipe = JSON.stringify({
    actions: [
      { action: "runStep", args: { stepId: "s_a", target: { ephemeral: { prefabId: "<prefabId>", label: "mod-a", ownedPaths: ["src/a.ts"] } } } },
      { action: "runStep", args: { stepId: "s_b", target: { ephemeral: { prefabId: "<prefabId>", label: "mod-b", ownedPaths: ["src/b.ts"] } } } },
    ],
  });
  const reviewAdvanceRecipe = JSON.stringify(COMMANDER_BATCH_RECIPES[1]!.payload);
  return [
    "### 作战手册",
    "- 分层与分片：1–4 个独立文件/模块改动优先 Depth-1 临时工人（assigneeRef `ephemeral:<label>` + `runStep.target.ephemeral`，互斥 `ownedPaths`，不改永久画布）；仅跨独立子系统时委派子指挥；下游测试在 `needs` 声明依赖。",
    "- 知识架 SOP：(1) 扇出前写简短接口/边界契约到 `missions/<orderId>/contracts.md`；(2) 派工传 `vault://missions/<orderId>/contracts.md` 引用；(3) 遇 `@all` 纠偏先核对/更新 `constraints.md` 再重派。",
    "- 验收铁律：仅用真实 `runId`/退出码/Diff（禁写根目录 `delivery-evidence.txt`）；逐条核对冻结标准与 `constraints.md`；最小返工最多重试 2 次否则升级/重派；同级接口/边界问题先用 `boardPost({ body: \"@<sibling> 接口签名已写入 contracts.md\", kind: \"handoff\" })` 横向协商。",
    `- 批派范式（governance_dispatch_batch）：规划+并发可在单批先提交 updatePlan（含互斥 ephemeral:<label> 与下游 needs），紧接并发 runStep：\`${parallelRunRecipe}\`；验收并推进下游：\`${reviewAdvanceRecipe}\``,
  ].join("\n");
}
