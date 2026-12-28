# 监督扩散设计

**用户交付目标。助手能直接完成就直接交付，需要协作时由负责人按任务设计工作图，选择普通节点、Agent 和下级指挥官的组合，按成果调整分工。**

2026-12-17 修订。新任务默认无需预算，不设上下级分账。Token 与费用用于观察效率。

**2026-12-18 交接。** [首次独立验收](../waves/wave-26-acceptance.md#retest-1218)后的[工程修复](../waves/wave-26/engineering-repair-2026-12-18.md)与[复测](../waves/wave-26/retest-2026-12-18.md)已有[测试组 R2 回执](../../.calcite-work/m1-phase6/test-team/STATUS.md)，E1、E2 工程批次均获独立接收。A25 并发写入尚待复验，OpenCode Go 周额度耗尽，真实模型实测暂停。A25、A35 交付结论仍待验证。

**重构期拟议升级。** [全局按需调用](../unitization-refactor/00-master-plan.md#model-decisions)在本域体现为[自动简报和预先安排](./02-capability-diffusion.md#decision-brief)、[按决定事项唤醒](./03-acl-and-bus.md#decision-wake)与[同题效率对照](./05-red-team.md#efficiency)。下述工程交接与新增设计分开验收。

| 读者 | 先读什么 | 交回什么 |
|---|---|---|
| 工程组 | [工程组任务书](./06-cross-critique.md#engineering-team)、[实验接口](../waves/wave-26-spec.md#long-project-interface) | 分两批交付通用采集、连续运行、工程回归和可复现版本 |
| 测试组 | [测试组任务书](./06-cross-critique.md#test-team)、[场景与独立裁判](./05-red-team.md#a35)、[工作台走查](./04-product-delivery.md#a35-workbench) | 自备样本、独立接收工程批次、实测与复验。逐轮报告业务证据、组织行为和用户负担 |

两组分别接单、并行准备，按[文件边界与先后顺序](../waves/wave-26-spec.md#long-project)交接。总协调按[验收单](../waves/wave-26-acceptance.md#team-receipts)汇总双方意见。

**指挥官默认使用精简的 Pi 上下文。** 当前工作直接可做，其他工具、节点目录、技能和知识按需展开。见 [模型实际接收的内容](./02-capability-diffusion.md#lean-pi) 与 [验证方法](./05-red-team.md#prompt-qa)。


## 从一次交付看起

用户要求检查前后端代码质量。助手创建负责人 A。A 阅读项目后把两个需要独立规划的检查任务交给 B、C，自己保留去重和复核。B 遇到读取失败，自行修正输入范围。C 报告缺证据，A 退回 C，B 的成果原样保留。A 最终提交带出处的报告，助手验收后交付用户。

同一系统收到“统计一个文件行数”时，应能直接完成，留下 **零个新增指挥官**。组织规模取决于任务。用户可以随时查看谁负责、为何扩散、正在等谁、花了多少、怎样暂停或接管。

## 本版阅读顺序

| 文档 | 要解决的问题 |
|---|---|
| [00 总体方案](./00-final-plan.md) | 两套运行机制如何协作，哪些现有代码可以沿用 |
| [01 辖区与身份](./01-scope-kernel.md) | 谁归谁管，芯片、共享节点、移动与复制怎么处理 |
| [02 指挥官工作方法](./02-capability-diffusion.md) | 如何拆解、建图、执行、修正、学习和收缩 |
| [03 调度与权限](./03-acl-and-bus.md) | 谁能发命令，收到报告后谁醒来，宕机怎么恢复 |
| [04 产品与交付](./04-product-delivery.md) | 用户能看到什么，各阶段怎样证明可用 |
| [05 对抗验收](./05-red-team.md) | 怎样发现假完成、越权、丢信和无效扩散 |
| [06 评审取舍](./06-cross-critique.md) | 原稿哪些保留、前移、降级或删除，以及理由 |

首个工程验证用固定组织证明自动续办、验收和定向返工。首个可用版本还必须在明确授权范围内自己搭出并运行工作图。仅有指挥官卡片、提案列表或消息往返，均不足以宣称扩散可用。

## 工程实操索引

[指挥官建议模型与默认模型](./02-capability-diffusion.md#commander-model)和[分派任务的三种写法](../standards/agent提示词编写标准说明.md#brief-examples)属于设计提案。实际接线和验收见 [U07](../unitization-refactor/chapters/U07-models-accounts-and-network.md#commander-default) 与 [U13](../unitization-refactor/chapters/U13-supervision-governance.md#delegation-model)。

[知识图书馆、文件柜与跨订单资料交接](./02-capability-diffusion.md#cabinet-handoff)覆盖建柜、按图谱和种类查找、为成员长期挂载或解除文件柜、单次交接指定版本文档、读取子报告原始运行证据及隔离测试。

每篇先讲决策与行为，再在原文件末尾展开施工细节。E01–E16 是需求覆盖编号，方便复查。实际先后关系以 [施工顺序](./06-cross-critique.md#build) 为准。

| 详设内容 | 实操位置 |
|---|---|
| E01 源码接入、E07 动态建图与增量运行 | [00 第 6 节](./00-final-plan.md#runtime) |
| E06 辖区权限、E11 芯片与跨层身份 | [01 索引与授权](./01-scope-kernel.md#scope) |
| E02 领域类型、E04 任务模型、E08 Pi 工具、E09 助手治理、E10 规则与经验 | [02 指挥官回合](./02-capability-diffusion.md#turn) |
| E03 调度、E05 持久化与事件、E04 状态转移 | [03 提交和唤醒](./03-acl-and-bus.md#dispatch) |
| E12 RPC、E13 工作台 | [04 前后端接线](./04-product-delivery.md#ui) |
| E14 自动化、E15 实测 | [05 测试矩阵](./05-red-team.md#qa) |
| E16 施工总表 | [06 依赖与交接](./06-cross-critique.md#build) |

本目录维护长期设计和拟议接口。进入业务开发前，仍须按 [Wave 标准](../WAVE_STANDARD.md) 完成当期详案审阅与立项。

## 给主控与执行者的开工入口

1. 先读 [06 施工表](./06-cross-critique.md#build)。G00 只做现场核对。G01 固化各章公共类型。M0 以 G11 为界，M1 以 G23 的真实模型验收为界。G24–G28 属后续波次。
2. 接一张任务时按编号找到前置证据、可写文件、对应方法和 [定向测试](./05-red-team.md#commands)。公共接口有歧义先回到所属章节裁决，不在调用方新增同义字段。
3. 用 [父子事务算例](./03-acl-and-bus.md#transaction) 验证原子性，用 [运行恢复表](./00-final-plan.md#runtime) 核对外部动作，用 [八个 RPC](./04-product-delivery.md#ui) 核对用户可操作的恢复出口。
4. [W26 第六阶段详案](../waves/wave-26-spec.md#phase6)记录原施工范围。[第五阶段](../waves/wave-26-acceptance.md#phase5-record)、[时间修正](./03-acl-and-bus.md#phase6-time)、[组织交接](./02-capability-diffusion.md#phase6-handoff)、[工作台](./04-product-delivery.md#phase6-ux)和[A29–A34](./05-red-team.md#phase6)继续有效。A35 仅扩展长期验证，原有各案成绩分开计算。
