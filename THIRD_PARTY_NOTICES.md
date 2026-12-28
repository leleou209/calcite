# Third-Party Notices & Attributions（第三方开源与字体致谢声明）

Calcite（方解石）构建于众多优秀的开源项目与免费授权字体之上。以下列出主要第三方组件及其授权信息（完整依赖树见 `pnpm-lock.yaml` 与 `apps/desktop/pnpm-lock.yaml`）：

---

## 1. 内置字体资产

### HarmonyOS Sans SC
- **文件位置**：`apps/workbench/web/public/assets/fonts/HarmonyOS_Sans_SC_{Regular,Medium,Bold,Black}.woff2`
- **版权归属**：Huawei Device Co., Ltd.（华为终端有限公司）
- **许可协议**：HarmonyOS Sans Font License Agreement（允许免费用于个人及商业用途，但禁止单独售卖字体文件或宣称对字体本身拥有所有权，且须保留原版权与许可声明）。

---

## 2. 核心运行时与桌面/编辑器依赖

| 组件 | 典型用途 | 许可协议 |
| --- | --- | --- |
| `@earendil-works/pi-coding-agent` / `@earendil-works/pi-ai` | 单 Agent 会话内核、工具执行、模型目录与 OAuth 通道 | MIT |
| `electron` | 跨平台桌面壳与隔离 `<webview>` 浏览器引擎 | MIT |
| `@lydell/node-pty` | 原生终端伪终端（ConPTY / PTY）桥接 | MIT |
| `monaco-editor` | 代码与 Diff 编辑器 | MIT |
| `@xyflow/react` | 可视化多 Agent 节点编排画布 | MIT |
| `dockview-react` | 多面板可停靠分屏布局引擎 | MIT |
| `@excalidraw/excalidraw` | 无限画板与图像标注（含其自带开源字体） | MIT |
| `@tiptap/*` | 所见即所得 Markdown 富文本编辑器 | MIT |
| `@fortune-sheet/react` | 电子表格编辑内核 | MIT |
| `mermaid` | 流程图与架构图离线渲染 | MIT |
| `@xterm/xterm` | 终端渲染引擎 | MIT |
| `react` / `react-dom` / `@radix-ui/*` | 前端 UI 框架与无障碍原语 | MIT |
| `typescript` | 类型检查与离线 Open-Standard LSP 诊断 | Apache-2.0 |
| `ffmpeg-static` | 静态打包的多媒体转码工具（遵循 FFmpeg LGPL/GPL 对应构建许可，见其上游说明） | GPL-3.0 / LGPL（视上游预编译配置） |

---

## 3. 未随仓库分发的第三方可选组件

- **Parsec Virtual Display Driver (`parsec-vdd`)**：第三方闭源签名驱动，**不随本仓库源码或官方安装包分发**。用户如需使用 Windows 虚拟副屏热插拔能力，须自行遵守 Parsec 许可条款并从官方渠道获取后本地配置，详见 [apps/desktop/resources/drivers/README.md](./apps/desktop/resources/drivers/README.md)。
- **`cua-driver`**：可选本机桌面操控桥接组件，由用户在本机按需独立安装与配置。
