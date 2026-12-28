# 01 · 统一报错、诊断与可恢复性规范

> **设计目标**：任何错误发生时，用户 3 秒内必须看懂三件事——**哪里错了（定位）、为什么错（人话原因）、下一步点哪里能修（恢复出口）**；研发与 AI 助手同时能拿到结构化诊断详情，绝不吞错、绝不向界面裸露底层枚举值。

---

## 一、统一错误四要素契约（Calcite Diagnostic Contract）

所有跨边界（Daemon → RPC / SSE / RunView → Workbench UI）的运行与操作错误，必须对齐以下四要素：

```ts
export interface StructuredErrorInfo {
  /** 1. 稳定机器错误码（如 MODEL_NOT_CONFIGURED / DESKTOP_CONTROL_DISABLED / WEB_FETCH_TIMEOUT） */
  code: string;
  /** 2. 精确来源定位（运行时必填 nodeUid + nodeLabel；室节点内必填 chamberPath + innerNodeLabel） */
  source?: {
    graphId?: string;
    chamberPath?: string[];
    nodeUid?: string;
    nodeLabel?: string;
    toolName?: string;
    field?: string;
  };
  /** 3. 人类可直接理解的自然语言说明（默认中文 / 按 locale 切换，严禁出现裸枚举与堆栈） */
  userMessage: string;
  /** 4. 可执行恢复动作（前端据此渲染一键跳转/修复按钮） */
  recovery?: {
    action:
      | "open_settings_model"
      | "open_settings_tools"
      | "open_node_inspector"
      | "open_browser_dock"
      | "focus_failed_node"
      | "open_console"
      | "retry_from_node"
      | "reload_graph";
    label: string;
    targetNodeUid?: string;
  };
  /** 5. 原始技术详情（仅供「查看详情」折叠区、hover tooltip、底部控制台与 AI 诊断读取） */
  rawDetail?: string;
}
```

### 1.1 严禁向用户界面裸露的“黑名单文案”

以下内容**严禁**直接作为横幅、Toast 或节点摘要主文案展示给用户（只允许放进折叠的“技术详情”中）：
- 裸终态枚举：`node_failed`、`blocked_no_ready`、`chamber_failed: node_failed`、`subgraph_failed: node_failed`、`aborted`
- 裸 Node/OS 异常：`ENOENT`、`ECONNREFUSED`、`ENOTFOUND`、`ETIMEDOUT`、`ERR_ABORTED`、`fetch failed`、`TypeError: Cannot read properties...`
- 笼统废话：`操作失败`、`运行失败`（无原因）、`未知错误`

---

## 二、标准错误分类与对应恢复出口矩阵

| 类别 | 典型 `code` | 用户可读文案模范 | 必配恢复按钮 |
|---|---|---|---|
| **模型与鉴权** | `MODEL_NOT_CONFIGURED` / `PROVIDER_AUTH_FAILED` / `RATE_LIMITED` / `QUOTA_EXCEEDED` | `「代码工程师」尚未配置可用模型` / `提供商鉴权失败（API Key 无效或额度不足）` | `前往设置 → 模型与路由` |
| **网络与外部服务** | `NETWORK_UNREACHABLE` / `MCP_CONNECT_FAILED` / `WEB_FETCH_FAILED` | `无法抓取网页 example.com（连接超时，请检查网络或切换内置浏览器模式）` | `打开节点属性` / `重试` |
| **安全护栏拦截** | `DESKTOP_CONTROL_DISABLED` / `DESKTOP_WINDOW_SCOPE_BLOCKED` / `DESKTOP_EMERGENCY_STOPPED` / `BROWSER_DOMAIN_BLOCKED` / `SANDBOX_PATH_DENIED` | `「本地桌面助手」被安全护栏拦截：请先在「设置 → 工具与 MCP」开启桌面控制总开关` | `前往工具与 MCP 护栏` / `解除急停` |
| **桌面/浏览器宿主未就绪** | `BROWSER_BRIDGE_UNATTACHED` | `「浏览器调研员」需要桌面端内嵌浏览器面板，请先打开右上角「浏览器」面板` | `打开内置浏览器` |
| **图契约与校验** | `GRAPH_VALIDATION_FAILED` / `GRAPH_VERSION_CONFLICT` / `OUTPUT_CONTRACT_MISMATCH` | `「质检员」未按输出契约提交结构化裁决（缺少 judge_decision 调用）` | `定位到该节点` / `刷新图状态` |
| **脚本/媒体/知识执行** | `SCRIPT_EXIT_NONZERO` / `SCRIPT_TIMEOUT` / `MEDIA_PROVIDER_NOT_CONFIGURED` / `KNOWLEDGE_PATH_INVALID` | `「概念海报绘图」尚未配置绘图生成服务（当前仅输出创作规格）` | `打开节点属性` / `查看控制台` |
| **预算与循环熔断** | `BUDGET_EXCEEDED` / `LOOP_LIMIT_EXCEEDED` | `运行已达预算上限（$0.50 / $0.50），已暂停等待放宽预算或停止` | `放宽预算并继续` |

---

## 三、后端错误传播铁律（绝不吞错）

1. **室节点 / 子图必须穿透最内层真实根因**：
   - `run-controller.ts` 执行室节点（Chamber）或外部子图（Subgraph）失败时，**禁止**只拼 `chamber_failed: node_failed`；
   - 必须从子 Run 的 `RunViewProjection`（或事件流最新 `node_failed` / 失败槽位）提取真实最内层失败节点名与 `error`（格式：`室「<室名>」内节点「<内层节点名>」失败：<真实原因>`），同时保留 `innerRunId` 与 `innerNodeUid`。
2. **`markRunFailed` 必须落盘 `lastError`**：
   - 执行前/创建执行器阶段抛异常时，除 `run_ended.data.reason` 外，同步把可读错误信息写入 `run.json`（或确保 `RunViewProjector.projectLastError` 优先读取 `run_ended.data.reason`，绝不让 `finalReason: "node_failed"` 盖掉真正的 `reason`）。
3. **校验错误区分字段级与图级**：
   - HTTP/RPC 领域错误继续遵循 `packages/contract/src/errors.ts` 统一映射（`400 / 401 / 402 / 404 / 409 / 422 / 500`），绝不吞成 `200 { ok: false }` 或模糊的 `500 Internal Error`。
4. **外部调用统一脱敏**：
   - 所有写入日志、事件流、错误消息的文本严禁包含 API Key、Bearer Token 或完整 Cookie，只保留服务名、状态码与脱敏摘要。

---

## 四、前端异常四层落点规范

| 层级 | 适用场景 | UI 呈现要求 |
|---|---|---|
| **L1 · 字段行内校验** | 表单空值、URL 非法、路径不存在、JSON 语法错 | 紧贴输入框下方红字提示 + 边框标红，**修改输入后立即清除错误态**，不打断用户输入焦点。 |
| **L2 · 节点卡片异常态** | 某节点运行失败 / 被护栏拦截 | 节点外框切换为统一红色 `run-failed` 环 + 头部红色失败徽标；卡片内显示 1–2 行可读失败摘要（悬浮 `title` 看完整原文）+ 快捷重跑按钮。 |
| **L3 · 画布顶部紧凑运行横幅** | 整次 Run 处于 `failed / blocked / paused / interrupted` | 必须显示 **「哪个节点 + 具体人话原因」**（例如：`运行失败 · 「概念海报绘图」：未配置绘图模型`），并附带对应恢复按钮（定位节点 / 去设置 / 打开控制台 / 收起），**绝不居中遮挡核心节点操作区**。 |
| **L4 · 底部控制台与运行室详情** | 深度排障与证据复盘 | 「实时过程」按时间线完整展示 `node_failed` 事件、工具调用入参/出参留痕、原始 `rawDetail`（一键复制 + 一键发给 AI 助手诊断）。 |

---

## 五、自检清单（提交代码前必过）

- [ ] 新增执行器/工具/RPC 的每条失败路径都返回了人类可读的原因（非裸错误码）？
- [ ] 室节点/子图失败后，外层画布能否直接看到内层真正报错的节点名和原因？
- [ ] 前端顶部横幅、Toast、表单校验是否至少提供一个可点击的恢复出口？
- [ ] 是否为关键失败路径补了单元测试（断言错误码、可读消息与不泄露密钥）？
