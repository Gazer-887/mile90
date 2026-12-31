# GenUI 协议层移植声明

本目录（`client/`、`shared/`）的协议层代码移植自开源插件
`@changfenhuang/dsh-genui` v0.15.0（MIT，Copyright 2026 dsh-external），
源码取自 npm 包的 `src/` 目录。
完整许可见同目录 `LICENSE`。

## 移植范围

围栏语言归一、JSON 修复、流式部分解析、spec 类型与白名单 schema、
规范化、限制、值安全工具、诊断、guard 校验/降级管线、计算字段引擎、
安全数学、submit 成员规则、表格明细、map 数据校验、面板合并。

## 本地修改

- 导入扩展名由 `.ts` 改为 `.js`（适配本项目 NodeNext 解析）。
- 目录结构保持原样（`client/`、`shared/`）以维持相对导入。
- 渲染层组件为九十里路原生实现（`src/renderer/src/components/genui/`），
  不在本目录；不携带上游 standalone 运行时与 DSH 宿主耦合。
- `teaching.ts` 增加一句消歧：「`dsh-ui` 不是可调用的工具，是回答正文里的围栏语法」。
  原因：模型会把 `dsh-ui` 当工具名调用，触发未知工具 → 早先会 abort 整轮
  （M4 切片 8 真机验收实测）。属提示词措辞补充，不改上游逻辑。
- 本目录 `.ts` 文件剥离 UTF-8 BOM（字节层，仅删首三字节，内容零改动）。

## 上游许可附注

- 上游 THIRD_PARTY_NOTICES：图标几何 vendored 自 OpenAI Apps SDK UI（MIT）；
  MapLibre GL JS（BSD-3-Clause）。本批未移植图标数据与 map 渲染，
  后续批次移植时须携带相应声明。
- `client/spec.ts` 中的 27 类编辑图表类型定义参考并移植自 `cathrynlavery/diagram-design`（MIT），
  上游版权署名：`Copyright (c) 2025 Cathryn Lavery`。
