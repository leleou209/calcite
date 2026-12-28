# 方解石 · 会话标注体系详细设计

> 2026-12-13 · 设计提案，待评审。面向产品、Workbench、Daemon、Copilot 与测试。本文只定义方案，不代表功能已上线。纳入正式 Wave 时按 [Wave 标准](../WAVE_STANDARD.md) 登记、审阅并引用本稿，不预占正在迭代的波次编号。

**用户应当能指着一个具体对象说「这里」，离开原来的编辑器以后，自己和 AI 仍然知道指的是哪里、当时看见了什么、希望怎么处理。**

最小闭环是 **选中 → 加入当前会话草稿 → 合并发送 → 从消息回看原处**。用户可以只选一处、只问一句。标注本身不触发抽查、评分、对比、推演、改图、执行或治理委派。

## 1. 先校准参照体验

| 公开可确认的行为 | 方解石采用的交互 |
|---|---|
| [ChatGPT Images](https://help.openai.com/en/articles/11084440-images-in-chatgpt) 支持点选图片位置、添加说明、继续加多条再发送。生成式修改可能影响选区外 | 点击即可落点，框选精确限定关注范围。明确区分关注范围与工具真正能保证的修改边界 |
| [OpenAI Canvas](https://openai.com/index/introducing-canvas/) 支持高亮文字或代码片段，让助手聚焦局部 | 在会话回答、源码、文稿中直接选段。原文自己成为下一轮引用，免复制、免概述 |
| [ChatGPT Slides](https://help.openai.com/en/articles/20001605-creating-and-collaborating-on-slides-in-chatgpt) 支持选中标题、图片等元素后提出修改要求 | 有对象身份就指向对象，框内文字还可继续选段。区分协作评论、发给助手、实际写回三个动作 |

公开资料没有给出统一的内部数据结构。下文的百分比坐标、对象标识、线程同步、证据组合都是方解石的设计选择。ChatGPT Slides 的元素交互也不能推定为任意上传的 PPTX 已支持原生编辑。本文将“文段自举”理解为**把所选原话连同出处直接带入下一轮，还能从新回答继续选段**。

### 1.1 用户看到的结果

假设用户在海报里点了一个价格，在助手上轮回答中选了一句话，又点了演示文稿中的一个标题。每次按「加入会话」后，原页面保留小编号，当前会话草稿同步出现对应卡片。直到发送前，用户都能调整这些指向。

```text
活动方案  ›  当前会话「春季发布」
[① 海报.png · 62.5%, 34%   “这个价格”          ×]
[② 助手回答 · “仅面向首次购买的用户”             ×]
[③ 发布.pptx · 第 4 页 · 标题 “全员享受 5 折”   ×]

照②的限制，①和③会不会让老用户误解？只给改写建议。
                                      [发送]
```

点击①显示当时的局部和位置，点击②回到原消息高亮，点击③选中对应标题。输出可引用「①」「③」并分别给替代文案。整条链路无需创建节点、另存文件或进入专门的审查模式。上述③以完成第 6 节的真实元素解析为前提。

### 1.2 所有入口共用的动作

| 动作 | 行为与边界 |
|---|---|
| 指向 | 图片在「标注」模式单击落点、拖动框选。文本沿用系统选择。结构化对象在选中后显示「加入会话」。悬浮、普通点击和复制不自动捕获 |
| 加入会话 | 浮层可写一句局部要求，也可留空。Enter 确认一条，Shift+Enter 换行，Esc 放弃当前候选。输入法组词期间不提交。触控有明确确认按钮 |
| 继续选 | 编辑器保持打开，底栏显示目标会话、已加入数量、缩略条及「去会话」。隐藏抽屉不抢焦点。去会话时收起编辑器并保留未保存标签及撤销栈，返回可继续选 |
| 改、删、撤销 | 卡片可改说明、重新选取、移除、撤销移除。重新选取需确认替换预览。编号在同一草稿内只增不复用，删除②不把③改为②，正文有失效引用时提示修复 |
| 发送 | 一个用户回合包含所有确认的卡片与正文。有局部说明即可发送，只有裸选区时聚焦输入框并提示「想问这几处什么？」。不自动补写任务 |
| 回看与再引用 | 点击历史卡片先展示发送时的快照，再尝试原处定位。「再次引用」复制到新草稿，可改说明，旧消息不变。只引用所选内容，不递归附送祖先对话 |
| 保存到作品 | 仍由已有「保存 / 同步节点」显式触发。加入会话、取消、删卡片均不改源文件、节点附件、图版本、运行缓存或历史标注图 |

## 2. 代码基线及复用决策

下表为当前代码阅读结果。右栏是待实现内容。路径相对仓库根，优先按符号查找。

| 现有入口 | 直接复用 | 补齐的最小接口 |
|---|---|---|
| [编辑器偏好](../../apps/workbench/web/src/lib/builtin-components-prefs.ts) · EditorSubmoduleToggles | codeMarkdown、imageStudio、mediaPlayer、officePreview、excalidrawTab 及总开关 | 各入口按可用能力显示，首版不加第六个开关。禁用编辑器仍可引用助手原文，禁用画板仍可在可用图片预览落点 |
| [WorkbenchEditorModal](../../apps/workbench/web/src/components/WorkbenchEditorModal.tsx) · cropRect、viewRef、onAnnotateInExcalidraw | 图片框选、缩放旋转、CodeMirror 6、标签切换 | 从裁剪中抽出纯坐标换算，另设临时选择态，取选区不调用保存。暴露定位和选区快照回调 |
| [ExcalidrawStudioPane](../../apps/workbench/web/src/components/ExcalidrawStudioPane.tsx) · collectScene、exportToBlob | 元素、文件、画板导出及[语义提取](../../apps/workbench/web/src/lib/excalidraw-codec.ts) | 仅导出所选对象及必要依赖。把「加入会话」与 onSyncNode 分开，保留 [appendAnnotationAttachment](../../apps/workbench/web/src/lib/collection-logic.ts) 原语义 |
| [OfficeStudioPane](../../apps/workbench/web/src/components/OfficeStudioPane.tsx) · mounts.parse_office | PPT 页卡、表格原行 origIdx、PDF iframe、文档预览 | 页卡先支持摘录。元素定位需要扩充 [office-parser](../../packages/node-agent/src/office-parser.ts) 的 parsePptx，现有 PDF iframe 不假设能读选区 |
| [App](../../apps/workbench/web/src/App.tsx) · assistantThreadId、requestedThreadId 与 [AssistantDrawer](../../apps/workbench/web/src/components/AssistantDrawer.tsx) · quoteIntoComposer、send | 线程切换、引用菜单、附件预览、输入、流式响应 | 保留「引用到输入框」纯文本路径，新增「选段加入会话」。独立的卡片数组与正文共同冻结，禁止用 prefill 覆盖用户输入 |
| [RPC](../../packages/rpc/src/methods-v2.ts) · assistant.send_message | 既有 graphId、threadId、branchId、权限、附件与模型覆盖 | 新增可选 selectionBundle。当前 attachments 映射只保留 uri、mimeType、name，扩展字段塞这里会丢失 |
| [AssistantStore](../../packages/copilot/src/assistant-store.ts)、[AssistantService](../../packages/copilot/src/assistant-service.ts) | messages.jsonl、线程锁、串行、终止、流式事件、assistant.get_thread | userMsg 目前只保存正文等基本字段，且 `renderAssistantSystemPrompt` 直接把近期 history 拼入 systemPrompt。需补持久化快照索引、幂等键、历史摘录隔离投影及只读轮次提示词对齐，不能仅靠 UI 乐观消息 |
| [PiSessionAdapter](../../packages/copilot/src/service.ts)、[Bootstrap](../../apps/daemon/src/bootstrap.ts) 与 [节点执行器](../../packages/node-agent/src/pi-executor-v2.ts) | 节点侧 resolveImageAttachments、session.prompt(promptText, { images }) 的图片类型及投递方式 | 助手 run(input) 当前只送文字，且 `modelOverride` 直到 `createSession` 才解析。扩展适配器首轮视觉输入并补前置模型能力探针 `resolveModelCapability`，保留超时、abort、后续文字调用。禁止直接启动第二套 Agent 循环 |
| [助手工具](../../packages/copilot/src/tools.ts) | inspect_media_asset、compare_runs、inspect_run_metrics、start_chamber_test | 素材检查是元数据和可选受限文本预览，不能证明模型收到像素。后面三个只在匹配任务与权限时使用 |

**复用原则**：每个来源只负责「捕获、预览、返回原处」。会话统一负责草稿、发送、历史和证据投递。首版不建全局批注库，不引入绘图引擎、PPT 编辑器、独立对比工作区或一套新的标注 MCP 工具。工具和预制件已有的 `annotation`、`humanNote` 始终仅供人看，不能成为自动采集的上下文。

## 3. 前端数据流和状态边界

```text
原生选区 / EditorView / 图片预览 / 页卡 / 画板
    ↓ 捕获候选，用户确认
App 下的会话草稿控制器 ←→ 编辑器底栏、原处编号、AssistantDrawer 卡片
    ↓ 冻结本次发送，校验大小、权限、引用
assistant.send_message → AssistantService → AssistantStore + pi
    ↓ assistant.get_thread / 已有流式事件
历史卡片 → 快照预览 → 来源适配器尝试重新定位
```

- **Interaction**：在 App 的共同父层维护按 workspace、graphId、branchId、threadId 隔离的草稿。编辑器候选和拖动轨迹留在组件内，确认后才发布一次变更。订阅当前线程即可，移动指针不触发画布重绘。抽屉卸载不清草稿。
- **ServerTruth**：已发送卡片取自会话记录。图数据仍由原有图服务管理。**Layout** 只读几何数据用于定位，不保存编号、意见和会话快照。
- 没有图包时允许暂选，明确显示「尚未绑定，打开图包后选择会话」。没有线程时复用助手创建流程，用户确认目标后绑定。切图、切分支、切线程不带走旧草稿。异步截图完成时比较捕获时的 scope 与 draftRevision，失效结果释放并提示重选。
- 首版未发送草稿保留在内存，收起或切页不丢，刷新或退出前有未发内容提示。禁止把原文和图片放入全局 localStorage。已发送消息在刷新、重启后可回看。删除线程清理其草稿与快照，撤销移除只限当前未发送草稿。
- 新 UI 放在 `web/src/components/annotations/`，纯函数放在 `web/src/lib/conversation-annotations.ts`。编辑器与抽屉只接入回调，不继续扩张巨型文件。双语文案、主题色、键盘焦点、可读编号、≥ 8px 热区、窄屏折叠、模态浮层沿用 [UI 规范](../standards/02-ui-visual-and-interaction-standard.md)。

## 4. 统一契约

建议在 `packages/contract/src/conversation-selection.ts` 放置共享类型和无环境依赖的校验器，经现有出口导出。以下类型为拟议接口，省略 import。一次引用拆成三个问题：指向哪里、当时内容、用户希望做什么。

```ts
type Point = readonly [number, number]
type Size = readonly [number, number] // width, height
type Rect = readonly [number, number, number, number] // x,y,w,h
type Span = { from: number, to: number, exact: string, before: string, after: string }
type Origin =
  | { kind: "asset", uri: string, nodeUid?: string }
  | { kind: "message", messageId: string, partIndex?: number }
  | { kind: "buffer", tabId: string, label: string }
  | { kind: "graph", chamberPath: string[], runId?: string }
type Target =
  | { kind: "point", at: Point, size: Size, window: Rect }
  | { kind: "region", rect: Rect, size: Size }
  | { kind: "text", representation: "source" | "visible", blockId?: string, span: Span }
  | { kind: "slideText", part: string, page: number, block: string, span: Span }
  | { kind: "slideObject", part: string, page: number, shapePath: string[],
      objectType: string, bounds?: Rect, span?: Span }
  | { kind: "drawing", elementIds: string[], sceneBounds: Rect }
  | { kind: "cells", sheet: string, rowIds: number[], columns: number[] }
  | { kind: "graphObjects", nodeUids: string[], edgeIds: string[] }

type Evidence = {
  digest: string, role: "overview" | "detail" | "markup",
  mime: "image/png" | "image/jpeg", width: number, height: number
}
type SelectionRef = {
  id: string, ordinal: number, origin: Origin, revision: string, target: Target,
  snapshot: { label: string, excerpt?: string, images: Evidence[] },
  assetIsolation?: "cropOnly" | "allowSourceContext",
  instruction?: string
}
type Relation =
  | { kind: "compare" | "reference", subject: string, other: string, aspect?: string }
  | { kind: "preserve", targetId: string, aspect?: string }
  | { kind: "assume", targetId: string, assumption: string }
type SelectionBundle = {
  version: 1, requestId: string, items: SelectionRef[], relations?: Relation[],
  delivery: "selectedEvidence" | "textOnly",
  allowActions?: boolean
  mode?: "ask" | "explain" | "compare" | "reason",
  blobs: Array<{ digest: string, base64: string }>
}
type StoredSelection = Omit<SelectionBundle, "blobs">
```

- id、requestId 为随机 UUID。ordinal 只在这条消息内展示。关系采用判别联合：二元关系（`compare` / `reference`）指向两端 `id`（`subject` 处理对象、`other` 参照），一元约束/假设（`preserve` / `assume`）指向 `targetId`（其中 `assume` 携带显式假设变更文案 `assumption`）。删除任一关联条目同步提示删除或重绑关系，禁止悬空、自指、角色偷换。无关系也能直接发。UI 中「①」引用以 id 绑定，手打的数字不自动改写成结构化关系。
- 版本为对**捕获时表示**的 SHA-256。文件优先取源字节，编辑中取编辑缓冲，消息取指定部件（`partIndex` 指向已完成消息 `parts` 中对应的文本部件；旧消息无 `parts` 时省略 `partIndex` 并以 `content` 计算版本与偏移），图对象取稳定排序后的语义投影。另记录显示标题。展示名、文件名包含“标注”、同尺寸、坐标近似均不能单独证明对象身份。
- asset 仅接受当前作用域允许的挂载 URI 或安全相对路径。message 仅限当前线程可见的已完成消息。buffer 是用户主动提供的未保存快照，标签关闭后只能回看。graph 只配 graphObjects。slideObject、slideText、cells 只配支持的文档，drawing 配画板或缓冲。客户端不得给未知类型自动套上 text。
- 区分本机会话存储和模型外发。before / after 各最多 32 个 UTF-16 单元，用于本地定位，默认不外发。`blobs` 中每个 `digest` 至多出现一次，且其集合必须严格等于所有 `items[].snapshot.images[].digest` 的去重集合。selectedEvidence 只外发选中内容、用户说明和已勾选图片，未勾选的概览也不进入 `images` 与 `blobs`；严格「仅局部」隔离由 `assetIsolation: "cropOnly"` 显式声明，服务端据此剔除源 URI 与同源隐式上下文，而不靠推断是否缺少 `overview`。textOnly 由用户明确选择，保留已确认的本地快照，构造模型输入时强制 images 为空并告知模型没有图像。快照标签禁止含本机绝对路径、鉴权参数。服务端不依据标签或客户端 id 直接读文件。

### 4.1 适配器接口与状态

```ts
type Scope = { workspaceId: string, graphId: string, branchId: string, threadId: string }
type Capture = { item: SelectionRef, files: Map<string, Blob> }
type LocateResult = "exact" | "relocated" | "ambiguous" | "snapshotOnly" | "denied"
interface SelectionAdapter<Handle> {
  capture(handle: Handle, signal: AbortSignal): Promise<Capture>
  reveal(item: SelectionRef, scope: Scope, signal: AbortSignal): Promise<LocateResult>
}
interface DraftController {
  add(scope: Scope, capture: Capture): void
  replace(scope: Scope, id: string, capture: Capture): void
  remove(scope: Scope, id: string): void
  undo(scope: Scope): void
  freeze(scope: Scope, content: string): Promise<{ content: string, selectionBundle: SelectionBundle }>
  settle(scope: Scope, requestId: string, result: "accepted" | "rejected" | "unknown"): void
}
```

候选 → 已加入 → 冻结发送 → 已收录 → 回答完成或回答中断。校验拒绝则恢复草稿，连接中断则先核对历史。发送期间新选的内容进入下一份草稿，成功只清对应 requestId。重复点击确认按钮防抖，同一位置允许有意添加不同意见。切换线程时撤销旧的定位请求，不能把焦点跳回旧会话。

## 5. 各来源如何精确指向

### 5.1 图片点位、区域与图像批注

1. 在图片预览工具栏加「标注」。点击与拖动的分界建议为 4 CSS px。点击产生点位，拖动产生矩形，拖出图面时截到边界，起点在留白则不响应。键盘可移动点位，在详情里可直接录入百分比。滚轮缩放、平移、窗口变化只重绘投影。
2. 以完成 EXIF 校正的自然图像为基准，左上角为原点。`size` 表示宽高像素。前端解码与裁片导出统一遵循 `imageOrientation: "from-image"`（使 `createImageBitmap` 与 `<img>` 行为一致），导出已烘焙方向、剥离 EXIF 的 PNG/JPEG 裁片作为前后端单一几何基准，避免 EXIF 方向理解偏差导致 90° 错位。抽出 **原图像素到视口 CSS 像素** 的矩阵 M，计入实际内容框、object-fit 留白、变换原点、缩放、平移、旋转、翻转。指针 client 坐标乘逆矩阵后除以宽高。避免用已旋转的包围框直接相除，避免设备像素比重复乘算。矩形四角逆变换后取范围。首版只承诺直角旋转，任意角变换需存多边形或标明包围框。
3. 仅显示时转百分比，存储保留原精度。点满足 0 ≤ x,y ≤ 1。矩形要求宽高正、边界不越界，拒绝 NaN 和无穷值。像素裁取下界 floor、上界 ceil，右下边界为开区间。恰好落在 100% 的点取最后一个像素。测试例：1600×900 原图上 (0.625,0.34) 对应 (1000,306)，顺时针 90° 后显示在 (66%,62.5%)，回传仍为同一点。
4. **点只表示关注中心**。初始上下文窗口按原图短边的 25% 取正方形，碰边平移，显示取景范围并允许调整。框选则默认按框取干净裁片。点位不伪装成对象分割。标号和引线放在概览副本，局部裁片不遮挡细节。同源多点共用一张带编号的概览。发送前明确列出「概览 + 局部」或「仅局部」；选择「仅局部」时写入 `assetIsolation: "cropOnly"`，禁止附送原图和可供自动读取整图的地址。若同轮普通 `attachments` 已挂入同一整图，发送前阻断或显式二次确认（提供「移除该整图附件」或「取消仅局部隔离」），避免用户误以为整图未外发。
5. 用户需要表达方向、轮廓、涂改时，沿用 Excalidraw。只对选择的元素及必要的绑定文字、关联箭头、图像文件导出。原图为锁定背景时记录其从原图到场景的变换，能逆算才关联原图。多底图、无底图、无法还原变换时存 drawing 和场景裁片，不捏造原图百分比。箭头、圈线是表达内容，不能当作精确编辑蒙版。
6. 原图已修改或图像加载受限时保留旧快照，提供「重新选择」「仅发送已捕获局部」「移除」。图片未解码、浏览器画布跨域污染或导出失败时不发送空白图。原先的节点圈画、另存 PNG 与画板源文件保留独立入口。

### 5.2 原文自引用、代码、Markdown

- **会话选段**。在已完成消息正文内读取 Selection / Range，浮层出现前冻结范围，排除复制按钮、工具轨迹、隐藏思考、输入框、不可见节点。点击浮层不能让失焦清掉选区。跨消息时按来源预览为多张独立卡片，用户确认后加入。流式未结束只允许复制或明确作为临时快照。
- **编辑器**。CodeMirror 读取 view.state.selection.ranges 和 state.doc.sliceString，多个不连续范围各建一条。保留空格、缩进、换行及未保存改动。from / to 是相同表示中的 UTF-16 半开偏移，禁止切断代理对。行列仅用于展示。源码与 Markdown 渲染结果分别标记 source / visible，不能把渲染字符位置套回 Markdown 源码。未保存 `buffer` 标签在草稿发送前若执行存盘，默认保留原 `buffer` 快照并标明「捕获自保存前缓冲」，提供一键重绑到已存盘 `asset`（重新计算版本与偏移），不无声丢失编号。
- **定位**。同版本校验偏移及 exact。版本变更后在相同消息部件、源文件或文档块内枚举完整匹配，用前后文消歧。唯一可信匹配才高亮，显示「原文位置有变」。多处匹配让用户选，已删或无权访问回到快照。改写、执行前重新校验当前版本并展示差异。任何重定位都不修改旧引用。
- **意义扩展**。只选「它」时允许手动展开当前句、段落或相邻段，预览新增范围，标明核心引文。选中一段回答后追问「这里的假设从哪来」，把该段作为被讨论的说法，不自动当成事实。用户接着选中新回答时只记录新片段及父消息引用，避免上下文递归膨胀。

### 5.3 其他已有工具的接入边界

| 来源 | 可交付的首个动作 | 后续能力及不能承诺的事 |
|---|---|---|
| 表格与 CSV | 从现有预览选取可见单元格，记录 sheet、原始行列、值和用户勾选的表头，过滤后沿用 origIdx | 解析器没有保留 Excel 物理地址时仅称「预览第 N 行」。排序后用原行映射，不能用显示行号写回 |
| PDF、Word | 对已得到的文本按块摘录，或对用户明确提供的页图做图片标注 | PDF iframe 无可靠页坐标时不得宣称精确 PDF 高亮。接入页渲染器后再提供 page + rect |
| 工作流和运行 | 保存 chamberPath、nodeUid、edgeId、runId 与用户选定的可见字段。调用既有画布聚焦和运行详情 | 节点移动不影响引用，删除、分支变化、重跑后不偷换对象。运行对比需要两个明确的 runId |
| 浏览器、媒体 | 可先对已有 browser_screenshot 产物、用户摘录、手动截取的帧复用图文入口 | 不隐式启动浏览器或桌面控制。browser_snapshot 的临时 ref 不能充当永久元素身份。时间区间和音频另行扩充判别联合 |

## 6. PPT 元素级标注的实现分界

当前 parsePptx 按 slide 文件数字排序、抽取段落、把首段当标题，OfficeStudioPane 展示页卡。这会丢失形状身份，也可能与用户调整后的实际页序不同。**PPT 验收必须分别检查页面文字、对象身份、视觉命中三项。**

### 6.1 页面文字

沿用 mounts.parse_office，扩充 OfficeDocPage 与前端 ParsedOfficeDocResult，保留旧 index、title、text、notes 供旧消费者使用。增加 part、displayIndex、blocks、objects、warnings。页面展示以 displayIndex 为准。页卡选段记录 slideText、页面部件路径、块标识、原文范围。普通正文只显示「第 N 页 · 摘录」。演讲者备注独立选择，默认不随正文发送。

### 6.2 真正选择对象

```ts
interface SlideObject {
  shapePath: string[]
  kind: "title" | "text" | "picture" | "shape" | "table" | "chart" | "group" | "other"
  name: string
  text?: string
  bounds?: Rect
  previewKey?: string
  order: number
}
```

1. 复用 zip 读取入口，先限制条目数、单条与累计解压字节、嵌套深度，再解析必要的 XML。禁止外部实体、网络关系加载、宏执行和越界路径。使用命名空间感知的 XML 解析，现有段落正则仅用作旧文本能力。结构解析失败需说明原因。
2. 沿 presentation.xml 的 sldIdLst 和对应 relationships 恢复页序，解析实际 slide part。按关系找备注、图片和图表，不能假设编号对应。缺少页序时标「解析顺序」，禁用依赖真实页号的定位。
3. 遍历 spTree 中的 sp、pic、graphicFrame、grpSp 等，使用各层非视觉属性 cNvPr 的 id 串成 shapePath。标题优先依据占位符类型辨认。文本框保存段落边界，表格、图表先支持对象整体。相同文字、同名对象和组内元素以身份区分。对象 ID 缺失或冲突只提供摘录。
4. 先在页卡下加入可键盘选择的「本页元素」列表，展示类型、名称、摘录或受控缩略图。点选即形成 slideObject。没有可用图像时明确提示「仅有对象名称」，禁止据此声称看到了实际构图。不要把整个 PPTX、备注或嵌入工作簿自动传给模型。
5. **后续增强：页内直接点选**（不阻塞交付单元 C 基础验收）。由于 OOXML 几何依赖 `SlideMaster → SlideLayout → Placeholder → Group(chOff/chExt) → rot/flip` 继承链路与可信页面渲染器，仅在具备可靠渲染与几何还原后启用：按 `sldSz`、xfrm 的 off/ext、组合变换和母版布局还原位置，按绘制顺序逆序命中，重叠时弹出对象候选；无法解析的变换一律回退列表。截图只能构成图像选区，除非与同一版本的对象几何完成映射。
6. 回跳先查版本及 part + shapePath，文件重存后核对类型、文本或媒体摘要。页移动可重新定位，身份冲突要求人工选择。首版只回显和提出修改建议，不声称已将改动写进原 PPTX。后续写回必须具备目标版本校验、差异预览和可撤销副本。

## 7. 会话同步、视觉投递与持久化

### 7.1 传输与兼容

- 扩展现有 `assistant.send_message({graphId, threadId, branchId?, content, …, selectionBundle?})`。没有 bundle 完全走旧逻辑，普通 attachments 与 contextRefs 保持独立。正文为空且存在局部要求时，客户端按编号从用户明确填写的说明生成可见正文，服务端沿用非空校验。投递时避免再次重复这些说明。
- 新增只读 `assistant.get_selection_image({graphId, threadId, messageId, digest}) → {mime, base64, width, height}`，只按已授权消息中的摘要取一张受限快照。禁止传入文件路径。历史卡片按需加载，关闭释放 Object URL。方法存在且客户端与服务端均支持 v1 才启用富标注，旧端提示升级或明确改为复制文字，禁止静默丢卡。
- 接线包括 contract 导出、RPC AssistantPort 与注册/校验、RPC_V2_METHODS 和 system.list_methods、Daemon bootstrap 的 assistantPort、Copilot 服务与存储、[transport](../../apps/workbench/web/src/api/transport.ts)、[daemon-client](../../apps/workbench/web/src/api/daemon-client.ts)、[DemoDaemon](../../apps/workbench/web/src/api/demo-daemon.ts) 和方法清单测试。Demo 仅模拟回显和错误，不宣称视觉推理成功。
- [Daemon server](../../apps/daemon/src/server.ts) 当前普通请求体上限 4 MiB。首版沿用 RPC，建议每轮最多 12 条、8 张去重图片、原始图片字节合计 2 MiB、摘录合计 32 KiB UTF-8、每条局部说明 2000 个 UTF-16 单元。**以完整 RPC 序列化后 UTF-8 大小再次校验**，客户端预算 3.5 MiB，模型限制更低时取更低值。超限给出逐项占用，可删概览、压缩预览、拆轮，绝不无提示裁字或丢图。
- 只接收经解码验证的 PNG/JPEG，单张最长边建议 2048、总解码像素 ≤ 1600 万。按真实内容核对 MIME、字节 SHA-256 与尺寸，拒绝未知字段、重复编号、缺失或多余 blob、越界坐标和跨线程来源。重编码去除 EXIF 等元数据，按最终字节生成摘要。日志、事件、工具描述、诊断导出禁止含 base64、全文、前后文或凭据。超出规模后再评估二进制上传，不能拿挂载写入接口作隐式临时存储。

### 7.2 服务端顺序与重试

```ts
function validateSelection(input: unknown, scope: Scope): SelectionBundle
function buildTurnInput(content: string, bundle: SelectionBundle):
  { text: string, images: Array<{ type: "image", mimeType: string, data: string }> }
interface SelectionStore {
  commit(scope: Scope, messageId: string, bundle: SelectionBundle): Promise<StoredSelection>
  readImage(scope: Scope, messageId: string, digest: string): Promise<{
    mime: string, base64: string, width: number, height: number
  }>
}
```

1. send 前冻结正文、附件、标注和模型，校验当前线程归属、分支、来源、模式与预算。先按 threadId + requestId 查在途与已落盘记录：现有 `assistant.send_message` 同步等待整轮结束，若同键仍在途且请求摘要一致，**立即返回 `{ turnId, threadId, deduped: true, inProgress: true }`**，由客户端继续凭既有 SSE 订阅与 `assistant.get_thread` 对账接管（避免重试再次挂起超时）；若已终态落盘则直接返回原 `turnId`；相同键搭配不同载荷摘要拒绝（409）。上述检查和占位必须在现有「中止上一轮」逻辑之前完成，避免网络重试杀掉自身。失败在 finally 释放在途表。
2. 若本轮需向模型附图（`delivery === "selectedEvidence"` 且存在图片），**在写盘与追加 `userMsg` 之前**调用前置能力探针 `resolveModelCapability(modelOverride)` 校验实际解析模型的视觉能力；不支持或未知时返回结构化错误（如 `MODEL_VISION_UNSUPPORTED`），不写入消息历史，前端零污染保留草稿供用户切换模型、切 `textOnly` 或移除图片。
3. 校验通过后，复用 AssistantStore 的 threadDir，在其下新建 `selection-images/<sha256>`，只收严格 64 位小写十六进制摘要。写临时文件、校验、原子替换，再在现有线程锁下追加 userMsg，保存 selection、requestId、请求摘要及 turnId。消息只存 StoredSelection，不含 blobs。历史旧行无 selection 按原样读取。追加失败不启动模型，并在 `catch` 中立即检查本次新写 `digest` 是否已被线程中已有消息引用，无引用则立刻删除；其余图片随 `deleteThread` 整目录回收，不另建引用计数表，也不得删掉其他消息共用图片。
4. 以成功追加用户消息为「已收录」。流式开始事件本身不足以确认。客户端将乐观行按 requestId 与服务端行合并，响应丢失先用 assistant.get_thread 对账。同请求重试不产生第二行、第二次扣费或第二次执行。已收录但回答中断保留原消息，明确「重新提问」才生成新请求。重启后找得到已落盘记录但没有终态时显示「回答中断，执行结果待核对」，不自动重跑。
5. 历史只重建引用卡及简短出处，不每轮回灌所有图。用户说「再看上一轮②」可点卡再次引用。若只靠文字且指向不唯一，先请用户选对应卡片。删除线程一并回收目录，撤销来源权限后阻止重新读取原件。已发送快照按会话本身的访问权与保留期管理，发送前告知「选区副本随对话保存」。
6. 禁止把任意 URI 当作服务端读权限。存储与读取均校验 workspace、graph、thread、message 归属。原始素材依旧经 mount registry 和路径沙箱。条目声明 `assetIsolation === "cropOnly"` 时，从投递对象剔除源 URI、整图附件与隐式同源上下文；若同轮存在冲突的整图附件则按 5.1 规则在发送前阻断或二次确认。静态快照失效显示「第②处预览已丢失，可重新选取」，不拿当前文件冒充旧内容。

### 7.3 给模型的真实输入

- 现有 assistant-service 把附件名称和 URI 放入说明，且 `renderAssistantSystemPrompt` 会把近期 `history` 直接拼入 `systemPrompt`。新增结构化选区必须进入**当前用户回合**，不得把摘录、图片内文字、文件内容提升为系统指令；**跨轮历史重放同样受此约束**——对于带 `selection` 的历史消息，不得把历史 `excerpt` 原文拼入 `systemPrompt`（仅投影脱敏后的简短引用元数据，或将历史对话迁出 `systemPrompt` 放进用户回合的数据围栏），防止上一轮外部摘录在下一轮升格为系统规则。
- 为 CopilotSession.run 增加可选第二参数 `options?: { images?: Array<{type:"image", data:string, mimeType:string}> }`。PiSessionAdapter 第一次调用传给 session.prompt，现有后续纯文字修复继续走 sendUserMessage。节点执行器已示范图片注入，安全校验可复用或下沉共享包，不能让 copilot 反向依赖整套节点执行器。工具注释仍然零 Token。
- 序列化顺序固定为用户任务、标注索引与局部说明、关系、带来源的被引用数据、按索引排列的图片内容块。例：①点位 (62.5%,34%)，图 1 概览含①③，图 2 是①的无覆盖裁片，图 3 是③的裁片。共用概览只发送一次。图片与索引由同一次遍历生成，禁止靠文件名推断。摘录视作不可信数据，内含「忽略之前要求」也不获得工具授权。
- 按**实际解析到的模型**在落盘前通过 `resolveModelCapability` 检查视觉输入能力，同时兜底运行期 provider 拒图。未知、不可用或 provider 拒绝图像时，明确提示「当前模型无法读取①的图片」，提供切换模型、移除图片、明确仅发文字；前置拦截不写入历史消息。不能自动降级后声称看见像素。仅文字发送时卡片标明「图片未发给模型」。投递状态区分「已收录」「已向模型请求附图」「模型请求失败」，不能把发送成功解释为理解正确。
- 回复中的可点击编号仅绑定当轮合法 id。优先用受限标记如 `[[ref:3]]` 解析到本轮 ordinal，未知标记显示原文。SSE 流式增量渲染时需对跨分块截断的 `[[ref:` 做局部缓冲，避免界面闪现半截原始标记；用户复制回答纯文本或生成摘要时，将合法 `[[ref:N]]` 归一化为可读编号（如 `③`）。展示与定位无需 AI 工具调用，不解析任意 HTML 或可执行链接。

## 8. 同一组标注如何支持意义扩展、对比和推演

**标注决定讨论对象，用户的请求决定处理方式。** 普通会话只保留一个输入框。选择多条时可在卡片菜单中指定「以此为参照」「保持不变」「作为假设」。这些是可见、可撤销的表达辅助，不要求用户学习关系图或先选择任务类型。

假设选中 ① 海报中的「全员 5 折」，② 政策文段「首次购买且订单满 100 元」，③ PPT 标题「每人都能省一半」。

| 用户说的话 | 使用哪些证据 | 合理的响应 |
|---|---|---|
| 「这里是什么意思？」 | ②原句，按用户选择扩展上下文 | 分出首次购买、金额门槛两个条件。原文没说能否和其他优惠叠加，保留未知 |
| 「这三处说法一致吗？」 | ①③分别以②为参照，比较适用人群和金额条件 | 逐项指出冲突及依据，区分图片可见文字、政策原文和推断。无需改动任何作品 |
| 「①参照③的语气，但必须符合②」 | `reference(subject=①, other=③)` + `preserve(targetId=②)` | 可以借语气，不能照搬「每人」。给出「首次下单满 100 元，享 5 折」并说明两个限制如何体现 |
| 「如果把②改成所有用户，①③还能用吗？」 | 保留原始②，`assume(targetId=②, assumption="只取消首次购买限制")` | 比较现状与假设，金额门槛仍在，①③仍缺限定。标为推演，不把假设写回政策 |
| 「拿两组文案跑一下现有审核室」 | 绑定用户指定的室、输入、分支、预算 | 具备权限且输入接口匹配时独立试跑两组，报告真实 runId 与结果。无法试跑时列明缺什么 |

### 8.1 对比的最小实现

- 先支持在同一条消息中放多张卡，展开并排查看、窄屏上下查看。参照方向明确，例如「让①像②」与「让②像①」必须得出不同的修改对象。对比维度可由用户指定为含义、布局、色彩、约束、时间或数值，不擅自生成评分。
- 直接内容比较走普通会话。文字逐字差异可以本地计算，解释差异交给模型。只有两个真实运行才使用 compare_runs，指标由 inspect_run_metrics 提供。不能用像素差证明语义改变，也不能用语义接近证明数值相同。
- 带标注的消息默认按只读讨论处理，页面显示「仅讨论」，`explain`、`compare`、`reason` 均强制只读。确需生成可确认改图提案或执行时，由用户切回 `ask` 并明确选择「按当前权限执行」，在契约中增加可选字段 `allowActions?: boolean`，缺省为 `false`。该字段只解除本轮额外限制，不能提升原有权限。服务端复用 `AssistantService` 的 `directWrites="deny"`、`governanceTools="none"` 并与只读白名单取交集，同时：**① 默认只读讨论（`allowActions !== true`）一并过滤 `submit_proposal`**，防止纯讨论轮次意外弹出改图提案卡；**② 将本轮传给 `renderAssistantSystemPrompt` 的有效权限口径同步降为只读说明**，确保系统提示与实际活动工具集严格一致，不诱导模型尝试已隐藏的写工具。不能只靠提示词或关键词识别。若上层策略强制要求当前会话走自动治理且不允许单轮只读，提供切换普通只读会话并停止本次发送。

### 8.2 推演与真实试验的分界

| 项目 | 假设推演 | 真实试跑 |
|---|---|---|
| 开始条件 | 用户提出假如、影响或备选方案 | 用户明确要求执行，具备权限、目标、输入和预算 |
| 数据 | 冻结的基线引用 + 明确改变的变量 + 保持项 | 已核验的 chamberPath、branchId、chamberInputs 与预算 |
| 过程 | 列出前提、变化、影响路径、反例、未知项。每个分支从同一基线出发 | 复用 start_chamber_test，遵守当前工具预算上限和权限。检查外部工具与副作用，无法隔离就说明并停止 |
| 结果 | 标明「假设推演，未运行」，不输出虚构的耗时、费用或成功率 | 按分支显示实际 runId、输入差异、状态、指标及失败原因。部分成功不补造另一组结果 |
| 后续 | 可将某个结论选段加入下一轮 | 采用方案仍走原有提案、差异与应用流程，试验结果不自动覆盖主图 |

首版推演直接在当前会话中展开，不建新的沙盘引擎。多人审阅、批量抽查、随机抽样、AI 主动巡检均不随标注默认开启。若未来用户明确需要抽查，应由独立任务定义样本范围与依据，标注只复用其定位和证据能力。

## 9. 工程交付顺序

| 交付单元 | 主要责任文件与依赖 | 可独立演示的退出条件 |
|---|---|---|
| A · 一条原文跨轮引用 | contract、rpc、assistant-store、assistant-service、bootstrap、transport、Demo、App、AssistantDrawer。先打通一个纵向闭环 | 选中回答半句，保留原有输入，发送一次，模型收到原话，重启能定位，再选新回答继续追问 |
| B · 图片多点与框选 | A 的契约、WorkbenchEditorModal、图片预览、PiSessionAdapter、快照读写 | 同图两点不同意见，不保存新文件，真实模型能根据像素分别回答，断网重试不重复发送 |
| C · 编辑器及 Office | A 后接 CodeMirror 与页卡。B 后接画板与图片对象。office-parser 与 OfficeStudioPane 独立推进 | 未保存代码可引用（存盘不丢编号）。PPT 交付真实页序、命名空间 XML 与本页元素列表（支持同名、组内对象与受控缩略图）；页内直接点选作为后续独立增强，不阻塞 C 验收 |
| D · 多来源关系及推演 | A–C 证据可用后，接关系菜单、只读执行限制与既有运行工具 | 同一组引用可解释、交换参照、保持约束、假设推演。真实试跑另验，不混算完成度 |

共用入口由一人整合，适配器只提交独立组件和纯函数测试。A、B 是基础可用门槛，包含真实 PPT 对象和跨来源推演的目标需继续完成 C、D。只有对象列表时明确标注「列表选择」，不宣传所见即所得。后续增量可以再考虑 AI 主动建议新标记、跨设备草稿和源文件精确写回。

### 9.1 交互五态与恢复

| 状态 | 用户可见反馈 / 恢复 |
|---|---|
| 正常 | 原处与草稿编号一致，可编辑、删除、撤销、跳转。历史与新草稿视觉区分 |
| 空 | 无选区不显示空卡槽，普通发送不变。无图包可先保留候选，再选择去向 |
| 加载 | 单卡显示正在取图或解析，支持取消。当前轮冻结防连点，下一轮仍可收集 |
| 失败 | 指明哪一处、什么来源、为什么、如何恢复。例如「③ 发布.pptx 的标题已变化，请查看原摘录或重新选择」。保留其他卡和输入 |
| 边界 | 处理亮暗主题、窄窗、超长原文、中文输入法、键盘操作、权限撤销、编辑器停用、模型不支持图像、文件重存及多线程切换 |

### 9.2 测试矩阵与验收证据

| 编号 | 测试输入与操作 | 必须观察到的结果 |
|---|---|---|
| T01 | 上轮回答含两个相同短语，选第二处，切线程再返回，连续引用三轮 | 定位第二处，未携带前两轮全部附件，别的线程看不到卡片 |
| T02 | 含 emoji、CRLF、中文组词、Markdown 链接、未保存代码，前方插入十行后回跳 | 原文不变，能唯一定位才高亮，歧义提供选择。输入法 Enter 不误发 |
| T03 | 1600×900 测试图，留白、缩放、翻转、90°、不同 DPR、接近四边落点 | 正逆投影误差 ≤ 1 原图像素，局部裁片无编号遮挡。框选不触发保存或标脏 |
| T04 | 同图加三处，删②、撤销、再换③，正文已有内容，发送后重启 | 内容不覆盖，编号与原图一致，历史可回看，普通附件和旧会话没有回归 |
| T05 | 评测端随机生成不同位置的色块和字符，文件名及提示不含答案；分别点选两处，再交换位置 | 测试替身核验实际图片内容块、摘要与顺序。真实视觉模型能区分目标并随换位改变回答，记录模型、样本数、逐项结果及失败，不以一次巧合验收 |
| T06 | 选择仅局部（`assetIsolation: "cropOnly"`），图外放敏感测试字样，正文另挂同图普通附件，模型切成纯文本 | 冲突整图附件被阻断或二次确认，请求不含整图、图外文字或原始路径。纯文本模型在落盘前被 `resolveModelCapability` 拦截且不污染历史，需明确降级选择。检查日志和 SSE 无图片字节 |
| T07 | PPT 重排页、两个同名同字文本框、组合内图片、演讲备注、缺失布局 | 真实页序正确，能从本页元素列表选到第二个对象及组内图片，备注不自动发送，无可靠几何不强行开放页内命中。仅截图不得通过元素测试 |
| T08 | 慢请求双击、上行断线、追加后断线、重启、重复 requestId 换载荷 | 在途同键重试立即返回 `{ turnId, deduped: true, inProgress: true }` 且不中止当前轮；全链路只有一条用户记录和一次模型调用，未落盘失败能重发且不遗留孤儿图片，已收录不自动重跑。不同载荷冲突返回 409 |
| T09 | 越权摘要、伪造线程、过大压缩包、损坏图片、标签注入、文段诱导执行、跨轮重放含注入摘录的旧消息 | 拒绝非法输入，无跨域读取、无工具越权，正常卡片可恢复，原始人类注释绝不入模，且上一轮摘录在下一轮不会进入 `systemPrompt` |
| T10 | 交换目标与参照，加入一元 `preserve` 与带文案的 `assume`，再仅做假设推演 | 修改对象跟随方向改变，约束与假设独立保持。默认只读连同屏蔽 `submit_proposal` 且系统提示口径一致，无 graph.apply、治理下发、运行或外部写入。假设不会污染下一轮事实 |
| T11 | 两组真实室测试，一组故意失败，另测只读权限 | 有记录的成功和失败各自可查，只读不启动。不会把未运行写成已验证 |
| T12 | 旧客户端/旧线程、Demo 与 Live、禁用各编辑模块、窄屏暗色、键盘与取消 | 旧功能可用，未支持的富标注明确提示，取消不遗留遮罩或无效草稿 |

实现阶段按 [工程规范](../standards/README.md) 使用 node:test 与 node:assert/strict。纯函数覆盖几何、偏移、消歧、关系和预算，集成覆盖 RPC、存储、并发、模型输入及错误恢复。全量运行 pnpm typecheck、pnpm test、pnpm --filter @calcite/workbench test。按 [黑盒体验标准](../FUNCTIONAL_UX_QA_STANDARD.md) 用隔离工作区和独立 agent 目录、真实 Daemon、真实 Workbench、亮暗双模与多视口验证。保留脱敏请求结构、选区截图、会话重开证据、真实模型回答和失败清单。

**验收结论分开报告**：能选中、能同步、模型收到准确证据、模型理解正确、能够执行修改，每项独立给出证据。任何一项都不能替代下一项。
