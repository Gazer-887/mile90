#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const [logPath] = process.argv.slice(2);
if (!logPath || process.argv.length !== 3) throw new Error('用法：node scripts/docs/gen-capability-registry.mjs <完整门禁日志>');
const log = stripVTControlCharacters(readFileSync(logPath, 'utf8'));

function countPassed(label) {
  const matches = [...log.matchAll(new RegExp(`^\\s*${label}\\s+(\\d+) passed\\s+\\((\\d+)\\)\\s*$`, 'gm'))];
  const [match] = matches;
  if (matches.length !== 1 || match[1] !== match[2] || Number(match[1]) === 0) {
    throw new Error(`完整门禁日志里没有唯一且全过的 ${label} 统计`);
  }
  return Number(match[1]);
}

function toolNames(relativePath, declarations) {
  const source = ts.createSourceFile(relativePath, readFileSync(path.join(root, relativePath), 'utf8'), ts.ScriptTarget.Latest);
  const entries = source.statements.filter(ts.isVariableStatement).flatMap(statement => [...statement.declarationList.declarations]);
  return declarations.flatMap(name => {
    const value = entries.find(entry => ts.isIdentifier(entry.name) && entry.name.text === name)?.initializer;
    if (!value) throw new Error(`工具登记缺少 ${name}`);
    return (ts.isArrayLiteralExpression(value) ? value.elements : [value]).map(item => {
      const field = ts.isObjectLiteralExpression(item)
        ? item.properties.find(property => ts.isPropertyAssignment(property) && property.name.getText(source) === 'name')?.initializer
        : item;
      if (!field || !ts.isStringLiteral(field)) throw new Error(`无法读取 ${name} 工具名称`);
      return field.text;
    });
  });
}

const tests = countPassed('Tests');
const files = countPassed('Test Files');
const builtin = toolNames('src/core/tools/schemas.ts', ['TOOL_SCHEMAS', 'BROWSER_TOOL_SCHEMAS', 'TEAM_TOOL_SCHEMAS', 'SUBAGENT_TOOL_SCHEMA', 'HANDOFF_TO_PLANNER_SCHEMA']);
const tools = new Set([...builtin, ...toolNames('src/core/mcp/client-manager.ts', ['SEARCH_NAME'])]);
const head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const version = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const schema = /const targetSchemaVersion = (\d+);/.exec(readFileSync(path.join(root, 'src/core/sqlite-storage.ts'), 'utf8'))?.[1];
if (!schema) throw new Error('未找到 SQLite 版本');

const registry = path.join(root, 'PLAN', '当前版本能力登记.md');
const previous = readFileSync(registry, 'utf8');
const start = previous.indexOf('## 一、用户从哪里使用');
const toolsSection = /^## 二、模型工具登记[^\n]*\n\n[^\n]*\n/m;
if (start < 0 || !toolsSection.test(previous)) throw new Error('能力登记缺少现行章节');
const header = [
  '# 九十里路当前版本能力登记', '',
  `源码 \`${head}\` · 应用 \`${version}\` · SQLite \`v${schema}\` · Vitest ${files} 文件 / ${tests} 例全过，零跳过 · 注册工具 ${tools.size} 项`, '',
  '工程数字取自本地完整门禁和源码登记。正式安装与实机的验收证据按批次查恢复快照。', '', '',
].join('\n');
const body = previous.slice(start).replace(toolsSection,
  `## 二、模型工具登记（共 ${tools.size} 项注册工具）\n\n由 [工具定义](../src/core/tools/schemas.ts) 和 [MCP 工具发现](../src/core/mcp/client-manager.ts) 统计。含按工作模式与会话角色暴露的工具。外部服务器和插件加载后提供的工具另计。\n`);
writeFileSync(registry, header + body, 'utf8');
console.log(`能力登记已刷新：${files} 文件，${tests} 用例，${tools.size} 个注册工具。`);
