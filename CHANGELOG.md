# Changelog

本文件记录 `Gazer-887/mile90` 的主要公开变更。格式参考 [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/)。

早期版本的提交与发布记录保留在 [Gazer-887/jiushililu](https://github.com/Gazer-887/jiushililu)（最高公开标签 [`v0.13.111`](https://github.com/Gazer-887/jiushililu/releases/tag/v0.13.111)）。

## [0.14.0-dev.1] - 2026-12-31（开发快照）

首个从重写源码整理的公开开发快照（`Gazer-887/mile90` 起步版本）。暂未提供正式签名安装包或升级通道，仅供源码阅读、临时环境试跑与问题反馈。

### Added

- **统一内核与双入口：** 桌面工作台（Electron + React）与 `m90` 命令行（Node.js）共用 MileCore 内核与 SQLite Schema v22（含 `messages_fts` 全文检索、`session_timers`、`scratchpad_notes`），跨端通过运行租约协调写入。
- **多协议 BYOK 与账号池：** 支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 与 Google Gemini；内置 8 家多协议预设与同供应商多账号配置。
- **本地记忆与 ACE 离线评测：** 支持 `fact` / `playbook` / `episode` 分层与全局/项目作用域；引入失败→修改→同目标复验的因果证据校验、版本冲突检测与事务级整理撤销，并提供零密钥离线评测脚本 `scripts/eval/ace-reliability-eval.mjs`。
- **文件恢复与时间旅行：** 提供文件快照与恢复前冲突检查，并在部分写入或工作区已变更时如实报告状态。
- **官方插件与扩展：** 随仓提供 `voice-input`、`hardware-diagnostics`、`disk-cleanup`、`sticker-pack` 四款官方插件，以及 MCP 服务与项目技能扩展机制。
- **开源治理与原生 CI：** 补齐 `Apache-2.0` 许可、`LICENSE`、`NOTICE`、`THIRD_PARTY_NOTICES.txt`（分层列明两份 lockfile 共 334 个宽松许可 npm 生产包、内嵌移植组件、原生二进制、Electron 运行时边界及可选下载项）、分层运行时政策 `scripts/build/runtime-license-policy.json`、10 份上游许可哈希真源清单 `scripts/build/upstream-license-manifest.json`、35 份第三方原生二进制独立来源基线 `scripts/build/trusted-native-binaries.json`、结构化制品许可审计与两阶段全清单/双包装（Setup + Portable）发布门禁（`scripts/build/audit-artifact-licenses.mjs`、`scripts/build/verify-release-artifact.mjs`、`scripts/build/verify-ci-workflow.mjs`）、中英文 `README`、`SECURITY.md`、`CODE_OF_CONDUCT.md`、Issue/PR 模板及 Windows 原生 GitHub Actions CI（`.github/workflows/ci.yml`）。
- **审批卡与输入预测体验：** 审批卡支持固定标题/操作区、长命令脱敏代码块内滚动换行与正文误触保护；空框动作建议与 ProseMirror 光标后行内补全支持中文输入法与草稿隔离；英文设置面板中栏宽度与多行价格说明消除截断与单词中间折行。

### Security

- **五档权限与执行边界：** `ExecutionGate` 在实际执行边界落地 `readOnly` / `ask` / `autoEdit` / `smart` / `full` 五档权限与独立计划模式；IPC 入口校验发送窗口、主框架与来源。
- **Windows 原生沙箱与凭证库：** 常规 shell 命令默认走 `WRITE_RESTRICTED` 受限令牌 + Job Object 沙箱（MSYS2 走 `direct-job`）；网页与桌面登录口令经原生录入窗与 `safeStorage` 加密存储，隔离于渲染层与模型上下文之外。
- **桌面操控安全阀：** 默认关闭；启用后优先尝试后台动作，前台动作需单次允许，并提供 `Ctrl+Alt+X` 全局急停、运行条按钮与悬浮小窗 `Esc` 急停。
- **供应商防仿冒与净仓检查：** 在共享模块 `src/shared/provider-identity.ts` 中统一官方 HTTPS 端点白名单校验与连接身份判定（在 URL 解析规范化前先检验原始严格 ASCII DNS 主机与精确地域白名单，拒绝全角混淆、非法地域标签与尾点绕过，且无效主机名不降级为自定义中转；自定义图标仅作装饰，不覆盖系统身份判断）；收紧本地模型参考库精确匹配与单厂商官方主机隔离规则（未知模型及跨供应商/协议错配/带非规范参数的官方端点均不再落入中转推断）；引入 `scripts/check-open-source.mjs`（许可真源核对、模型库规则校验与个人路径/内部标识拦截）及 `scripts/check-bom.mjs --all`（无 BOM UTF-8 与行尾检查）。

### Changed

- **原创单色供应商标识：** 移除预设供应商的第三方品牌 SVG 路径与品牌色，改用统一单色两字母标识（如 `DS`、`OA`、`AN`、`KM`、`GE`、`BL` 等）。
- **依赖锁文件切换官方源：** `package-lock.json` 与 `plugins/voice-input/package-lock.json` 中全部 `resolved` 地址统一切换为官方 `https://registry.npmjs.org/`，保证外部环境与 CI 可复现安装。

### Known Limitations

- 暂未发布签名安装器（NSIS / Portable）及正式自动更新源；仅面向 Windows x64。
- 完整 TUI 交互与非 Windows 平台仍在规划中。
- 文件恢复、会话清理与自动审批边界仍在持续验收，试跑请使用独立测试账户与可丢弃项目副本。
- 详细使用、架构、安全与评测文档目前以简体中文为主。

---

## 历史参考（旧仓库）

- **[v0.13.111](https://github.com/Gazer-887/jiushililu/releases/tag/v0.13.111)** — 保留在 [`Gazer-887/jiushililu`](https://github.com/Gazer-887/jiushililu) 仓库中，提交历史与本仓库相互独立。
