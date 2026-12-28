# 方解石（Calcite v2）开发规范与工程模范总纲

> **生效状态**：永久生效（所有人类开发者、AI 主控与并行子 Agent 动手前必读）  
> **与既有文档的关系**：
> - [ARCHITECTURE_MASTER_PLAN.md](../ARCHITECTURE_MASTER_PLAN.md)：底层内核与数据模型蓝图；
> - [WAVE_STANDARD.md](../WAVE_STANDARD.md)：波次交付与五段门禁流程；
> - [FUNCTIONAL_UX_QA_STANDARD.md](../FUNCTIONAL_UX_QA_STANDARD.md)：可用性底线（UX-01~UX-10）与黑盒验收协议；
> - **本目录 `docs/standards/`**：把历次实战踩坑沉淀为**可直接照抄的工程范式、UI 组件模范、统一报错体系与功能完备度基线**，防止后续迭代走样或出现“功能 80% 完备但一上手全是边角坑”的情况。

---

## 规范索引（按场景速查）

| 文档 | 解决什么问题 | 什么时候必须看 |
|---|---|---|
| [Agent 提示词编写标准说明](./agent提示词编写标准说明.md) | 角色分工、接单信息、资源快照、渐进披露和真实请求验证 | 修改助手、指挥官、工作节点输入、工具或知识提示时 |
| [01 · 报错、诊断与可恢复性规范](./01-error-and-diagnostics-standard.md) | 彻底消灭 `node_failed`、`操作失败`、吞错、室节点看不到里层报错等问题 | 写任何 Executor、RPC、Runtime、弹窗、横幅、控制台时 |
| [02 · UI 视觉、布局与交互组件模范](./02-ui-visual-and-interaction-standard.md) | 统一亮/暗双模对比度、防顶角裁切外溢、防切页位置突变、统一拖拽热区/缩放/IME/z-index | 写任何前端组件或修改 `styles.css` 时 |
| [03 · 功能扩展标准接入范式（Playbooks）](./03-extension-and-feature-playbooks.md) | 新增节点大类、预制件、内置/MCP 工具、RPC、双语词条的完整逐文件清单 | 新增或迁移任何产品功能前 |
| [04 · 架构健康、状态分层与安全红线](./04-architecture-and-state-standard.md) | 存档/草稿分离、Store 订阅隔离、安全沙箱、巨石文件禁止继续膨胀 | 涉及状态同步、缓存、持久化、Electron/本地操控、重构拆分时 |
| [05 · 全功能面完备度摸底与补全清单](./05-feature-completeness-audit.md) | 诚实盘点 12 大功能域当前真实完成度（哪些 95%+、哪些 50–75% 缺闭环）与收口优先级 | 规划下一波次“把功能真正做扎实”前 |
| [06 · 工作台 UI 设计与节点扩展教程](./06-atelier-ui-playbook.md) · [工作台与浮层实验室](./atelier-workbench-lab.html) · [节点图鉴](./atelier-node-atlas.html) | 全局布局、中心页、菜单与对话框、异形端口、节点配方和 AI 交接单 | 设计页面、弹窗、节点或评审 UI 时配合 02、03 使用 |
| [07 · 节点、输入与工具职责分工语义规范](./07-node-input-tool-semantics.md) | 界定 Node / Input(Push) / Tools(Pull) 职责边界、知识库「推索引+拉正文」协同与三来源工具仓库语义 | 设计节点、知识库/记忆链路、内置/MCP/CLI 工具套件或节点装配 UI 前 |

---

## 开工前 60 秒自检（所有任务通用）

1. **是否查过对应范式？** 新建组件/工具/节点前，先核对 `03-extension-and-feature-playbooks.md` 里的全链路文件清单，不留半拉子接线。
2. **报错是否带“人话 + 来源 + 出口”？** 绝不向用户裸露 `node_failed`、`ENOENT`、`ECONNREFUSED` 等裸码；异常必须指明受影响节点/字段并给可点击恢复动作。
3. **UI 是否双模零硬编码？** 零 `#fff`/`#ffffff` 硬编码底色、零原生 `<select>`、内部装饰进 `.calcite-node-clip`、Tab 栏左锚定固定防跳、拖拽热区 ≥ `8–12px`。
4. **五态与闭环是否齐全？** 正常态 / 空状态 / 加载防连点 / 异常可恢复 / 边界态（超长文本、中文 IME、刷新持久）逐一过一遍。
5. **是否过自动化门禁与实机目视？** `pnpm typecheck` + `pnpm test` + `pnpm --filter @calcite/workbench test` + 暗/亮双模实机验证全部通过才算完成。
