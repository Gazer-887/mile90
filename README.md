# 九十里路 · Mile90

**开源透明、越用越懂你的本地桌面与命令行 Agent 工作台**

简体中文 | [English](README.en.md)

[![CI](https://github.com/Gazer-887/mile90/actions/workflows/ci.yml/badge.svg)](https://github.com/Gazer-887/mile90/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
![Platform: Windows x64](https://img.shields.io/badge/Platform-Windows%20x64-lightgrey.svg)
![Node.js: >=22.12](https://img.shields.io/badge/Node.js-%3E%3D22.12%20(24%20recommended)-green.svg)

> [!IMPORTANT]
> **当前版本：`0.14.0-dev.1`（开发快照，未正式发布）**
>
> 仓库目前处于开发预览阶段，**暂未提供签名安装包或正式升级通道**。1.0 留给完成数据保护、权限边界、交互打磨与分发验收后的正式版本。
>
> 试跑时请使用**独立的 Windows 测试账户**和**可丢弃的项目副本**，切勿直接指向旧版数据目录或重要原件。模型调用可能将你选定的上下文发往第三方服务并产生费用；文件恢复、会话清理与自动审批仍在持续验证，请自行保留备份并核对操作结果。

---

我最初写九十里路，是为了弄清楚怎样做一个自己愿意每天打开的 AI 助手。用久了，我希望能在一个窗口里看清它改了什么、为什么停下来、数据交给了谁，也能在需要时随时接过操作。这个仓库记录我重写这套工作台之后的公开进展。

**历史沿革：** [早期项目 jiushililu](https://github.com/Gazer-887/jiushililu) 保留了原始提交和 [v0.13.111 发布记录](https://github.com/Gazer-887/jiushililu/releases/tag/v0.13.111)。[2026 年 9 月的旧仓首笔提交](https://github.com/Gazer-887/jiushililu/commit/c6cdb2bca6f8c7a84b2abca45ad5fa907d0204b6)与 11 月开启的重写属于同一个产品。本仓库从整理后的重写源码起步，两侧提交历史各自独立保留。

## 核心主张

- **无产品账号，本地掌控。** 不需要注册、登录或在线激活。会话、记忆、设置与凭证保存在你指定的本机数据目录；即使官方服务停止，本地功能与数据导出依然可用。
- **玻璃盒透明（BYOK）。** 使用你自己的 API Key，桌面与命令行均按真实请求展示目标协议、端点、账号来源、缓存命中与命令实际隔离状态；联网由你决定，默认不将本地存储宣传为“全部离线”。
- **可观察、可中断、可恢复。** 权限判定落在实际执行边界，Windows 原生沙箱与原生凭证录入窗保护高风险动作；提供多道逃生舱（内置浏览器一键人工接管、全局急停、回收站、时间旅行冲突预览）。
- **有证据的本地记忆（ACE）。** 从任务轨迹提炼候选经验并校验失败→修改→同目标复验的因果证据，拒绝凭空归因；效果以可复现的离线对照评测检验，不夸大未证实收益。

## 为什么和常见聊天壳不一样

### 1. 一扇窗内联闭环，不用切五个软件

三栏轻量布局把项目与会话、对话、以及右侧工作台（文件树、Monaco / Milkdown 编辑器、差异、ConPTY 终端、独立 `WebContentsView` 内置浏览器、只读代码审查页签）放在同一扇窗内，支持多窗分离与桌面 / `m90` CLI 共用同一颗无头内核（**MileCore**）。

### 2. 玻璃盒可观测与四道逃生舱

- **上下文与开销透明**：提供上下文透视镜（可按会话屏蔽注入层）、Prompt Cache 命中展示，以及按量/订阅分账的本地用量统计（明确标注估算值，不冒充厂商账单）。
- **一键隐私/演示遮罩**：截图、录屏或协作演示时，一键遮蔽本机路径、会话标题、自定义端点地址与金额显示。
- **四道逃生舱**：内置浏览器一键人工接管、桌面操控全局急停（`Ctrl+Alt+X` / 运行条按钮 / 悬浮小窗 `Esc`）、删文件默认进系统回收站、时间旅行先预览冲突再决定回滚或分叉。

### 3. 抗中断执行护栏

- **多协议 BYOK 与账号池**：支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 与 Google Gemini；内置多协议预设、同预设多开、账号池冷却与路由组 429 自动切备模 / 冷却恢复。
- **长任务韧性**：SSE 流中断原地续接、卡死检测纠偏、Prompt Cache 前缀保护与三级压缩、超过 24K 字符的大输出自动脱敏外置落盘并支持按关键词回查、主窗口崩溃有界自恢复。

### 4. 为高频开发打磨的细节

- **`/btw` 只读侧边支线**：任务跑一半临时插问旁支问题，不污染主会话上下文。
- **运行中排队与插话引导**：不用强停重来，可在工具步间插话纠偏或排好下一条消息自动续跑。
- **文件快链接胶囊**：回复里的 `path:line:col` 自动变成可点胶囊，直接定位到右侧编辑器行列。
- **纯本地零调用输入预测**：空框动作建议与余句补全（`Tab` 采纳为草稿不发送），零远端请求。
- **跨会话 FTS5 全文检索**：覆盖正文、思考与工具载荷，自动展开折叠块并还原阅读位置。
- **自主整理的本地模型参考库**：`mile90-public-reference` 依据公开官方 API 文档构建，仅对已确认收录的型号返回公开能力（未知型号不按家族正则猜能力或推理档位，单一厂商官方端点绝不跨供应商或借协议错配/非规范参数落入中转推断）；供应商标识采用原创单色双字母徽标，官方端点身份在 URL 规范化前先做严格原始 ASCII DNS 与精确地域白名单校验，用户自选图标只作视觉装饰。

## 核心能力速览

| 领域 | 当前实现（`0.14.0-dev.1`） | 源码 / 文档入口 |
| --- | --- | --- |
| **桌面工作台 + `m90` CLI** | 桌面端与 `m90` 共用 MileCore 内核与 SQLite Schema v22；CLI 支持交互会话、`-p` 只读无头打印与 `--json` NDJSON 事件流 | [session-service.ts](src/core/session-service.ts) · [src/cli/](src/cli/) |
| **多协议 BYOK 与账号池** | 4 种标准协议、8 家多协议预设、同供应商多账号、原创单色双字母标与官方域名防仿冒 | [安装与使用](docs/install-and-usage.md) · [BrandLogo.tsx](src/renderer/src/components/settings/BrandLogo.tsx) |
| **本地记忆与 ACE 复盘** | `fact` / `playbook` / `episode` 分层与全局/项目作用域；因果证据校验、版本冲突检测、事务级整理撤销 | [架构说明](docs/architecture.md) · [离线评测](docs/benchmarks.md) |
| **权限、沙箱与凭证** | `readOnly` / `ask` / `autoEdit` / `smart` / `full` 五档权限与独立计划模式；Windows 原生 `WRITE_RESTRICTED` 受限令牌 + Job Object 沙箱；原生凭证录入窗隔离明文 | [安全与隐私](docs/security-and-privacy.md) |
| **文件恢复与时间旅行** | 按消息选择仅恢复文件 / 仅分叉对话 / 两者同时，恢复前检查冲突并如实报告部分写入 | [time-travel.ts](src/core/session/time-travel.ts) |
| **桌面操控（默认关闭）** | 优先后台动作、前台需单次确认；运行期间提供全局急停 `Ctrl+Alt+X` 与悬浮窗 `Esc` | [安全与隐私](docs/security-and-privacy.md) |
| **官方插件与生态扩展** | `voice-input`、`hardware-diagnostics`、`disk-cleanup`、`sticker-pack` 四款官方插件，以及 MCP 与项目技能扩展 | [plugins/](plugins/) |

> **说明：** 完整 TUI 体验、其他操作系统支持、Office 编辑以及正式签名安装包仍在规划与验收中。

## 架构概览

```mermaid
flowchart TD
  R["src/renderer · 工作台 (React)"] --> P["src/preload · 桌面桥接"]
  P -->|IPC| M["src/main · 主进程 (Electron)"]
  M --> H["src/host · 宿主运行时与 IPC 路由"]
  C["src/cli · m90 (Node.js)"] --> H
  H --> K["src/core · MileCore 内核（会话、工具、权限与记忆）"]
  K --> DB["SQLite (Schema v22)"]
  H --> PL["plugins/ · 官方插件"]
  M --> RES["resources/ · Windows 原生资源"]
  H --> RES
  S["src/shared · 契约、预设与本地化"] -.-> R
  S -.-> P
  S -.-> H
  S -.-> K
  S -.-> C
```

桌面与 CLI 指向同一数据目录时共享会话与记忆（写入受运行租约约束）；桌面凭证使用系统安全存储加密，纯终端通过环境变量读取密钥。更多细节见 [docs/architecture.md](docs/architecture.md)。

## 快速开始

### 环境要求

- **操作系统：** Windows x64
- **Node.js：** `>= 22.12.0`（开发与 CI 推荐 Node.js 24）
- **包管理器：** npm（锁文件统一指向官方源 `https://registry.npmjs.org/`）

### 安装与启动

```sh
git clone https://github.com/Gazer-887/mile90.git
cd mile90
npm ci
npx install-electron
npm run dev
```

如果需要在开发态启用离线语音输入插件（`sherpa-onnx-node` 及 Windows x64 原生库），额外安装语音插件自身的锁定依赖：

```sh
npm --prefix plugins/voice-input ci
```

语音模型、词表与 VAD 资产不随仓库分发，需在应用内语音面板另行下载；下载完成后识别在本机离线执行。

### 使用 `m90` 命令行

构建后可直接通过 `node out/cli/bin.js`（或安装后的 `m90`）运行，纯终端通过环境变量读取供应商密钥（例如 `DEEPSEEK_API_KEY`）：

```sh
npm run build:cli
node out/cli/bin.js help
node out/cli/bin.js auth status
node out/cli/bin.js -p "概括 README.md 的主要内容" --cwd .
```

> 不传 `--cwd` 时，CLI 新建会话的工作目录会回退至数据目录下的 `default-workspace/`。要操作当前项目请显式传入 `--cwd .`。

### 常用命令

| 目的 | 命令 |
| --- | --- |
| 开发模式启动桌面端 | `npm run dev` |
| 增量自检（编码 / Lint / 类型） | `npm run check:quick` |
| 完整工程门禁 | `npm run check:full` |
| 构建桌面应用（含 CLI） | `npm run build` |
| 单独构建 CLI | `npm run build:cli` |
| 生成本机解包试用目录 | `npm run dist:dir` |
| 第三方声明同步与许可检查 | `node scripts/build/gen-third-party-notices.mjs --check` |
| 桌面制品许可完整性与回执门禁 | `npm run check:release:artifact` |
| 开源净仓与许可检查 | `node scripts/check-open-source.mjs` |
| 全仓文本编码与行尾检查 | `node scripts/check-bom.mjs --all` |

### 复现 ACE 离线评测（无需密钥）

```sh
npm run build && node scripts/eval/ace-reliability-eval.mjs
```

该评测零网络、零模型调用，输出无记忆 / 旧模式 / 增强模式的因果提取、风险注入与预算对照报告；指标口径与适用边界见 [docs/benchmarks.md](docs/benchmarks.md)。

## 目录结构

```text
mile90/
├── src/
│   ├── main/        # Electron 主进程、窗口与系统集成
│   ├── preload/     # 受约束的预加载桥接接口
│   ├── renderer/    # React 桌面工作台界面
│   ├── host/        # 宿主运行时、IPC 路由、数据目录与凭证
│   ├── core/        # MileCore 内核（会话、工具、权限、时间旅行、ACE 记忆）
│   ├── cli/         # m90 命令行入口与输出适配
│   └── shared/      # 共享契约、供应商预设与中英本地化
├── plugins/         # 官方插件（voice-input / hardware-diagnostics / disk-cleanup / sticker-pack）
├── resources/       # Windows 原生辅助程序源码（沙箱 / 凭证录入窗 / CLI 启动器）与图标
├── scripts/         # 构建、编码、开源净仓、评测与质量门禁脚本
├── tests/           # 单元、宿主、安全、渲染与 CLI 回归测试
└── docs/            # 架构、安装使用、安全隐私与离线评测文档
```

## 文档与治理

| 类别 | 链接 |
| --- | --- |
| **使用与排查** | [安装与使用](docs/install-and-usage.md) · 协议预设、账号池、`m90` 命令与常见问题 |
| **设计与评测** | [架构](docs/architecture.md) · [离线评测](docs/benchmarks.md) |
| **安全与隐私** | [安全与隐私](docs/security-and-privacy.md) · [漏洞私密报告策略](SECURITY.md) |
| **参与贡献** | [贡献指南](CONTRIBUTING.md) · [行为准则](CODE_OF_CONDUCT.md) · [变更日志](CHANGELOG.md) |
| **许可与声明** | [LICENSE](LICENSE) · [NOTICE](NOTICE) · [第三方声明清单](THIRD_PARTY_NOTICES.txt) |

## 开源许可与声明

本项目源码基于 [Apache License, Version 2.0](LICENSE) 开源，由个人开发者 `Gazer-887` 独立开发并持有版权。许可采用分层治理：两份 npm 生产锁文件收录的 334 个依赖包与项目直接引入源码均采用与 Apache-2.0 兼容的宽松开源许可（零 GPL/AGPL/LGPL/SSPL/UNKNOWN）；当自行构建或分发 Electron 标准桌面二进制制品时，随运行时动态链接的 Chromium `ffmpeg.dll`（`LGPL-2.1-or-later`）按 [scripts/build/runtime-license-policy.json](scripts/build/runtime-license-policy.json) 单独分层登记与受控审计（不扩大为其他 copyleft 组件的通用引入授权），并须通过 `LICENSES.chromium.html` 与制品门禁核验；公开发布 Windows 二进制安装包前须另行满足 LGPL v2.1 对应源码与构建配置等外部履约前置检查。离线语音模型与 VAD 资产不随仓库分发。完整组件清单、版本与分发边界见 [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)。

文档与预设配置中提及的第三方模型供应商、协议或产品名称仅用于识别与兼容性说明，不代表任何关联、赞助或背书关系。

---

*一切都会越来越好。*
