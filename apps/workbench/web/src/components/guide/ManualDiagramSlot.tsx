/**
 * 说明书内嵌结构示意图（纯语义 CSS Token，零硬编码色值）：
 * 在空间布局、三层结构、预制件覆写、作战室并发、桌面操机安全护栏等关键章节提供一目了然的可视化图解。
 */
import { UiIcon } from "../icons.tsx";
import type { GuideConcreteChapterId } from "./types.ts";

export interface ManualDiagramSlotProps {
  chapterId: GuideConcreteChapterId;
  L: (zh: string, en: string) => string;
}

export function ManualDiagramSlot({ chapterId, L }: ManualDiagramSlotProps) {
  if (chapterId === "navigation") {
    return (
      <figure className="qsg-diagram" data-testid="guide-diagram-navigation">
        <figcaption className="qsg-diagram-cap">
          <UiIcon name="map" size={12} />
          {L("示意图：方解石工作台五大界面区域分布", "Diagram: Five Workbench Layout Zones")}
        </figcaption>
        <div className="qsg-diag-shell">
          <div className="qsg-diag-topbar">
            <span className="qsg-diag-pill accent">Logo</span>
            <span className="qsg-diag-pill">{L("+ 新建标签 / 多页签栏（Ctrl+1~9）", "+ New Tab / Tab Strip (Ctrl+1~9)")}</span>
            <span className="qsg-diag-spacer" />
            <span className="qsg-diag-pill">{L("? 手册", "? Guide")}</span>
            <span className="qsg-diag-pill">{L("工具", "Tools")}</span>
            <span className="qsg-diag-pill accent">{L("AI 助手 Ctrl+I", "Assistant Ctrl+I")}</span>
          </div>
          <div className="qsg-diag-middle">
            <div className="qsg-diag-rail">
              <div className="qsg-diag-rail-group">
                <span>{L("项目", "Project")}</span>
                <span>{L("资源", "Files")}</span>
                <span>{L("节点", "Nodes")}</span>
              </div>
              <div className="qsg-diag-rail-foot">
                <span>{L("账号", "Profile")}</span>
                <span>{L("设置", "Settings")}</span>
              </div>
            </div>
            <div className="qsg-diag-stage">
              <strong>{L("中央多页签工作区", "Center Multi-Tab Stage")}</strong>
              <span>
                {L(
                  "产线画布 / 预制件工厂 / 任务作战室 / 版本与分支 / 定时触发 / 6 大内置工具 / 设置",
                  "Pipelines / Prefab Factory / Mission Room / Versions / Triggers / 6 Tools / Settings",
                )}
              </span>
            </div>
            <div className="qsg-diag-right">
              <strong>{L("右侧抽屉", "Right Dock")}</strong>
              <span>{L("节点检查器", "Inspector")}</span>
              <span>{L("AI 助手", "Assistant")}</span>
              <span>{L("治理面板", "Governance")}</span>
            </div>
          </div>
          <div className="qsg-diag-bottom">
            <span className="qsg-diag-pill accent">{L("项目 / 产线 · 运行", "Project / Pipeline · Run")}</span>
            <span className="qsg-diag-spacer" />
            <span className="qsg-diag-pill">{L("待处理审批", "Pending Gates")}</span>
            <span className="qsg-diag-pill">{L("操机就绪", "Desktop Ready")}</span>
            <span className="qsg-diag-pill">Ctrl+J</span>
          </div>
        </div>
      </figure>
    );
  }

  if (chapterId === "versions-branches" || chapterId === "project-resources") {
    return (
      <figure className="qsg-diagram" data-testid="guide-diagram-hierarchy">
        <figcaption className="qsg-diagram-cap">
          <UiIcon name="git-branch" size={12} />
          {L("示意图：项目三层边界与「定义演化轴 vs 执行结果轴」", "Diagram: Project Hierarchy & Definition vs Execution Axes")}
        </figcaption>
        <div className="qsg-diag-flow">
          <div className="qsg-diag-box primary">
            <strong>{L("项目（本地文件夹）", "Project (Local Folder)")}</strong>
            <span>{L("独立隔离产线、项目预制件、知识库与挂载目录", "Isolates pipelines, prefabs, vault & mounts")}</span>
          </div>
          <span className="qsg-diag-arrow" aria-hidden="true">
            <UiIcon name="chevron-right" size={14} />
          </span>
          <div className="qsg-diag-box">
            <strong>{L("产线（可执行流程）", "Pipeline (Node Flow)")}</strong>
            <span>{L("画布实时自动保存为草稿", "Canvas auto-saves continuously as draft")}</span>
          </div>
          <span className="qsg-diag-arrow" aria-hidden="true">
            <UiIcon name="chevron-right" size={14} />
          </span>
          <div className="qsg-diag-split">
            <div className="qsg-diag-box">
              <strong>{L("定义演化轴 · 版本与分支", "Definition Axis · Versions")}</strong>
              <span>{L("Ctrl+S 固化快照 / 拉出分支改结构", "Ctrl+S snapshots / branches for topology")}</span>
            </div>
            <div className="qsg-diag-box">
              <strong>{L("执行结果轴 · 底部控制台", "Execution Axis · Console")}</strong>
              <span>{L("运行记录 / 步骤输出 / 产物与运行对比", "Run history / outputs / artifacts & diffs")}</span>
            </div>
          </div>
        </div>
      </figure>
    );
  }

  if (chapterId === "prefab-factory") {
    return (
      <figure className="qsg-diagram" data-testid="guide-diagram-prefabs">
        <figcaption className="qsg-diagram-cap">
          <UiIcon name="box" size={12} />
          {L("示意图：预制件派生、画布覆写与「推回预制件」双向关系", "Diagram: Prefab Forking, Local Overrides & Push-Back Flow")}
        </figcaption>
        <div className="qsg-diag-flow">
          <div className="qsg-diag-box">
            <strong>{L("内置预制件（只读）", "Built-in Prefab")}</strong>
            <span>{L("官方基础节点蓝本", "Read-only baseline")}</span>
          </div>
          <span className="qsg-diag-arrow" aria-hidden="true">
            <UiIcon name="chevron-right" size={14} />
          </span>
          <div className="qsg-diag-box primary">
            <strong>{L("项目预制件（工厂编辑）", "Project Prefab (Factory)")}</strong>
            <span>{L("自定义外框 / 控件 / 端口 / 态色", "Custom shape / controls / ports")}</span>
          </div>
          <span className="qsg-diag-arrow" aria-hidden="true">
            <UiIcon name="chevron-right" size={14} />
          </span>
          <div className="qsg-diag-box">
            <strong>{L("画布节点实例（局部覆写）", "Canvas Instance (Override)")}</strong>
            <span>{L("默认仅改本节点；点「推回预制件」才同步全项目", "Local by default; Push to Prefab syncs all")}</span>
          </div>
        </div>
      </figure>
    );
  }

  if (chapterId === "missions") {
    return (
      <figure className="qsg-diagram" data-testid="guide-diagram-missions">
        <figcaption className="qsg-diagram-cap">
          <UiIcon name="activity" size={12} />
          {L("示意图：任务作战室并发执行、@纠偏与三路合并闭环", "Diagram: Mission Room Parallel Worktree & Landing Loop")}
        </figcaption>
        <div className="qsg-diag-flow">
          <div className="qsg-diag-box primary">
            <strong>{L("1. 一句话发起", "1. One-Line Goal")}</strong>
            <span>{L("自动组队 / 画布团队", "Auto-Assemble / Canvas")}</span>
          </div>
          <span className="qsg-diag-arrow" aria-hidden="true">
            <UiIcon name="chevron-right" size={14} />
          </span>
          <div className="qsg-diag-box">
            <strong>{L("2. Worktree 并发", "2. Parallel Worktrees")}</strong>
            <span>{L("多工人隔离写码 + 只读验证", "Isolated edits + verifier")}</span>
          </div>
          <span className="qsg-diag-arrow" aria-hidden="true">
            <UiIcon name="chevron-right" size={14} />
          </span>
          <div className="qsg-diag-box">
            <strong>{L("3. 留言板 @纠偏", "3. @mention Steer")}</strong>
            <span>{L("实时流 / 暂停急停", "Live stream / abort")}</span>
          </div>
          <span className="qsg-diag-arrow" aria-hidden="true">
            <UiIcon name="chevron-right" size={14} />
          </span>
          <div className="qsg-diag-box primary">
            <strong>{L("4. 核验后合入", "4. Verify & Land")}</strong>
            <span>{L("三路合并 / 丢弃零脏盘", "3-way merge / clean drop")}</span>
          </div>
        </div>
      </figure>
    );
  }

  if (chapterId === "triggers") {
    return (
      <figure className="qsg-diagram" data-testid="guide-diagram-triggers">
        <figcaption className="qsg-diagram-cap">
          <UiIcon name="clock" size={12} />
          {L("示意图：三类触发源 → 防重入与防抖调度 → 产线/助手/治理无人值守闭环", "Diagram: 3 Trigger Sources → Guarded Dispatch → Unattended Pipeline / Assistant / Swarm Loop")}
        </figcaption>
        <div className="qsg-diag-flow">
          <div className="qsg-diag-box primary">
            <strong>{L("触发入口（3 类）", "Trigger Sources (3)")}</strong>
            <span>{L("Cron 定时 / 文件监听 / 本地 Webhook（或 AI 口述创建）", "Cron / File Watch / Webhook (or AI-authored)")}</span>
          </div>
          <span className="qsg-diag-arrow" aria-hidden="true">
            <UiIcon name="chevron-right" size={14} />
          </span>
          <div className="qsg-diag-box">
            <strong>{L("调度护栏", "Dispatch Guards")}</strong>
            <span>{L("防抖合并 / 冷却防环 / 跳过·排队·并行", "Debounce / Cooldown / Skip·Queue·Parallel")}</span>
          </div>
          <span className="qsg-diag-arrow" aria-hidden="true">
            <UiIcon name="chevron-right" size={14} />
          </span>
          <div className="qsg-diag-box">
            <strong>{L("目标执行", "Targets")}</strong>
            <span>{L("运行产线 / 唤醒 AI 助手 / 发起治理订单", "Run Pipeline / Wake Assistant / Start Governance")}</span>
          </div>
          <span className="qsg-diag-arrow" aria-hidden="true">
            <UiIcon name="chevron-right" size={14} />
          </span>
          <div className="qsg-diag-box primary">
            <strong>{L("可观测与自愈", "Audit & Self-Heal")}</strong>
            <span>{L("触发历史追溯 + 失败自动升级 AI 诊断", "Fire history + Auto-escalate to AI diagnosis")}</span>
          </div>
        </div>
      </figure>
    );
  }

  if (chapterId === "tool-desktop") {
    return (
      <figure className="qsg-diagram" data-testid="guide-diagram-desktop">
        <figcaption className="qsg-diagram-cap">
          <UiIcon name="shield" size={12} />
          {L("示意图：桌面操控双保险准入与全局急停熔断机制", "Diagram: Desktop Control Guardrails & Global Kill Switch")}
        </figcaption>
        <div className="qsg-diag-flow">
          <div className="qsg-diag-box">
            <strong>{L("准入 1：总开关", "Gate 1: Master Switch")}</strong>
            <span>{L("默认关闭，需人工开启", "Off by default")}</span>
          </div>
          <span className="qsg-diag-arrow" aria-hidden="true">
            <UiIcon name="chevron-right" size={14} />
          </span>
          <div className="qsg-diag-box">
            <strong>{L("准入 2：节点授权", "Gate 2: Node Opt-In")}</strong>
            <span>{L("显式授予 desktop_* + 窗口锁", "desktop_* + window lock")}</span>
          </div>
          <span className="qsg-diag-arrow" aria-hidden="true">
            <UiIcon name="chevron-right" size={14} />
          </span>
          <div className="qsg-diag-box primary">
            <strong>{L("全局急停熔断", "Global Kill Switch")}</strong>
            <span>{L("Ctrl+Shift+Alt+X 或 鼠标左上角 (0,0)", "Ctrl+Shift+Alt+X or Corner (0,0)")}</span>
          </div>
        </div>
      </figure>
    );
  }

  return null;
}
