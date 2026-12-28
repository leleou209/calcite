# @calcite/workbench — 双核工作台

图谱工坊（studio）+ 运行任务台（run）的 React 18 / Vite 前端。前端源码在 `web/`，
独立于根 tsconfig 的 `apps/*/src` 后端类型检查（`src/index.ts` 只放纯 Node/TS 元数据）。

## 运行

```bash
# 开发（http://localhost:5173）
pnpm --filter @calcite/workbench dev

# 前端类型检查 / 生产构建 / 单测
pnpm --filter @calcite/workbench typecheck
pnpm --filter @calcite/workbench build      # 输出 apps/workbench/dist
pnpm --filter @calcite/workbench test       # node --test（零 LLM / 零网络）
```

根目录 `pnpm typecheck` 仍会扫描 `apps/workbench/src`（纯 TS 元数据），不会碰 TSX。

## 连接 Daemon

- 默认进入**离线演示模式**（完整内存仿真：多图包 / 预制件 / 留档 / 标脏 / Pin / Fork / 运行 / 闸门 / Copilot）。
- 顶栏右侧「演示模式」→ 连接弹窗填 `http://127.0.0.1:19420` + Bearer Token；
  连接配置存入当前标签页 sessionStorage，刷新自动重连；失败自动回退演示模式。
- RPC：`POST /rpc`（JSON-RPC 2.0，整数 error.code + data.domainCode）。
- SSE：先 `POST /sse-ticket { kind: "run"|"graph", id }` 换短期 ticket，再连
  `/events/stream?runId=...&afterSeq=...&ticket=...`（graph 频道用 `graphId=`）；
  断线自动携带最新 `lastSeq` 重连，按 seq 去重；EventSource `onopen` 后才标记在线。
- 开发态 `vite.config.ts` 把 `/rpc`、`/sse-ticket`、`/events/stream`、`/health`
  代理到 `127.0.0.1:19420`，浏览器不触发 CORS 预检；连接配置存 sessionStorage，刷新不丢。

## 三层状态（严格隔离）

| Layer | 文件 | 规则 |
|---|---|---|
| A ServerTruth | `web/src/store/server-truth.ts` | 只由 RPC 响应 / SSE 写入；UI 只读 |
| B Layout | `web/src/store/layout-store.ts` | 60fps 本地坐标；释放 8px 吸附；500ms 防抖 `graph.save_layout`；绝不递增 `topology.version` |
| C Interaction | `web/src/store/interaction-store.ts` | 双核 / 选中 / 武装放置 / 连线草稿 / Copilot 预览 / 409 冲突 / 弹窗 |

## 交互要点

- 整页墨面画布：节点拖拽、空白平移、滚轮以指针为中心缩放、真包围盒 FIT、左右端口拖拽连线（5 种线型）、反向/平行边弧线防撞、边工具条（改型/条件路由/启停/删除）、节点悬浮 6 键快捷条、归档抽屉。
- 节点角标：Active/Bypass/Mute、PINNED、STALE（hover 原因）、Override 蓝点、费用、运行呼吸灯。
- 右侧检查器三标签：配置 & Override / 槽位档案（Pin、局部重做、Fork、清空）/ 黑板 & 诊断。
- 底部 Copilot 条：`copilot.propose` → 幽灵节点/连线预览 + 诊断 → `graph.apply` 原子落盘。
- 409 冲突弹窗：拉最新版 → 内存预演 failedOps → `graph.validate` → 列出诊断 → 人工确认提交 / 放弃；绝不自动 rebase。
- 键盘：`Esc` 取消武装/连线，`Delete/Backspace` 归档节点或删除边，`F` 真包围盒 FIT。
- 窄屏：≤1100 自动折叠 palette；≤860 提供「预制件 / 检查器 / 图包」浮动抽屉。

## 单测覆盖

`web/src/tests/`：

- `daemon-client.test.ts`：Authorization、JSON-RPC 请求体、409/422/402/404 错误映射、SSE ticket + afterSeq 去重 + 断线重连。
- `stores.test.ts`：三层状态隔离、layout 防抖/8px 吸附不碰 topology.version、409 冲突状态流。
- `demo.test.ts`：离线 Demo 多图/编辑/留档/Pin/Fork/运行/Gate/Copilot/黑板全闭环，以及内存 SSE。
