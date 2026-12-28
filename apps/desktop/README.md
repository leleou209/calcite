# @calcite/desktop · 方解石全屏桌面工作台

极薄 Electron 壳：**零分叉**复用 `apps/workbench/dist`（Vite），并在 **Electron 主进程内**
直接 `createCalciteDaemon()` 托管 `@calcite/daemon` 源码（Wave 17 去 daemon 化 + 冷启动双包拆分）。
不再拉起 `apps/daemon/dist/daemon.mjs` 预编译子进程，工具面永远与源码同频。

## 开发

```powershell
# 1. 构建前端（或 `pnpm dev` 跑 Vite 并用 CALCITE_DEV_URL 指向它）
pnpm --filter @calcite/workbench build

# 2. 编译主进程 / 惰性 Daemon 包 / preload
pnpm --dir apps/desktop build

# 3. 启动（需本机已安装 electron 依赖）
pnpm --dir apps/desktop start
```

- `pnpm --dir apps/desktop build` 只用根仓 `esbuild`，产出：
  - `dist/main.mjs`（极薄 ESM 主进程壳，先展示启动闪屏，再惰性加载 Daemon）
  - `dist/daemon-bundle.mjs`（进程内托管 Daemon + pi 内核生产兜底包）
  - `dist/preload.cjs`（CJS，Electron sandbox preload 必需）
  - `dist/pty-runtime/@lydell/*`（`@lydell/node-pty` 及其原生二进制，剔除 `*.pdb`，随 `extraResources` 映射到 `resources/node_modules/@lydell/*`）
  - `dist/typescript-runtime/`（精简 `typescript`，随 `extraResources` 分发供打包态 Open LSP 诊断）
  - `dist/photon_rs_bg.wasm` / `dist/quickjs.wasm` / `dist/image-resize-worker.js` / `dist/ffmpeg(.exe)`
- **开发态直接加载 `apps/daemon/src` 源码**：Electron 44 / Node 24 原生类型剥离，
  改 Daemon/pi 工具面后只需重启应用，无需先重建 `daemon-bundle.mjs`；打包态自动使用内联产物。
  强制走内联产物可设 `CALCITE_DAEMON_SOURCE=0`。
- 未下载 Electron 二进制时，`pnpm --dir apps/desktop build` 与 `pnpm --dir apps/desktop typecheck` 仍可零错误通过（`src/electron.d.ts` 为最小环境声明）。
- 打包：`pnpm --dir apps/desktop pack` 或 `pnpm --dir apps/desktop dist:win`（会先构建工作台，再出 Windows `nsis` + `portable`）。

## 运行时约定

| 项目 | 默认值 | 说明 |
|---|---|---|
| 工作区 | `~/CalciteProjects/default` | 自动 `mkdirSync`，绝不写入安装目录 |
| 数据目录 | `~/.calcite/agent` | Token、Pi 内核配置、`window-state.json`、`logs/desktop.log` |
| Daemon | 进程内托管 | `createCalciteDaemon()`；渲染进程直连 IPC 或本机 HTTP/SSE |
| 前端入口 | `apps/workbench/dist/index.html` | 开发态可用 `CALCITE_DEV_URL` 指向 Vite |

## 环境变量

- `CALCITE_WORKBENCH_INDEX`：覆盖前端 `index.html`。
- `CALCITE_DEV_URL`：开发态直接加载 Vite dev server。
- `CALCITE_AGENT_DIR`：覆盖数据目录（默认 `~/.calcite/agent`）。
- `CALCITE_WORKSPACE`：覆盖默认工作区。
- `CALCITE_DAEMON_SOURCE=0`：开发态强制使用 `dist/daemon-bundle.mjs`（默认 dev 走 `apps/daemon/src` 源码）。

## 安全边界

- `contextIsolation: true` / `nodeIntegration: false` / `sandbox: true`
- `isTrustedMainFrame` 校验主窗口顶层 Frame 与本地受信任源，`will-navigate` 限制导航，Session 默认拒绝除本地受信任源剪贴板安全写入与通知外的全部权限请求。
- preload 只暴露白名单 IPC 与 Electron 32+ `webUtils.getPathForFile`，绝不泄漏 `ipcRenderer`。
- 关闭窗口 = 最小化到系统托盘保活；托盘「退出方解石」才会优雅关闭内置引擎
  （暂停活跃运行 → 关 SSE → 关 HTTP → 清 lock，8s 兜底）。
