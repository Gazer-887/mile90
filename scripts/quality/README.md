# 交付检查

在仓库根目录执行。所有回执留在本机。检查命令不授权打包、安装或发布。

| 时机 | 命令 | 核对内容 |
| --- | --- | --- |
| 日常改动 | `npm run check:quick` | 增量编码、静态检查与类型 |
| 提交前 | `node scripts/check-bom.mjs --staged` | 索引实际内容。另用 `git diff --cached --name-only` 核对文件归属 |
| 候选与正式版本 | `npm run check:full` | 全仓文本、冻结文件、模型与开源声明、类型与风格、桌面与 CLI 构建、测试明细和构建产物复核 |
| 未提交候选验收 | `npm run accept:suite -- --engine-run <运行标识>` | 绑定指定全检生成的桌面产物，在隔离 Electron 中使用本地模拟服务。浅色和深色各完成同一会话两轮收发，检查反馈、分叉、落库、进程和端口 |
| 干净提交验收 | `npm run accept:suite` | 自动核对当前提交的最新工程回执，禁止选用历史回执 |
| 最终核收（第一阶段：源码候选） | `npm run check:release` | 只读检查当前提交与六份源码/验收证据（无构建前循环依赖），非零退出时按提示补证或修复 |
| 桌面二进制制品核收（第二阶段） | `npm run check:release:artifact` | 自行核验当前提交第一阶段主回审（外部 `--review-sha256` 仅作额外锁定），强绑定 `engine.desktop` 桌面代码哈希与 `app.asar` 内代码，核验 `release/win-unpacked` 全文件清单、受审第三方原生二进制可信来源基线（`trusted-native-binaries.json`）、路线 A 政策、许可完整性以及 Setup/Portable 双包装内部 `app-64.7z` 载荷（默认双包装必检；`--unpacked-only` 仅用于显式解包核验；`--diagnose` 仅作只读诊断，不具备正式准入资格）；`run-dist.mjs` 与 `m655-install.mjs` 自动强制执行 |
| 本地交接 | `npm run check:handoff` | 检查恢复快照与总账的当前提交、下一步，以及进度索引、最新日期和提交 |

## 使用边界

- 全检先生成本轮产物，再让测试读取入口引用的样式，测试后复核桌面摘要。单独跑团队视图证据测试前先执行 `npm run build`。`run-dist.mjs` 非目录打包只放行本轮新生成的安装包、对应 blockmap 与便携包（拒绝沿用旧文件），并输出 `DIST_ARTIFACTS` 摘要清单与 `DIST_SETUP_SHA256`；`release/` 目录中的其他历史文件不参与脚本核对。

- 未提交的工作树先运行全检。从末行输出的 `evidence/quality/candidates/<运行标识>/engine.json` 取目录名，作为 `--engine-run` 的值。核对两次运行的提交、暂存区摘要、工作树内容和桌面产物一致，实机回执须有 `engineBound: true`，且 `engineRun` 指向该次全检。期间若改文件或调整暂存，须重新全检。
- 未提交时直接运行 `npm run accept:suite` 只做预跑。即使场景成功，未绑定工程回执的结果也不能签收。候选回执仅保存在各自运行目录，不能作为正式打包的依据。
- 在已审提交上，从干净工作树顺序重跑全检、实机，不能在执行中切版本、改文件或并行重建。每次运行保留独立目录。干净版本还会在 `evidence/quality/<完整提交号>/` 更新当前回执。新一轮开始时旧通过状态失效。重新全检后需重新验收及核对受影响证据。
- 实机默认只覆盖本地桌面会话。回执中的 `excluded` 列出未执行的专项。按改动范围另验安装、服务、窗口、权限、数据恢复等，写明对应证据和未覆盖项。隔离库校验仅证明本次隔离数据状态。正式数据基线须在单独授权下按实际目录核对。
- 正式操作须另有授权。不要直接调用底层打包器。脚本防止流程漏项和误用旧结果，无法鉴别伪造者身份，不能替代对审查者、原始记录和制品签名的核验。通过准入后仍须检查安装结果、回退可用性和数据完整性。

## 隔离更新交接（Windows）

在同一全检构建上先跑默认消息验收，再用 `npm run accept:suite -- --scenario update --engine-run <候选全检编号>`。干净提交只省略 `--engine-run <候选全检编号>`，`--scenario update` 必须保留，否则跑的仍是消息验收。需要普通权限可见桌面、系统 .NET Framework 编译器和带配置的 OpenSSL。禁止指定外部应用或沿用旧脚本的仅恢复开关。

更新专项按顺序从浅色窗口下载、取消、重试、忙时暂缓，交接后在同一临时目录切到深色、清空更新源，再启动并重试。两次均使用只写启动记录的临时程序。截图须在设置面板过渡结束后再取，带过渡残影的图不能作为该主题的真窗证据。验收只证明离线交接与旧版恢复，真实安装、生产升级和回退另验。

分别核对同轮全检下最新的 `acceptance.json` 与 `update-acceptance.json`，按 startedAt 区分尝试，时间冲突或中断时不得回退取旧结果。核对运行目录中的分段记录、截图摘要、两次独立启动与资源回收，缺任一场景不能签收本批。更新专项不能代替发布准入要求的消息验收。安装验收前先按正式入口检查准入与授权，纯目录构建只用于本地检查。

## 当前提交的回执

六份 JSON 共用字段为 `version`（数字 1）、`head`（完整提交号）、`tree`（完整 Git 树号）、`passed` 和 `partial`。仅通过且完整的记录可放行。失败或缺项保留实际结果。不要把旧记录直接改成通过。

1. `engine.json` 和 `acceptance.json` 由上述命令生成。实机回执关联工程回执 SHA-256 及主进程、预加载和渲染产物摘要。
2. `mutation.json` 的 `cases` 至少包含一项生产变异。只改测试期望的记录单列为 `assertion-self-check`，不得放进 `cases`。旧回执保留原文，不可直接套用。同一生产文件变异后的摘要、测试文件、用例名和断言行组成唯一记录，重复登记会被拒绝。
   - 基线先绿，在隔离副本更改一处生产逻辑，测试不变。每项写 `kind=production`、本批变更的 `source`（src 或 scripts/quality、scripts/build 下的实现）、`test`（tests 或 scripts/probes 下的单测），均用仓库相对正斜线路径。写明 `assertion`（Vitest fullName）、`line`（目标断言行号，从 1 开始）、`failure`（AssertionError 首行全文）、`redExitCode=1`、`greenExitCode=0`。
   - 对源码依次实测 `beforeSha256`、`mutatedSha256`、`restoredSha256`，同期对测试实测 `testSha256`、`redTestSha256`、`greenTestSha256`。均为原文件字节的小写十六进制摘要。
   - 在回执同级的 `mutations/<从 0 开始的数组下标>/` 保存 `diff.json`（source、UTF-8 字节偏移 offset、替换前后原文 removed 与 added）、`red.json` 和 `green.json`（指定同一文件和唯一目标用例，Vitest --reporter=json --outputFile=... 原始报告）。分别登记 `diffSha256`、`redSha256`、`greenSha256`。同文件其他用例可因 -t 被过滤。门禁按提交原文重建变更并核对日志，审查者仍需确认变更确实移除了目标行为、失败原因正确及日志来源可信。
3. `visual.json` 用 `applicable` 说明适用性。适用时提供 `light`、`dark` 独立结论和 `p0`、`p1`。界面变动必须通过双主题检查。确实无关时只附不适用原因 `reason`，不可伪造视觉结果。
4. `independent.json` 由独立审查者填写。记录 `base`（此次审查范围起点的完整祖先提交号）、`reviewer`、`model`、`framework`、`materials`、`independentContext`，分列 `standards` 与 `spec`（PASS 或 FAIL）、`standardsBasis`、`specBasis` 和未关闭的 `p0`、`p1` 数量。写清依据、范围和专项验收。修复后由独立审查者复核。
5. `review.json` 由主会话最后填写，使用相同的 `base` 并记录本人的审查者、模型、框架、材料四个字符串。核对差异与实测且接受后 `decision` 为 ACCEPT。`sha256` 对象按 `engine`、`acceptance`、`mutation`、`visual`、`independent` 记录其余五份实际文件的小写 SHA-256。可用 PowerShell 的 `(Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLowerInvariant()` 核对。

## 交接与复盘

仅在具备本地项目记录的工作区使用交接检查。快照独立行写“总账 文件名.md”。快照与总账各用独立行写“当前提交 完整提交号”和“下一步 具体操作”。进度末条标题包含日期和提交号，索引更新日期及二、三级标题总数。检查只比较明确字段，正文仍需人工核对。

`npm run check:handoff -- --history 批次目录名 提交号` 从旧验收摘要、工程日志及独审原文列出复查线索。仅支持旧版日志布局。未找到记录时显示 UNKNOWN 或空值。退出成功仅表示读取完成。历史回放不写发布回执。
