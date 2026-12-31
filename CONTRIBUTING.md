# 参与九十里路（Mile90）开发

感谢你关注并参与九十里路。请在提交问题或代码前花一分钟阅读本指南。

## 行为准则与安全报告

- 参与社区讨论与协作请遵守 [行为准则](CODE_OF_CONDUCT.md)。
- **发现未公开的安全漏洞，请勿提交公开 Issue**，请按照 [安全策略](SECURITY.md) 使用 GitHub Private Security Advisories 私密报告。

## 本地环境

- 操作系统：Windows x64
- Node.js：`>= 22.12.0`（开发与 CI 推荐 Node.js 24）
- npm：请使用 `npm ci` 按锁文件安装依赖

```sh
npm ci
npx install-electron
# 可选：离线语音插件依赖
npm --prefix plugins/voice-input ci
npm run dev
```

建议始终使用**新建的空项目**或可丢弃副本复现问题；模型调用、第三方插件与本地文件访问均由你自行控制。

## 提交 Issue

请优先使用仓库内置的 Issue 表单模板（Bug 报告 / 功能建议），并尽量包含：

1. 所用提交 SHA 或版本（如 `0.14.0-dev.1`）、Windows 与 Node.js 版本。
2. 最短可复现步骤、预期结果与实际结果。
3. 涉及文件恢复、权限或存储时，注明原件是否另有备份、磁盘真实状态与界面展示是否一致。

> [!WARNING]
> **隐私红线：** 请仅使用虚构示例数据。**切勿**在 Issue、PR、评论或截图中粘贴真实 API Key、口令、个人目录路径、完整聊天记录、真实 SQLite 数据库文件或未脱敏日志。

## 提交 Pull Request

1. **保持改动聚焦。** 一次 PR 集中解决一个明确问题，避免夹带无关格式化或大范围顺手重构。
2. **补齐可证伪检查。** 同时覆盖正常路径与失败/拒绝路径：
   - 修改权限、沙箱或文件写入时，确认拒绝或取消后真实磁盘状态未发生变化；
   - 修改 UI 时，核对深浅双色、窄窗布局、键盘焦点与控制台报错。
3. **写清验证范围。** 在 PR 说明里列出实际运行过的命令、通过结果以及**仍未验证的条件**（不要把局部测试写成全量通过）。
4. **守住净仓与编码规范。** 所有文本文件使用无 BOM UTF-8 与 LF 行尾（`.cmd` 脚本除外）；严禁将个人路径、内部记录、测试数据目录、构建产物或凭证提交进仓库。

### 提交前常用检查

```sh
node scripts/check-bom.mjs --all
node scripts/check-open-source.mjs
node scripts/build/gen-third-party-notices.mjs --check
node scripts/build/gen-model-reference.mjs --check
npm run check:quick
```

完整 Git 检出下建议运行全量工程门禁：

```sh
npm run check:full
```

如改动了记忆与复盘逻辑，建议一并复跑零密钥离线评测：

```sh
npm run build && node scripts/eval/ace-reliability-eval.mjs
```

发布签名、安装器与正式更新源由维护者在正式发布前单独核验。

## 依赖与许可规范

- **官方源铁律：** 提交到仓库的 `package-lock.json`（含 `plugins/voice-input/package-lock.json`）中所有 `resolved` 地址必须指向官方 `https://registry.npmjs.org/`，**不得提交镜像站 URL**。本地开发机如需加速，请仅配置在个人用户级 npm 设置中。
- **分层许可准入政策（路线 A）：**
  - **项目自主源码：** `Apache-2.0`。
  - **直接引入的第三方源码与 npm 生产依赖：** 维持严格宽松许可准入，严禁引入 GPL / AGPL / LGPL / SSPL 或未知许可依赖。
  - **Electron 标准桌面运行时：** 仅允许按 [scripts/build/runtime-license-policy.json](scripts/build/runtime-license-policy.json) 登记、核实并履行相应义务的运行时许可例外——即标准 Electron 随附的非 GPL、动态链接 Chromium `ffmpeg.dll`（`LGPL-2.1-or-later`）。该例外**严禁扩大**为引入其他任意 LGPL / GPL / AGPL / SSPL 组件的通用授权；其他新发现的互惠组件须单独登记与核实。
  - **可选下载组件：** 单独核验来源、许可、下载行为及分发责任（如 `trycua/cua`、SenseVoiceSmall、Silero VAD，均不随仓打包）。
  - **公开二进制制品：** 必须通过 `scripts/build/audit-artifact-licenses.mjs` 与两阶段制品门禁 `npm run check:release:artifact` 核验实际解包目录与安装包有效载荷，并在公开发布二进制前另行满足 LGPL v2.1 对应源码等外部履约前置检查。
- **同步第三方声明：** 增删或升级任何生产依赖后，运行：

  ```sh
  node scripts/build/gen-third-party-notices.mjs
  node scripts/build/gen-third-party-notices.mjs --check
  ```

## 贡献许可

根据 [Apache License, Version 2.0](LICENSE) 第 5 条，你主动向本仓库提交的任何贡献（除非你明确书面声明为“Not a Contribution”），均默认按 Apache-2.0 许可条款授权合并与再分发。
