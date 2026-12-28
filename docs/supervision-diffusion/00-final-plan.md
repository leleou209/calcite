# 00 · 让组织对任务结果负责

**2026-12-14 设计修订。** 默认从用户目标、交付标准、权限和现有能力出发。助手和指挥官决定怎样拆分、用多少人、用哪些普通节点、何时调整与交付。用量由宿主旁路统计。取消默认金额及 Token 配额、上下级分账和追加审批。用户明示的条件仍有效。执行顺序见 [Wave 26](../waves/wave-26-spec.md#g23-retest)，组织判断见 [02](./02-capability-diffusion.md#organization)。

## 1. 方解石要让用户得到什么

用户可以手工搭图，也可以只给目标、约束和验收标准。开启监督扩散后，助手代表用户协调全局，指挥官负责某一片工作的组织与交付。每次组织变化都能追溯到某个目标。用户可以接管、冻结一条分支或保留成熟工作流。普通图无需参与这套机制。

| 维度 | 工作体系 | 管理体系 |
|---|---|---|
| 单位 | Agent、脚本、工具、督工、芯片 | 助手、指挥官、上下级任务 |
| 决定什么 | 给定输入怎样产出结果 | 谁做、如何组合、何时重做或撤销分工 |
| 推进依据 | 依赖就绪、执行结果、闸门 | 命令、目标、计划、报告和异常 |
| 结束证据 | 某次运行的产物与记录 | 上级对指定版本成果的验收决定 |

一个 Order 可以经历零次或多次 run。一次 run 成功只证明执行结束。普通工作节点可以直接交付给指挥官，督工按标准验收、提出修正或在授权内返修，没有独立改组权。芯片可以包含多级指挥官，管理关系可以跨芯片。助手在每张根图有一个逻辑根，画布投影可缺省。

## 2. 一次完整运行

1. 用户指定目标，助手确认交付标准、可用数据和自动操作边界。选定助手会话并创建顶层 Order，保存根任务与用户要求的关联。
2. 指挥官借助 Pi 理解命令，建立自己的 Goal 和对下公开的 Plan。简单工作自己做，确定性任务交给工作节点，有独立决策需求的部分才委派成子 Order。
3. 指挥官从可用预制件中选择成员，提交有目的的结构变更。daemon 检查身份、权限、资源和版本，批准后走现有图编辑内核。高风险申请进入收件箱。等待期间其他无依赖任务继续。
4. 按已提交版本编译并运行目标工作。管理会话释放执行资源。结果、错误、超时或支持请求到达时，调度器恢复对应会话。需要改图时先处理在途工作，再提交下一版。
5. 下级报告关联实际运行和产物。上级可以接受、退回具体计划项或请求补充信息。验收后才解除该项依赖。上级完成自己的整合与检查后另行上报。
6. 助手验收顶层成果并交付用户。若约定人工终审则等待用户决定。复盘保留有价值的经验，提出合并重复能力和停用闲置成员的建议。持续任务在本次交付后等下一个明确触发条件。

## 3. 现有代码与缺口

以下是静态阅读结论。链接指向实现，未将风险推断当作已复现故障。

| 现有入口 | 实际能力 | 改造边界 |
|---|---|---|
| [图内核](../../packages/graph/src/authority-tree.ts) · [图编辑器](../../packages/graph/src/editor.ts) | 跨内联图检查、编号、单写锁与版本校验 | 从同一解析结果派生直辖范围，补助手根、跨层分配与提交时授权 |
| [指挥官状态](../../packages/node-agent/src/commander-runtime.ts) · [Pi 执行器](../../packages/node-agent/src/pi-executor-v2.ts) | 从输入提取命令，模型状态块合并，报告可触发本地 done | 新模式改为受信命令与显式动作，模型状态不授予验收权 |
| [报告存储](../../packages/node-agent/src/commander-report-store.ts) | 按父编号读取，执行器取最近八条 | 用分支内收件箱定位全部待处理事项，摘要按需进入上下文 |
| [运行控制器](../../apps/daemon/src/run-controller.ts) · [RuntimeV2](../../packages/runtime/src/runtime-v2.ts) | 编译工作图、目标运行、用量统计和恢复 | 增加跨运行的管理调度，保持已有工作依赖和快照语义 |
| [助手投影](../../apps/daemon/src/assistant-node-executor.ts) · [提案工具](../../packages/copilot/src/tools.ts) | 绑定侧栏会话、预演及提案 | 区分监听与控制，新增受限建图动作，避免把整套助手权限注入指挥官 |
| [画布投影](../../apps/workbench/web/src/lib/flow-graph.ts) | 支持层级染色，也会根据边和标签推断归属 | 明确标识推断项，正式辖区和权限使用同一份已解析归属 |

## 4. 运行边界与依赖方向

```mermaid
flowchart TD
  U[用户] --> A[助手根会话]
  A --> G[管理调度器]
  G -->|有可推进事件| P[指挥官 Pi 会话]
  P -->|目标、计划、委派、报告、验收| G
  P -->|建图意图| D[daemon 授权与提交]
  D --> E[GraphEditor]
  E -->|确定的图版本| R[RunController 与 RuntimeV2]
  G -->|目标执行请求| R
  R -->|结果、失败、阻塞| G
  G -->|待决事项和最终成果| A
```

- contract 定义可序列化契约。graph 负责解析权威树、派生范围、结构校验与图提交。正式图只有一份。
- 建议将 Order 状态转移、计划依赖和唤醒规则集中为 governance 领域模块。先有清晰接口，独立包按依赖需要决定。收件箱和投递是内部能力，无需先建通用消息产品。
- daemon 持有可信调用上下文、持久化、执行租约和故障恢复。管理服务做准入和协调，复用 GraphEditor 的提交锁。避免两个各自加锁的图写者。
- node-agent 继续由 Pi 执行单 Agent 回合。助手沿用 AssistantService。supervision 保留人工闸门、预检与审批职责。Plan 的下级委派和人审计划分别建模。
- Workbench 显示服务端状态与证据，刷新、关闭面板不改变任务进度。工作边传数据，管理关系传递有身份的动作。画出一条双向线不会产生两条执行依赖。

## 5. 对“自主”的约束

授权内的低风险操作应能从规划一路执行到验收，用户无需逐节点点批准。首版默认保留普通模式，用户可以只给某项任务开启有界自治。超出授权时明确说明需要谁决定、等多久、哪些工作还能继续。可逆操作也要留痕，涉及文件、外部服务或破坏性操作时遵循原有人审与回滚规则。

助手持续监督依靠已登记的事件、截止时间和进度检查。没有新事实且没有可执行步骤时休眠。用户可在无需真实模型的测试中复核调度协议，但产品验收要证明真实模型能自己做出组织决策。阶段和证据见 [04](./04-product-delivery.md)，阻断条件见 [05](./05-red-team.md)。

<a id="runtime"></a>
## 6. 工程实操 · 从启动到回收

以下及各分册实操段均为待实现契约。现有路径用链接标识，拟新增的类型、方法和测试名用于施工定位。先按 [06 施工表](./06-cross-critique.md#build) 验证接口。正文的 M0–M3 是功能里程碑，与项目 Wave 的五个交付阶段分开记录。

### 6.1 接入顺序

| 现场入口 | 现状与风险 | 改造动作 |
|---|---|---|
| [bootstrap](../../apps/daemon/src/bootstrap.ts) 的 buildWorkspaceBundle | 按工作区创建 controller、assistantService 和执行器工厂 | 两个服务就绪后构造工作区独享的 GovernanceHost，以闭包注入端口，禁止导入 daemon 单例 |
| [run-controller](../../apps/daemon/src/run-controller.ts) 的 start | 当前先读拓扑并编译，再申请 graphId 与 branchId 的运行锁 | 为受管执行增加带基线的内部入口，取得运行锁后重读，绑定获准快照；不同分支的改图仍共享根图写锁 |
| [助手服务](../../packages/copilot/src/assistant-service.ts) 的 getThread、sendMessage | 助手会话与工作节点有不同生命周期 | 验证根图与 threadId，串行送入同一会话；用户正在对话时排队，禁止取消用户回合抢占 |
| [执行器上下文](../../packages/contract/src/v2-types.ts) 的 ExecutorCreateContextV2 | 当前有 runId、branchId、sessionDir，管理任务可以先于首次 run 出现 | 提取 Pi 会话创建能力给管理回合使用，单列受信管理上下文，禁止伪造空 runId 启动工作运行 |

```ts
interface GovernanceHost {
  recover(): Promise<void>
  dispatchReady(nowMs: number, limit: number): Promise<number>
  reconcileRun(runId: string): Promise<void>
  close(reason: "switch" | "shutdown"): Promise<void>
}
type Revision = { version: number; minorSeq: number; hash: string; authorityHash: string }
type ManagedRun = Domain & {
  temporary?: WorkerTuning  // 仅目标工作节点的本次 run，字段见 02
  actionId: string; orderId: string; attempt: number; stepId: string
  expected: Revision; target: Extract<PartialExecTarget,{ mode: "run_to_node" | "run_single_node" }>
  policyRevision: number; chamberPath: string[]
}
interface ManagedRunPort {
  startManaged(req: ManagedRun): Promise<{ runId: string; snapshotHash: string }>
  findByAction(domain: Domain, actionId: string): Promise<RunLookup>
}
type RunLookup =
  | { state: "not_started" }
  | { state: "registered" | "running" | "ended"; runId: string; snapshotHash: string }
  | { state: "unknown"; reason: string }
```

启动先完成运行留档自愈，再恢复管理记录，核对未决动作，最后开放派发。工作区切换先关闭旧入口、停止领取、撤销租约、等待已提交记录刷盘、解绑事件，再挂新实例。晚到的旧事件只能落回原工作区。无活动任务的普通工作区不启动模型、不建立轮询。

### 6.2 动态改图与增量执行

1. 指挥官按步骤点名。runStep 工具省略 target.mode 时补为 run_single_node，仅执行责任节点。上游有效留档或 Pin 仅作输入，保留原任务归属。必需输入不可用时提示补齐，缺失的可选输入不触发执行。指挥官明确选择 run_to_node 才允许按需补跑授权范围内的上游。两种方式均不向其他下游扩展，失败也不自动升级为 full。普通工作流仍按原有数据边自动投递。replay_from_node 涉及工作区回滚时沿用显式确认。
   - 临时参数随派单请求进入幂等校验，只覆盖运行快照中的目标节点。用生效配置做模型预检、执行和任务缓存判断。原图修订与回执 snapshotHash 保持一致，另用 effectiveHash 核对本次 graph.snap.json。恢复同一运行沿用该快照。后续新派单从节点长期配置开始。
   - 临时产物可作为显式点名下游的输入。仅当原配置哈希仍匹配、唯一失效原因是该次调参时允许交接。换回默认配置后不能把不同参数的旧产物当作当前步骤缓存。
2. 用 [01](./01-scope-kernel.md#scope) 的校验生成同批节点和边，按 minor 提交。将实际 revision 写回步骤，下一次执行以此为基线。多个独立步骤可共用一份已提交图。
3. 取得运行锁后短暂读取受保护的根图快照和生效配置，校验版本、授权和目标。锁顺序固定为运行锁再图锁，任何改图路径不得持图锁等待运行。按快照编译，检查 PartialExecPlan.nodesToExecute 和隐式依赖的读写范围。准入与执行共用同一快照，不能再次调用会重读草稿的普通 start。启动前持久化 actionId 与 runId 的映射。
4. 变更后从影响输出的节点沿工作依赖向下遍历，按 uid 去重。对照输入产物摘要、实际配置、执行环境和来源版本复核缓存及 Pin。只改坐标不重做。权限收紧立即停止新的访问；在途成果先隔离复核。无关分支保持已验收。已验收历史不改写，必要时创建替代步骤并保留关联。
5. 监听 run_ended，重新读取终态及计划要求的产物，区分成功、失败、中断和缺证据。事件丢失时按 actionId 对账。M2 芯片路径走专门编译，保留根图地址与编译后 uid 映射，虚拟布线节点不能成为指挥身份。

### 6.3 先证明一条纵向路径

M0 固定已有节点和目标，由测试决策器使用下列 CommanderPort 子集。它可以决定派给谁，禁止直接修改订单、报告、执行记录或验收结果。使用真实 daemon 的受管运行入口启动已有只读节点。M1 再接入真实 Pi、图草稿写入和审批动作。两阶段共用 [事务协议](./03-acl-and-bus.md#transaction)。

```ts
type FixedTeamPort = Pick<CommanderPort,
  "inspectScope" | "updatePlan" | "issueOrder" | "runStep" |
  "report" | "review" | "reviewStep" | "wait">
```

G10 只实现这组能力，G15 在原实现上增加其他方法。测试决策器也要经过与模型相同的参数校验和宿主身份注入。M0 的初始授权取自隔离夹具，不依赖 M1 的 RPC、真实模型或自动建图。

| 持久化边界 | 恢复动作 | 禁止事项 |
|---|---|---|
| 已写执行意图，运行控制器证明尚未登记 | 在同一动作排他权下按原键登记 | 生成第二个执行键 |
| registered 已写入映射和快照 | 校验快照、租约、授权与唯一启动标记。仅能证明未进入执行器时才续启原 runId | 把启动标记缺失但已有副作用的工作当作未执行 |
| running 或 ended | 订阅原运行或核对留档，按同一结果键回填 | 再次启动工作节点 |
| 日志中断、映射矛盾、外部状态不明 | 置 unknown，保留原运行证据，提供查看证据和接管入口 | 自动重试未知副作用 |

先持久化运行登记，再写入启动标记，最后进入外部执行器。启动标记存在但无法核对后续结果时，一律按 unknown 处理。not_started 要求持有排他权且完整登记日志证明不存在启动，不能只看内存。GraphEditor 写入同样以原键查询回执，已提交后回填失败不得再次建图。

**并发约定。** 管理提交队列仅处理短事务，持有时禁止等待图锁、运行锁、模型、用户或网络。外部处理者在事务结束后领取意图。运行锁与图锁按 6.2 排序，提交前在实际生效点复核最新撤权代号。若底层无法保证撤权与生效的先后次序，先关闭该类自动写。控制器按现有 graphId 与 branchId 互斥，第一版不得把同一分支的多个独立 run 宣传成同时执行。可在单次运行内沿用既有节点并发。
