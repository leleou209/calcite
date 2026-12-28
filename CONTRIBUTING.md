# Contributing to Calcite（参与贡献指南）

欢迎为 **Calcite（方解石）** 提交 Issue、Bug 修复与功能改进！动手前请先阅读 [AGENTS.md](./AGENTS.md) 与 [docs/MAINTENANCE_AND_RELEASE_PLAYBOOK.md](./docs/MAINTENANCE_AND_RELEASE_PLAYBOOK.md)。

---

## 1. 开发环境与基础校验

- **环境要求**：Node.js 22+、`pnpm@11.7+`。
- **拉取与安装**：
  ```bash
  pnpm install
  pnpm --dir apps/desktop install
  ```
- **提交 PR 前必跑门禁**：
  ```bash
  node scripts/run-gates.mjs --tier=pr
  ```
- 若涉及 RPC 方法变动，请同步运行 `node scripts/generate-rpc-surface.mjs` 刷新 `docs/RPC_SURFACE.md`。
- 若修复 Bug，请附上最小复现测试，并在 `CHANGELOG.md` 的 `[Unreleased]` 章节登记用户可读条目。

---

## 2. 版权与双许可贡献协议（Contributor License Terms）

由于 Calcite 采用 **AGPL-3.0 + 商业双许可**（详见 [LICENSE](./LICENSE) 与 [COMMERCIAL-LICENSE.md](./COMMERCIAL-LICENSE.md)）：

- 向本仓库提交 Pull Request、补丁或其他贡献即表示你确认：
  1. 你对所提交的代码或文档拥有完整合法权利，且不包含未经授权的第三方专有代码、商业字体、付费素材或闭源二进制；
  2. 你同意你的贡献在 **AGPL-3.0** 下向社区开放，同时授予项目版权所有者（`@leleou209`）全球范围、非独占、免版税、不可撤销的许可，以便项目在商业双许可及其他兼容开源协议下统一分发与维护 Calcite；
  3. 严禁在提交中包含任何真实 API Key、访问令牌、本机绝对路径或隐私配置。

---

## 3. 提交规范

- 保持单一 PR 聚焦一个清晰主题（Bug 修复或单一功能增量）；
- 严禁提交未授权的第三方图片、商业字体或闭源安装包；
- 遵循 [docs/standards/README.md](./docs/standards/README.md) 中的代码风格、安全沙箱与双语交互规范。
