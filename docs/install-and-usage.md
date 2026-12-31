# 安装与使用

## 选择运行方式

在 Windows x64 上使用 Node.js 24 与 npm。项目声明的 Node.js 下限为 `22.12.0`，开发与 CI 建议使用 24。以下命令均在仓库根目录执行。

```sh
npm ci
npm --prefix plugins/voice-input ci
npm run dev
```

第二条命令安装语音插件自身的锁定依赖（`sherpa-onnx-node` 与 Windows x64 原生库）。根目录依赖清单不包含插件子目录；跳过这一步不影响其他功能，但语音插件会停留在「语音引擎未安装」。语音模型、词表与 VAD 资产不随源码或安装包分发，需在语音面板另行下载（会消耗网络流量），下载完成后识别在本机离线进行。

开发窗口关闭后，可按需要选择构建入口。

| 目标 | 命令 | 产物或前提 |
| --- | --- | --- |
| 构建应用（含 CLI） | `npm run build` | 编译输出位于 `out/` |
| 只构建 CLI | `npm run build:cli` | 用 `node out/cli/bin.js help` 检查入口 |
| 本机目录版（源码试用） | `npm run dist:dir` | 跳过发布回执门禁，在 `release/win-unpacked/` 生成解包目录 |
| 维护者正式分发包 | `node scripts/build/run-dist.mjs` | 需当前干净提交对应的全套本地发布审核回执，缺失或不匹配即停止 |

目录版与正式分发包都会在构建时编译并打包 Windows 原生辅助程序（沙箱启动器、原生凭证录入窗和 `m90` 启动器，使用系统自带的 .NET Framework C# 编译器）。无参数 `run-dist.mjs` 面向已完成本地验收与独立审查的发布流程，所需审核回执不随公开仓库分发；公开开发预览期（`-dev` 版本）不发布预构建安装包，自行从源码试用请用 `npm run dev` 或 `npm run dist:dir`，解包版主程序为 `release/win-unpacked/九十里路.exe`。通过本地验收与独立审查并完成正式打包后，两个 x64 产物位于 `release/`（文件名中的 `<version>` 对应当前 `package.json` 的 `version`，与 `electron-builder.yml` 的 `artifactName` 模板一致）：

- **NSIS** · 运行 `Jiushililu-Setup-<version>-x64.exe`，按向导选择目录。向导默认勾选「安装 m90 命令行并加入用户 PATH」，安装后重新打开终端即可在任意目录调用 `m90`。
- **Portable** · 直接启动 `Jiushililu-Portable-<version>-x64.exe`。免安装只表示不运行安装向导，数据不会自动放到可执行文件旁边；它与安装版默认读取同一数据位置，移动可执行文件不会迁移数据。需要独立数据时，请先设置 `JIUSHILILU_DATA_DIR` 再启动。

## 选定数据目录

Windows 默认数据目录为 `%APPDATA%/jiushililu`。数据位置按以下顺序取第一个命中项：CLI 的 `--data-dir <目录>`（仅 CLI）→ `JIUSHILILU_DATA_DIR` 环境变量 → `%APPDATA%/jiushililu/local-config.json` 中的 `dataDir` → 默认目录（若 `%APPDATA%` 未设置，以上 `%APPDATA%` 前缀统一回退为用户目录下的 `AppData/Roaming`）。切换位置不会迁移旧数据。

如果桌面与终端看到不同会话，先检查两端的启动环境、命令行参数和上述 `local-config.json` 中的 `dataDir`。工作目录 `--cwd` 决定任务在哪个项目执行，与会话存储位置无关。

## 接入模型并运行首个任务

1. 在桌面设置中选择供应商预设或添加自定义供应商。按账号实际开通的接口选择协议，检查服务地址和认证方式。
2. 使用自己的 API Key。需要多个账号时，在「账号池」点击「添加账号」，填写「账号标签」和 API Key 后点「保存」，确认该账号已启用且状态为「可用」。选择该账号有权调用的模型。
3. 选定工作目录后，在「设置 → 行为与工具」把「新会话默认权限」设为「只读」（若已开启「沿用上次权限选择」，先将其关闭），再新建会话并发送「请阅读 README.md，概括这个项目的用途」。主会话输入台的权限菜单默认只列出「每次询问」「自动编辑」「智能审批」「极速」四档，不列「只读」；试完可在同一设置项改回默认权限。模型请求可能产生供应商费用。

### 八家多协议预设

表中 Chat 指 OpenAI Chat Completions，Responses 指 OpenAI Responses，Messages 指 Anthropic Messages，Gemini 指 Google Gemini。勾选表示预设提供该协议的配置，实际可用模型取决于账号和服务端。

| 预设 ID | Chat | Responses | Messages | Gemini |
| --- | :---: | :---: | :---: | :---: |
| `openrouter` | ✓ | ✓ | ✓ | — |
| `xai` | ✓ | ✓ | — | — |
| `bailian` | ✓ | — | ✓ | — |
| `zhipu-glm` | ✓ | — | ✓ | — |
| `opencode-go` | ✓ | ✓ | ✓ | — |
| `ark` | ✓ | ✓ | ✓ | — |
| `qianfan` | ✓ | ✓ | ✓ | — |
| `opencode-zen` | ✓ | ✓ | ✓ | ✓ |

切换协议时重新核对地址。模型列表与推理接口可能使用不同路径。`opencode-go` 和 `opencode-zen` 的 Messages 认证方式不会自动确定，需要手动选择（百炼订阅版 `bailian-token-plan` 的 Messages 同样需手动选择）。

## 使用 m90

纯终端通过环境变量读取密钥，无法解密桌面端保存的密文。以 DeepSeek 为例，向当前进程提供 `DEEPSEEK_API_KEY`，再执行 `m90 auth status` 查看配置状态。不要把密钥写入命令参数或项目文件。

```sh
m90 help
m90 auth status
m90 -p "概括 README.md 的主要内容" --cwd .
m90 run "列出构建入口" --cwd . --mode readOnly
m90 sessions
```

在交互终端（TTY）中直接运行 `m90` 进入常驻交互终端；非交互环境不带参数运行 `m90` 只打印帮助并返回。`-p` 默认使用 `readOnly` 权限，可加 `--json` 输出 NDJSON 事件流（`--json` 仅用于 `-p` / `--print`）。`m90 run` 新建会话默认使用 `ask` 权限；非 TTY 环境下，显式指定或目标会话处于 `autoEdit`、`smart`、`full` 档位的 `run` / `resume` 会拒绝执行（退出码 2）。

注意 `--cwd`：不传 `--cwd` 时，CLI 新建会话的工作目录回退为数据目录下的 `default-workspace/`，不是当前终端目录。要处理当前目录的项目文件，像上面示例一样显式加 `--cwd .`（或 `--cwd <项目目录>`）。

源码构建后若尚未安装命令行，以下各命令的 `m90` 可替换为 `node out/cli/bin.js`。将尖括号部分替换为实际 ID。

| 命令 | 用途 |
| --- | --- |
| `m90 status --session <会话ID>` | 查看会话与写入租约（也可写 `m90 status <会话ID>`） |
| `m90 result <会话ID>` | 查看最终回复、用量和文件改动摘要 |
| `m90 resume <会话ID> "继续检查"` | 恢复中断的轮次并追加输入 |
| `m90 stop <会话ID>` | 只支持本进程中的运行，不能从另一个终端跨进程停止 |

## 常见问题

| 现象 | 处理 |
| --- | --- |
| 报告未配置密钥 | 确认账号已启用、供应商 ID 正确，终端进程已继承对应环境变量。配置状态不能证明服务端已接受密钥。 |
| 模型请求超时 | 检查应用的直连、「跟随系统」或自定义代理设置，再核对终端环境的 `HTTPS_PROXY`、`HTTP_PROXY` 和绕行列表 `NO_PROXY`。 |
| 命令提示兼容回退 | 查看结果中的实际隔离状态。若任务必须限制写入，暂停执行并检查沙箱辅助程序与所用 shell（如 MSYS2 走 `direct-job`），避免直接重试。 |
| 调整语言或字号 | 在「设置 → 通用」中找到「语言」，选择「跟随系统」「简体中文」或「English」。在「设置 → 外观」中调整「界面字号」。 |
