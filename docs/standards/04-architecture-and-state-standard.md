# 04 · 架构健康、状态分层与安全红线

> **目标**：保证方解石在 50+ 节点大图、高频流式输出、多桌面实例并跑与本地系统操控场景下，依然**稳定、流畅、安全、可维护**。

---

## 一、草稿保存与版本管理铁律

1. **草稿 vs 手动存档严格分离**：
   - 画布拖拽、连线、改参数、室内编辑、改节点外观等所有常规编辑，一律提交 `commitMode: "draft"`（覆写工作区 `graph.json`，**绝不递增版本号、绝不生成历史版本快照**）；
   - 仅用户主动按 `Ctrl+S` 或点击顶栏「存档 / 立即创建存档」时，才走 `commitMode: "snapshot"` 写入不可变版本快照。
2. **防回声闪现与串行写队列**：
   - `FlowCanvas` 所有 `graph.apply`（含室节点内部编辑）必须走串行写队列，避免连续快速操作互相覆盖导致节点消失；
   - 收到 SSE `graph_version_bumped` 回声时，若本地已是同拓扑哈希则静默去重，绝不覆写用户正在输入/拖拽的本地状态。
3. **逻辑与视觉严格分仓**：
   - 坐标、宽高、折叠态、分组框、纯展示色标归 `layout.json`（`LayoutStore`）；
   - 执行逻辑、端口、工具、参数归 `graph.json`（`ServerTruthStore`）；改外观/拖坐标绝不污染节点内容哈希与缓存命中率。

---

## 二、前端三层状态与性能红线

1. **三 Store 严格隔离**：
   - `ServerTruthStore`：服务端真源投影（拓扑、版本、运行态、槽位）；批量同步走 `batchRunSync` 单次通知，运行节点状态走 `patchActiveRunNodeStatus` 0ms 乐观更新；
   - `LayoutStore`：节点几何与分组；
   - `InteractionStore`：选中、抽屉开关、**独立流式通道（`appendStreamDelta` 仅通知流订阅者，绝不触发主画布重渲染）**。
2. **禁止在渲染路径里做全图深拷贝/重算**：
   - 节点组件必须 `memo` 化，回调稳定化；
   - 纯文本输出区与日志列表设高度上限 + 虚拟化/尾部窗口，防止超长日志拖垮帧率。

---

## 三、巨石文件防膨胀与渐进拆分红线

当前前端已存在 4 个超 200 KB 的大文件（截至 2026-12-10 实测）：
- `apps/workbench/web/src/styles.css`（~302 KB）
- `apps/workbench/web/src/components/FlowCanvas.tsx`（~269 KB）
- `apps/workbench/web/src/components/PrefabFactory.tsx`（~236 KB）
- `apps/workbench/web/src/components/Inspector.tsx`（~222 KB）

### 后续演进铁律（防代码腐化）
1. **只减不增原则**：原则上**禁止**再往上述 4 个巨石文件中直接堆砌超 120 行的新功能模块；新增独立面板/子视图/专属表单必须拆成独立文件（如 `BrowserDock.tsx`、`WiringFlowNodes.tsx`、`WebSourceCard.tsx`、`DesktopGuardrailsForm.tsx`）再组合引入。
2. **CSS 模块化渐进拆分**：后续新增大型功能样式优先放入独立 CSS 文件（如 `styles/browser-dock.css`、`styles/node-cards.css`）在 `main.tsx` 导入，避免 `styles.css` 继续无限膨胀并相互踩优先级。
3. **测试文件同步按域独立**：新功能单测单独建文件，不往巨型旧测试文件里追加不相关用例。

---

## 四、安全、隐私与桌面端红线

1. **密钥与敏感配置**：
   - `~/.calcite/agent/` 下的配置（`models.json`、`tools-mcp.json`、`daemon.token`）一律原子写 + `0600` 权限；
   - 所有 RPC / 日志 / 错误消息 / 导出包**严禁返回或泄露明文 API Key**；
   - AI 开发 Agent **严禁读取、打印或修改宿主真实 `~/.calcite/agent/*`（Windows 下 `C:\Users\<user>\.calcite\agent\*`）**；实机 QA 一律用独立临时 `--agent-dir` 与 `--workspace`。
2. **Electron 内嵌 `<webview>` 沙箱红线**：
   - 主窗口保持 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`；
   - 必须保留 `will-attach-webview` 守卫：强制剥离 guest `preload`、强制 `nodeIntegration = false` + `contextIsolation = true` + `sandbox = true`、仅放行 `http://` / `https://` / `about:blank`。
3. **文件与本地操控沙箱红线**：
   - 所有文件/办公文档/知识库/媒体参考图读写必须经过 `PathSandbox`，拒绝路径穿越、符号链接逃逸与越权读取 `.git` / `agentDir`；
   - 电脑控制默认关闭，任何键鼠输入动作前必须做三重检查（全局开关 ON + 未急停 + 实时 Failsafe 急停键/左上角 `(0,0)` 检测）+ 窗口作用域锁校验。
4. **测试与发版铁律**：
   - 使用 Node 原生 `node:test` + `node:assert/strict`（禁止引入 Vitest 混用）；
   - Windows PowerShell 5.1 命令使用 `;` 与 `$LASTEXITCODE`（禁止 `&&` / `||`）；
   - 桌面发版必须先提交干净 Git，再依次构建 `apps/workbench` → `apps/desktop` 并验证 `/health` 返回 `dirty: false`、`mode: "prod"`、`sourceFallback: false`。
5. **持久图（Persistent Graph）与本地应用承载红线（Wave 29 同步）**：
   - **本地静态文件托管必走 `PathSandbox`**：`work_browser` 运载本地网页文件一律由 Daemon 基层起仅监听 `127.0.0.1` 的只读静态 HTTP 服务，**严禁削弱 Electron `will-attach-webview` 守卫或放开 `file://`**；
   - **页面 Bridge 严格最小权限**：仅当节点显式开启 `enableAppBridge` 时才暴露受随机一次性 Token 保护的同源 Bridge 端点，且黑板读写严格受 `bridgeBlackboardKeys` 白名单约束；
   - **停机/切项目/冷回环零资源泄漏**：持久图停机、切项目、Daemon 退出或 `return` 边执行 `cold` 重置时，必须同步清理受管 `work_terminal` 子进程树（`killProcessTree`）、关闭本地静态 HTTP 端口并回收节点自身创建的隐藏 WebView / 独立应用窗，**严禁误杀用户自开标签或自用桌面软件**；
   - **防死循环与烧 Token 红线**：`return` 回环默认仅允许确定性代码流，`diagnose-v2` 阻断回环体内含 Agent 节点（除非显式放行），持续回环（`continuous: true`）强制 `cooldownMs >= 100`。
