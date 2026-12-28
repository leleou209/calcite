/**
 * @calcite/prefab —— 验收、路由、对比择优与人工闸门预制件（4 个）。
 */
import type { NodePrefabDef } from "@calcite/contract";
import { READONLY_TOOLS } from "../tools.ts";
import { prefab } from "./helpers.ts";
import { steppedChipBlueprint, tCapBlueprint } from "./geometry-presets.ts";

export const REVIEW_AND_GATE_PREFABS: readonly NodePrefabDef[] = [
  prefab(
    "builtin:inspector",
    "验收官",
    "结构化判定 PASS / REJECT，支持逐字冻结验收标准，唯一可提问角色",
    "judge",
    "check-circle",
    "judge",
    {
      label: "验收官",
      toolMode: "readonly",
      tools: [...READONLY_TOOLS, "judge_decision", "ask_human"],
      outputContract: { mode: "verdict", toolName: "judge_decision" },
      authority: { role: "supervisor" },
    },
    {
      nameEn: "Inspector",
      descriptionEn: "Structured PASS/REJECT judge with frozen acceptance criteria and ask_human",
      usageHintEn: "Set overrides.outputContract.acceptance[] for criteria; wire a reject edge back to retry worker.",
    },
    {
      presentation: { geometry: tCapBlueprint(5) },
    },
  ),
  prefab(
    "builtin:router",
    "路由官",
    "System One 决策门控 / 结构化路由：支持单选与神经网络式稀疏多路并行激活",
    "judge",
    "git-branch",
    "judge",
    {
      label: "路由官",
      toolMode: "readonly",
      tools: [...READONLY_TOOLS, "judge_decision"],
      // P1-04：mode=route 必须有 routes 白名单；内置件给最小可用默认，用户按分支改名。
      outputContract: { mode: "route", toolName: "judge_decision", routes: ["pass", "fail"] },
      decisionGate: {
        enabled: true,
        mode: "sparse_noul",
        provider: "auto",
        threshold: 0.65,
        minConfidence: 0.45,
        fallbackRoute: "*",
      },
      exposedControls: [
        {
          key: "threshold",
          label: "激活阈值",
          type: "slider",
          bindPath: "decisionGate.threshold",
          min: 0.1,
          max: 0.95,
          step: 0.05,
          defaultValue: 0.65,
          showOnCard: true,
          socketable: true,
        },
        {
          key: "minConfidence",
          label: "最低置信度",
          type: "slider",
          bindPath: "decisionGate.minConfidence",
          min: 0.1,
          max: 0.95,
          step: 0.05,
          defaultValue: 0.45,
          showOnCard: true,
          socketable: true,
        },
      ],
    },
    {
      nameEn: "Router",
      descriptionEn: "System One decision gate & AI router: single-select Choice or sparse multi-branch parallel activation",
      usageHintEn: "Set overrides.outputContract.routes[] and decisionGate (mode='sparse_noul'|'choice', threshold, topK) to match outgoing conditional edges.",
    },
    {
      presentation: { geometry: steppedChipBlueprint(8) },
    },
  ),
  prefab(
    "builtin:gate-approve",
    "人工闸门",
    "暂停挂起，等待人工审批、修改负载或选择下一分支",
    "control",
    "user-check",
    "gate",
    {
      label: "人工闸门",
      toolMode: "none",
      outputContract: { mode: "verdict" },
      gate: { allowEditPayload: true, options: ["approve", "reject"] },
    },
    {
      nameEn: "Approval Gate",
      descriptionEn: "Human-in-the-loop pause gate for approval, payload edits, or branching",
      usageHintEn: "Customize overrides.gate={promptTemplate,allowEditPayload,options}.",
    },
  ),
  prefab(
    "builtin:judge-compare",
    "对比择优验收台",
    "加强验收器：接收多路并行产出并排对比（文本 Diff / 图像画廊），人工择优或达标配额累计后放行下游",
    "judge",
    "shield",
    "judge",
    {
      label: "对比择优台",
      nodeClass: "verifier",
      persona: "",
      toolMode: "none",
      tools: [],
      outputContract: { mode: "verdict" },
      joinPolicy: "AND",
      ports: {
        inputs: [
          { id: "cand_a", label: "方案 A", dataType: "any", role: "required" },
          { id: "cand_b", label: "方案 B", dataType: "any", role: "required" },
        ],
        outputs: [
          { id: "pass", label: "胜出放行", dataType: "any", role: "normal" },
          { id: "reject", label: "全部重做", dataType: "text", role: "reject" },
        ],
      },
      verifier: {
        mode: "compare_picker",
        compareView: "side_by_side",
        selectionMode: "single",
        quotaLoop: { enabled: false, targetCount: 3, maxRounds: 5 },
      },
    },
    {
      nameEn: "Compare Verifier",
      descriptionEn: "Side-by-side verifier comparing cand_a/cand_b with human picker or quota loop",
      usageHintEn: "Inputs: cand_a, cand_b; outputs: pass, reject. Configure overrides.verifier.quotaLoop.",
    },
  ),
];
