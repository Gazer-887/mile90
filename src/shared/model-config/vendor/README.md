# vendored CEL 引擎

`cel-engine.mjs` 是 `@marcbachmann/cel-js@8.0.0`（MIT）的**受限构建 bundle**，不是上游原样文件。

## 为什么 vendored

上游解析器需要三处构建期补丁才能满足本产品的受限 CEL 契约：

1. 数值字面量在 BigInt 转换前按 JSON 数值语法与安全整数校验（拒绝 `0x10`、`10u`、`01`、不安全整数等）。
2. CEL 原生没有一元 `+`；在真实语法产生式中降为两次类型严格的一元 `-`。
3. `parseUnary` 深度限制。

补丁锚点对上游版本敏感。直接 vendored 已验证的 bundle 可固定字节、免除构建期补丁步骤，
渲染层 / 核心 / CLI / vitest 共用同一产物。受限 AST 策略（禁函数/成员/索引、唯一变量、
资源限制、JSON 安全结果）在 `../cel-mapping.ts`，不在 bundle 内。

## 许可与出处

- 上游：https://github.com/marcbachmann/cel-js ，MIT，见 `cel-engine.LICENSE.txt`（含本地修改声明）。
- 再生脚本：`scripts/build/build-cel-engine.mjs`（需要 rolldown 与上游 8.0.0 包目录作为显式输入）。
- 升级流程：改上游版本 → 跑再生脚本 → 全量运行 `tests/model-config/` 契约测试 → 更新 LICENSE 声明。

## 验证

本 bundle 与原型阶段通过 23+ 契约测试的产物逐字节一致（SHA-256 核对），
产品侧契约测试见 `tests/model-config/model-runtime.test.ts`。
