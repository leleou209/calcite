# 01 · 管辖范围由谁决定

## 身份与地址

把“能看到谁、能指挥谁、能修改谁”分开。助手 → A → B → 工作节点 W 时，A 能看到 B 的任务摘要、成本和验收证据，可以退回 B 的工作。W 的配置归 B 管。A 遇到紧急情况可暂停自己派出的任务链，不能借暂停改写 W。全局接管由用户或获授权的助手显式发起并记录原因。

```ts
type Domain = { rootGraphId: string; branchId: string }
type NodeKey = Domain & { chamberPath: string[]; nodeUid: string }
type Endpoint =
  | (Domain & { kind: "assistant"; threadId: string })
  | (NodeKey & { kind: "commander"; incarnation: string })
type OwnerRef = { kind: "assistant" } | { kind: "commander"; commanderId: string }
```

- 工作区隔离由 daemon 的存储上下文保证。地址按规范化字段序列编码，避免对象引用比较和拼接歧义。消息两端各有完整路径。runId 用于追踪执行，跨多次运行仍能处理同一任务。
- NodeKey 是位置。移动、删除重建和改绑会话后，旧邮件不能自动投给新对象。incarnation 标记成员实例，重建和复制重新分配。迁移先暂停、列出未决任务、验证新归属再显式重绑，失败保留原记录并提示接管。
- commanderId 用于展示和兼容图内引用。提交时用根图索引解析成唯一实例，找不到、重复或已归档均明确报错。模型不能声明调用身份。没有助手投影时逻辑根仍存在，未绑定有效会话的任务等待绑定。
- 同根图及其 inlineGraph 共享一棵管理树。外部引用图有独立根，默认只能使用已公开工作接口。分支隔离任务投递，若分支共用图草稿，写锁与版本检查仍按实际根图执行。

## 归属算法

1. 读取根图与生效预制件配置，递归收集活跃成员及完整路径。检查助手投影至多一个且在根层，检查指挥官编号、父链、层级、环和失效引用。
2. 指挥官用 parentCommanderId 定位直属上级，顶层归助手。普通成员用 ownerCommanderId。指挥官帮助直辖普通节点生成配套节点时，配套节点仍归该指挥官。遇到子指挥官边界只能向其委派。
3. 创建时由服务端根据调用者设置归属。旧图缺归属时显示“待认领”，可根据容器或管理边给建议，确认后才生效。坐标、标签、数据流、芯片嵌套均不单独授予管理权。
4. 输出直属成员、直属子指挥官、子树摘要、共享引用和诊断。可见摘要不授予私有文件、会话或工具访问。按需派生，禁止另存一份可编辑辖区。
5. 图版本、草稿序号、拓扑哈希及生效权限摘要共同约束变更。摘要覆盖父子、归属、共享关系、实例、预制件生效权限和授权版本。纯布局改动不应导致任务重做。现有 [执行哈希](../../packages/graph/src/hash.ts) 与 [留档标脏](../../packages/archive/src/staleness.ts) 另行验证，影响实际输出的配置在两侧保持一致。

## 共享能力

B、C 同属 A 时，建议共享服务归 A。两个顶层指挥官需要共享时归助手。沿父链找最近共同管理者，不能只验证“是某个祖先”。仅一个使用者时优先保留本地能力。不同根图不自动合并。

新增可选 owner 表达助手根，兼容原 ownerCommanderId。新旧值冲突拒绝写入。旧图较高层的共同上级保留现有归属、提示复核，禁止静默下放权限。共享者可引用已开放的接口。修改共享定义由属主依授权执行，旧 readwrite 不能扩张为改图权。共享服务本身的文件和外部写权限另检。

AI 角色中只有助手可建立共享关系、制作芯片和发布预制件。指挥官可请求、引用、调整获准的实例参数。用户保留手工编辑权。

## 芯片与生命周期

- 分配编号时扫描整棵根图及同批新增项。复制含指挥官的模板时，先建立整批旧实例到新实例的映射，再同步改写内部父级、属主和共享引用。外部引用逐一核验，歧义则中止整批。复制不带活动订单、审批、历史用量或会话凭据。
- 跨芯片发令检查管理关系，跨芯片接数据检查公开端口。禁止用整块替换 inlineGraph 绕过成员授权。编辑、封装、导入、克隆和恢复均要验证最终根图。
- 归档前列出在途任务、直属成员、依赖和共享消费者。先停派、结清或迁移、复核接替者，再提交。任何归属悬空都应拒绝并指出具体节点和修复入口。

<a id="scope"></a>
## 工程实操 · 建立索引和提交授权

```ts
type Member = {
  key: NodeKey; memberRef: string; incarnation: string; owner?: OwnerRef
  commanderId?: string; active: boolean
}
type Capability = {
  prefabId: string; revisionHash: string; purpose: string
  inputs: string[]; outputs: string[]; allowedBindings: string[]
  access: "read" | "management" | "approval"
}
type ScopeIndex = {
  revision: Revision
  byAddress: ReadonlyMap<string, Member>
  commanders: ReadonlyMap<string, NodeKey>
  children: ReadonlyMap<string, readonly NodeKey[]>
}
type Intent =
  | { kind: "create"; ref: string; prefabId: string; purpose: string }
  | { kind: "wire"; from: string; outPort: string; to: string; inPort: string }
  | { kind: "configure"; ref: string; inputBindings: Record<string,string> }
type ScopeBatch = {
  expected: Revision; actionId: string; policyRevision: number
  prefabHashes: Record<string,string>; intents: Intent[]
}
interface ScopeKernel {
  derive(domain: Domain, graph: GraphTopologyDef, revision: Revision): ScopeIndex
  authorize(ctx: TurnContext, index: ScopeIndex, batch: ScopeBatch): GraphOp[]
  commonOwner(index: ScopeIndex, consumers: readonly NodeKey[]): OwnerRef
}
```

**索引。** 以 [collectAuthorityTree](../../packages/graph/src/authority-tree.ts) 的有效配置和路径为源。先收集再解析引用，DFS 用访问中、已完成两种标记诊断父链环，结构错误返回路径与成员。地址键规范化为 JSON 数组，字段次序为根图、分支、路径数组、uid。成员以不可变视图提供，序列化时使用数组。共同属主沿第一位使用者的父链由近到远查其余祖先集合，助手根作终点。空集合报错，单个使用者不自动共享。

**批处理。** ref 只接受本次批次的唯一临时名或 daemon 签发的直辖引用。先分配全部 uid 和编号，再连线。由服务端固定 owner 或 parent、层级和实例身份。只接受已声明的输入绑定和兼容端口。映射到 instantiate_prefab、add_edge 和受限 patch_node_overrides，拒绝任意 overrides、unsetFields、工具、脚本、权限及路径注入。整批校验失败不创建任何节点。M1 仅根层，嵌套目标明确返回当前不支持。

**锁内复核。** [GraphEditor.apply](../../packages/graph/src/editor.ts) 已接受 baseVersion、expectedMinorSeq、expectedHash 和 idempotencyKey。补内部受信校验点，在同一把锁内复读当前图、租约、权限摘要、预制件实际内容与最终候选图。既有幂等记录只能向原调用域返回回执，核对请求摘要，不能重做副作用。预制件变化须重新预演。禁止在锁外 authorize 后调用不复核的通用 apply。

| 边界 | 允许 | 拒绝或转交 |
|---|---|---|
| 直辖普通节点 | 审定的配置和工作连接 | 变更角色、扩张工具、自行转让归属 |
| 直属指挥官 | 发令、退回、请求进度、暂停任务链 | 替其编辑计划或其直属成员 |
| 未认领或同级辖区 | 查看公开摘要、申请协调 | 按画布相邻关系写入 |
| 共享、芯片、导入模板 | 复用已发布接口 | 擅改定义、复制活动授权、跨层替换内联图 |

M2 复制时以源路径和 uid 建映射，先保留无冲突显示编号，再为冲突子树分配新编号。解析引用后按实例映射重写，禁止全文替换字符串。整根复诊通过后提交一次。归档、恢复、复制与编辑共用相同的有效身份校验。

### 引用、撤权与提交的判定顺序

memberRef 在服务端绑定工作区、域、调用者、成员地址、实例代号和权限版本。展示编号不可代替引用。临时名只在批内有效，提交后通过回执查询临时名到正式引用的映射。预制件选择绑定 listCapabilities 返回的 revisionHash。模板升级、实例更替、变更归属或撤权后，旧引用必须重新解析。

1. 核验调用来源和当前可见域。先查同域同调用者的历史幂等回执，摘要冲突返回 409，重复查询按当前权限脱敏。查询回执不再执行操作。
2. 新写入复核租约、任务版本、policyRevision、mode、目标及两个端口。proposal 模式只创建待决申请。bounded 模式仅放行明确许可的预制件和参数。未声明能力默认为拒绝。
3. 对展开结果复检。create 仅限获准实例，wire 的两端必须在本批或直辖可操作集。configure 可引用本批临时名或已有直属成员的 memberRef，长期修改预制件开放的绑定。普通 Agent 工作预制件另开放 persona、model、provider、thinkingLevel、maxTokens，随 allowedBindings 披露。字符串绑定在展开时校验并转换为节点字段类型。同一批次的同节点配置合并校验。写入来源、文件路径和工具权限不能经由文本绑定升级。发现禁用项整批拒绝，不能转申请洗掉限制。
4. 批准只授权一次具体差异。重取根图锁后比对版本、权限、申请摘要和实例。执行中撤权时拒绝后续工具调用，已启动动作按 [03](./03-acl-and-bus.md#transaction) 对账。用户主动撤权不得等待被撤权者的模型回合结束。

验收至少覆盖 [run-controller](../../apps/daemon/src/run-controller.ts) 的直接 commitMinor、editor.apply、内存子图编辑后写回三条路径。逐条记录真实调用者、锁、复诊位置与失败前后哈希。对无法可靠区分身份的入口，禁止从受管会话访问；若仍可绕行，则该部署关闭自动写。
