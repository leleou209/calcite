# 02 · UI 视觉、布局与交互组件模范

> **定位**：把方解石在多轮实机调优与 4 路 Pi 暗色对比度审计中踩过的坑，固化为**统一、可直接复用的 UI 工程模范**。凡修改前端组件或 `styles.css`，必须遵守本规范。

---

## 一、色彩 Token 与亮/暗双模铁律（WCAG AA）

1. **禁止硬编码底色与文字色**：
   - 组件 JSX 内联样式与局部 `<style>` 中，**严禁**写死 `#fff`、`#ffffff`、`#f8fafc`、`#000`、`#111` 等无主题感知色值；
   - 一律使用语义变量：`var(--surface-1)`、`var(--surface-2)`、`var(--surface-hover)`、`var(--node-bg)`、`var(--text-1)`、`var(--text-2)`、`var(--text-3)`、`var(--border)`、`var(--border-strong)`、`var(--primary-bg)`、`var(--primary-fg)`，以及 `color-mix(in srgb, <accent> 14%, var(--surface-2))` 构造柔和语义色。
2. **暗色模式两条硬指标**：
   - **零刺眼白块**：暗色主题（`midnight-ink` / `comfy-graphite` / `warm-obsidian`）任意页面/弹窗/卡片/预制件工厂下，`glareWhite === 0`（无高亮度纯白背景表面）；
   - **可读对比度**：正文与输入文字 ≥ `4.5:1`，徽章/按钮 hover 态严禁出现深底深字（`[data-color-scheme="dark"] .btn.primary:hover` 必须独立保底高对比前景色）。
3. **三风格 & 两密度兼容**：
   - 所有新建容器组件必须同时在 `studio` / `sharp` / `glass` 与 `comfortable` / `compact` 下验收；`sharp` 模式下容器圆角走统一覆盖规则（如 `.calcite-node-clip { border-radius: 3.5px !important }`）。

---

## 二、标准组件模范（严禁另造土味控件）

| 控件类型 | 唯一标准组件 / 类名 | 禁止做法 |
|---|---|---|
| 下拉选择 | `<CalciteSelect value={...} options={...} onValueChange={...} />`（[CalciteUi.tsx](../../apps/workbench/web/src/components/CalciteUi.tsx)） | **全站零原生 `<select>`**（已有自动化静态门禁阻断） |
| 弹出菜单 | `<CalciteMenu>` / Radix Portal | 手写定位在 `overflow: hidden` 父级内导致被裁切 |
| 文本/数字输入 | `<input className="input" />` / `<textarea className="textarea" />` | 裸 `<input>` 无类名导致浏览器原生黑框突兀 |
| 不可逆二次确认 | `useConfirmDialog()`（[ConfirmAction.tsx](../../apps/workbench/web/src/components/ConfirmAction.tsx)） | 使用 `window.confirm` 或直接无确认删除 |
| 图标 | `components/icons/` 矢量图标库：`<UiIcon name="..." />`（动作）、`<ElementIcon icon={...} />`（元素/预制件/素材）、`<CalciteMark />`（品牌） | 使用 emoji、颜文字、`✓ ✕ ✎ ⚙ ✦ ⬡ ▸ ▾ × ＋ ▶` 等字体符号，或依赖 Windows 默认程序/文件图标 |
| Markdown 展示/编辑 | [MarkdownField.tsx](../../apps/workbench/web/src/components/MarkdownField.tsx)（非编辑态渲染 MD，点击编辑态显原文） | 常驻展示未渲染的 `**星号**` 原文或使用浏览器默认丑陋粗滚动条 |

---

## 三、布局零漂移规范（Zero Layout Shift）

### 3.1 多分页中心页（Hub）头部标准模范
所有含多个分页 Tab 的页面（图与版本、运行室、设置中心、未来新增中心页）**必须**采用统一双行结构（`.page-head.hub-page-head` + `.hub-head-bar`）：
```tsx
<header className="page-head hub-page-head">
  <div className="hub-head-top">
    <div>
      <h1>页面标题</h1>
      <p>一句话用途说明</p>
    </div>
  </div>
  <div className="hub-head-bar">
    {/* 左侧固定左锚定：切页时 X/Y 坐标恒定 0px 位移 */}
    <div className="seg seg-control hub-tabs" role="tablist">...</div>
    {/* 右侧独立右对齐：上下文操作按钮增减绝不推动 Tab 栏 */}
    <div className="hub-head-actions">...</div>
  </div>
</header>
```
- `.hub-head-bar` 必须保持 `min-height: 36px`，即使某分页右侧无操作按钮也不发生纵向抖动；
- 滚动容器 `.main:has(.page)` 保持 `scrollbar-gutter: stable`，防止长短页切换时滚动条显隐造成 10px 横向位移。

### 3.2 顶栏防溢出规范
- 顶栏 `.topbar` 在 `zh-CN` 与 `en-US` 双语、`1440px` 与 `1200px` 宽下均须保持 `navScrollW === navClientW`、按钮间零重叠、零裁切；
- 注意静态门禁：`@media (max-width: 1480px)` 内禁止使用 `display: none` 隐藏关键标签（如需视觉隐藏用 `visually-hidden` 裁切方式）。

### 3.3 悬浮层与 `z-index` 层级阶梯表
所有悬浮卡片/胶囊必须使用**不透明底色**（或明确 `backdrop-filter` 玻璃态）并遵守统一层级，严禁互叠穿透：

| 层级范围 | 用途 |
|---|---|
| `1 – 9` | 画布底纹、连线、分组框 |
| `10 – 25` | 画布节点卡片、顶部状态条、底部控制台（`20`） |
| `26 – 35` | 节点 `<NodeResizer>` 边线（`30`）与角柄（`32`）、顶栏（`30`）、侧边停靠抽屉 |
| `40 – 60` | 面板分割拖拽条（`45`）、悬浮快捷条、右键菜单 |
| `100 – 150` | 模态弹窗（Modal）、大窗编辑器 |
| `200 – 250` | Radix Select / Menu Portal 下拉层（绝不被抽屉 `overflow` 裁切） |
| `300+` | 全局 Toast 通知与紧急急停提示 |

---

## 四、画布节点卡片与交互手感模范

1. **内外双壳裁切模型（防顶角外溢）**：
   - 外壳 `.calcite-flow-node-card` 负责外边框、外圆角、执行态光环、以及放行外部的 `<Handle>` 端口与 `<NodeResizer>`；
   - 内壳 `.calcite-node-clip`（`overflow: hidden`，内圆角自动由 `computeInnerBorderRadius(outer, 1.5)` 计算）包裹所有顶部色带、进度条、资源左侧蓝条/折角、知识书脊/书签、视频胶片孔、闸门警示斜纹与主体内容，**确保 100% 沿外框内弧精准裁切**。
2. **边框通道唯一归属执行状态**：
   - 严禁在 `.calcite-node[data-node-class=...]` 上写彩虹 `!important` 边框；
   - 节点大类仅通过顶带、图标、异形轮廓、内部视口/终端/书脊/地址栏区分；
   - 外边框统一表达 5 态流水线：`静息（中性细线）` / `运行中（琥珀金 #D97706 呼吸环 + 顶流光条）` / `已完成（单层翠绿 1.5px + 柔和外发光，不用双层硬描边）` / `等待人工（橙环）` / `失败（红环）` / `未达（低透明）`。
3. **拖拽与拉伸热区铁律**：
   - 任何面板分割线、节点四边缩放线（`.react-flow__resize-control.line`）、预制件卡片拉伸柄的鼠标可抓取热区**不得小于 `8px`（推荐 `10–12px`）**，悬停必须有视觉加粗/变色反馈；
   - 面板缩放时，容器外框高度/宽度**不得被 CSS 固定值写死**（必须同步受控且在拖拽期间禁用 `transition` 防粘滞）；
   - 宽高拉伸必须解耦：拖右边仅改宽、拖底边仅改高、拖右下角自由改宽高，绝不出现“拉长高度却把宽度挤窄”。
4. **跨画布统一缩放与键位契约**：
   - 主画布、室节点内部画布、预制件工厂画布统一缩放区间 `0.22–1.7`；
   - 滚轮默认缩放、中键/空格+左键平移、左键框选、右键打开上下文菜单；
   - 所有节点随内容增高包裹内部控件，纯文本区设上限并内置细滚动条，外框绝不让内容裸露溢出。

---

## 五、输入法（IME）与保存防抖铁律

1. **禁止按键即落盘**：画布节点行内编辑、Inspector 表单、预制件工厂字段一律采用**失焦（`onBlur`）或离散操作提交**，严禁 `onChange` 高频触发 `graph.apply`（避免中文拼音预输入触发保存、吃空格、已删文本闪现回流）。
2. **中文 IME 隔离**：所有支持 `Enter` 提交的行内输入框必须监听 `compositionstart` / `compositionend`（检查 `e.nativeEvent.isComposing`），拼写确认回车绝不误提交。
3. **全局快捷键防抢占**：`window.addEventListener("keydown", ...)` 监听 `Space` / `Delete` / `Backspace` / `Ctrl+Z` 等画布快捷键时，首行必须判断焦点是否位于 `INPUT` / `TEXTAREA` / `SELECT` / `[contenteditable="true"]`，命中直接放行。
