## 变更摘要（Summary）

<!-- 简明说明本次 PR 解决了什么问题、采用了什么改法，以及为什么这样改。 -->

## 关联 Issue（Related Issue）

<!-- 例如：Closes #123；若无对应 Issue 请简述背景。 -->

## 验证证据与未覆盖边界（Verification）

请列出实际运行过的命令和结果，并如实注明未验证的场景：

- [ ] `node scripts/check-bom.mjs --all`
- [ ] `node scripts/check-open-source.mjs`
- [ ] `node scripts/build/gen-third-party-notices.mjs --check`
- [ ] `node scripts/build/gen-model-reference.mjs --check`
- [ ] `npm run check:quick` 或 `npm run check:full`（请注明实际执行的命令）
- [ ] 如涉及权限、沙箱或文件写入：已验证拒绝/取消后的真实磁盘状态未变
- [ ] 如涉及界面改动：已检查浅色/深色双主题、窄窗与键盘焦点

```text
（在此粘贴关键命令与退出码摘要，注意脱敏）
```

**未覆盖范围：** <!-- 例如：未实测离线语音模型下载、未实测真实供应商计费接口等 -->

## 隐私、依赖与许可自检（Checklist）

- [ ] 不含真实 API Key、口令、个人路径、真实数据库、未脱敏截图或内部记录
- [ ] 若改动依赖：锁文件全部指向官方 `https://registry.npmjs.org/`，无新增 GPL/AGPL/LGPL/SSPL/UNKNOWN npm 或直接源码依赖（运行时例外仅限于 `scripts/build/runtime-license-policy.json` 已登记的 Electron `ffmpeg.dll`），且已执行 `node scripts/build/gen-third-party-notices.mjs --check`
- [ ] 改动保持聚焦，未夹带无关修改或构建产物
- [ ] 贡献符合 [Apache-2.0](https://github.com/Gazer-887/mile90/blob/main/LICENSE) 与 [贡献指南](https://github.com/Gazer-887/mile90/blob/main/CONTRIBUTING.md)
