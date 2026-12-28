# Security Policy（安全策略与漏洞报告）

## 受支持版本（Supported Versions）

方解石遵循 **每 3 天一个稳定周期** 的滚动维护节奏，当前仅对最新稳定发行版提供安全补丁：

| 版本 | 是否提供安全支持 |
| --- | --- |
| `1.2.x`（最新稳定版） | ✅ 支持 |
| `< 1.2.0` | ❌ 请升级至最新 Release |

---

## 如何私密报告安全漏洞（Reporting a Vulnerability）

**请勿在公开 Issue 或 Pull Request 中直接披露尚未修复的安全漏洞细节或可利用 PoC。**

请通过以下方式私密反馈：

1. **首选**：使用本仓库的 **GitHub Private Vulnerability Reporting（Security → Advisories → Report a vulnerability）** 提交报告；
2. 请在报告中尽可能附上：
   - 影响范围（如 Daemon HTTP/RPC、PathSandbox、HTML5 预览沙箱、Electron `<webview>`、命令/脚本执行器或密钥脱敏）；
   - 最小复现步骤与预期/实际行为；
   - 复现版本号与操作系统环境。

## 响应与修复流程

- **确认受理**：通常在 **48 小时内** 确认收到并评估严重等级；
- **修复与回归门禁**：高危漏洞优先进入加急修复窗口，并在 `tests/stress/s04-security-and-hygiene-stress.test.ts` 或 `tests/unit/` 中固化防回归测试；
- **致谢发布**：修复随最新稳定版发布后，若报告者同意，将在对应 `CHANGELOG.md` 与 Release Notes 中公开致谢。
