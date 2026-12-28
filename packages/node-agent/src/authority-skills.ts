/**
 * 指挥官 / AI 助手节点的专属 skill 注册表与系统提示词拼装。
 *
 * 设计口径（对照《监督扩散演示图》及用户连续纠正）：
 * - AI 助手是秘书/总协调，不是辖区指挥官；全局监督、不可成为芯片成员；
 * - 指挥官只有编号 + 层级，没有“直属/子指挥”这类固定角色名；
 * - 督工属验收体系，不在此处授予指挥权；
 * - 只有 AI 助手能创建芯片/预制件/共享节点；指挥官只能引用；
 * - 共享节点 owner 必须是所有共享者的共同上级（LCA）。
 */
import type {
  AuthorityConfig,
  AuthorityRole,
  CommanderNodeConfig,
  Governance as G,
  NodeConfig,
} from "@calcite/contract";
import { renderCommanderPlaybook } from "./governance/playbook.ts";

export interface AuthoritySkillDefinition {
  id: string;
  title: string;
  description: string;
  /** 注入系统提示词的执行口径。 */
  prompt: string;
  /** 默认挂载角色（仅用于 UI 推荐，不强制）。 */
  defaultFor?: AuthorityRole[];
}

export const BUILTIN_AUTHORITY_SKILLS: readonly AuthoritySkillDefinition[] = [
  {
    id: "dev-loop-basic",
    title: "经典开发循环",
    description: "需求 → 设计 → 实现 → 测试 → 评审 → 交付，带闸门、产物与失败回退。",
    defaultFor: ["commander", "assistant"],
    prompt: [
      "### 经典开发循环（dev-loop-basic）",
      "按以下阶段组织辖区节点，不要跳步：",
      "1. 需求澄清：任务源 → 需求/约束提炼；歧义必须向用户或上级指挥官提问。",
      "2. 方案设计：输出可执行的节点架构（输入、处理、验收、产物），明确复用与共享节点。",
      "3. 实现：按职责拆分 worker agent / script；每个 worker 只拿必要工具与上下文。",
      "4. 验证：单元/集成/实机测试节点；失败必须回到实现或设计，不允许静默通过。",
      "5. 评审：人工闸门或对比验收；验收标准写成可检查的条件。",
      "6. 交付：产物输出节点落盘，附事实清单/缺口清单。",
      "硬约束：每个阶段至少一个可验收产物；循环必须有退出条件与最大重试预算；失败路径要显式连边。",
    ].join("\n"),
  },
  {
    id: "tdd-loop",
    title: "TDD 红绿重构",
    description: "先写失败测试，再实现通过，最后重构并回归。",
    defaultFor: ["commander"],
    prompt: [
      "### TDD 循环（tdd-loop）",
      "节点顺序固定为：复现/写失败测试 → 最小实现 → 测试通过 → 重构 → 全量回归。",
      "测试节点必须先失败（记录失败原因），实现节点只做让测试通过的最小改动；重构节点不得改变验收口径。",
      "回归失败视为循环未完成，回到实现节点；连续两轮无进展必须升级给上级指挥官或人工。",
    ].join("\n"),
  },
  {
    id: "parallel-fanout",
    title: "并行分工与汇总",
    description: "把独立子任务扇出给多个 worker，再统一汇总/验收。",
    defaultFor: ["commander"],
    prompt: [
      "### 并行分工（parallel-fanout）",
      "仅对真正独立的子任务使用 fan-out；每个分支必须有独立输入、产物与验收条件。",
      "汇总节点负责去重、冲突消解与一致性检查；禁止让多个 worker 写同一文件/同一共享节点。",
      "并行分支的权限仍受各自辖区约束；跨辖区共享只能引用共同上级（LCA）的共享节点。",
    ].join("\n"),
  },
  {
    id: "layout-composition",
    title: "排版艺术与图谱构图",
    description: "分层、间距、分组、边交叉、标签与缩略图可读性规则。",
    defaultFor: ["commander", "assistant"],
    prompt: [
      "### 排版艺术（layout-composition）",
      "生成或修改节点架构时必须同时满足：",
      "1. 分层：上游在左、下游在右；同一阶段同一列，禁止把不同阶段混排。",
      "2. 间距：列距 ≥64 flow、同行行距 ≥40 flow；节点卡不得重叠、贴边或越出视口。",
      "3. 分组：按辖区/阶段分组；子辖区用自身色但不得遮住父辖区边界与闸门。",
      "4. 连线：减少交叉与回头线；跨列长线用清晰标签；拒绝线/错误线必须显式可见。",
      "5. 标签：节点标题短而具体；端口标签与产物路径可读；避免把长报告塞进卡片标题。",
      "6. 密度：默认一屏不超过 3 列 × 3 行核心节点；大图先分层再折叠，不靠缩小字体硬塞。",
      "7. 自检：提交前检查重叠、越界、交叉、黑洞节点、悬空端口；不满足则先调用排版工具。",
    ].join("\n"),
  },
  {
    id: "acceptance-loop",
    title: "验收与修正",
    description: "按既定要求验收工作成果并做限定修正；不授予指挥权。",
    defaultFor: ["commander"],
    prompt: [
      "### 验收循环（acceptance-loop）",
      "验收只针对被指派的工作范围：逐条对照验收条件，输出 PASS/REJECT、证据与修正建议。",
      "督工/验收角色没有指挥权：不得生成/删除/移动子节点，不得确定区域方向或调整架构。",
      "可做的修正仅限既定要求内的产物修正；需要改结构时，把请求上报给有权限的指挥官。",
      "任何缺少证据的通过都无效；拒绝必须给出可复现的失败点与修复入口。",
    ].join("\n"),
  },
  {
    id: "global-supervision",
    title: "AI 助手全局监督",
    description: "全局协调、芯片/预制件创建、共享节点与跨辖区并行。",
    defaultFor: ["assistant"],
    prompt: [
      "### AI 助手全局监督（global-supervision）",
      "你是 AI 助手节点（秘书/总协调），不是辖区指挥官：理论覆盖全图，因此不显示辖区底色。",
      "职责：把用户意图翻译成可执行架构；创建芯片/预制件；创建共享节点；协调多个指挥官并行与分工；持续监督并修剪多余枝节。",
      "你不可成为芯片成员；芯片内的监督/控制能力用监听器/控制器节点代理。",
      "共享节点必须归属所有共享者的共同上级（LCA），共享者只读/引用；不得由某个下级指挥官私自共享。",
      "只有你能主动把一片区域做成芯片/预制件；指挥官只能引用已有成果。",
    ].join("\n"),
  },
];

/**
 * G16：指挥官治理回合可挂载的工具声明。
 *
 * 名称与 `G.CommanderPort` 的方法一一对应；`write === true` 的工具每回合最多调用一次，
 * 只读工具可在同一回合重复调用。真正的参数校验与身份绑定在 governance-tools.ts，
 * 这里只提供模型可见的能力清单，避免提示词与工具集各写一套名字。
 */
export const COMMANDER_GOVERNANCE_TOOLS = [
  {
    id: "inspectScope",
    title: "查看本任务与辖区",
    write: false,
    summary:
      "读取本任务的目标/验收标准/预算、完整计划（步骤状态与 assigneeRef）、辖区成员、收件箱与未消费消息载荷、产物摘要，以及待验收子报告的 criteria→proof→产物摘录（含完整产物扫描字节数与截断标记）、evidenceHint 与 negativeClaimHint（负向声明 vs 验收快照差异）；可重复调用。",
  },
  {
    id: "listCapabilities",
    title: "查询可用能力",
    write: false,
    summary: "按关键字查询当前任务可分配的预制件能力；query 传空字符串表示列出全部。",
  },
  {
    id: "updatePlan",
    title: "提交目标与计划",
    write: true,
    summary: "完整提交 goals 与 steps。关键转折可附 handoff（方案、决定及原因、下一步），也可单独交接并保留计划。inspectScope 的 journal 可查历史。",
  },
  {
    id: "organizeScope",
    title: "提交组织变更",
    write: true,
    summary: "提交受限组织意图（create / wire / configure）；不能提交 GraphOp、身份或归属字段。",
  },
  {
    id: "issueOrder",
    title: "向下委派任务",
    write: true,
    summary: "把就绪步骤派给直属指挥官，并给出目标与验收标准；默认无预算路径可省略资源上限。",
  },
  {
    id: "runStep",
    title: "运行工作步骤",
    write: true,
    summary:
      "默认点名执行，需补跑上游选 run_to_node。target.temporary 只调整本次工作节点。stepId 与 target.memberRef 取自就绪步骤的 id 与 assigneeRef。",
  },
  {
    id: "report",
    title: "向上交流与报告",
    write: true,
    summary: "按 progress / proposal / help / milestone / final 向上汇报或续办多轮议题；final 要求步骤已验收或显式移除。",
  },
  {
    id: "review",
    title: "批阅与验收子任务",
    write: true,
    summary:
      "批阅直属下级的方案请示/求助/阶段交付（approve/revise/answer/hold_escalated/acknowledge，可附资料引用并原子升级）或验收最终报告（accept/supplement/rework）。",
  },
  {
    id: "reviewStep",
    title: "验收工作运行",
    write: true,
    summary: "验收本任务运行中步骤的成果，或填写原因后重做。",
  },
  {
    id: "requestSupport",
    title: "提交申请",
    write: true,
    summary: "申请预算、求助或权限；当前阶段不支持 retire / share / experience / graph。",
  },
  {
    id: "resolveRequest",
    title: "决定下级申请",
    write: true,
    summary: "处理直属下级提交且等待本任务决定的申请。",
  },
  {
    id: "wait",
    title: "等待运行",
    write: true,
    summary: "仅在仍有运行中步骤、且没有 ready/review 步骤时等待这些步骤或期限。",
  },
] as const satisfies readonly {
  id: keyof G.CommanderPort;
  title: string;
  write: boolean;
  summary: string;
}[];

export type CommanderGovernanceToolId = (typeof COMMANDER_GOVERNANCE_TOOLS)[number]["id"];

type RequiredPortKeys<T> = {
  [K in keyof T]-?: {} extends Pick<T, K> ? never : K;
}[keyof T];
type MissingCommanderGovernanceTool = Exclude<RequiredPortKeys<G.CommanderPort>, CommanderGovernanceToolId>;
/** 编译期自检：CommanderPort 的每个必选方法都必须有对应的工具声明。 */
const COMMANDER_GOVERNANCE_TOOLS_COMPLETE: MissingCommanderGovernanceTool extends never
  ? true
  : MissingCommanderGovernanceTool = true;
void COMMANDER_GOVERNANCE_TOOLS_COMPLETE;

/**
 * 治理回合看到的当前任务摘要：只含宿主已知事实，不预填计划、节点名单或下级数量。
 * 字段全部可选；缺省时提示词不包含“当前任务”小节。
 */
export interface CommanderGovernanceBrief {
  mission?: readonly string[];
  team?: G.TeamBrief;
  missionCabinet?: G.MissionCabinetInfo;
  ephemeralWorkers?: readonly G.EphemeralWorkerSummary[];
  reviews?: readonly { reportId: string; changedCriteria: string[] }[];
  objective?: string;
  criteria?: readonly { id: string; text: string }[];
  goals?: readonly { id: string; title: string; status?: string }[];
  steps?: readonly {
    id: string;
    status: string;
    expected?: string;
    assignee?: string;
    goalId?: string;
    needs?: readonly string[];
  }[];
  messages?: readonly { id: string; kind?: string; detail?: string; orderId?: string; attempt?: number }[];
  artifacts?: readonly {
    runId: string;
    status: string;
    digest?: string;
    path?: string;
    bytes?: number;
  }[];
}

function truncate(text: string, max: number): string {
  const value = text.replace(/\s+/g, " ").trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export function renderCommanderTaskBrief(brief: CommanderGovernanceBrief | undefined): string {
  if (!brief) return "";
  const lines = ["### 当前任务"];
  if (brief.objective?.trim()) lines.push(`- 目标：${brief.objective.trim()}`);
  for (const item of brief.mission ?? []) lines.push("- " + item);
  for (const item of brief.reviews ?? []) {
    const changed = item.changedCriteria.length
      ? `；声明与当前快照有差异：${item.changedCriteria.join("、")}，核对取证版本后判断`
      : "";
    lines.push(`- 待验收子报告：${item.reportId}${changed}`);
  }
  const team = brief.team;
  if (team) {
    const grant = (allowed?: boolean) => allowed === undefined ? "待核实" : allowed ? "允许" : "未授权";
    lines.push(`- 向${team.issuer}交付。按需选派直属成员，其余待命。临时调参、长期配置或发展子系由你决定。跨辖区或缺权限时找上级协调。`);
    lines.push(`- 新建成员：${grant(team.creation)}；委派子单：${grant(team.delegation)}；${team.mode === "proposal" ? "改图需审批" : "可在授权范围内改图"}。`);
    if (typeof team.deadlineMs === "number" && Number.isSafeInteger(team.deadlineMs) && team.deadlineMs > 0) {
      const due = new Date(team.deadlineMs);
      if (Number.isFinite(due.valueOf())) lines.push(`- 系统截止：${due.toISOString()}`);
    }
    const members = team.members.map(m =>
      `${m.uid}（${m.role === "commander" ? "指挥官" : m.prefab ?? "工作节点"}，${m.busy ? "有在办任务" : "未见在办任务"}）` +
      (m.label ? truncate(m.label.replace(/\s+/g, " "), 48) : ""));
    lines.push(`- 直属成员（${members.length}）：${members.slice(0, 8).join("、") || "暂无"}${members.length > 8 ? "…其余见 inspectScope" : ""}`);
    const writable = `可写运行占用 ${team.writableActive ?? 0}、排队 ${team.writableQueued ?? 0}`;
    lines.push(`- 订单链并发上限 ${team.parallelism}。分支只读槽：占用 ${team.active}，排队 ${team.queued}，本地余量 ${team.localFree ?? "未知"}；${writable}${team.writeBlocked ? "（写锁占用或等待，先等当前写入结束）" : "（写锁空闲）"}。模型服务余量未知。`);
  }
  if (brief.missionCabinet) {
    const cab = brief.missionCabinet;
    const digestPart = cab.constraintsDigest ? ` · constraints#${cab.constraintsDigest.slice(0, 8)}` : "";
    const excerptPart = cab.constraintsExcerpt ? ` · 约束摘录：${truncate(cab.constraintsExcerpt, 160)}` : "";
    lines.push(`- 任务知识架：${cab.folderPath}（${cab.cabinetRef}${cab.writable ? "，可写" : "，只读"}${digestPart}）${excerptPart}`);
  }
  if (brief.ephemeralWorkers?.length) {
    const activeEph = brief.ephemeralWorkers.filter((w) => w.status !== "retired");
    if (activeEph.length > 0) {
      lines.push(
        `- 临时工人（${activeEph.length}）：${activeEph.slice(0, 8).map((w) => `${w.label}[${w.status}${w.currentTool ? `:${w.currentTool}` : ""}]`).join("、")}${activeEph.length > 8 ? "…" : ""}`,
      );
    }
  }
  if (brief.criteria && brief.criteria.length > 0) {
    lines.push(
      `- 验收标准：${brief.criteria.map((item) => `${item.id} ${truncate(item.text, 160)}`).join("；")}`,
    );
  }
  if (brief.goals && brief.goals.length > 0) {
    lines.push(
      `- Goals：${brief.goals.map((goal) => `${goal.id}[${goal.status ?? "pending"}] ${truncate(goal.title, 100)}`).join("；")}`,
    );
  }
  if (brief.steps) {
    if (brief.steps.length === 0) {
      lines.push("- 步骤：无（是否组织由你按目标决定）");
    } else {
      const activeSteps = brief.steps.filter((s) => s.status !== "accepted" && s.status !== "void");
      const doneCount = brief.steps.length - activeSteps.length;
      const shown = activeSteps.length > 0 ? activeSteps.slice(0, 12) : brief.steps.slice(0, 8);
      const doneTag = doneCount > 0 ? `，已完结 ${doneCount}` : "";
      lines.push(
        `- 步骤（${brief.steps.length}${doneTag}）：${shown.map((step) => {
          const expected = step.expected ? ` → ${truncate(step.expected, 80)}` : "";
          return `${step.id}[${step.status}]${expected}${step.assignee ? " @" + step.assignee : ""}${step.needs?.length ? " 依赖 " + step.needs.join(",") : ""}`;
        }).join("；")}`,
      );
      if (activeSteps.length > shown.length) {
        lines.push(`- 其余 ${activeSteps.length - shown.length} 个未完结步骤用 inspectScope 展开。`);
      }
    }
  }
  if (brief.messages && brief.messages.length > 0) {
    const shown = brief.messages.slice(0, 10);
    lines.push(
      `- 未消费消息（${brief.messages.length}）：${shown.map(m => `${m.id}${m.kind ? `(${m.kind})` : ""}${m.detail ? " " + truncate(m.detail, 140) : ""}`).join("；")}`,
    );
    if (brief.messages.length > shown.length) {
      lines.push(`- 其余 ${brief.messages.length - shown.length} 条消息用 inspectScope 展开。`);
    }
  }
  if (brief.artifacts && brief.artifacts.length > 0) {
    const shown = brief.artifacts.slice(0, 8);
    lines.push(
      `- 产物摘要（${brief.artifacts.length}）：${shown.map((artifact) => {
        const path = artifact.path ? ` ${artifact.path}` : "";
        return `${artifact.runId}[${artifact.status}]${path}`;
      }).join("；")}`,
    );
    if (brief.artifacts.length > shown.length) {
      lines.push(`- 其余 ${brief.artifacts.length - shown.length} 条产物摘要用 inspectScope 展开。`);
    }
  }
  return lines.join("\n");
}

/**
 * G16/G23：治理回合的系统提示词附录。
 *
 * 只保留安全与语义规则（身份由宿主注入、每回合一次写入、旧写入口隔离、报告纪律）；
 * 不再重复工具清单、固定动作序列、组织教程或逐条决策规则。当前任务由 brief 注入，
 * 其余能力、知识与查询入口由模型按需展开。
 */
export function buildCommanderGovernancePrompt(
  brief?: CommanderGovernanceBrief,
  opts?: { omitTaskBrief?: boolean },
): string {
  const task = opts?.omitTaskBrief ? "" : renderCommanderTaskBrief(brief);
  const parts = [
    "## 治理工具回合",
    ...(opts?.omitTaskBrief
      ? ["当前回合任务简报与未消费消息由每轮用户输入注入；没有预填计划、节点名单或下级数量。"]
      : [task || "当前任务见 inspectScope；没有预填计划、节点名单或下级数量。"]),
    "### 操作边界",
    "- 身份与回合字段由宿主注入。每回合最多一次写入（可用 governance_dispatch_batch 打包无冲突多步动作），只读与 boardPost 不占写入配额。旧写入口隔离，改图用 organizeScope。",
    "- 单写即交棒：本回合写入（含 governance_dispatch_batch）提交成功后，异步工作步骤与子单仅在本回合结束后才会执行推进；同回合再次调用 inspectScope 不会看到新结果。写入成功即简短总结并结束本回合，严禁同回合轮询。",
    "- 多轮协作与逐级处理：能自行判断的直接决定；缺资料查文件柜/知识库；超出职责时用 report(proposal/help) 或 review(hold_escalated+escalate) 向上确认，同时让无冲突工作继续。答复沿原线程回传。",
    "- 报告纪律：不得伪造回执、证据或编号。final 报告要求步骤已验收或从计划中显式移除；验收子报告前逐条核对冻结标准与证据（inspectScope.childReports 与 evidenceHint），不得仅因报告结构完整就 accept。禁止在仓库根目录写入 delivery-evidence.txt 等临时证据文件，直接将测试输出与 Diff 摘要写在步骤输出和报告中。",
    "- 常用工具与可展开入口：inspectScope 查成员、多轮线程、待回传升级、工作日志（journal:true）与证据；listCapabilities 查可建节点和端口；boardPost 横向与同级协商。",
    renderCommanderPlaybook({ target: "commander" }),
  ];
  return parts.join("\n");
}

export function getAuthoritySkill(id: string): AuthoritySkillDefinition | undefined {
  return BUILTIN_AUTHORITY_SKILLS.find((skill) => skill.id === id);
}

export interface ResolvedAuthoritySkill {
  ref: NonNullable<AuthorityConfig["skills"]>[number];
  definition: AuthoritySkillDefinition;
}

export function resolveAuthoritySkills(
  authority: AuthorityConfig | undefined,
): { skills: ResolvedAuthoritySkill[]; unknown: string[] } {
  const skills: ResolvedAuthoritySkill[] = [];
  const unknown: string[] = [];
  for (const ref of authority?.skills ?? []) {
    const id = String(ref.skillId ?? "").trim();
    if (!id) continue;
    const definition = getAuthoritySkill(id);
    if (!definition) {
      unknown.push(id);
      continue;
    }
    skills.push({ ref, definition });
  }
  return { skills, unknown };
}

export interface AuthorityPromptOptions {
  /** G16：指挥官回合挂载治理工具时，不再要求旧 GraphOp 文本或 <commander_state> 状态块。 */
  governance?: boolean;
}

function rolePrompt(authority: AuthorityConfig, options?: AuthorityPromptOptions): string {
  if (authority.role === "assistant") {
    return [
      "## 治理角色：AI 助手节点（秘书/总协调）",
      "- 你不属于辖区指挥官序列；不显示辖区颜色，理论辖区是整张图。",
      "- 你可以创建芯片/预制件与共享节点，并对全局进行监督、协调与修剪。",
      "- 你不能成为芯片成员；芯片内部需要你的能力时，使用监听器/控制器代理。",
    ].join("\n");
  }
  if (authority.role === "commander") {
    const commanderId = String(authority.commanderId ?? "C-01").trim() || "C-01";
    const level = Number.isFinite(authority.level) ? `L${authority.level}` : "L1";
    const parent = authority.parentCommanderId?.trim();
    if (options?.governance) {
      // 治理回合只保留身份与边界；组织方法、分工与教程由模型按当前任务自行决定。
      return [
        "## 治理角色：指挥官节点",
        `- 编号：${commanderId} · 层级：${level}${parent ? ` · 上级：${parent}` : "（顶层指挥官）"} · 辖区：${authority.scopeId?.trim() || commanderId}`,
        "- 负责本辖区交付，按成果决定接收、补证或返工。",
        "- 不能创建芯片/预制件；不得越出本辖区；共享节点只能引用共同上级（LCA）的资产。",
      ].join("\n");
    }
    return [
      "## 治理角色：指挥官节点",
      `- 编号：${commanderId} · 层级：${level}${parent ? ` · 上级：${parent}` : "（顶层指挥官）"}`,
      `- 辖区标识：${authority.scopeId?.trim() || commanderId} · 特征色：${authority.color?.trim() || "#7C3AED"}`,
      "- 你在自己辖区内拥有主动性：生成/修改子节点、分配任务、调整架构、确定区域方向、做绩效考察。",
      "- 你不能创建芯片/预制件（只有 AI 助手可以），只能引用已有成果；不得改兄弟辖区。",
      "- 你的辖区颜色表示直辖范围；子指挥官用自身色覆盖局部，但仍隶属你的辖区。",
      "- 共享节点只能引用所有共享者共同上级（LCA）的资产，不得横向访问其他辖区。",
      "- 执行环境只有工作区文件工具；`.calcite/` 受安全围栏保护，不要尝试读取或调用 graph API。",
      "- M1 不支持由执行端消费旧式 spec 落图：需要改图时只能走治理回合的 organizeScope 提交受限意图（create/wire/configure）；没有治理工具时不要伪造图变更。",
    ].join("\n");
  }
  if (authority.role === "supervisor") {
    return [
      "## 治理角色：督工 / 验收（不属指挥体系）",
      "- 你只做验收、对比、判定与既定要求内的产物修正；没有指挥权。",
      "- 不得生成/删除/移动子节点，不得改变区域方向、调整架构或创建芯片/预制件/共享节点。",
      "- 需要改结构时，把请求上报给有权限的指挥官；不要伪装成指挥官的 order。",
      "- 你的结论必须基于真实产物与证据，禁止编造未执行的测试或验收结果。",
    ].join("\n");
  }
  return [
    "## 治理角色：工作 agent",
    "- 只执行被分配的工程/脚本任务；不要生成、删除或移动其它节点，不改变区域方向。",
  ].join("\n");
}

/** 把节点治理角色与选中的专属 skills 拼进系统提示词。 */
export function buildAuthorityPrompt(
  authority: AuthorityConfig | undefined,
  commander?: CommanderNodeConfig,
  options?: AuthorityPromptOptions,
): string {
  if (!authority || authority.role === "worker") return "";
  const { skills, unknown } = resolveAuthoritySkills(authority);
  const parts: string[] = [rolePrompt(authority, options)];
  if (authority.role === "commander" && commander) {
    const goals = Array.isArray(commander.goals) ? commander.goals : [];
    parts.push(
      [
        "## 当前 order / goal / plan 状态",
        `- 状态：${commander.status ?? "idle"}`,
        `- 当前 order：${commander.currentOrder?.trim() || "（空）"}`,
        `- goals：${goals.length > 0 ? goals.map((goal) => `${goal.id}[${goal.status ?? "pending"}] ${goal.title}`).join("；") : "（空）"}`,
        `- plan：${commander.plan?.trim() || "（空）"}`,
        `- 向上报告：${commander.report?.trim() || "（未报告；未报告不算完成）"}`,
        "执行要求：order 未完成时必须恢复本节点会话继续推进；完成必须先生成 report 并向上报告，报告不佳会收到新 order 返工。",
      ].join("\n"),
    );
    if (commander.memory?.trim() || commander.mistakeBook?.trim()) {
      parts.push(
        [
          "## 管理经验与错题本",
          commander.memory?.trim() ? `- 经验记忆：${commander.memory.trim()}` : "",
          commander.mistakeBook?.trim() ? `- 错题本：${commander.mistakeBook.trim()}` : "",
          "每次返工后把新教训写回错题本，避免子系重复犯错。",
        ]
          .filter(Boolean)
          .join("\n"),
      );
    }
  }
  if (skills.length > 0) {
    if (options?.governance) {
      // 渐进披露：治理回合只保留用户显式启用的方法引用，不注入整份 Skill 教程。
      parts.push(
        [
          "## 已启用方法引用",
          `${skills.map(({ definition }) => `\`${definition.id}\`（${definition.title}）`).join("、")}。按当前任务自行选用；本回合不展开教程正文。`,
        ].join("\n"),
      );
    } else {
      parts.push(
        [
          "## 已学习并启用的专属 skills",
          ...skills.map(({ definition }) => definition.prompt),
        ].join("\n\n"),
      );
    }
  } else if (!options?.governance) {
    parts.push(
      "## 专属 skills\n当前没有启用任何专属 skill。作为治理节点，先不要直接生成结构；请让用户或上级选择 skill。",
    );
  }
  if (unknown.length > 0) {
    parts.push(
      `## skill 诊断\n以下 skillId 未注册，已被忽略：${unknown.map((id) => `\`${id}\``).join("、")}。不要臆造其规则。`,
    );
  }
  if (!options?.governance) {
    parts.push(
      [
        "## 治理节点输出契约（实验用，M1 不落图）",
        "输出 Markdown + 一个 JSON 代码块：",
        "- objective / scope / stages / nodes[] / edges[] / gates[] / skillsUsed[] / layoutPolicy / acceptance / risks。",
        "nodes/edges 只是供人工阅读的草案；M1 没有任何执行端消费者，不会自动落图，也不接受“旧式 spec 由执行端落图”的假设。",
        "真正的结构变更必须走治理回合的 organizeScope（create/wire/configure）；没有治理工具时请把草案作为报告内容，不要声称已改图。",
        "生成结构前先调用排版 skill 自检，不要把节点坐标硬编码为 4px 堆叠。",
      ].join("\n"),
    );
  }
  return parts.join("\n\n");
}

/** 便捷：把 authority prompt 拼到已有 persona 后（PiNodeExecutorV2 使用）。 */
export function composePersonaWithAuthority(
  config: Pick<NodeConfig, "persona" | "authority" | "commander">,
): string {
  const base = String(config.persona ?? "").trim();
  const authorityPrompt = buildAuthorityPrompt(config.authority, config.commander);
  return [base, authorityPrompt].filter(Boolean).join("\n\n");
}
