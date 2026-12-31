import { translate } from '../i18n/index.js';

import type { JsonValue } from '../contracts.js';
import { ModelOptionMapError, plainObject, safeKey, type ModelOptionDiagnostic } from './json-safety.js';
import { Environment } from './vendor/cel-engine.mjs';
import type { CelAstNode, CelTypeChecker } from './vendor/cel-engine.mjs';

/**
 * 受限 CEL 映射求值（每张映射只允许一个变量 reasoningLevel 或 maxOutputTokens）。
 * 每张映射只允许一个变量（reasoningLevel 或 maxOutputTokens），顶层必须是对象；
 * 禁函数调用、成员访问、索引与未知变量；结果必须是 JSON 安全对象。
 * 解析器为 vendored cel-js bundle（见 vendor/cel-engine.LICENSE.txt），禁止 eval/Function。
 */

const LIMITS = Object.freeze({
  source: 16384,
  nodes: 2048,
  depth: 48,
  items: 256,
  output: 65536,
  work: 20000,
});

const BINARY = new Set(['+', '-', '*', '/', '%', '==', '!=', '<', '<=', '>', '>=', '&&', '||']);

type AstMapEntry = [CelAstNode, CelAstNode];

function fail(diagnostic: ModelOptionDiagnostic, node?: CelAstNode): never {
  throw new ModelOptionMapError(diagnostic, node?.pos ?? node?.start);
}

function safeNumber(value: unknown, node?: CelAstNode): unknown {
  if (typeof value === 'bigint') {
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
      fail(locale => translate(locale, 'settings.modelConfig.error.unsafeInteger'), node);
    }
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail(locale => translate(locale, 'settings.modelConfig.error.finiteNumber'), node);
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) fail(locale => translate(locale, 'settings.modelConfig.error.unsafeInteger'), node);
  }
  return value;
}

export function jsonValue(value: unknown, depth = 0, state = { count: 0 }): JsonValue {
  if (++state.count > LIMITS.work || depth > LIMITS.depth) fail(locale => translate(locale, 'settings.modelConfig.error.resultLimit'));
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (value.length > LIMITS.output) fail(locale => translate(locale, 'settings.modelConfig.error.stringLimit'));
    return value;
  }
  if (typeof value === 'number' || typeof value === 'bigint') {
    safeNumber(value);
    return typeof value === 'bigint' ? Number(value) : value;
  }
  if (Array.isArray(value)) {
    if (value.length > LIMITS.items) fail(locale => translate(locale, 'settings.modelConfig.error.arrayLimit'));
    return value.map((item) => jsonValue(item, depth + 1, state));
  }
  if (!plainObject(value)) fail(locale => translate(locale, 'settings.modelConfig.error.nonJson'));
  const result: Record<string, JsonValue> = {};
  const entries = Object.entries(value);
  if (entries.length > LIMITS.items) fail(locale => translate(locale, 'settings.modelConfig.error.objectLimit'));
  for (const [key, item] of entries) {
    safeKey(key);
    result[key] = jsonValue(item, depth + 1, state);
  }
  return result;
}

function objectResultNode(node: CelAstNode): boolean {
  if (node.op === 'map') return true;
  if (node.op !== '?:') return false;
  const branches = node.args as CelAstNode[];
  return objectResultNode(branches[1]) && objectResultNode(branches[2]);
}

function validateAst(root: CelAstNode, variableName: string | undefined): void {
  let remaining = LIMITS.nodes;
  function visit(node: CelAstNode, depth = 0): void {
    if (!node || --remaining < 0 || depth > LIMITS.depth) fail(locale => translate(locale, 'settings.modelConfig.error.astLimit'), node);
    switch (node.op) {
      case 'value': {
        const value = node.args;
        if (
          !['string', 'number', 'bigint', 'boolean'].includes(typeof value) &&
          value !== null
        ) {
          fail(locale => translate(locale, 'settings.modelConfig.error.jsonLiteral'), node);
        }
        safeNumber(value, node);
        // 映射表达式的 JSON 数值统一使用 number；保留真实 CEL AST，统一为 double。
        if (typeof value === 'bigint') node.args = Number(value);
        break;
      }
      case 'id':
        if (node.args !== variableName) {
          fail(locale => translate(locale, 'settings.modelConfig.error.unknownVariable', { name: String(node.args), allowed: variableName ?? translate(locale, 'settings.modelConfig.noVariable') }), node);
        }
        break;
      case 'map': {
        const keys = new Set<string>();
        for (const [key, value] of node.args as AstMapEntry[]) {
          if (key.op !== 'value' || typeof key.args !== 'string') {
            fail(locale => translate(locale, 'settings.modelConfig.error.objectKey'), key);
          }
          const field = key.args;
          safeKey(field, key.pos ?? key.start);
          if (keys.has(field)) fail(locale => translate(locale, 'settings.modelConfig.error.duplicateKey', { key: field }), key);
          keys.add(field);
          visit(key, depth + 1);
          visit(value, depth + 1);
        }
        break;
      }
      case 'list':
      case '?:':
        for (const child of node.args as CelAstNode[]) visit(child, depth + 1);
        break;
      case '!_':
      case '-_':
        visit(node.args as CelAstNode, depth + 1);
        break;
      default:
        if (!BINARY.has(node.op)) {
          fail(locale => translate(locale, 'settings.modelConfig.error.forbiddenSyntax', { syntax: node.op }), node);
        }
        for (const child of node.args as CelAstNode[]) visit(child, depth + 1);
    }
  }
  visit(root);
  if (!objectResultNode(root)) fail(locale => translate(locale, 'settings.modelConfig.error.objectResult'), root);
}

function validateArithmetic(root: CelAstNode): void {
  function visit(node: CelAstNode): void {
    if (['+', '-', '*', '/', '%'].includes(node.op)) {
      if ((node.args as CelAstNode[]).some((child) => child.checkedType?.name !== 'double')) {
        fail(locale => translate(locale, 'settings.modelConfig.error.arithmetic'), node);
      }
    }
    if (node.op === 'map') {
      for (const [key, value] of node.args as AstMapEntry[]) {
        visit(key);
        visit(value);
      }
    } else if (node.op === '!_' || node.op === '-_') {
      visit(node.args as CelAstNode);
    } else if (Array.isArray(node.args)) {
      for (const child of node.args as CelAstNode[]) visit(child);
    }
  }
  visit(root);
}

// 条件式只要求条件为布尔、仅求值选中分支，不要求两支同型；
// 标准 CEL 会拒绝 null 与字符串等分支组合，这里只放开该类型检查。
function relaxTernaryBranches(root: CelAstNode): void {
  function visit(node: CelAstNode): void {
    if (!node) return;
    const check = node.check;
    if (node.op === '?:' && typeof check === 'function') {
      node.check = function relaxedTernaryCheck(
        this: unknown,
        checker: CelTypeChecker,
        ast: CelAstNode,
        ctx: unknown,
      ): unknown {
        try {
          return check.call(this, checker, ast, ctx);
        } catch (error) {
          if ((error as { code?: string } | null)?.code === 'incompatible_ternary_branches') {
            return checker.dynType;
          }
          throw error;
        }
      };
    }
    if (node.op === 'map') {
      for (const [, value] of node.args as AstMapEntry[]) visit(value);
    } else if (node.op === '!_' || node.op === '-_') {
      visit(node.args as CelAstNode);
    } else if (Array.isArray(node.args)) {
      for (const child of node.args as CelAstNode[]) visit(child);
    }
  }
  visit(root);
}

// 在真实解释器每个 AST 节点处限制中间值，避免溢出后又抵消成安全数。
function guardAst(root: CelAstNode): () => void {
  let work = 0;
  let firstError: unknown;
  function visit(node: CelAstNode): void {
    const evaluate = node.meta?.evaluate;
    const setMeta = node.setMeta;
    if (evaluate && setMeta) {
      setMeta.call(node, 'evaluate', function guarded(this: unknown, ...args: unknown[]): unknown {
        try {
          if (++work > LIMITS.work) fail(locale => translate(locale, 'settings.modelConfig.error.workLimit'), node);
          const value = evaluate.apply(this, args);
          safeNumber(value, node);
          if (
            (typeof value === 'string' || Array.isArray(value)) &&
            value.length > LIMITS.output
          ) {
            fail(locale => translate(locale, 'settings.modelConfig.error.intermediateLimit'), node);
          }
          if (Array.isArray(value) && value.length > LIMITS.items) fail(locale => translate(locale, 'settings.modelConfig.error.arrayLimit'), node);
          return value;
        } catch (error) {
          firstError ??= error;
          throw error;
        }
      });
    }
    if (node.op === 'map') {
      for (const [key, value] of node.args as AstMapEntry[]) {
        visit(key);
        visit(value);
      }
    } else if (node.op === '!_' || node.op === '-_') {
      visit(node.args as CelAstNode);
    } else if (Array.isArray(node.args)) {
      for (const child of node.args as CelAstNode[]) visit(child);
    }
  }
  visit(root);
  return () => {
    if (firstError) throw firstError;
  };
}

export interface MappingVariables {
  reasoningLevel?: string;
  maxOutputTokens?: number;
}

export async function evaluateMapping(
  source: string,
  variables: MappingVariables = {},
): Promise<Record<string, JsonValue>> {
  try {
    if (typeof source !== 'string' || !source.trim()) fail(locale => translate(locale, 'settings.modelConfig.error.emptyExpression'));
    if (source.length > LIMITS.source) fail(locale => translate(locale, 'settings.modelConfig.error.expressionLimit', { limit: LIMITS.source }));
    if (!plainObject(variables)) fail(locale => translate(locale, 'settings.modelConfig.error.variableObject'));
    const names = Object.keys(variables);
    if (
      names.length > 1 ||
      names.some((name) => name !== 'reasoningLevel' && name !== 'maxOutputTokens')
    ) {
      fail(locale => translate(locale, 'settings.modelConfig.error.oneVariable'));
    }
    const variableName = names[0];
    const context: Record<string, unknown> = {};
    const environment = new Environment({
      unlistedVariablesAreDyn: false,
      homogeneousAggregateLiterals: false,
      limits: {
        maxAstNodes: LIMITS.nodes,
        maxDepth: LIMITS.depth,
        maxListElements: LIMITS.items,
        maxMapEntries: LIMITS.items,
        maxCallArguments: 1,
      },
    });
    environment.registerOperator('double % double', (left, right) => left % right);
    if (variableName === 'reasoningLevel') {
      const level = variables.reasoningLevel;
      if (typeof level !== 'string' || level.length > 128) fail(locale => translate(locale, 'settings.modelConfig.error.reasoningLevelLength'));
      environment.registerVariable(variableName, 'string');
      context[variableName] = level;
    } else if (variableName === 'maxOutputTokens') {
      const value = variables.maxOutputTokens;
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
        fail(locale => translate(locale, 'settings.modelConfig.error.maxOutputTokensVariable'));
      }
      // 必须在转换 BigInt 前检查；转换后仍受节点与结果校验约束。
      environment.registerVariable(variableName, 'double');
      context[variableName] = Number(safeNumber(BigInt(value)));
    }
    const expression = environment.parse(source);
    validateAst(expression.ast, variableName);
    const verifyNoSuppressedError = guardAst(expression.ast);
    relaxTernaryBranches(expression.ast);
    const checked = expression.check();
    if (!checked.valid) throw checked.error;
    validateArithmetic(expression.ast);
    const evaluated = expression(context);
    verifyNoSuppressedError();
    const result = jsonValue(evaluated);
    if (!plainObject(result)) fail(locale => translate(locale, 'settings.modelConfig.error.resultType'));
    if (JSON.stringify(result).length > LIMITS.output) fail(locale => translate(locale, 'settings.modelConfig.error.jsonLimit'));
    return result as Record<string, JsonValue>;
  } catch (error) {
    if (error instanceof ModelOptionMapError) throw error;
    const e = error as {
      summary?: string;
      message?: string;
      range?: { start?: number };
      node?: { pos?: number };
    } | null;
    throw new ModelOptionMapError(
      e?.summary ?? e?.message ?? String(error),
      e?.range?.start ?? e?.node?.pos,
      { cause: error },
    );
  }
}