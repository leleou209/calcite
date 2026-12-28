# 03 · 调度、投递与权限

## 1. 一条命令怎样被兑现

任务从 issued 到 running，再到 awaiting_review。上级 accept 才进入 accepted。返工沿用 orderId，attempt 加一，保留原报告和理由。新任务即使文字相同也使用新 id。cancelled 和 superseded 终止旧任务，任何迟到回执均不得恢复它。暂停、等待资源和阻塞单独标记，保留恢复位置。

| 事件 | 状态变化 | 唤醒谁 |
|---|---|---|
| 下达 Order | 冻结要求、关联父计划项 | 指定直属指挥官 |
| 收到投递回执 | 标记已送达 | 无需模型 |
| 工作完成或失败 | 记录 run、版本、产物或诊断 | 图内正常推进。需要评审、求助或变更计划时交给步骤负责人 |
| 进度报告 | 更新可见摘要，不解除依赖 | 无需模型。另有明确求助或异常待办时按该事项处理 |
| 请求支持 | 保留阻塞原因和可选方案 | 有决定权的直属上级 |
| 最终报告 | 校验必做项与证据后进入待验收 | 指定上级或助手根 |
| 接受、补证、返工 | 接受解除依赖；补证保留本次尝试并提交新版报告；返工开下一次尝试 | 受影响的上下级 |
| 指定期限到达或无法继续推进 | 暂停新增工作，列出恢复条件 | 负责人，必要时逐级升级 |

投递回执、读过消息和认可成果有三个独立含义。只允许上级对当前 attempt 的最新待审报告做一次有效决定。补证请求使旧报告失去可验收资格。模型回复中的 done、普通输入中的 order 标签或助手代理转发的文本均没有决定权。人工终审走现有闸门。

## 2. 寻址与可靠性

```ts
type Envelope<T> = {
  id: string
  from: Endpoint | (Domain & { kind: "system"; actionId: string })
  to: Endpoint
  orderId: string
  attempt: number
  parentOrderId?: string
  planStepId?: string
  causationId?: string
  runId?: string
  idempotencyKey: string
  payload: T
}
```

Endpoint 见 [01](./01-scope-kernel.md)。报告用 Report.id 和 Report.seq，审阅请求对应 reportId 和 reportSeq。系统事件由受信适配器关联动作后投递，工作结果必须携带 runId。未建任务的用户输入由助手入口先建立任务。

1. 在同一工作区分支内以事务记录任务修订、已消费事件、计划变化和待发动作。可用一条完整提交记录恢复所有投影。多个独立 JSON 文件逐个 rename 不能保证整体一致。损坏时定位最后有效提交，隔离受影响任务并暴露恢复入口。
2. 按收件地址维护待办和消费位置。允许重复投递，业务效果按动作键去重。同键不同内容拒绝。一个父任务的同一步骤同一目标最多一个活跃委派。即使只向模型注入摘要，也不能丢掉第九条待办。超时升级，未决报告不能随 TTL 删除。
3. 同一指挥官会话同一时刻只执行一轮。按 orderId 隔离上下文和进度，换单不能覆盖旧单。唤醒合并后读最新状态，续租失败的旧执行者不得提交。事件、就绪步骤或登记期限触发调度检查。按[决定事项](#decision-wake)判断是否需要恢复模型。
4. 图提交、启动运行、调用外部工具分别持久化意图和回执。重启先查既有幂等记录或关联 run。结果未知的非幂等操作转人工核对，不能盲目重发。崩溃后只重建未完成动作，历史接受决定不重复执行。
5. 等待下属时释放 Pi 回合和工作执行槽。管理调度在一次工作 run 外存活，不能让父 run 持有同图写锁等待子 run。并发规划可行，实际执行遵守现有图锁、文件隔离和并发限制。

## 3. 谁可以提交什么

| 操作 | 默认处理 |
|---|---|
| 读辖区、改自己的 Goal、发布计划 | 核对任务归属和修订，过滤私有内容 |
| 创建普通节点或子指挥官 | 仅授权任务内的预制件白名单，服务端生成身份、权限和直属关系 |
| 接线、配置、执行 | 检查两端、实际依赖闭包、可变字段与生效工具能力，禁止借依赖触发未授权写入 |
| 修改子指挥官的直属成员 | 拒绝，改为向该指挥官下达要求 |
| 跨辖区协调、停用在用成员 | 请求上级处理；涉及用户权限必须交用户 |
| 改管理身份、共享关系、封装或发布 | 指挥官不可执行；助手按用户授权走专门动作 |
| 硬删除、不可逆外部写 | 禁止自动执行，沿用项目既有确认和权限规则 |

可信身份来自 daemon 注册的任务、会话、执行租约及实例绑定。RPC 不接受自报 actor。审批只允许批准者有权批准的具体差异。用户身份、助手会话和普通模型调用必须可区分。调用方能取得等价全权入口时，关闭该环境的自动写，不能仅凭提示词或同一用户的本机凭据宣称隔离成立。

## 4. 建图、执行和恢复的边界

- 先构造受限意图。对预制件展开后的实际配置、工具、脚本、路径、嵌套图、共享引用和副作用检查。禁止通过通用 patch、导入或隐式默认值扩大权限。
- 预演返回结构差异、原因、受影响成员、成本和恢复方式。超出自动范围的合法申请才进入提案。明确越权直接拒绝。提案绑定基线版本、minorSeq、拓扑哈希、权限摘要和操作摘要。
- 提交在同一根图写锁内复读并复验全部条件，复诊完整权威树。冲突返回 409，保留意图供重新预演，禁止静默覆盖。对 [编辑与封装草稿](../../apps/daemon/src/run-controller.ts) 中直接 commitMinor 的路径、导入、克隆、恢复和旧客户端逐项验证，不能只在工具层检查。
- 执行请求携带期望版本和计划项。版本不符不启动。已启动批次使用原快照。新版本结果按实际依赖决定是否适用，过期结果只归档。撤回图变化不代表已经撤销文件和外部副作用。
- 成功、拒绝、批准、执行和撤销都记录来源、代理关系、任务、版本、摘要、原因和结果。审计不可写时禁止新自动写，已提交动作进入对账。不得记录凭据或完整私有上下文。

## 5. 资源与停机

默认订单不设金额或 Token 配额，不创建父子资金账户。开单、委派、运行、验收、返工和恢复均不需要金额、报价、余额或追加审批。调度器按实际可用执行槽安排就绪工作，释放后继续。组织规模、层级和分工由指挥官结合任务选择。未指定期限时不生成业务截止时间。宿主请求超时、模型上下文容量和租约仅作用于相应技术环节。

用户主动声明的限制由宿主在相应边界执行，不分摊给下级。不能兑现时明确说明，不静默取消原授权条件。旧版有额度的在途任务保留原约定和日志，禁止重启时擅自改成不限额。新单不填限制即走默认路径，禁止填入巨大假余额或暗设固定层数、人数、回合数。

暂停阻止新派发和提交，展示已启动动作如何收尾。紧急停止撤销租约、请求取消在途工作并标出无法中断的副作用。恢复前复查身份、版本、授权和未决动作。普通模式与旧记录保留可读性，旧文本报告只作历史参考，不自动转成命令或验收。

<a id="dispatch"></a>
## 6. 工程实操 · 状态提交和唤醒

```ts
type Limits = {
  // 仅显式授权条件，缺省不生成。金额条件只由根宿主处理。
  costMicros?: number; maxNodes?: number; maxDepth?: number; parallelism?: number
  maxAttempts?: number; maxIdleTurns?: number
}
type Decision = { kind: "accept" } | { kind: "supplement" | "rework"; reason: string; criterionIds: string[] }
type Trigger =
  | { kind: "message"; envelopeId: string }
  | { kind: "run"; runId: string; actionId: string }
  | { kind: "deadline"; dueMs: number }
  | { kind: "continue"; revision: number }
type Claim = { ctx: TurnContext; triggers: Trigger[]; expiresMs: number }
interface GovernanceStore {
  claimReady(nowMs: number, limit: number): Promise<Claim[]>
  commit(actor: CommitActor, change: Change): Promise<Receipt>
  lookup(actor: CommitActor, domain: Domain, actionId: string): Promise<Receipt | undefined>
  release(ctx: TurnContext, reason: "wait" | "yield" | "failed"): Promise<void>
  recover(nowMs: number): Promise<void>
}
type CommitActor =
  | { kind: "turn"; ctx: TurnContext }
  | { kind: "user"; sessionRef: string }
  | { kind: "system"; causeId: string }
type OrderWrite = {
  expectedRevision: number | null
  order: Order; goals: Goal[]; steps: Step[]
  idleTurns?: number
  wait?: { stepIds: string[]; untilMs?: number }
}
type Effect = { effectId: string; orderId: string; attempt: number } & (
  | { kind: "graph"; batch: ScopeBatch }
  | { kind: "run"; request: ManagedRun }
)
type EffectResult = { effectId: string } & (
  | { state: "committed"; ref: string; digest: string }
  | { state: "failed" | "unknown"; reason: string }
)
type Ruling = { target: ReviewTarget; decision: Decision }
type Mail = Envelope<Order | Report | Ruling | RequestRecord | Resolution | Trigger>
type Change = Domain & {
  actionId: string; requestHash: string; primaryOrderId: string
  writes: OrderWrite[]; reports: Report[]; rulings: Ruling[]
  requests: RequestRecord[]; resolutions: Resolution[]
  policies: { orderId: string; expectedRevision: number | null; policy: Policy }[]
  consumedIds: string[]; outgoing: Mail[]
  effects: Effect[]; results: EffectResult[]; auditRef: string; receipt: Receipt
}
```

Change 仅由领域状态转换生成。CommitActor 从宿主会话或已登记的运行事件派生，禁止客户端传入。attempt 从 1 开始，顶层深度为 1。旧版账本事件按原版本解码，保留重放能力。

<a id="transaction"></a>
### 6.0 一次提交可以改变多张订单

同一根图和分支共用一个串行提交队列。任务和事件按域隔离。一次提交的所有变化进入一条记录，不允许逐张订单分别落盘。以下顺序也是失败判据。

1. 验证主体及域，按稳定主体、域、actionId 查询去重表。requestHash 对规范化业务请求取摘要，不含新生成的 id、租约和时间。已成功的同键同内容返回原回执，不能因版本已前进误判为冲突。同键异内容拒绝。
2. 对新写校验授权与租约。每个 orderId 在 writes 中唯一。expectedRevision 为 null 仅能新建且 revision 为 1，更新要求旧版吻合且新版恰加 1。父子关系、尝试、计划项、报告引用和申请版本按整批候选状态校验。receipt.revision 指 primaryOrderId 提交后的版本。
3. 校验子任务、父步骤与接收者的一致性；同一有效委派只能关联一个子单。调用统计缺失不影响业务提交。
4. 校验收件地址、消费消息的归属和动作键。先完成日志同步，再发布内存投影、通知收件方并返回回执。任何前置失败都不生成可见子单或可派发动作。同步结果不明确时冻结写入，恢复后按键对账。拒绝诊断可另记审计，不能把拒绝当作业务提交。
5. 外部动作在提交后领取。effectId 是稳定执行键，分别等于 batch.actionId 或 request.actionId。一次事务可有多个不同 effectId。回填使用独立 actionId，按 effectId 唯一关联结果。unknown 仅允许查询和人工对账；有确定未启动证据才可重派。不能因查不到回执就推断从未执行。

**可手算的回归样例。** A 第 7 版派发 p3 给 C。一次提交包含 A 7→8、C 新建为 1、p3 绑定 C、给 C 的一封信和一个回执。重放同一请求后 A 仍为 8，C 仍只有一个，信不重复。并发改派使用旧版本应冲突。

**验收竞争。** 接受子报告时同批更新子终态、父步骤和后继通知；根单由助手或指定用户签收，无虚构父单。返工保留旧证据。补证使 activeReportId 失效，提交新版后再设置。并发签收与返工只能成功一次。停止时先冻结根任务的派发权限，再分批取消后代；领取和提交都检查祖先冻结状态。

### 6.1 先验证单写日志的恢复能力

M0 候选实现按工作区隔离，在 .calcite/governance/v1 下以根图和分支的安全编码建立日志。每个任务域仅允许一个 daemon 写入，第二个写者无法取得排他权时停止自动运行。每次提交一条有长度、序号、前序摘要、请求摘要和校验值的完整记录，包含状态变化、消费位置、租约、动作意图、审计和待发送事件。串行校验预期修订与租约后写入并同步到磁盘，再返回成功。消费、发件与去重索引从提交记录重建。

恢复从最后校验通过的检查点顺序重放。检查点用临时文件同步后替换，未验证前保留原日志。遇到残尾或校验失败保留现场、停止该域派发并提示具体偏移与恢复动作。不能直接跳过。若不能证明排他、崩溃恢复和跨任务状态一致，阻断 M1，改用事务存储复跑同一测试。日志不包含模型凭据或完整工作文件。

<a id="decision-wake"></a>
### 6.2 调度检查与模型唤醒

**重构期增补。** 区分事件到达、调度检查、恢复 Pi 回合、模型请求、工具执行。一次调度检查可以完成零到多项确定动作。一个 Pi 回合可以包含多次请求。保留第六阶段多轮汇报与升级的语义。

```text
事件提交成功 → 通知队列，同时登记最近的有效期限
按到期时间、入队序号稳定排序，跨根任务轮转
排除终态、暂停、已有有效租约的任务
在可用并发数内合并同一任务的待办，原子领取并递增租约代号
读最新状态 → 核对回执与控制命令 → 执行已获准且满足条件的确定动作
仍需判断 → 核对模型可用性 → 汇集当前未决项和新增证据 → 恢复 Pi 回合
每个有副作用的工具先落意图，外部执行后登记回执
按实际处理的消息提交消费结果，未处理项保留
有新就绪动作或尚未处理的决定事项时，唯一入队 continue(orderId, attempt, revision)
否则登记等待条件和可选超时，释放租约，停止模型调用
```

仅 waiting 可被所等事件解除。暂停和人工阻塞须对应决定才能解除。会话有新用户输入时延后该线程的自动回合。租约续期用代号比较，超时先核对未决动作。领取后才到达的事件不可随本轮批量确认。无进展只看新证据、实际动作结果或有效步骤变化，重复改写计划文本不重置计数。持续失败且无替代动作时指出缺口并求助。

**哪些事情不等。** 用户暂停、撤销、接管直接进入控制路径。新要求先核对对待发动作的影响。求助、提案、待批里程碑、上级答复与最终报告及时通知有决定权者。同一域、同一收件人、同一订单与尝试中已经就绪的待办可合并呈现，每个线程仍分别确认。没有为了合并而强制等待的时间窗。多个子单中只有一项需要立即帮助时先处理该项。

**哪些事情可以继续。** [预先安排](./02-capability-diffusion.md#decision-brief)的动作由宿主以当前租约重新校验，按稳定动作标识查回执，再经原派发入口执行。缺少授权就保留待决定事项。状态未变的轮询、同一进度重投、重复查看回执均不产生新模型请求。重启时从未决项恢复，不能依赖进程中的唤醒标志。

**服务明确拒绝时。** 按[共享服务状态](../unitization-refactor/05-models-accounts-network-and-tools.md#model-availability)保留待办并释放占用，退出本次自动续办。相同拒绝不能反复生成订单修订、向同一受阻模型逐级求助或通过换线程重新请求。用户可查看原因与已完成成果。恢复时只处理仍有效的事项。

### 6.3 关键转移与竞态裁决

| 前态和动作 | 原子效果 | 失败处理 |
|---|---|---|
| issued 首次领取 | 置 running、分配会话、记录当前尝试 | 重复领取返回已有状态 |
| running 委派 | 新子单、父步骤关联、待发事件同批提交 | 关联失败不发信，其他步骤继续 |
| running 最终报告 | 分配报告序号，置 awaiting_review 并唤醒唯一上级 | 缺证据保留 running，指出缺哪条 |
| awaiting_review 补证 | 旧报告封存，恢复 running，attempt 不变 | 旧决定返回冲突 |
| awaiting_review 返工 | attempt 加一，恢复 running，记录缺口、失效步骤及相关后继 | 缺少具体返工理由时保留待审 |
| awaiting_review 接受 | 置 accepted，解锁父步骤，仅一次 | 同键同内容返回原回执，异键旧决定冲突 |
| 任意非终态暂停或撤销 | 冻结派发，提升租约代号，沿父子关系停止新增动作 | 在途费用待对账，不直接清零 |

竞争写按提交先后裁决。暂停先提交则旧回合无效；接受先提交则后续暂停不能回退终态。状态修订冲突后重新读取，禁止自动套用旧决定。

<a id="turn-recovery"></a>
### G22 复修 · 定位子单停滞与费用归属

先按 orderId、attempt、lease 串起 `apps/daemon/src/governance-runtime.ts` 的领取、Pi 调用、工具返回、提交、取消、释放和下次唤醒。记录相对耗时、调用标识、输入输出用量、最后成功动作、取消来源及下一等待条件。保留脱敏摘要，不记录凭据或模型私有推理。区分测试脚本结束、订单到期、单次请求超时和回合被取消。

首轮回合上限 50 秒，`governance/scheduler.ts` 默认租约 60 秒。先查实际构造值与续租调用方。若允许跨越租期，必须在到期前用当前代号续租，校验订单仍可运行。续租失败即取消，旧代号禁止业务提交。若采用短回合，则在租期内主动让出并从已提交结果续做。两种方式都须遵守以下约束。

| 触发 | 必须发生 | 验证 |
|---|---|---|
| 领取时已达订单截止时间 | 禁止新请求，记录到期原因 | 模型调用增量为 0，不能用最小超时延长订单 |
| 单次请求无响应 | 取消该请求，记录请求失败与可恢复原因 | 按实际故障恢复或求助 |
| 回合耗尽但已有提交 | 保存下一待办，释放占用，重新领取先读最新步骤与回执 | 旧委派、运行和费用不重复 |
| 重复读相同状态、同错重试、仅续租 | 不重置无进展计数 | 无可推进动作时停止轮询模型，按上级关系求助 |
| 等待子单、用户或报告 | 释放模型、运行锁与并发槽 | 同分支子单可执行，事件唤醒一次 |
| 暂停、接管、停止或租约失效 | 取消在途调用，拒绝迟到业务写入，费用单独核对 | 重启后不自动重开已停止任务 |

**用量旁路统计。** 宿主按真实调用标识关联订单、节点、运行和尝试。输入、输出、缓存、耗时和可核实费用分列，未知留空，迟到回执幂等补录。父级聚合按调用去重。统计不可用时标注缺失，默认流程照常推进。禁止为查余额或分账新增模型回合。

**T3/T4/T5 回归** 从无 limits、无价格表的空图开单，跨租期推进，父等子时工作可启动。重启前后重复消息只产生一次委派，迟到费用不改变验收决定。分别验证有用户明示限制的任务与旧记录恢复。

### 6.4 多轮线程、非阻塞升级与重启回传（阶段 1–4）

- 订单 ID、返工轮次和议题 ID 决定一组讨论历史。每条求助、请示和阶段交付由自己的报告 ID 识别。进度只追加到历史，同一议题可同时有多条待处理问题。
- 升级时保存原问题报告 ID。仅提供议题时，宿主要求恰好有一条符合条件的待答问题，存在歧义时提示指定报告。只有原问题仍在同一轮等待答复时才回传。已处理问题不会因后续追问而重新出现。
- 运行中的阶段批阅走 `governance.review`，按报告校验任务、修订、轮次和序号，只消费该报告的通知。最终报告沿用原有的签收条件。

- **纯投影单源真理**：`apps/daemon/src/governance/threads.ts` 从 `Projection.reports`、`Projection.rulings` 与 `Projection.requests` 纯函数派生 `DiscussionThread`（状态：`open` / `escalated` / `answered` / `closed`）、`pendingChildThreadsFor` 与 `returnedEscalationsFor`，确保重启重放 `commits.jsonl` 后状态与在线完全一致。
- **非阻塞唤醒与等待**：
  - `progress` 汇报只落账与进日志，不向下游/上级发送唤醒消息，避免管理噪声。
  - `proposal` / `help` / `milestone` 与 `returnedEscalations` 均视为 `childWaitState.pendingDecision = true`，立即唤醒处于等子单状态的上级或中继指挥官，无需额外轮询。
  - 上级作出 `hold_escalated`（可选原子 `escalate`）后，不置下属整单 `hold`，下属可继续执行其他无冲突步骤；上级或用户答复后，`returnedEscalations` 自动唤醒中继者将结论与引用资料沿原 `threadId` 回传，下属自动恢复原步骤。
- **用户请示收口**：根助手调用 `governance_request`（或 `review(hold_escalated + escalate)`）向 `recipient: "user"` 发起 `support` 请示（携带 `options` / `recommendation` / `escalatedFrom`），端口校验 `escalatedFrom` 必须指向直属子任务且拒绝模型伪造身份字段。用户通过 `userResolve` 答复后，经重启恢复仍可沿原问题链逐级回传至执行末端。

<a id="phase6-time"></a>
## 第六阶段拟议改动 · 用户期限与调度时间

**先修 A25 的入口和恢复。** 第 5 节的原则在当前实现中仍未贯通。助手工具强制填绝对时间，工作台空值回填 24 小时，内部 issue 默认加一小时。子单继承，过期后根被阻塞，普通恢复只清除 hold。模型即便没有收到用户期限也必须猜。保留原始失败作为回归，不以延长默认时长解决。

### 一份订单，三种时间

| 时间 | 来源与持久化 | 到点动作 |
|---|---|---|
| 硬截止 | 仅来自用户明确设置的开单或控制操作。复用可选的 `deadlineMs`，UTC 正安全整数毫秒 | 到达时停止新增业务派发，保全已提交成果，解释下一步 |
| 工期预估 | 负责人需要时写入现有计划或交接，可随时修订 | 可说明进度差异和下一步，不变更订单授权，也不为估计单独唤醒模型 |
| 技术时间 | Pi 请求超时、租约、退避、显式等候、实测观察窗口各自计时 | 只处理对应请求、令牌、等待或实验，分别记录原因 |

**拟议契约。** 修改 `packages/contract/src/governance.ts` 中 Order、TeamBrief、governance.start、OrderWrite.wait。同步助手输入和视图。无值省略，拒绝非法时间，禁止将 Infinity、NaN、0 或远未来时间写入日志。显式工具 wait 仍要求有效的未来 untilMs。仅宿主等待运行结果或子单消息时可省略唤醒时刻。

```ts
type DeadlineFields = {
  deadlineMs?: number
  deadlineSource?: "user" | "inherited" | "legacy"
  blockedByDeadlineMs?: number
}
type ChangeDeadline = {
  action: "setDeadline"
  deadlineMs: number | null     // null 表示用户明确解除
  resumeAfterChange: boolean    // 仅解除本次到期产生的阻塞
}
// 以下函数名为新增建议。nowMs 由宿主传入，测试可控。
function isExpired(order: DeadlineFields, nowMs: number): boolean
function nextWakeAt(order: DeadlineFields, untilMs?: number): number | undefined
function remainingTurnMs(order: DeadlineFields, nowMs: number, capMs: number): number
```

- `isExpired` 只在有硬期限且 nowMs ≥ deadlineMs 时成立。nextWakeAt 取存在值中的最小值，两者均无则返回 undefined，只等事件。remainingTurnMs 无期限返回技术上限，有期限返回 max(0, min(capMs, deadlineMs − nowMs))。为 0 时不得创建新模型请求。禁止沿用最小 1 秒兜底越过期限。
- 新助手开单的工具 schema 去掉模型可写的硬期限，移除必填、时间范围提示和失败后重试话术。聊天出现明确截止要求时，使用现有用户确认入口显示当地日期、时区与约束范围，由用户确认后经受信任控制路径提交。未确认期间不能宣称约束已生效，也不能抢跑有此先决条件的任务。旧模型工具会话重新装配，残留字段返回可操作的改正提示。模型无法通过起新单、改计划或委派绕过已有硬期限。
- 工作台 `governance.start` 保留显式 deadlineMs，缺省无期限。内部 issue 不补时。只有宿主写入来源。旧日志含有效绝对时间但无来源时按原硬约束回放，读投影标为 legacy，不改原日志哈希。新子单只继承根的硬期限，禁止委派时另造硬限。对旧树先预览影响范围，独立或无法判定来源的旧期限不得静默放宽。
- `governance.control` 增加上面的变体，沿用域、orderId、expectedRevision、idempotencyKey、reason 与原回执。仅授权用户对非终态根操作。批次校验根及受影响后代修订，原子更新继承期限、重排计时器、撤销失效旧租约，保留消息、结果与历史。重复同键同载荷回原回执，冲突返回新版。遇到不明旧期限先提示确认范围。不能用 null 偷改其它字段。若新客户端连旧服务端，功能探测失败时明确提示升级，禁止回填时间冒充支持。
- 到期作为持久事实记录一次，含原期限、未完步骤和在途 runId。领取、续租、队列锁等待后真正启动前均核对当前祖先期限和修订。到点不得发新业务调用或开始排队中的写操作。转交已有取消机制处理在途执行，对不可中断动作保留待核对状态。对账、已交付证据浏览、用户决定与确定性状态摘要仍可用，不借“收尾”另调模型，不伪造验收。先前的人工暂停、其它失败和未知写入单独保留。
- 普通 resume 发现过期时返回可延期或解除的诊断。用户续办后只清除匹配的到期标记，先对账后派发，已有 run 完成只消费一次。旧记录 hold=blocked 且无可靠原因时要求核对，禁止无条件清空。计划等待不得丢失，子单或运行事件先于停泊到达也应重扫未消费消息。

### 改动顺序与回归

1. 先在 `governance/order.ts`、`store.ts`、`scheduler.ts` 统一校验、旧日志回放、祖先判断和等待。同步 `host.ts` 的 issue/start、parkTurn、子单等待、受管授权、续租、领取与 control，`commander-port.ts` 的 wait，`governance-runtime.ts` 的回合时长以及 `run-controller.ts` 取得锁后的权限复核。
2. 同版更新 `packages/rpc/src/methods-v2.ts` 与 `apps/daemon/src/governance-rpc.ts` 的字段验证和动作白名单，`packages/copilot/src/governance-tools.ts` 的工具/摘要，`packages/node-agent/src/authority-skills.ts` 的日期展示，以及[工作台入口](./04-product-delivery.md#phase6-ux)。日志回放保留旧语义，缺省无期限时不要渲染无效日期。
3. 用可控时钟覆盖空值跨 1 小时、24 小时、子单等待中重启、唤醒后签收，以及显式期限恰好到点、持锁排队时到期、晚到结果、重复延期、旧代号提交、手动暂停与到期同时发生。保持现有 G22/T3 到期零调用断言。旧客户端显式时间仍有效。A25 按[第六阶段测试](./05-red-team.md#phase6)另跑原题。
