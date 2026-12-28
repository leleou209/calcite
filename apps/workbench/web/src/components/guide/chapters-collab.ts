/**
 * 使用手册 · 第三大类（多 Agent 协作与自动化：任务作战室 / AI 助手与选区批注 / 定时任务与触发器）。
 */
import type { GuideManualChapter } from "./types.ts";

export const COLLAB_MANUAL_CHAPTERS: readonly GuideManualChapter[] = [
  {
    id: "missions",
    categoryId: "automation",
    icon: "activity",
    navZh: "任务作战室",
    navEn: "Mission Room",
    entryZh: "空页签中心 / 左侧栏「任务作战室」· 右侧治理抽屉右上角",
    entryEn: "Empty hub / Left sidebar 'Mission Room' · Governance drawer button",
    titleZh: "多 Agent 并发协作、Git Worktree 隔离与验收落盘",
    titleEn: "Multi-Agent Swarm, Worktree Isolation & Verified Landing",
    summaryZh: "面对跨文件、多模块复杂任务，在全宽三栏「任务作战室」一键拉起多 Agent 团队并发推进、随时纠偏并安全合入。",
    summaryEn: "Run parallel multi-agent engineering teams in a full-width 3-pane Mission Room with isolated Git worktrees, live steering, and verified 3-way merges.",
    steps: [
      {
        titleZh: "一句话零摩擦发起任务（自动组队 vs 当前画布团队）",
        titleEn: "One-Line Launch (Auto-Assemble vs Canvas Team)",
        detailZh: "打开「任务作战室」，在顶部输入框写清目标即可发起。选择「自动组队」时，指挥官会自动从临时工人池按需派生多名工程/审校 Agent 并发干活，任务结束后自动回收，绝不弄脏永久画布；选择「当前画布团队」则直接调度你在画布上编排好的指挥官与下属节点。",
        detailEn: "Type a single goal in the top bar. Auto-Assemble dynamically spawns and garbage-collects ephemeral workers without cluttering your canvas; Current Canvas Team dispatches your authored commander topology.",
      },
      {
        titleZh: "Git Worktree 真并发隔离与只读验证",
        titleEn: "Detached Git Worktrees & Read-Only Verification",
        detailZh: "在 Git 项目中，多名可写工人会自动分配独立 Worktree 分支目录并发修改代码、互不踩踏锁冲突；只读验证器与有界测试脚本会真实跑单测与检查，记录真实退出码、修改文件列表和 Diff 统计。",
        detailEn: "In Git repositories, writable workers execute concurrently inside isolated worktrees without write locks, while read-only verifiers and test scripts capture real exit codes and diff stats.",
      },
      {
        titleZh: "共享协作留言板：流式过程监控与 @点名 中途纠偏",
        titleEn: "Shared Mission Board: Live Stream & @mention Steering",
        detailZh: "中间栏实时滚动流式文本、工具调用进度与成员间 `@点名` 协作记录。中途发现方向跑偏或想补充要求时，在底部输入框点 `@成员` 或 `@all` 发送（Ctrl+Enter），即可唤醒休眠成员或直接向在途会话注入指令；点击「暂停 / 急停」会立刻中止正在进行的模型回合。",
        detailEn: "Watch live tool calls and peer `@mention` handoffs in the center board. Mention `@member` or `@all` (Ctrl+Enter) to wake idle agents or steer in-flight turns; Pause/Stop aborts active calls immediately.",
      },
      {
        titleZh: "右侧证据验收与三路合并落盘",
        titleEn: "Inspect Evidence & 3-Way Merge Landing",
        detailZh: "右侧「证据与验收」集中呈现全部待决请求、交付证据与 Worktree 改动卡——点击任意证据引用或运行编号可直接定位对应画布节点与执行日志。确认无误后点「接受成果 / 合入工作区」自动执行三路合并；若点退回返工或丢弃副本，主工作区保持零脏文件。",
        detailEn: "Review pending requests, clickable proofs, and worktree diff cards on the right. Accept & Land runs a clean 3-way merge into your workspace; rejecting or discarding leaves your working tree spotless.",
      },
    ],
    tipsZh: [
      "在画布视图时，指挥官节点也会实时显示团队忙碌状态与呼吸光环，点节点上方快捷按钮可一键跳回作战室。",
      "若某个模型服务商触发额度限流，作战室仅隔离该凭据并按备用模型顺序切换，不会拖垮其他健康服务商。",
    ],
    tipsEn: [
      "Commander nodes on the canvas display live swarm badges and pulse rings with a quick button straight into Mission Room.",
      "Provider quota limits isolate only the affected credential and respect ordered fallback models.",
    ],
    actions: [
      { target: "missions", labelZh: "进入任务作战室", labelEn: "Open Mission Room", primary: true },
      { target: "settings", labelZh: "配置指挥官模型", labelEn: "Commander Model Settings" },
    ],
  },
  {
    id: "ai-assistant",
    categoryId: "automation",
    icon: "sparkles",
    navZh: "AI 助手与选区批注",
    navEn: "AI Assistant & Annotations",
    entryZh: "顶栏右上角「AI 助手」或按 Ctrl+I · 编辑器/消息划词批注",
    entryEn: "Topbar 'AI Assistant' or Ctrl+I · Highlight text to annotate",
    titleZh: "上下文感知对话、5 档权限改图与划词选区批注",
    titleEn: "Context-Aware Chat, 5 Permission Tiers & Selection Annotations",
    summaryZh: "右侧 AI 助手实时感知当前项目、画布结构与最近运行结果，既能问答排障，也能按授权档位生成或修改整条产线。",
    summaryEn: "The right-side AI Assistant understands your project, topology, and run errors—supporting Q&A, diagnostics, 5-tier graph edits, and inline selection annotations.",
    steps: [
      {
        titleZh: "打开助手与多会话管理",
        titleEn: "Assistant Drawer & Multi-Thread Sessions",
        detailZh: "按 Ctrl+I 或点击顶栏右上角「AI 助手」展开右侧抽屉（可在顶部切换「对话」与「治理」视角）。支持按当前项目维护多条独立会话、切换助手专用模型、上传图片附件，并可直接引用当前画布节点。",
        detailEn: "Press Ctrl+I to open the right drawer (switching between Chat and Governance views). Manage multiple project-scoped threads, pick a dedicated model, and attach screenshots or files.",
      },
      {
        titleZh: "5 档权限等级：从纯咨询到直接改图",
        titleEn: "5 Permission Tiers: From Read-Only to Direct Apply",
        detailZh: "点击输入框附近的权限徽章可在 5 档安全权限间切换：低档位仅做问答与方案建议；中档位生成「画布改动提案卡」，须你预览差异并点「应用」才写入画布；高档位允许助手连续搭建、连线并试跑产线。",
        detailEn: "Click the permission badge near the composer to switch across 5 safety tiers—from read-only guidance, to previewable proposal cards requiring confirmation, up to autonomous graph editing.",
      },
      {
        titleZh: "划词创建「选区批注」精准引用修改",
        titleEn: "Selection Annotations for Surgical Edits",
        detailZh: "在内置编辑器看代码/文档，或在助手长回复中划选任意一段文字时，会弹出「加入批注」浮条；你可以为每一段选区附上简短修改指令，它们会汇总成上方批注卡片带精确行号/来源一并发给助手。",
        detailEn: "Highlight any span inside the Editor or an Assistant message to capture a Selection Annotation with your custom instruction—attaching exact file/line quotes directly to your next prompt.",
      },
      {
        titleZh: "运行报错一键「让 AI 诊断」",
        titleEn: "One-Click AI Run Diagnostics",
        detailZh: "当产线运行失败出现顶部报错横幅时，直接点「让 AI 诊断」，助手会自动读取失败节点配置、上下游输入与错误堆栈，定位原因并给出可一键应用的修复建议。",
        detailEn: "When a run fails, click Ask AI to Diagnose on the failure banner so the Assistant inspects the failing node, inputs, and error logs automatically.",
      },
    ],
    actions: [
      { target: "tool:editor", labelZh: "打开编辑器试用批注", labelEn: "Try Annotations in Editor", primary: true },
      { target: "settings", labelZh: "设置助手默认模型", labelEn: "Assistant Model Settings" },
    ],
  },
  {
    id: "triggers",
    categoryId: "automation",
    icon: "clock",
    navZh: "定时任务与触发器",
    navEn: "Schedules & Triggers",
    entryZh: "空页签中心 / 左侧栏「定时与触发」",
    entryEn: "Empty hub / Left sidebar 'Triggers'",
    titleZh: "Cron 定时、文件变动监听与本地 Webhook 自动化中心",
    titleEn: "Cron Schedules, File Watchers & Local Webhooks",
    summaryZh: "统一管理全项目自动触发源，按「产线」和「助手」双维度分组，支持触发历史追踪与一键定位节点。",
    summaryEn: "Manage all automated triggers grouped by Pipeline and Assistant, with Cron previews, mounted-folder watchers, local webhooks, and fire history.",
    steps: [
      {
        titleZh: "按「产线」或「助手」归类管理",
        titleEn: "Organized by Pipeline and Assistant",
        detailZh: "左侧树将所有触发器按目标归属（哪条产线或哪个助手会话）分文件夹展示，支持关键词检索与按触发类型过滤，清晰掌握当前项目有哪些定时任务处于启用、排队或暂停态。",
        detailEn: "The left folder tree groups triggers by target Pipeline or Assistant with search and type filters so you can inspect active, queued, or paused automations at a glance.",
      },
      {
        titleZh: "三种触发源：Cron 定时 / 目录监听 / 本地 Webhook",
        titleEn: "Three Trigger Sources: Cron, File Watch, Local Webhook",
        detailZh: "①「Cron 定时」：填写表达式后实时预览未来多次触发时间；②「文件变动监听」：选择已挂载目录（如 `@workspace` 或素材盘）并监听新增/修改事件；③「本地 Webhook」：生成带密钥的本地接收端点与现成 `curl` 测试命令。",
        detailEn: "Create (1) Cron schedules with live next-fire previews, (2) File Watchers on any mounted directory, or (3) Local Webhooks complete with secret tokens and copyable curl commands.",
      },
      {
        titleZh: "策略配置、运行历史与一键定位画布节点",
        titleEn: "Policies, Fire History & Jump-to-Node",
        detailZh: "每个触发器都可设置防抖/并发策略与投递目标；底部「触发历史」实时记录每次触发时间、状态与关联运行记录。点击画布触发器条目，可直接跳回对应产线并高亮该触发节点。",
        detailEn: "Configure concurrency/debounce policies, inspect live fire history linked to runs, and click any pipeline trigger to jump straight to its canvas node.",
      },
      {
        titleZh: "AI 助手对话式编排与失败自动升级闭环",
        titleEn: "AI Assistant Trigger Management & Auto-Escalation",
        detailZh: "除了可视化表单与画布 3 类触发器节点，还可直接按 Ctrl+I 让 AI 助手调用 manage_triggers 预览 Cron、创建/启停/试跑自动化规则或排查历史失败；无人值守失败时可自动带上下文升级给 AI 助手生成诊断会话。",
        detailEn: "Beyond forms and canvas trigger nodes, press Ctrl+I to have the AI Assistant preview Crons, create/toggle/test triggers, or audit failures via manage_triggers—with automatic escalation to AI diagnosis on unattended errors.",
      },
    ],
    tipsZh: [
      "画布中拖入 builtin:trigger-schedule / trigger-file-watch / trigger-webhook 节点会自动同步到触发中心所属产线文件夹，且支持「从该触发节点驱动下游」局部执行。",
      "文件监听务必将产物输出目录加入排除 Glob 并保留冷却防环时间，防止产线写盘反复自我触发。",
    ],
    tipsEn: [
      "Canvas trigger nodes (schedule / file-watch / webhook) sync automatically into their pipeline folder and support downstream-only execution.",
      "Exclude output subdirectories and keep a cooldown window on file watchers to prevent write-back loops.",
    ],
    actions: [
      { target: "triggers", labelZh: "打开定时与触发中心", labelEn: "Open Triggers Hub", primary: true },
    ],
  },
];
