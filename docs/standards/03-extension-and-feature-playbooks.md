# 03 · 功能扩展标准接入范式（Playbooks）

> **用途**：以后每当要**新增节点类型、新增预制件、新增内置/MCP 工具、新增 RPC 或扩展双语**时，直接按对应 Playbook 逐项勾选落地，确保代码、AI 助手认知、UI 展示、安全护栏与自动化测试 100% 闭环，不遗漏任何一个环节。

---

## Playbook A · 新增一等节点大类或内置预制件

> **前置判断**：优先复用现有 7 个底层原语（`source / worker / judge / script / gate / sink / subgraph`）和[注册表中的节点大类](../../apps/workbench/web/src/lib/node-kind-registry.ts)。**基础设施类能力（本地静态 HTTP 托管、页面轻量 Bridge、端口探测、退避冷却、持久变量）必须下沉基层或现有核心节点配置，禁止为胶水能力新增独立画布节点**（详见 [07 · 基层设施 vs 画布节点边界](./07-node-input-tool-semantics.md)）。只有当节点具备**独立运行语义 + 专属配置菜单 + 差异化卡片外观**时才新增 `NodeClassId`（例如 Wave 29 新增的 `work_terminal` / `work_browser` / `flow_loop`）。卡片起稿和控件取舍见 [06 · UI 设计与节点扩展教程](./06-atelier-ui-playbook.md)。

### 逐文件接入清单
1. **契约层 (`packages/contract/src/v2-types.ts`)**
   - 若新增专属配置块，在 `NodeConfig` 增加可选字段（如 `web?: WebSourceConfig` / `browser?: BrowserNodeConfig`），保持 100% 向后兼容；
   - 若新增大类，同步更新 `NodeClassId` 与 `resolveNodeClass()`。
2. **预制件层 (`packages/prefab/src/builtins.ts` & `registry.ts`)**
   - 在 `BUILTIN_PREFABS` 新增冻结预制件，**必须同时配齐五项元数据**：
     - `description`（一句话中文简介）
     - `canonical: { nameEn, descriptionEn, usageHintEn }`（英文底层语义，供语言包与 AI 兜底）
     - `annotation: { summary, notes, tags }`（**给人类看的详细说明，永不发给 AI，0 Token**）
     - `aiPrompt`（**专给 AI 助手看的极简英文调用与接线契约**）
     - `exposedControls` + `presentation`（默认宽高、异形外观、`cardSections`）
   - 在 `PrefabRegistry` 合并/规范化逻辑中透传新配置块，避免 Variant 继承丢字段；
   - 同步更新内置预制件总数断言（`tests/unit/prefab.test.ts`、`tests/unit/wave14-mcp-office-system-nodes.test.ts`、`tests/unit/ai-prefab-docs-and-wiring-guard.test.ts`）。
3. **执行层 (`packages/node-agent/src/` & `packages/runtime/src/runtime-v2.ts`)**
   - 新建独立执行器文件（如 `web-source-executor.ts`），不要把复杂逻辑硬塞进 `pi-executor-v2.ts`；
   - 在 `factory-v2.ts` 分派并从 `node-agent/src/index.ts` 导出；
   - 若涉及图片/文件产物，返回规范 `MediaAttachment` 与多端口 `portOutputs`，并确保 `resolveImageAttachments` 沙箱白名单兼容。
4. **AI 助手全链路适配层 (`packages/copilot/src/` & `apps/daemon/src/modules/assistant/`) — 强制必做铁律**
   > **红线**：任何新内置节点未完成 AI 助手适配即视为未交付，不得合入。必须逐项完成并由 `tests/unit/ai-prefab-docs-and-wiring-guard.test.ts` 自动化门禁守门：
   - `packages/copilot/src/tools/asset-and-prefab.tools.ts`：将新配置块键名加入导出的 `CORE_DEFAULT_KEYS`（门禁自动扫描所有 `BUILTIN_PREFABS` 的 `defaults`，漏登即失败），在 `inspect_node` 顶层返回该配置块（大文本缓存字段须截断至 ≤300 字符防爆上下文），并确保 `list_prefabs` 返回 `aiPrompt` 且**严格剔除 `annotation.notes`**；
   - `packages/copilot/src/context.ts`：同步更新 `GRAPH_OP_SPEC` 的 `nodeClass` 节点列表、配置字段说明、边/黑板契约及极简合法示例（示例须可直接通过 `isValidGraphOps` 与 `validate_ops` 零错误）；
   - `packages/copilot/src/tools/tool-helpers.ts` 与对应受控工具 + `apps/daemon/src/modules/assistant/*`：若新节点引入新的 `GraphOp` 字段（如黑板 `valueType` / `reducer`）、触发器字段或运行/闸门参数（如 `threadId` / `forkFromCheckpointId` / `statePatch` / `editedState`），必须同步补齐 TypeBox Schema 与 Daemon 透传；
   - `packages/copilot/src/core/prompt-composer.ts`：在 `renderAssistantSystemPrompt` 的能力发现提示与 `summarizeToolResult` 中同步感知新节点能力；
   - `tests/unit/ai-prefab-docs-and-wiring-guard.test.ts`：补齐新内置预制件的 `list_prefabs({ prefabId })`、`inspect_node`、`GRAPH_OP_SPEC` 与 `validate_ops` 端到端断言。
5. **前端 UI 层 (`apps/workbench/web/src/`)**
   - `types.ts`：同步镜像新字段；
   - `icons.tsx`：确保图标标识符有对应极简 SVG；
   - `CalciteFlowNode.tsx`：在 `.calcite-node-clip` 内实现差异化卡片外观与核心状态徽章（遵守双模 Token）；
   - `Inspector.tsx`：提供该类型的专属配置区（零原生 `<select>`、IME 失焦保存）；
   - `FlowCanvas.tsx`：接入行内操作回调（如一键抓取/预览/拖放自动建节点）；
   - `lib/i18n.ts`：补充中/英双语词条。
6. **回归测试**
   - 后端单测（`tests/unit/*.test.ts`，使用 Node 原生 `node:test` + `node:assert/strict`）；
   - 前端单测（`apps/workbench/web/src/tests/*.test.ts`）+ 暗/亮双模 Playwright 实机验证。

---

## Playbook B · 新增内置工具或 MCP 扩展能力（双通道铁律）

> **核心铁律**：**人类注释（`annotation` / `humanNote`）与 AI 调用提示词（`aiPrompt`）必须彻底物理分离**。人类注释 0 Token 永不进 Prompt，AI 提示词采用精简英文且支持「节点级 > 全局仓库 > 内置默认」三级覆写。

### 逐文件接入清单
1. **工具注册 (`packages/contract/src/tool-catalog.ts`)**
   - 在 `BUILTIN_TOOL_CATALOG` 注册条目，必填：`id`、`name`、`category`、`annotation: { summary, summaryEn, notes, riskLevel }`、`aiPrompt`（精简英文，一般控制在 15–35 tokens）。
2. **安全护栏判定**
   - 明确 `riskLevel`：`readonly` / `write` / `exec` / `browser` / `system`；
   - `toolMode === "readonly"` 时，内核强制剥离所有非只读工具（`pi-executor-v2.ts` `WRITE_TOOLS` 同步登记）；
   - `system` 级高危能力（如桌面操控）必须配齐：**全局总开关（默认关闭）+ 作用域锁 + 步数上限 + 自动留痕 + 急停熔断**；
   - 敏感外部写动作（支付/提交/删账号等）必须拦截并引导调用 `ask_human`。
3. **执行绑定 (`packages/node-agent/src/`)**
   - 独立建工具构建文件（如 `browser-tools.ts` / `desktop-tools.ts`）；
   - 每个 `ToolDefinition.description` **必须**通过 `resolveEffectiveToolAiPrompt(...)` 解析，严禁直接拼接中文 UI 注释；
   - 产生的截图/文件落盘到工作区 `.calcite/<domain>-shots/` 并通过 `onAttachment` 汇聚到 `NodeResultV2.attachments`。
4. **设置与节点 UI**
   - `ToolsMcpMenu.tsx` 自动按分类与风险标签渲染双通道编辑器；
   - `Inspector.tsx` 的节点工具授权区与「节点级 AI 提示词覆写」自动生效；
   - 编写单测验证：`humanNote` 绝不出现在最终发给 LLM 的 tool description 中。

---

## Playbook C · 新增 RPC 方法

1. 在 `packages/rpc/src/methods-v2.ts` 声明端口接口、注册方法与严格参数校验，并加入 `RPC_V2_METHODS` 单一真相列表；
2. 在 `apps/daemon/src/bootstrap.ts` 实现并注入端口（必要时在 `apps/daemon/src/index.ts` 导出）；
3. 失败统一抛 `CalciteError` / `RpcInvalidArgumentError`（带清晰领域错误码与中文说明）；
4. 同步更新 RPC 总数断言（`rpc-v2.test.ts`、`node-reset-session.test.ts`、`daemon.test.ts`、`wave2/3/6/7` 集成测试）并新增该 RPC 的真实往返测试。

---

## Playbook D · 多语言（i18n）开发规范

1. **底层英文、表层语言包**：发给 AI 助手/LLM 的工具提示词、预制件 Canonical 文档、机器错误码统一保持英文（省 Token 且模型理解稳定）；面向用户的按钮、标题、注释、报错翻译统一走 [i18n.ts](../../apps/workbench/web/src/lib/i18n.ts)。
2. **新增界面文案要求**：新增组件或区域时，直接通过 `const [locale] = useLocale()` + `t("domain.key", locale)` 同时写入 `zh-CN` 和 `en-US` 两条词条，不再新增纯硬编码中文 UI。
3. **英文宽度校验**：凡修改顶栏、Tab、按钮组、弹窗标题，必须在 `en-US` 下核验无换行爆框、无横向溢出。
