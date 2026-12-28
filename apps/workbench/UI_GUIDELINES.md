# Calcite Workbench UI 布局与组件代码规范

本文档为 `apps/workbench` 的硬性 UI 工程规范，配套自动化门禁位于 `web/src/tests/ui-layout-standards.test.ts`（每次 `pnpm test` 强制校验）。任何新增或修改的表单、侧栏、弹窗与画布控件都必须遵守以下 10 条铁律，彻底杜绝 UI 漂移。

---

## 1. 表单输入框选择器必须隔离 Checkbox / Radio
- **禁止**写无过滤的 `.field input`、`.nested-grid input` 等宽幅/边框/内边距规则。
- **必须**显式排除勾选框与单选框：`input:not([type="checkbox"]):not([type="radio"])`。
- `input[type="checkbox"]` / `input[type="radio"]` 统一固定 `15px × 15px`、`padding: 0`、`flex: none`，严禁被拉伸成 `width: 100%` 导致居中漂浮。

## 2. 布尔开关必须横向单行，严禁上下两行孤立勾选框
- 任何布尔字段（如 `snapshotBeforeRun` 等）在属性栏/弹窗中**必须**采用横向一行布局（`.field.field-bool` + `.field-bool-row`）：左文案、右勾选框（或 `.check-row` 左勾选框、右文案），垂直 `align-items: center`。
- 严禁把字段标题放在上一行、下一行只放一个孤立的 `<input type="checkbox">`。

## 3. 下拉选择器（`CalciteSelect`）在表单内必须撑满列宽
- 全局 `.calcite-select-trigger` **禁止**写死 `max-width: 220px`；固定限宽只允许作用域在顶栏（`.topbar` / `.project-picker` / `.branch-picker`）及 `.compact` 变体。
- 在 `.field`、`.insp-pane`、`.modal-body`、`.focus-col-body` 与多列 Grid（如 `.io-port-grid-2`）内，非紧凑型 `.calcite-select-trigger` 统一 `width: 100%; max-width: 100%; min-width: 0;`，彻底消灭半截截断与双列中间裂缝。
- 所有表单输入框与下拉触发器统一 `height: 32px`、`border-radius: 8px`、`box-sizing: border-box`。

## 4. `flex: 1` 满高滚动容器严禁裸用 `display: grid`
- `.insp-pane`、`.modal-body`、`.focus-col-body` 等占据剩余视口高度的滚动容器，**必须**使用 `display: flex; flex-direction: column`（或在 CSS 中统一声明 `align-content: start`）。
- 禁止在这类容器上直接写内联 `style={{ display: "grid", gap: ... }}`（未设 `align-content: start` 时，CSS Grid 会把隐式行纵向拉伸至填满视口，导致卡片拉长、行距裂开、徽章变形）。

## 5. 徽章 / 胶囊（Pill / Chip）必须防拉伸、严格居中
- 所有胶囊类组件（如 `.io-wired-pill`、状态胶囊等）**必须**具备：
  - `display: inline-flex; align-items: center;`
  - 明确紧凑高度或对称上下 padding，`line-height: 1`
  - `flex: 0 0 auto; align-self: flex-start; white-space: nowrap;`
- 禁止让胶囊作为普通 `<span>` 直接暴露在默认 `align-items: stretch` 的 flex/grid 容器里。

## 6. 拒绝散装内联样式，统一语义类与人话文案
- 面板卡片、表单行、双列栅格、胶囊列表必须使用 `styles.css` 中的语义类（如 `.io-*`、`.field*`），仅允许对动态数据值（如端口颜色 `borderColor`、节点动态宽高）使用内联 `style`。
- 所有面向用户的标签、状态、工具名、上游节点名称必须走 `web/src/lib/ui-labels.ts` 或读取节点中文名/模板名（`overrides.label || prefab.defaults.label || prefab.name`），严禁裸露原始 UID、英文枚举或后端 RPC 方法名。


## 7. 全局 Markdown 渲染与「编辑原文 / 失焦自动渲染」规范
- 所有面向用户的多行正文、提示词、AI 输出、上游输入、交付预览与人工确认内容，**必须**统一使用 `web/src/components/MarkdownField.tsx` 提供的两个原语：
  - 只读内容用 `<MarkdownView>`（禁止用裸 `<pre>` 展示自然语言或 Markdown 产物）。
  - 可编辑多行文本用 `<MarkdownField>`：**静息态渲染为 Markdown，仅在点击/聚焦进入编辑时展示原文 `<textarea>`，失焦（或 `Ctrl/Cmd + Enter`，非中文 IME 组合态）立即自动转换为渲染后的 Markdown**。
- 纯代码脚本（`script.code`）、JSON 结构与路径清单除外，继续保留等宽纯文本输入。
- 严禁把 `<MarkdownField>` 包裹在 `<label>` 内（统一使用 `<div className="field">`），避免点击转发异常。

## 8. 全局滚动条（滑轮）统一暖纸细滑轮规范
- 全局 `:root` 强制声明 `color-scheme: light`，全局 `*` 与 `*::-webkit-scrollbar` 统一为与 AI 助手一致的 **5px 透明轨道 + 暖纸半透明圆角细滑块 + 隐藏上下箭头按钮**（`::-webkit-scrollbar-button { display: none; }`）。
- 严禁依赖系统默认滚动条（Windows 深色模式下会渲染出 15px 粗黑轨道与上下三角按钮，严重破坏暖纸视觉与卡片阅读体验）。
- 画布节点内的可滚动区域必须同时携带 `className="nodrag nowheel"`，确保滚轮翻阅卡片内 MD 内容时不会误触发画布缩放。

## 9. 按钮微动效、光标语义与自绘窗口控制规范
- **全站按钮触感一致**：所有可点击按钮与触发器（`.btn`、`.icon-btn`、`.view-pill`、`.tab`、`.ctx-btn`、`.calcite-inline-pill`、`.calcite-select-trigger`、`.calcite-quickbar-icon-btn`）统一具备 `cursor: pointer`、平滑过渡、悬停微反馈与按压微缩（`transform: scale(0.97)`，纯图标快捷条按压 `scale(0.93)`）；禁用态统一 `cursor: not-allowed; transform: none;`。
- **悬浮节点快捷条纯图标化**：`.calcite-quickbar-icon-btn` 统一 `30px × 30px` 圆角图标按钮，配合 `.is-run` / `.is-pinned` / `.is-reset` / `.is-primary` 语义变体与悬浮提示，禁止在悬浮条内堆砌长文案撑破节点宽度。
- **画布语义光标铁律**：
  - 空白画布 `.react-flow__pane` 默认 `cursor: default`，按住平移态 `[data-panning="true"]` 为 `grab`，拖拽平移 `.dragging` 为 `grabbing`。
  - 节点 `.react-flow__node` 默认 `grab`、拖拽中 `.dragging` 为 `grabbing`；连接端口 `.react-flow__handle` 统一 `cursor: crosshair !important`；卡片内编辑/滚动区 `.nodrag` 恢复 `cursor: auto`。
- **桌面端自绘窗口三键**：Electron 桌面壳 `html[data-desktop="true"] .topbar` 右侧 `padding-right: 0`，由 `.desktop-win-controls`（`-webkit-app-region: no-drag`）与 44px 宽的 `.desktop-win-btn` 紧贴右上角绘制最小化/最大化/关闭三键；关闭键悬停使用系统红 `#E81123`（按压 `#C50F1F`），并附带图标微缩按压反馈。

## 10. 传输滚动虚线、琥珀金运行态与主题色彩规范
- **选中态与运行态色彩严格解耦**：
  - 节点选中态统一**钴蓝（`#2563EB`）**光环（与运行中节点叠合时使用 `outline: 2px solid #2563EB; outline-offset: 3px`），绝不与运行态撞色。
  - 节点运行中 `.run-running` 统一**琥珀金（`#D97706` 边框 + `rgba(245, 158, 11, 0.26)` 光晕）**，卡片顶部 `.calcite-node-progress-bar` 同步呈现琥珀金流光进度条。
  - 人工审批等待 `.run-waiting` 使用**珊瑚橙（`#EA580C`）**，完成 `.run-complete` 使用**翠绿（`#10B981`）**，失败 `.run-failed` 使用**朱红（`#EF4444`）**，未触达/跳过 `.run-pending` / `.run-skipped` 统一柔和降透（`opacity: 0.62`）。
- **5 态连线动态语义**：正在向运行中节点供料的入边 `.edge-flow-flowing` 必须呈现琥珀金 `#D97706` 滚动虚线（`stroke-dasharray: 8 6` + `calcite-edge-march` 线性循环）；已通过 `.edge-flow-traversed` 为翠绿 `#10B981` 实线；阻塞 `.edge-flow-blocked` 为珊瑚橙虚线；失败 `.edge-flow-failed` 为朱红实线；未触达 `.edge-flow-pending` 降透。
- **全站主题变量联动**：默认主题为**晴空淡蓝**（`--calcite-canvas-bg: #EAF2FB`、`--calcite-topbar-bg: #F4F8FD`、`--theme-accent: #2563EB`），同时保留 `--canvas-bg` / `--canvas-dot` 兼容基线。所有顶栏、画布、面板必须引用 `--calcite-canvas-bg` / `--calcite-topbar-bg` / `--theme-accent`，确保在设置页切换「晴空淡蓝 / 经典暖纸 / 极简云灰 / 护眼雾绿」或自定义色板（`.theme-preset-grid` / `.theme-custom-grid`）时全站零残留即时生效。

## 11. 图标唯一事实源：矢量图标库，零 emoji / 颜文字 / 字体符号
- 所有 UI 动作图标统一走 `web/src/components/icons/ui.tsx` 的 `<UiIcon name="..." />`；所有节点、预制件、素材与元素自定义图标统一走 `web/src/components/icons/elements.tsx` 的 `<ElementIcon icon={...} />`；品牌标识统一走 `brand.tsx` 的 `<CalciteMark />` / `<CalciteLogo />`。
- **严禁**再使用 emoji、颜文字、`✓ ✕ ✎ ⚙ ✦ ⬡ ▸ ▾ × ＋ ▶ ⏸` 等字体符号充当图标；空格、方向箭头 `→` 仅允许出现在自然语言文案中，按钮/菜单/状态胶囊内一律改用 SVG。
- 元素自定义的 `Prefab.icon` 只允许保存 ASCII 图标名（如 `agent` / `media-image` / `knowledge`）；历史 emoji 由 `resolveElementIconName` 在展示层自动映射，绝不回写或直接渲染 emoji。
- 新增元素图标必须同时登记进 `ELEMENT_ICON_CATALOG`（含中文/英文名、分类、关键词），并确保 `ELEMENT_ICON_DEFS` 有同名定义；`web/src/tests/icon-system-gate.test.ts` 会在 `pnpm test` 中强制校验。
- 品牌图标位（顶栏、引导页、空态/加载页）必须使用 `CalciteMark` 矢量标识，不得回退到 Windows 默认程序图标或位图缩放。

## 12. 鼠标指针统一标准（Cursor Standard）
单一事实源：`web/src/styles/cursor-standard.css`（样式）+ `web/src/lib/cursor-standard.ts`（按压锁定，已在 `main.tsx` 安装），门禁 `web/src/tests/cursor-standard.test.ts`。**不要再给组件自造指针值或手写 `document.body.style.cursor`。**

| 语义 / 触发 | 指针 | 说明 |
|---|---|---|
| 可点击、可激活（按钮、链接、页签、菜单项、开关、下拉、勾选） | `pointer` | 基线已覆盖，绝大多数组件无需再写 |
| 文本输入、可编辑区 | `text` | 基线已覆盖 |
| 可拖拽（悬停） / 按下 / 拖动中 | `grab` / `grabbing` / `grabbing` | 原生 `draggable="true"` 自动获得；节点、素材卡同理 |
| 连线端口、画板标注、放置模式 | `crosshair` | 画布端口固定 `crosshair !important` |
| 面板分割条（竖 / 横） | `col-resize` / `row-resize` | `.pane-splitter-v/h`；斜角缩放用 `nwse-resize` |
| 缩略图点击放大 | `zoom-in`（放大后 `grab`） | 灯箱内放大后拖动用 `grab` / `grabbing` |
| 禁用（`:disabled`、`aria-disabled`、`data-disabled`、`.is-disabled`） | `not-allowed` | **状态层 `!important`**，压过组件自带 pointer；禁用控件上禁止声明 pointer |
| 忙碌（`aria-busy="true"`、`.is-busy`、`.is-loading`） | `progress` | 又忙又禁用时显示 progress |
| 模态遮罩、对话框 | `default` | 不泄漏下层画布的 grab / crosshair |
| 其余静态区域 | `default` / `auto` | 不要给纯展示元素加 pointer |

- **按压锁定（拖拽期间指针不闪回）**：在拖拽型元素（计算后指针为 `*-resize` / `grab` / `move` / `crosshair`）上按下时，`<html>` 自动带上 `data-cursor-lock`，全站指针锁定为该语义（`grab` 锁定为 `grabbing`），松手 / 取消 / 失焦立即释放。因此分割条、节点拖拽、端口连线、画布平移都无需再各自写 mousedown + 指针切换逻辑。
- **优先级**：L1 基线用 `:where()`（特异性 0，任何 class 可覆盖）→ L2 禁用 / 忙碌状态（`!important`）→ L3 按压锁定（最高）。
- **允许的指针值白名单**：`pointer text default auto not-allowed progress wait help grab grabbing move crosshair zoom-in zoom-out col-resize row-resize ew-resize ns-resize nesw-resize nwse-resize copy no-drop inherit none`；`:disabled` 选择器里禁止出现 `cursor: pointer`。
