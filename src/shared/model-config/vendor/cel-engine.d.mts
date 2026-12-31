/**
 * @marcbachmann/cel-js 8.0.0 的受限 vendored bundle 类型声明。
 * 仅声明本项目受限 CEL 求值用到的 API 面；完整上游类型见包仓库。
 * bundle 含构建期补丁（JSON 数值字面量守卫、一元 + 降为两次一元 -），
 * 见 cel-engine.LICENSE.txt 与 scripts/build/build-cel-engine.mjs。
 */

export interface CelParseLimits {
  maxAstNodes?: number;
  maxDepth?: number;
  maxListElements?: number;
  maxMapEntries?: number;
  maxCallArguments?: number;
}

export interface CelEnvironmentOptions {
  unlistedVariablesAreDyn?: boolean;
  homogeneousAggregateLiterals?: boolean;
  limits?: CelParseLimits;
}

export interface CelTypeChecker {
  dynType: unknown;
}

export interface CelAstNode {
  op: string;
  args: unknown;
  pos?: number;
  start?: number;
  checkedType?: { name?: string } | null;
  check?:
    | ((checker: CelTypeChecker, ast: CelAstNode, ctx: unknown) => unknown)
    | null;
  meta?: { evaluate?: (...args: unknown[]) => unknown };
  setMeta?: (key: 'evaluate', value: (...args: unknown[]) => unknown) => void;
}

export interface CelCheckResult {
  valid: boolean;
  error?: unknown;
}

export interface CelExpression {
  ast: CelAstNode;
  check(): CelCheckResult;
  (context: Record<string, unknown>): unknown;
}

export declare class Environment {
  constructor(options?: CelEnvironmentOptions);
  registerVariable(name: string, type: 'string' | 'double' | 'bool' | 'dyn'): void;
  registerOperator(
    signature: string,
    handler: (left: number, right: number) => number,
  ): void;
  parse(source: string): CelExpression;
}