# 方解石（Calcite v2）Wave 波次迭代标准

> **状态**：永久生效（项目级工程标准，与全局 `wave-engineering-ops` Skill 同源对齐）  
> **适用范围**：`calcite/` 全仓所有功能演进、架构增强与体验打磨  
> **核心理念**：不再以零散需求或补丁式开发推进；所有版本演进均以 **Wave（波次）** 为最小完整交付与验收单元，严格执行 **「详案先行 → 契约红队 → 分域并行实现 → 多 Agent 两轮对抗实机验收 → 汇总归档清理与经验反哺」** 五段闭环。

---

## 一、什么是 Wave（波次）

一个 **Wave** 是围绕明确产品主题收敛的一组高内聚演进项（通常包含 **4～8 个编号子项** `W<N>-1 .. W<N>-K`），具备以下不可妥协的工程属性：

1. **以真实地基递进划波，不为分批而分批**：每个 Wave 的边界只由**真实的地基依赖**与**阶段验收里程碑**决定；在多终端 Agent 集群下，凡无前置地基阻断且文件边界清晰的高内聚能力，可在同一波次内分轨并行一次性交付，**统一接受该波次的结果产出与性能效率硬门禁验收**（严禁让纯视觉功能优先级凌驾于核心执行结果与性能检验之上）。
2. **方法级与内部架构级详案前置**：未产出并通过审阅的 `docs/waves/wave-XX-spec.md` 之前，不得直接写业务代码。详案必须下钻到**数据结构/TS 类型、完整方法签名、内部算法/状态机、三层状态边界（ServerTruth / Layout / Interaction）、RPC 契约变更、边界与红队防线、零冲突并行任务切分与测试矩阵**。
3. **非回归铁律**：任意 Wave 交付后，既有全栈自动化测试基线（当前 **850+**）与实机验收基线只增不减；绝不通过删除/弱化既有测试来过关。
4. **实机真跑闭环**：禁止仅凭单测或 `DemoDaemon` 宣布完成；每个 Wave 必须经过 **真实 Git 工作区 + 真实 Daemon + 真实 Workbench + 无头 Chrome 多视口目视审图** 的多路独立验收，清零全部 P0 与高危 P1 后才可封版。

---

## 二、每个 Wave 的标准五阶段门禁（Wave Lifecycle）

| 阶段 | 名称 | 必交产物 | 放行硬门禁 |
|---|---|---|---|
| **Stage 1** | **详案设计（Method-Level Spec）** | `docs/waves/wave-XX-spec.md` | 核对过真实源码签名；每个 `W<N>-k` 均含数据结构、方法签名、内部架构/算法、状态边界、RPC 契约、单测/集成测试清单与并行切分；**经用户确认后开工** |
| **Stage 2** | **契约与红队预审（Contract & Redteam）** | 详案内的「红队与兼容核对」章节 | 确认不破坏 `specs/01..05` 核心不变量、遵守 `skills/calcite-workbench/SKILL.md` 17 条 UI 宪法、Windows 安全路径与跨源白名单不退化 |
| **Stage 3** | **分域并行实现与自动化门禁（Impl + Auto Gate）** | 代码 + 对应单元/集成/前端测试 | 零文件所有权冲突并行交付；`pnpm typecheck` 0 错、`pnpm test` 全绿、`pnpm --filter @calcite/workbench typecheck / build / test` 全绿；新增测试覆盖全部 `W<N>-k` |
| **Stage 4** | **多 Agent 两轮对抗实机验收与回归固化（Adversarial Live QA + Regression Lock）** | 临时盲测报告 `.cli-assets/qa-reports/*.md` + 截图 + **永久防回归测试** | 作者与裁判分离（**小P** 跑标准化截屏/断言与定向修复 + **小C** 跨模块安全/边界深挖 + 守门格 + **主控** 审关键 Diff 与多视口图）；至少涵盖 **真实 HTTP/SSE/Git 实测 + 破坏性恢复压测（如 401 热重连/重启持久化）+ `1440×900 / 1000×700 / 390×844` 目视审图**；**所有本阶段捕获的 P0/P1 缺陷必须同步转成永久自动化回归测试**，Round 2 复测直至 **0 P0 / 0 P1** |
| **Stage 5** | **封版归档、现场清理与四层经验反哺（Consolidation & Clean-up）** | 唯一封版单 `docs/waves/wave-XX-acceptance.md` + 更新本文件登记表 + `.dev-plan/method-ledger.md` | 将所有临时 QA 报告浓缩为**唯一一份**封版验收报告；**彻底删除 `.cli-assets/qa-reports/` 与临时测试工作区**；关闭全部临时 Daemon/Vite/Chrome 进程；本地 `.git/info/exclude` 隔离的方法台账追加本波次统计，按需写回 Hindsight / 全局 Skill |

---

## 三、目录、编号与命名规范

- **波次编号**：`Wave 0`、`Wave 1`、`Wave 2`、`Wave 3` … 递增；子项编号统一为 `W<N>-1`、`W<N>-2` …
- **文档路径**：
  - 标准总纲：`docs/WAVE_STANDARD.md`（本文件）
  - 各波次详案总纲：`docs/waves/wave-02-spec.md`、`docs/waves/wave-03-spec.md` …；大波次按子领域拆分子详案分册置于 `docs/waves/wave-XX/01-*.md`、`02-*.md`（与 `docs/specs/01..05.md` 保持同等方法级与内部架构深度）
  - 各波次验收封版单：`docs/waves/wave-02-acceptance.md` …（Wave 1 验收单见 `docs/QA_ACCEPTANCE_SUMMARY.md`）
- **RPC 演进规范**：
  - 新增或扩展 RPC 方法必须以 `packages/rpc/src/methods-v2.ts` 与 `system.list_methods` 为单一真相，同步更新 `RPC_V2_METHODS` 断言与 `DemoDaemon` 仿真实现，保证 **Live 与 Demo 双轨零漂移**。
  - 所有扩展字段默认为**向后兼容的可选字段**；严禁破坏既有入参语义。
- **前端三层状态边界铁律**：
  - **Layer A (`ServerTruthStore`)**：后端权威只读镜像，只通过 RPC 响应与 SSE 写入。
  - **Layer B (`LayoutStore`)**：60fps 本地视觉布局与视口态，500ms 防抖写 `graph.save_layout`，**绝不触发 `topology.version` 递增或标脏**。
  - **Layer C (`InteractionStore`)**：瞬时交互态（框选、拖线、命令面板、悬停高亮、Undo/Redo 游标、时间旅行滑块），不持久化到图拓扑。

### 三.1 波次详案编写硬标准（Spec Authoring Constitution）

每一份波次详案（Stage 1）必须达到 **「多 Agent 零歧义直接编码」** 的工业级深度，严禁停留在模块摘要或方法名列表：

1. **三册/分册组织结构**：
   - 小波次（≤ 3 子项）可用单册 `docs/waves/wave-XX-spec.md`；
   - 标准/大波次（≥ 4 子项，如 Wave 2）必须采用 **总纲册 + 按子领域拆分详设分册**：
     - `docs/waves/wave-XX-spec.md`（总纲：量化判据、后端契约增量总表、前端三层状态边界、全局快捷键优先级仲裁矩阵、三视口响应式退化表、性能硬指标、红队防线、零冲突并行轨道与测试增量）；
     - `docs/waves/wave-XX/01-*.md`、`02-*.md` …（分册：单册聚焦 2～4 个高内聚子项，与 `docs/specs/01..05.md` 保持同等深度）。
2. **源码先核后写（零假设原则）**：
   - 写详案前必须核对真实代码中的枚举值、字段名、已有 op 集合与存储布局（例如 `PartialExecPlan` 真实字段、`RuntimeEvent` 真实发射列表、`GraphOp` 真实联合分支），严禁凭印象编造未核实字段。
3. **每个子项（`W<N>-k`）必须展开的 7 大硬要素**：
   - ① **精确数据结构与 TypeScript 类型定义**（前后端字段名一一对齐）；
   - ② **完整方法签名与伪代码级内部算法 / 状态机**（含坐标换算、排序/加权公式、BFS/拓扑去环步骤、边界截断规则）；
   - ③ **三层状态边界（Layer A / B / C）与切图/切模式清理契约**；
   - ④ **全量真值表 / Schema 表**（事件状态转移表、字段标脏属性与空值语义表、400/404/409/422 错误码矩阵）；
   - ⑤ **交互边界、并发竞态与红队防线**（乐观锁、防环、防误触、键盘隔离、缓存失效键与请求序丢弃）；
   - ⑥ **三视口响应式退化规范**（`1440×900` / `1000×700` / `390×844`）与性能预算；
   - ⑦ **可落地验证矩阵**（自动化单测/集成测试精确文件与用例 + Stage 4 实机真跑与目视审图场景）。

---

## 四、方解石正式波次登记表（Wave Registry）

| 波次 | 主题 | 核心子项 | 当前状态 | 详案 / 封版证据 |
|---|---|---|---|---|
| **Wave 0** | **v2 双核基座全栈落地（M0–M6）** | `@calcite/*` 14 包 + `apps/daemon` + `apps/runner` + `apps/workbench` + 红队 8/8 P0 清零 | **已封版（Done）** | [ARCHITECTURE_MASTER_PLAN.md](./ARCHITECTURE_MASTER_PLAN.md) · [specs/01..05](./specs/) · [AUDIT-REDTEAM-v2.md](./specs/AUDIT-REDTEAM-v2.md) |
| **Wave 1** | **实机验收止血与全链路契约闭环** | 动态白名单 CORS、SSE Ticket 对齐、9 处 RPC 契约修补、E08 编辑/编译分离、相对路径 Git 还原 500、双向边去重与顶层标签、单蓝条与多视口响应式 | **已封版（Done）** | [QA_ACCEPTANCE_SUMMARY.md](./QA_ACCEPTANCE_SUMMARY.md)（330/330 自动测试 + 27/27 后端实测 + 0 CORS/控制台报错） |
| **Wave 2** | **高频建图效率、脏链透明与时间轴可观测** | `W2-1` 拖线落空建节点 + `Tab` 极速面板 · `W2-2` 分层 Auto-Layout + 框选多选 + 版本流 `Ctrl+Z/Y` · `W2-3` Houdini 脏链溯源与重做三色预览 · `W2-4` Unity Prefab 继承对比与真 Variant 派生 · `W2-5` 运行态 Event Timeline Scrubber · `W2-6` 次级字号与 `prefers-reduced-motion` 收口 | **已封版（Done）** | [waves/wave-02-spec.md](./waves/wave-02-spec.md) · [wave-02-acceptance.md](./waves/wave-02-acceptance.md)（408/408 自动测试 + 26/26 后端实测 + 0 CORS/控制台报错） |
| **Wave 3** | **完整旗舰框架：内置 Pi Provider 体系、多循环真跑产物与效率闭环 + 全套生产力画布** | `W3-1` 独立 `~/.calcite/agent` 内置 `ModelRuntime` + 披露式 Provider 菜单 · `W3-2` 全执行器动态路由、`runSubgraph` 与 Copilot 共享内核 · `W3-3` 实时流式观测 + 多循环模板 · `W3-4` 三栏聚焦节点工作室 · `W3-5` 多循环真跑产物闭环与性能效率基准/瀑布图 · `W3-6` 分组框与子图封装/面包屑下钻 · `W3-7` Copilot 两段式逐条审阅卡（P1-37） · `W3-8` 细粒度暂停与 Daemon 热重连自愈 · `W3-9` 语义缩放 LOD | **已封版（Done）** | [waves/wave-03-spec.md](./waves/wave-03-spec.md) · [wave-03-acceptance.md](./waves/wave-03-acceptance.md)（526/526 自动测试与 B1–B6 基准全绿 + Stage 4/L5 真实 HTTP 多循环 + 三视口 0 P0/0 P1） |
| **Wave 4** | **公开推广前收敛：单命令开箱即用、零摩擦运行与多循环深度调试** | `W4-1` `calcite up` / `pnpm start` 同源静态托管 + 一次性引导码 + v2 README · `W4-2` `archive.get_slots_batch` (#78) 与内存 RunCatalog 消灭 N+1 · `W4-3` v2 崩溃/闸门重启恢复 + `system.gc` (#79) · `W4-4` Windows Git 快照 `stat-hash` 快路径 · `W4-5` 画布一键 `▶ 运行` + 实时节点遥测 + 方向箭头 + 浮条堆栈 · `W4-6` 多循环 Round Diff + 可展开持久化工具留痕 + 可交互瀑布 · `W4-7` 双栏产物证据浏览器 + 首次引导 + `data-testid` | **已封版（Done）** | [waves/wave-04-spec.md](./waves/wave-04-spec.md) · [wave-04-acceptance.md](./waves/wave-04-acceptance.md)（581/581 自动测试 + B1–B6 全绿 + 单命令 `calcite up` 实机多循环与三视口 0 P0/0 P1） |
| **Wave 5** | **暖纸明镜 Dify 级统一画布重塑 + Ship-Grade 多轮流式 AI 助手 + `ask_human` HITL 闭环** | `W5-1` `ask_human` & `gate_waiting` 闭环 + `builtin:assistant-spec` 活化 · `W5-2` 多轮持久化流式 `AssistantService` + 11 只读工具 + 6 新 RPC (#80–#85) · `W5-3` 暖纸明镜设计系统 + Dify 单顶栏 + 自动保存 Inspector + 底部变量控制台 · `W5-4` 全局常驻 `AssistantDrawer` · `W5-5` `@xyflow/react` 统一画布 + 富节点卡与具名多端口 + `HitlOverlayCard` · `W5-6` 聚焦/实时流/产物暖纸统一 + Markdown 渲染 | **已封版（Done）** | [waves/wave-05-spec.md](./waves/wave-05-spec.md) · [wave-05-acceptance.md](./wave-05-acceptance.md)（621/621 自动测试 + B1–B6 全绿 + 单命令 `calcite up` 实机三视口 0 P0/0 P1/0 报错） |
| **Wave 6** | **清晰模型中心（已载入 vs 提供商 / OpenAI 兼容转换与拉取）+ 多项目工作区 + Markdown 真源 + 1 分钟导览** | `W6-1` URL 规整 / 远端 `/models` 发现 / 已载入模型池 · `W6-2` 多项目注册与热切换 (#88–#91) · `W6-3` 项目与节点 Markdown 真源 (#92–#93) · `W6-4` 设置页双区模型中心与 OpenAI 兼容向导 · `W6-5` 节点严格只选已载入模型 + Markdown 编辑页签 · `W6-6` 顶栏多项目切换 + `environment.md` + 1 分钟交互式导览 | **已封版（Done）** | [waves/wave-06-spec.md](./waves/wave-06-spec.md) · [wave-06-acceptance.md](./waves/wave-06-acceptance.md)（680/680 自动测试 + 93 RPC + 单命令 `calcite up` 25/25 实机断言与三视口 0 P0/0 P1/0 报错） |
| **Wave 7** | **三波一体超级升级：CC Switch 菜单与 Radix 控件 + ComfyUI 混合多模态画布 + 多目录资源引入器 + Electron 全屏桌面工作台** | `W7-1` 多模态契约/内置素材预制件/Pi 图文注入 · `W7-2` 多目录资源引入器后端 + 7 新 RPC (#94–#100) + HTTP Range 媒体流 · `W7-3` 全站暖纸 Radix Select/Menu + CC Switch 设置页 · `W7-4` 悬浮桥 + `<NodeResizer>` 自由拉伸持久化 · `W7-5` 节点种类分化与 6+1 分类拖拽节点库 · `W7-6` 左侧可折叠资源浏览器与拖拽联动 · `W7-7/W7-8` `desktop-bridge` + `apps/desktop` Electron 全屏软件与托盘保活 | **已封版（Done）** | [waves/wave-07-spec.md](./waves/wave-07-spec.md) · [wave-07-acceptance.md](./waves/wave-07-acceptance.md)（763/763 自动测试 + 100 RPC + B1–B6 全绿 + 两轮独立 Chrome CDP 实机 0 P0/0 P1/0 异常） |
| **Wave 8** | **桌面原生工作台全面打磨：滚轮缩放 / 右键菜单 / 异形可旋转多端口方格 / 双引擎脚本 / 弹出式 CodeMirror 6 / 去 Daemon / 新品牌图标** | `W8-1` 强类型多端口 + Node 24 JS/Python 双引擎脚本 + 6 新预制件(共 20) · `W8-2` 默认滚轮缩放 + 清爽右键菜单框架 · `W8-3` 4 形态方格 + 0°/90°/180°/270° 端口旋转 + 拖拽自动定型 · `W8-4` Inspector 多端口与脚本编辑器 · `W8-5` 右上角弹出式 CodeMirror 6 编辑器弹窗 · `W8-6` 桌面版彻底去 Daemon UI · `W8-7` 冰洲石方解石黑金多分辨率全端图标 | **已封版（Done）** | [waves/wave-08-spec.md](./waves/wave-08-spec.md) · [wave-08-acceptance.md](./waves/wave-08-acceptance.md)（771/771 自动测试 + B1–B6 全绿 + 两轮独立 Electron 44 CDP 实机 0 P0/0 P1/0 异常） |
| **Wave 9** | **桌面架构彻底去 Web 妥协：零过期透明注头 / 稳定端口与偏好落盘 / ComfyUI 多根资源树 / 顶栏去重 / 瘦身拆包** | `W9-1` Electron 内核自动注头消灭 5 分钟媒体票据 · `W9-2` 稳定首选端口 19421 + `workbench-prefs.json` 跨重启持久化 · `W9-3` ComfyUI + VS Code 多根折叠资源树 / 网格面包屑 / 含子目录开关 / 过滤 `desktop.ini` · `W9-4` 顶栏 `⋯` 去重与零 Daemon 残字 · `W9-5` 清理 `GraphCanvas` 死代码 + CodeMirror 6 异步懒拆包（主包 -37%） | **已封版（Done）** | [wave-09-acceptance.md](./waves/wave-09-acceptance.md)（776/776 自动测试 + B1–B6 全绿 + 独立 Electron 44 CDP 实机 5/5 首轮 PASS 0 P0/0 P1） |
| **Wave 10** | **工作台信息架构大收口：按需 2-Tab 节点属性 / 独立 AI 侧抽屉 / 统一多格式文件与媒体大窗编辑器** | `W10-1` 顶栏统一编辑器入口 + 解耦独立 AI 侧抽屉 + 删重复按钮 · `W10-2` `PUT /api/mounts/:alias/raw/*` + 多标签文件与媒体大窗编辑器（新建落盘 / CodeMirror 6 / 图片缩放旋转翻转裁剪存盘 / 音视频倍速） · `W10-3` 冷启满宽画布 + 按需 2-Tab（设置\|输出）+ 3 档工具权限预设 | **已封版（Done）** | [wave-10-acceptance.md](./waves/wave-10-acceptance.md)（780/780 自动测试 + B1–B6 全绿 + 两轮独立 Electron 44 CDP 实机 0 P0/0 P1/0 异常） |
| **Wave 11** | **Excalidraw 双形态深度融合 + 全工作区感知 AI 助手 + 终端 Pi 盲测闭环** | `W11-1` Obsidian `.excalidraw.md`（普通+LZ压缩）& `.excalidraw` 双向编解码与语义提取 · `W11-2` 懒加载 Excalidraw 工作室 + 图片一键「✎ 用 Excalidraw 标注」+ 多图拼板 · `W11-3` 图流内建节点 `builtin:source-board`（图+语义双输出，21 内建件） · `W11-4` AI 助手 11→17 只读全工作区工具 + 实时快照 · `W11-5` 终端 Pi (`pi -p`) 独立 Electron 44 CDP 盲测与目视审图修复 | **已封版（Done）** | [wave-11-acceptance.md](./waves/wave-11-acceptance.md)（784/784 自动测试 + B1–B6 全绿 + Pi 独立盲测 4/4 PASS + 目视抓修 Excalidraw 底图渲染 P1 复验全绿） |
| **Wave 12** | **语义化节点初始尺寸、照片异形比例自适应与按角色重构悬浮菜单** | `W12-1` `defaultSizeForNode` 按节点角色分化有界初始尺寸 · `W12-2` `computeMediaAspectSize` 照片/视频首载异形比例适配（`160..320×120..370` + `object-fit: contain` + `⤢ 适配` + Excalidraw 竖图高度封顶） · `W12-3` `quickbarActionsForNode` 与右键菜单按节点角色精准重构（照片去单跑/Pin/聚焦，直通 `✎ 标注` 与图片工作室） | **已封版（Done）** | [wave-12-acceptance.md](./waves/wave-12-acceptance.md)（787/787 自动测试 + Pi 独立 Electron 44 CDP 盲测 3/3 PASS + 主控目视补齐竖图高度封顶复验全绿） |
| **Wave 13** | **右键「编辑节点（外观 / 大小 / 端口）」专属模式 + 项目移除/透明标题栏/AI 17 工具修复** | `W13-1` `<NodeResizer>` 改为仅右键进入编辑态按需激活，日常左键零误触 · `W13-2` `NodeDesignPanel` 实时搓外观（形态/主题色/底色/圆角/尺寸/朝向/常显端口名）与自由增删强类型输入/输出点 · `W13-3` 修复移除项目误弹新手引导、透明 `titleBarOverlay` 消弹窗右上角白块、修复 `PiSessionRunner` 硬编码旧 4 工具致全工作区 17 工具未激活 | **已封版（Done）** | [wave-13-acceptance.md](./waves/wave-13-acceptance.md)（790/790 自动测试 + 三端全量重编 + Pi 独立 Electron 44 CDP 盲测 3/3 PASS + 主控目视 3 图全绿） |
| **Wave 14** | **桌面级键鼠快捷键 + 三侧拉伸布局 + 新建目录/文件夹 + 工具与 MCP 仓库 + Office/PDF 工作室 + 脚本试跑与 6 系统功能格** | `W14-1` 默认箭头光标 + 左键拉框多选 + 中键/Space 平移 + 全套键盘快捷键与 `?` 速查浮卡 · `W14-2` 左/右/底三侧分割条拖拽调宽与持久化 + 媒体网格响应式适配 · `W14-3` 新建工作目录置顶 + `project.prune` 清理失效记录 + 资源库 `mounts.mkdir` · `W14-4` 工具与 MCP 仓库（11 内置工具 + 8 精选预设 + `mcp.json` 导入 + 探测）与 AI 节点级 MCP 勾选 · `W14-5` 零依赖 Office/PDF 解析器 + `OfficeStudioPane` + 本机打开 · `W14-6` Script Contract v1 + 编辑器一键试跑沙箱 + 6 个内化零代码系统功能格（27 内置件 / 110 RPC） | **已封版（Done）** | [wave-14-acceptance.md](./waves/wave-14-acceptance.md)（789/789 单元与集成全绿 + 三端全量重编 + Pi 独立 Electron 44 CDP 盲测 4/4 PASS + 主控目视 6 图精修复验全绿） |
| **Wave 15** | **Port-First 统一输入/输出契约与 AI 多端口真执行 + 连线热区磁吸 + 画板实时矢量预览 + 侧边栏三页签重构** | `W15-1` `PortDef.role`（`reject/error/route/artifact/required/optional/context/feedback`）与 `document` 类型 + `PiNodeExecutorV2` 多输入分段注入与多输出 `<<<PORT:id>>>` 分口解析 · `W15-2` 13px 端口 + 30px 隐形热区 + 悬停气泡 + 34px 磁吸 + 拖线目标全局点亮 + 跨模态软提示 · `W15-3` `ExcalidrawMiniPreview` 零依赖实时矢量 SVG 预览 + 防缓存 PNG 同步 · `W15-4` `NodeIoPane` 与右侧三页签 `性质与内容 \| 输入输出 \| 运行` | **已封版（Done）** | [wave-15-acceptance.md](./waves/wave-15-acceptance.md)（795/795 单元与集成全绿 + 三端全量重编 + Pi 独立 Electron 44 CDP 盲测 3/3 PASS + 主控目视 3 图精修复验全绿） |
| **Wave 16**（维护波次） | **助手工具组契约与工作区索引修复**：预制件目录完整性、工具结果人读摘要、图包版本/`updatedAt` 一致、`@workspace` 挂载与上下文路径契约、行号切片五分支对称、幽灵节点 404 | 8 处缺陷（非编号子项） | **已封版（维护波次，Stage 1 详案后置）** | [waves/wave-16-tool-group-fixes.md](./waves/wave-16-tool-group-fixes.md)（**805/805** 全绿 + CUA 实机 6 轮收敛至 `TOOLBUGS: 0`） |
| **Wave 17**（维护波次） | **桌面去 daemon 化 · 进程内托管 + pi 运行时资产闭包** | `W17-1` Electron 主进程内 `createCalciteDaemon()`（移除 `utilityProcess.fork(daemon.mjs)` / stdout 握手） · `W17-2` `AssistantInspectPorts` 抽成 host 无关 `assistant-ports.ts` · `W17-3` ESM `__dirname` banner + photon/quickjs WASM 同目录（修复桌面静默丢图） · `W17-4` 打包移除 daemon / `@earendil-works` 过期分包 | **已封版（维护波次，交接单驱动）** | [waves/wave-17-de-daemon.md](./waves/wave-17-de-daemon.md)（**481 + 328 = 809** 全绿 + 进程内 `/health` pid = Electron 主进程 + 无 NodeService utility 子进程 + pi resize 冒烟 OK） |
| **Wave 18**（维护波次） | **提案采纳状态显性化（待确认 / 已应用 / 过期三态）+ 桌面项目记忆** | `W18-1` `proposalApplied` 持久化 + 第 111 方法 `assistant.mark_proposal_applied`；`W18-2` 三态卡片 + 抽屉 `待确认 N` + 409 自愈；`W18-3` `activeProjectId` 落盘 + 启动 prune（425→4） | **已封版（维护波次）** | [waves/wave-18-proposal-ack.md](./waves/wave-18-proposal-ack.md)（**815** 自动测试 + 实机卡片「已应用 vN」/禁用/撤销） |
| **Wave 19**（维护波次） | **版本只由用户确认推进 · AI 写入降级为「小变化」** | `W19-1` `graph.apply` 双模式（version/minor）+ minor.jsonl；`W19-2` 助手落盘一律 minor、SSE 广播 minor、卡片「已生效·小变化」；`W19-3` `NODE_TEST_CONTEXT` 下 agentDir 隔离，测试不再污染真实 `projects.json` | **已封版（维护波次）** | [waves/wave-19-version-only-on-user.md](./waves/wave-19-version-only-on-user.md)（**822** 自动测试 + 实机 minor 版本号不变 + 重启回上次项目） |
| **Wave 19.1**（缺陷收敛） | **run.view 跨 run 串档 / planner 契约一次死亡 / 暂停检查点 entry 落后** | `B1` `view()` + `writeCost()` 按 `runId` 过滤槽位；`B2` `planner_missing_plan` 归入 `schema_error` + 一次定向契约修复重试；`B3` `rt.entryCount` 跟随 archive entry | **已封版（维护波次）** | [waves/wave-19-run-view-planner-checkpoint.md](./waves/wave-19-run-view-planner-checkpoint.md)（**493 + 329 = 822** 全绿 + 3 条定向回归） |
| **Wave 20** | **运行终态可信 · 孤儿自愈与重启续跑 · 目标与黑板契约 · 并发上限与 Sink 终态验收门 · `submit_spec` 与多实例隔离** | `W20-1..8` 终态 9 态一致性 / 磁盘重建续跑 / `read` 行号可信 / 五级 goal 推导 / 黑板白名单+CAS / 并发 `0` 不限 / Sink 终态验收门 (`blocked_no_sink_output` + `run-final-banner`) & `judge_missing_verdict` supersede + `submit_spec` 原子载体 + `--instance` 多实例隔离 + `model_empty_response` fail-loud | **已封版（Done）** | [waves/wave-20-spec.md](./waves/wave-20-spec.md) · [waves/wave-20-acceptance.md](./waves/wave-20-acceptance.md)（**529 + 329 = 858/858** 全绿 + 三路 Pi 集群 Electron 44 CDP 65/65 实机断言与 4 视口审图 + 红队 2 P1 / 5 P2 全清零固化） |
| **Wave 21** | **运行时引擎续跑、错误传播与验收闭环** | `W21-1..8` 无损 `RuntimeCheckpointV2` / 预算与 `maxDurationMs` 活跃耗时重启闭环 + 终态续跑 409 / Gate 重启幂等复用与僵尸清理 / `pi-ai` `stopReason:"error"` 全场景 fail-loud 与凭据脱敏 / Judge `evidenceNote` + 自修循环 / 条件回边去环与不动点 `StalenessEngine` / 写锁与坏 `run.json` 容错 + `graph.snap.json` + 黑板锁内 CAS / 子图活输入与四眼 `attested` | **已封版（Done）** | [waves/wave-21-spec.md](./waves/wave-21-spec.md) · [waves/wave-21-acceptance.md](./waves/wave-21-acceptance.md)（**539 + 329 = 868/868** 全绿 + 七步构建全绿 + 独立红队 2 P0 / 6 P1 / 4 P2 全部清零固化） |
| **Wave 22** | **画布端口与拖线自动建口 · 暂停态全链路一致 · 轻同步与多模态预览 · Demo 对齐** | `W22-1..7` `source/sink/gate` 真原语端口与允许删空自定义端口 / 34px 热区 + 拖线落节点主体自动建输入端口 + 具名输入口回落 / 暂停与 9 态顶栏+浮条+SSE 白名单+状态灯 / `minor` 轻同步与单调 `seq` + 媒体缓存刷新 + CORS `PUT` / 统一 `resolveMediaUrl`（含 `mount://` 与 `/api/assets/:graphId/`）+ 画板双层预览与节点摘要 + Web 401 修复 / Inspector 原子多字段草稿与助手安全撤销 / DemoDaemon 10 RPC 与真实运行/图订阅对齐 | **已封版（Done）** | [waves/wave-22-spec.md](./waves/wave-22-spec.md) · [waves/wave-22-acceptance.md](./waves/wave-22-acceptance.md)（**540 + 335 = 875/875** 全绿 + 独立无头 Chrome CDP 两轮 9/9 实机断言与三视口目视审图 + 红队 2 P1 / 4 P2 全清零固化） |
| **Wave 23** | **执行器安全沙箱 · MCP/Office 补接线 · `minor` 修订乐观锁 · Wave 16–19 后端收口 · 桌面构建戳与 KB 门禁加固** | `W23-1..6` `PathSandbox`（逐段 `lstatSync`+`readlinkSync` 防悬空联接/符号链接逃逸）+ `createConfinedPiTools`（含纯 Node `grep`）+ `submit_spec` Worktree 隔离 / Inline JS `worker_threads`（`env: {}`+VM 域零宿主泄露）硬杀 + 全 IPv6 SSRF + Python 多端口 + `builtin:script-py`（28 件）/ `minor` 修订号/哈希乐观锁（含 RPC 透传 409）与安全重放 / `mcp-bridge` + `office_parse` + `mount://` 读写双模接线 / Wave 16–18 验收与并发/克隆/临时目录清理修复 / `image-resize-worker.js` `app.asar.unpacked` 打包 + `CALCITE_BUILD_STAMP` + `--instance` 隔离 + 5 个 KB 门禁回收加固 | **已封版（Done）** | [waves/wave-23-spec.md](./waves/wave-23-spec.md) · [waves/wave-23-acceptance.md](./waves/wave-23-acceptance.md)（**546 + 335 = 881/881** 全绿 + Pi Worker 资产闭包实测 + 独立对抗红队 2 P0 / 10 P1 全部清零固化） |
| **Wave 24**（维护波次） | **交接基线修复与半拉子接线收口 + 实机补验** | `W24-1` 运行耗时把合法 `timestamp: 0` 误判为缺失（`>0` 哨兵）→ 显式 `undefined` 建模 + 双向回归 / `W24-2` 画布顺序落位与「单跑自动连带上游」两处纯函数零调用 → 按后端 `barrierIncoming` 同源语义重写并接线 + 11 例回归 / `W24-3` 时间轴事件裸露内部 `nodeUid`（`resolveNodeName` 未传）→ 接上三级标签回退 / `W24-4` `missing_upstream_slot` 诊断在无 `lastDiagnostic` 路径丢失步骤名与定位 → 拓扑透传 + `targetNodeUid` 恢复出口 / `W24-5` `verify-pi-bundle-assets` 依赖系统临时目录在受管宿主恒假红 → 暂存改仓内 `.calcite-work` / `W24-6` 同行最右节点贴视口右缘时新节点被排到屏幕外 → 落位候选引入视口边界，越界即回退就近扫描 + 1 例回归 | **已封版（维护波次）** | [waves/wave-24-baseline-repair.md](./waves/wave-24-baseline-repair.md)（接手 **667/670 + 506/506** → 收口 **671/671 + 520/520** + 双端 `typecheck` 0 错 + 生产构建绿 + 隔离 Daemon `/health`/401/RPC/静态资源冒烟 + 三视口实机目视审图；证据 `.calcite-work/w24-visual/`） |
| **Wave 25** | **监督扩散 M0 · 固定组织（G00–G11）** | 治理契约（Domain/NodeKey/Order/Report/Change/Budget/Effect）、计划与委派纯转换、单写日志与租约、固定团队调度、真实受管运行与重启恢复；M0 禁止自主改图，无新公共 RPC/UI | **已落地（待封版证据）** | [waves/wave-25-spec.md](./waves/wave-25-spec.md)（M0 用例随各分册；M1 施工前的定向治理用例与全仓 typecheck 已通过） |
| **Wave 26** | **监督扩散 M1 · 授权内自治（G12–G23）** | `G12` 受限 authorize + 锁内复核 + 全树编号 · `G13` 图 effect/rebase/步骤基线写回 · `G14` 申请/决定/失效纯模块 · `G15` 完整 CommanderPort + store 申请/决定/策略/预演校验 + host 能力/策略/用户侧 API · `G16` Pi 治理工具（进行中）· `G17` 助手根（进行中）· `G18` 治理 RPC 八入口（进行中）· `G19–G23` UI/接线/实机验收 | **进行中（In progress）** | [waves/wave-26-spec.md](./waves/wave-26-spec.md)（根 814/814 全绿 + typecheck 0；`tests/integration/governance-team.test.ts` 3 例覆盖 bounded/proposal/助手根开单与用户决定） |
| **Wave 28** | **触发器与定时任务全工作区体系（W28-1..6）** | `W28-1` 契约与 `"trigger"` 一级节点大类 + 3 个内置触发器预制件（59→62）· `W28-2` Runtime 载荷直注绕缓存 · `W28-3` 零依赖 Cron/时区/Glob/硬排除 + 隔离密钥仓 + `WorkspaceTriggerManager`（定时/文件监听/认证 Webhook/防重入/HITL/失败升级 AI 助手）· `W28-4` 10 个 `trigger.*` RPC（241→251）+ `/api/webhooks/:id` + SSE · `W28-5` 左侧边栏全工作区按所属单位文件夹树 + `TriggerNodeInspector` + `TriggersHubPage` + Demo 对齐 · `W28-6` 单元/集成/UI 测试 + 两轮真机浏览器多视口 QA 封版 | **已封版（Done）** | [waves/wave-28-spec.md](./waves/wave-28-spec.md) · [waves/wave-28-acceptance.md](./waves/wave-28-acceptance.md)（全仓 1,884/1,884 绿 + 两轮真机浏览器 QA 0 P0/0 P1/0 P2） |
| **Wave 29** | **统一自适应常驻内核、`return` 回环与确定性应用三节点体系（W29-1..5）** | `W29-1` 自适应事件循环（按活跃 `sustained` 自动驻留/收束，无手动模式切换）、`RuntimeNodeSignal`、`EdgeKind: "return"` 与 3 个新节点大类契约（`work_terminal / work_browser / flow_loop`）· `W29-2` `diagnose-v2` Agent 回环护栏与配置/拓扑健全度（`E14–E16/E19–E22`）+ 4 个内置预制件 · `W29-3` `RuntimeV2` 事件唤醒主循环、热/冷 `return` 重置、持久黑板与异步停机清理 · `W29-4` `WorkTerminalExecutor` / 基层 `LocalAppHostService`（只读静态托管 + Bridge） / `WorkBrowserExecutor` / `FlowLoopExecutor` · `W29-5` 三类节点独立 UI 编辑器与样式 | **已落地（Phase 29A–29C 绿，待桌面窗联调封版）** | [waves/wave-29-spec.md](./waves/wave-29-spec.md)（根仓 `tsc` 0 错 + Wave 29 实进程/HTTP/E2E 全绿 + 前端 `AG-01..13` 全绿） |
