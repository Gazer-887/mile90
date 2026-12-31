# Security Policy / 安全策略

## Supported Versions / 支持范围

| Version | Status | Notes |
| --- | --- | --- |
| `0.14.0-dev.1` (`main` branch) | Supported (best-effort) | 公开开发快照；问题按影响与维护者精力尽力修复 |
| `<= 0.13.x` (`Gazer-887/jiushililu`) | Unsupported / Archived | 早期历史仓库已停止日常维护，不再合入修复 |

> 当前为开发快照阶段，尚未发布正式签名安装包。有关数据去向、五档权限、Windows 原生沙箱与急停边界的详细说明，请参阅 [docs/security-and-privacy.md](docs/security-and-privacy.md)。

## Reporting a Vulnerability / 私密漏洞报告

**请勿通过公开 Issue、PR 或评论区披露未修复的安全漏洞细节。**

请使用 GitHub 原生私密报告通道提交：

- **GitHub Private Security Advisories:** <https://github.com/Gazer-887/mile90/security/advisories/new>

> **通道前置说明：** 上述入口依赖 GitHub 仓库已开启 Private Vulnerability Reporting（私有漏洞报告）。如果访问该页面时提示通道尚未开启，**切勿改为在公开 Issue 中披露漏洞细节**；请仅创建一个不含技术细节的公开 Issue 提醒维护者开启私密通道，待开启后再通过私密表单提交。

报告时请尽量包含以下信息（**严禁附带真实凭证或个人敏感数据**）：

1. 受影响的提交 SHA 或版本（如 `0.14.0-dev.1`）、Windows 与 Node.js 版本。
2. 漏洞类型与受影响组件（如 IPC 授权、`ExecutionGate`、路径守卫、Windows 沙箱、原生凭证录入窗、内置浏览器视图或依赖供应链）。
3. 可在**空测试目录与虚构数据**下复现的最短步骤、概念验证（PoC）与预期/实际边界变化。
4. 如已有修复建议或缓解思路，欢迎一并说明。

> **脱敏要求：** 切勿在报告中粘贴真实 API Key、登录口令、完整私人聊天记录、真实 SQLite 数据库文件或包含个人身份信息的文件路径。

## Scope / 范围说明

### 关注范围（In Scope）

- 桌面 IPC 发送来源、主框架或参数校验绕过
- `ExecutionGate`、五档权限、计划模式或路径守卫绕过
- Windows 原生沙箱（`WRITE_RESTRICTED` / Job Object）隔离逃逸或意外降级却误报为受限
- 原生凭证录入窗（`jsll-vault-prompt`）或 `safeStorage` 导致的凭证明文泄露
- 渲染进程 / 内置浏览器 `webview` 越权访问宿主能力
- 仓库源码、脚本或构建产物中意外暴露的凭证或供应链投毒风险

### 不在范围内（Out of Scope）

- 用户自行配置的第三方模型供应商服务故障、模型幻觉、内容审核策略或账单费用
- 用户主动安装或授权的第三方 MCP 服务、外部插件或本地命令本身的风险
- 缺乏实际安全影响的可读性问题、社会工程学攻击或需要已获得本机管理员完全控制权的前提

## Response Expectations / 响应预期

本项目目前由个人开发者（`Gazer-887`）在业余与开发周期内维护，**暂不承诺商业级 SLA 或赏金计划**。收到私密报告后，我会尽力完成分诊、确认复现、沟通影响与修复排期，并在修复可公开后视严重程度发布说明并致谢报告者（如需匿名请提前告知）。
