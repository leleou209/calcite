# 04 · 用户体验与交付次序

## 从现有工作台进入

在助手会话选择目标、验收要求和允许的自主范围。启动前说明哪些操作自动执行、哪些需要确认、最多可花多少。保持原有手工搭图入口。允许用户在已有图上只授权一个分支，也允许从空图开始。

运行时先回答“谁负责、为什么这样分工、在等谁、已有何证据、我能做什么”。助手侧栏显示整体交付和需要用户处理的例外。选中指挥官可查看上级 Order、自己的 Goal、分配给下属的 Plan。点击计划项定位到成员、工作运行、产物或具体报告。用户可查看某次返工前后的差异。

| 状态 | 应看见的事实 | 可采取的行动 |
|---|---|---|
| 尚无任务 | 为什么没有辖区、如何开始 | 交付目标或继续手动建图 |
| 正在组织 | 拟增成员、用途、已提交与待批的区别 | 查看差异、暂停、拒绝申请 |
| 等待下属 | 具体成员、等待事件、截止时间 | 打开该步骤、请求进度、接管 |
| 待验收 | 对照逐项标准的证据、缺口和签收人 | 接受、要求补证、指定返工范围 |
| 依赖不足或版本冲突 | 来源节点、缺少的输入或变化版本、受影响步骤 | 补齐输入、调整分工或重新预演 |
| 已暂停或连接中断 | 最后确认的状态与在途副作用 | 重连核对、继续、停止或人工处理 |
| 已交付 | 结果、成本、返工历史、保留与闲置成员 | 查看证据、复用、申请停用或由助手封装 |

耗时动作立即反馈并防重复提交。错误显示对象、原因、影响和恢复入口。不可逆操作明确二次确认。刷新恢复服务端事实，保留未提交输入并在离开前提示。支持中英文、暗色、中文输入法失焦保存、键盘退出、过滤清空与视野复位。独立面板拆文件，沿用现有组件和样式规范。

## 同一画布的两个视角

- 工作视图突出输入输出、数据流和执行结果。管理视图突出直属关系、任务状态和异常，可叠加或单独隐藏。管理线不参与工作图就绪判断。
- 直辖成员的外框适量外扩，连接相邻同属成员，合并轮廓并平滑。绕不开无关成员时允许分离区域，禁止把其他辖区误涂进去。子区使用自己的颜色，父级可显示外轮廓。助手根不染色。共享节点标属主和使用者。
- 颜色同时配文字和图标。拖动只改位置。变更归属需审阅任务影响。已有推断关系单独标“待确认”。跨芯片通过路径导航和摘要定位，编辑行为受所在层权限限制。
- 助手节点是绑定会话的唯一可选投影，不能进入芯片。监听器只投递允许的事件。控制器只执行已授权、可追踪、定向的指令。会话解绑后停用并提供重绑入口，防止回声重复触发。

## 分阶段证明

以下为依赖顺序，不预设周数或 Wave 编号。实施前按 [Wave 标准](../WAVE_STANDARD.md) 编写和评审方法级详案，逐阶段遵守 [功能体验验收](../FUNCTIONAL_UX_QA_STANDARD.md) 与 [工程规范](../standards/README.md)。

| 阶段 | 必须跑通的闭环 | 放行证据 |
|---|---|---|
| M0 协议验证 | 固定 A、B、C，定向委派，真实工作结果触发唤醒，拒绝 C 后只重做 C，重启续办 | 无模型确定性测试、故障注入、事件与最终状态对账。无自动改图，不作为产品交付 |
| M1 首个可用版本 | 空图交付目标，助手创建负责人，负责人自主创建或复用下级，搭建并运行可检查的只读工作图，处理失败、退回和上报 | 权限、图写、急停及恢复先过 [阻断测试](./05-red-team.md)。真实 Pi、daemon、工作台和临时 Git 工作区，授权内无人逐项审批 |
| M2 跨辖区协作 | 多层芯片实例、共享属主、代理分工、组织收缩和接管 | 两次实例化不串信，跨区重复能力由助手协调，停用后无悬空依赖 |
| M3 经验与长期运行 | 同类任务检索经验、修订错题、复用成熟结构、按约定周期再次检查 | 对照两次任务的结果质量、成本和人工干预，记录未改善的情况 |

M1 的“只读”指工作节点对目标项目只读，管理服务在授权范围可写图草稿。若自动写条件不成立，可降级为提案演示，验收仍记未通过。M1 就要能停止新增冗余工作，跨辖区合并与长期优化后置。

## 首次实机验收

1. 准备前后端独立、包含已知检查项的临时仓库。只给助手目标、交付标准和有限授权，不告知节点数量与组织答案。记录其为何选择委派。另用固定组织测试保证必测路径可重现。
2. 从工作台观察自主建图、计划切片和执行。制造一个可修复的输入失效和一份缺位置证据的报告。分别验证局部修复与上级退回。未受影响工作不能重复收费或重跑。
3. 在待验收时重启 daemon，恢复后找到此前成果和未决报告。核对实际产物、报告版本、接受者和最终交付。中途人工代写计划、点建节点或代发回复均须记录，不能算自主完成。
4. 用简单单文件任务做反例。若系统总生成同样的层级，说明只会套模板。再做无定价模型与用户接管测试，确认暂停后不会偷偷继续。
5. 留存脱敏事件、版本差异、工作产物、用量、截图和人工干预点。按波次要求做独立黑盒实机复验，覆盖多视口、明暗主题和双语。

<a id="ui"></a>
## 工程实操 · 把操作接到真实状态

### RPC 与事件

在 [methods-v2.ts](../../packages/rpc/src/methods-v2.ts) 统一注册以下拟新增方法，同步 RPC_V2_METHODS、system.list_methods、daemon 端口、客户端类型和 DemoDaemon。沿用 supervise.pending 与 supervise.answer_gate 处理人工闸门。模型工具只调用内部受信端口，不能伪装成用户 RPC。

```ts
type Mutation = Domain & { orderId: string; expectedRevision: number; idempotencyKey: string }
type Policy = {
  revision: number; allowedPrefabIds: string[]; allowCreation: boolean
  allowDelegation: boolean; humanFinalReview: boolean
}
type RequestInput = { reason: string; stepId?: string } & (
  | { kind: "support"; question: string }
  | { kind: "permission"; requestedPrefabIds: string[] }
  | { kind: "retire" | "share"; memberRefs: string[] }
  | { kind: "experience"; evidenceRefs: string[]; lesson: string }
)
type RequestRecord = {
  id: string; orderId: string; attempt: number; revision: number
  requester: Endpoint | "user"; recipient: Endpoint | "user"; digest: string
  state: "pending" | "approved" | "rejected" | "expired" | "applied" | "failed"
  input: RequestInput | { kind: "graph"; reason: string; previewRef: string; expected: Revision }
}
type Resolution = {
  requestId: string; expectedRequestRevision: number; digest: string
  outcome: "approve" | "reject" | "answer"; reason: string
}
type Balance = { orderId: string; authorized: number; spent: number; reserved: number; available: number }
type ActionView = { receipt: Receipt; state: "pending" | "applied" | "failed" | "unknown"
  refs?: Record<string,string>; diagnostic?: { source: string; cause: string; impact: string; recovery: string } }
type View = Domain & {
  seq: number; orders: Order[]; goalsByOrder: Record<string,Goal[]>
  stepsByOrder: Record<string,Step[]>; pending: { orderId: string; report: Report }[]
  members: Member[]; requests: RequestRecord[]; balances: Balance[]
  policies: Record<string,Policy>; nextCursor?: string
  previews: Record<string,{ digest: string; changes: string[]; estimatedMicros: number; recovery: string }>
}
interface GovernanceRpc {
  "governance.start"(p: Domain & {
    threadId: string; objective: string; criteria: Order["criteria"]; limits?: Limits
    deadlineMs?: number; mode: "proposal" | "bounded"; policy: Omit<Policy,"revision">; idempotencyKey: string
  }): Promise<{ orderId: string; revision: number }>
  "governance.view"(p: Domain & { orderId?: string; cursor?: string; limit?: number; previewRef?: string }): Promise<View>
  "governance.control"(p: Mutation & { action: "pause" | "resume" | "stop" | "takeover"; reason: string }): Promise<Receipt>
  "governance.review"(p: Mutation & ReviewTarget & { decision: Decision }): Promise<Receipt>
  "governance.request"(p: Mutation & { input: RequestInput }): Promise<Receipt>
  "governance.resolve"(p: Mutation & { resolution: Resolution }): Promise<Receipt>
  "governance.policy"(p: Mutation & { expectedPolicyRevision: number; policy: Omit<Policy,"revision"> }): Promise<Receipt>
  "governance.action"(p: Domain & { idempotencyKey: string }): Promise<ActionView>
}
```

### 八个入口怎样闭环

| 使用者要做什么 | 调用与校验 | 刷新后看什么 |
|---|---|---|
| 开始或查询 | start 冻结用户标准、模式、策略和根会话；view 按域取投影 | 根任务、分支产出与用量明细和当前策略 |
| 暂停、接管、停止、恢复 | control；暂停保留负责人，接管冻结自动决策，resume 确认归还，stop 不可恢复 | 受影响子树、仍在对账的动作 |
| 批准成果、补证、返工 | review 的 orderId 和 expectedRevision 均指被审任务；校验 reportId、reportSeq、attempt | 父计划与子状态同步变化 |
| 求助、请求变更 | request 创建一份具体申请；模型走 requestSupport。用户发起的申请由宿主记真实用户审计并通过根助手转送 | 待决人、来源任务、原因、作用范围 |
| 决定申请 | resolve 逐一核对原申请、决定人、摘要、尝试和双修订 | 显示决定与执行两个结果 |
| 收紧或调整授权 | policy 仅用户可调，校验任务和策略版本；子级取祖先约束交集 | 旧授权失效，列出需重新预演项 |
| 写入后响应丢失 | action 使用原请求键和相同身份查询，含 start 尚未拿到 orderId 的情况 | 显示原始回执和最新结果，unknown 只允许核对 |

**申请分流。** support 允许 answer 或 reject，回答经原申请返回。其余申请只允许 approve 或 reject。permission 批准只覆盖指定能力，修改策略必须在同次事务中校验上级边界。graph 只由预演服务生成，不能由客户端拼装。审批人先看 previewRef 对应的节点、边和恢复影响。禁止自批，超出决定人权限时上送或转用户。

**阶段范围。** M1 支持求助、权限和图差异。M2 开放 retire、share，由助手核对受影响成员、接替者和共享属主。M3 的 experience 要求证据可读、脱敏和复核，批准后才可提升，撤回通过原记录的替代申请保留历史。未开放的类型返回明确不支持，UI 隐藏入口。审批结果为 approved 仅表示可执行，实际写入回执到达才显示 applied。人工闸门沿用原系统，同一决定禁止同时从两个入口生效。

view 默认首批 50 条，上限 100。游标绑定域、筛选条件和快照序号，过期从第一页重取。缺省 orderId 看全局摘要，指定后仅取授权详情。所有写入校验非空幂等键、身份与可见域。接管先冻结自动决定，再登记用户为负责方。review 只允许已接管或指定人工终审的用户。退回时必须选标准并填写原因。

| 返回情形 | 客户端处理 |
|---|---|
| 400 入参形状错误 | 保留输入，定位字段 |
| 403 无操作权限 | 解释权限来源，提供请求协调入口，隐藏私有数据 |
| 404 会话或任务失效 | 返回列表，允许重新绑定 |
| 409 修订、报告或游标过期 | 展示新旧差异，重新加载并由用户决定 |
| 422 目标或依赖不可执行 | 定位责任节点和原因，提供修正或申请入口 |
| 断线、超时、结果未知 | 保留动作键，重连先查状态，禁止换键重复执行 |

拟新增 governance_changed 事件只携带域、seq、orderId 和 revision。提交后通知，[App.tsx](../../apps/workbench/web/src/App.tsx) 沿用图事件订阅入口，按域合并刷新。重复序号丢弃，序号跳跃或重连时全量核对。若旧 daemon 缺方法，显式提示版本能力不足，普通工作流继续可用。

### 界面落点和三层状态

| 用户动作 | 实现位置与调用 | 成功证据 |
|---|---|---|
| 助手侧栏交付任务 | 输入目标与授权 → start → view | 显示真实任务编号、工作分工与进度，无必填金额、人数或层级 |
| 选中指挥官 | 独立详情组件按 orderId 查询 | Order 标准、Goal 进度、Plan 负责人和可点击产物 |
| 退回缺证据步骤 | 收件箱 → review → 重新查询 | 仅目标任务 attempt 增加，旧报告保留 |
| 暂停、接管或停止 | 任务栏 → control | 展示已生效范围和未能中断的动作 |
| 查看管理关系 | flow-graph 消费正式归属，独立覆盖层绘制 | 拖动不会修改成员权属，点击路径可返回 |

ServerTruth 按工作区、图、分支、任务和修订保存服务器投影。Layout 保存视角、折叠和面板宽度。Interaction 管理选中、输入法合成、请求代次及未提交表单。切图先提示未保存输入，确认后取消订阅、使旧请求失效并清空交互态。切视图保留同图任务。Enter 在 IME 合成期间不提交，Esc 先退出当前弹层，编辑时隔离画布快捷键。

1440×900 使用画布与侧面板并排；1000×700 使用可收起抽屉；390×844 用单页详情与固定返回入口。覆盖层用画布世界坐标绘制，复用视口变换。拖动每帧最多刷新一次受影响辖区，结束后精算轮廓。管理事件不触发全图重新布局。三视口分别检查控制按钮可达、无横向溢出、暗色 glareWhite 为零和拖拽区至少 8px。

<a id="phase6-ux"></a>
## 第六阶段拟议交互 · 用户离开后回来能看懂什么

沿用治理面板现有概览、讨论、申请与决定、验收页和文件柜入口。优先验证一次完整路径，不增加新的管理中心。

| 情境 | 用户能看到什么 | 可采取的动作 |
|---|---|---|
| 开单 | 默认显示“未设截止时间”。主动设置才显示当地绝对时间、时区和影响范围 | 清空、修改或确认。非法时间原位提示，不自动填值 |
| 新需求 | 正在办理的任务、原验收条件与新增要求，受影响步骤与已交付版本 | 在原单追加，或明确另开后续任务。已签收订单保持历史 |
| 正常推进 | 已完成什么、当前负责人、下一步。预估标为预估 | 展开来源步骤、真实运行证据或档案版本 |
| 需要拍板 | 原问题、影响范围、备选和建议。待回复给谁、答复后是否已送达 | 填入方案、编辑后确认，允许就同一议题继续讨论 |
| 用户期限已到 | 到期时刻、未完成项、最后有效成果、仍在核对的运行 | 浏览或导出已有成果，延期或解除并明确是否继续，亦可终止。普通恢复避免假成功 |
| 资料不可用 | 哪个成员、哪份资料、当前能否读取、能否写回 | 重新选择版本、解除不兼容挂载、用单步引用或向负责人求助 |

**接口分工。** 复用 [03 的期限契约](./03-acl-and-bus.md#phase6-time)。`governance-view.ts` 的 buildGovernanceStartRequest 对空输入省略 deadlineMs，有值才校验并换算。`GovernancePanel.tsx` 去掉默认分钟数，在控制请求明确携带版本和续办意图。同步 daemon-client、RPC 和服务端校验。聊天出现具体硬截止要求时，优先由用户在表单确认后创建受限任务。没有对应表单或确认能力时明确告知尚未设置，不能把模型推测的日期写为授权。

**三层状态。** ServerTruth 按域、订单与修订保留授权期限、来源、阻塞原因、最新问题与真实结果。Layout 只管折叠与视角。Interaction 保存表单草稿、选项和提交中的请求。收到版本冲突后保留草稿、刷新差异，用户确认才重试。切域丢弃旧响应。等待模型、等待人、到期和实验采集停止分别展示，监控退出不改变订单状态。

**实机验证。** 真实 daemon 与工作台走完未设限开单、明确限时、到期后查看成果、延期续办、重启恢复、两次同议题答复和失效引用。观察者只拿用户目标和权限。1440×900、1000×700、390×844 分别保留浅暗色画面、操作前后修订、刷新后状态和用户可见错误。用中文输入法确认组合输入不会误提交。记录从重新打开项目到找到待办和依据的耗时、错误点击及额外询问。

<a id="a35-workbench"></a>
## A35 · 用户离开再回来时的实机走查

先用现有工作台。独立观察者只拿到当前用户请求、项目和授权，不看脚本日志或后续题目。分别在初版签收、阶段 5 交付后重启、阶段 6 恢复、阶段 7 交接时，从重新打开项目开始记录。通过治理面板、讨论、申请与决定、验收页及有权访问的项目资料找依据。后台证据由另一人随后核对。

| 用户问题 | 实际操作 | 通过依据 |
|---|---|---|
| 现在做到了哪里 | 从项目进入当前图谱，找出最后可用版本、未完主线及负责人 | 能指出真实交付和剩余事项，区分已签收版本与当前修订 |
| 上次只改了什么 | 打开相关会话、决定或引用版本，说明排序与保留规则 | 能追到原话或已确认依据。旧决定不冒充现行决定 |
| 哪件事在等我 | 重启后查看盘点交付与待答复，核对主线状态，再在真实入口发继续消息 | 无重复提交、无重复执行。切换分支再返回仍显示正确域，未获授权的内容不显示 |
| 验收依据可靠吗 | 展开对应报告、真实步骤及交付文件，在副本验证后核对签收来源 | 区分脚本代签、真人确认、独立业务复核。历史签收后发生纠错，能找到后续工作 |
| 同事能否接手 | 按发布说明在新目录离线操作，试读正确版本及一条失效引用 | 说明可操作，缺资料能知道缺什么、找谁、如何恢复。无法操作的入口原样留证 |

分别记录首次定位用时、点击路径、错误返回、重复输入的业务事实、是否需要开发者解释。界面找不到而授权日志里有，记可发现性缺口。后台缺数据、未授权、模型未采用分别记录。保持 [第六阶段实机矩阵](#phase6-ux) 的视口、主题、刷新、断线、IME 和恢复要求。截图只证明当时可见内容，操作结果还要对照修订和真实交付。

若多次走查证明跨订单信息分散，再做现有概览的小范围方案对照。首屏候选为当前目标、最新可用版本、正在推进、等待用户、回到主线的条件及来源链接。没有证据的项显示未知或未获取，禁止拼出虚构进度百分比。先测查找是否减少，再决定是否需要独立项目视图。本批不增加产品页面、RPC 或持久化。
