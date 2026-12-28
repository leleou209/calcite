# 可选第三方虚拟显示器驱动（不随仓库再分发）

方解石的 Windows 虚拟副屏热插拔能力支持官方 EV 签名的 **Parsec Virtual Display Driver (`parsec-vdd-0.45.0.0.exe`)**。

由于该驱动安装包为第三方闭源二进制文件，**本公开仓库及官方安装包不再内嵌或再分发该 `.exe` 文件**。如需启用虚拟副屏功能：

1. 请自行从 Parsec / Parsec-VDD 官方渠道下载已签名的 `parsec-vdd-0.45.0.0.exe`；
2. 将其放置到用户目录缓存路径：
   ```text
   ~/.calcite/drivers/parsec-vdd/parsec-vdd-0.45.0.0.exe
   ```
   （Windows 示例：`%USERPROFILE%\.calcite\drivers\parsec-vdd\parsec-vdd-0.45.0.0.exe`），
   或通过环境变量 `CALCITE_VDD_INSTALLER` 指定安装包完整路径；
3. 在方解石工作台「环境能力 / 应用专员」面板中触发 UAC 授权安装即可。
