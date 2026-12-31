import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  buildImportPreview,
  candidateKey,
  parseChatGptExport,
  parseClaudeExport,
  parseGenericText,
  parseImportFile,
  toSaveMemoryInputs,
} from '../../src/shared/memory/import-parser.js';

/**
 * 「从其他 AI 搬家」解析与去重定向单测（R-07）。
 *
 * 守的三条：
 * ① 三种来源都解析得出候选，且空段/纯标点段被丢弃；
 * ② 与现有记忆重复的项**默认不勾选**（`duplicate: true`）；
 * ③ 落库输入只包含被勾选的项，且带来源标注。
 */

test('通用文本：按空行分段，空段与纯标点段被丢弃并计数', () => {
  // 连续空行会被 split 合成一个分隔符，所以只造一个空白段 + 一个纯标点段。
  const result = parseGenericText(['第一条想法', '   ', '！！！', '第二条想法'].join('\n\n'));
  assert.equal(result.source, 'generic');
  assert.deepEqual(result.candidates.map((item) => item.title), ['第一条想法', '第二条想法']);
  /**
   * 只丢了 1 个：分隔符 `
\s*
` 里的 `\s` 含换行，空白段会被并进分隔符吃掉，
   * 真正成为「空段」的只有纯标点那一段。这是正确行为，不是漏计。
   */
  assert.equal(result.skipped, 1);
  // 标题与摘要从同一段派生。
  assert.equal(result.candidates[0]?.summary, '第一条想法');
  assert.equal(result.candidates[0]?.body, '第一条想法');
});

test('ChatGPT 导出：mapping 树里取每条消息的 content.parts', () => {
  const raw = JSON.stringify([
    {
      mapping: {
        n1: { message: { content: { parts: ['帮我看看这个报错'] } } },
        n2: { message: { content: { parts: ['好的，先看日志'] } } },
        n3: { message: { content: { parts: ['   '] } } },
      },
    },
  ]);
  const result = parseChatGptExport(raw);
  assert.ok(result);
  assert.equal(result.source, 'chatgpt');
  assert.deepEqual(result.candidates.map((item) => item.title), ['帮我看看这个报错', '好的，先看日志']);
  assert.equal(result.skipped, 1);
  // 形状不对（不是数组）返回 null，交给上层退回通用解析。
  assert.equal(parseChatGptExport('{"not":"array"}'), null);
  assert.equal(parseChatGptExport('不是 JSON'), null);
});

test('Claude 导出：chat_messages 数组，text 缺失时回退 content', () => {
  const raw = JSON.stringify([
    { chat_messages: [{ text: '用 Claude 写的一段' }, { content: '回退到 content 字段' }] },
  ]);
  const result = parseClaudeExport(raw);
  assert.ok(result);
  assert.equal(result.source, 'claude');
  assert.deepEqual(result.candidates.map((item) => item.title), ['用 Claude 写的一段', '回退到 content 字段']);
  assert.equal(parseClaudeExport('[{"chat_messages":[]}]'), null);
});

test('按扩展名分派：.json 先试结构化，认不出不切成花括号碎片', () => {
  const chatgpt = parseImportFile('conversations.json', JSON.stringify([
    { mapping: { n1: { message: { content: { parts: ['结构化命中'] } } } } },
  ]));
  assert.equal(chatgpt.source, 'chatgpt');

  // 认不出的 JSON：返回空候选，而不是把它当纯文本切成满屏花括号。
  const unknown = parseImportFile('random.json', '{"a":1}');
  assert.equal(unknown.source, 'generic');
  assert.deepEqual(unknown.candidates, []);

  // .txt / .md 走通用分段。
  assert.equal(parseImportFile('notes.md', '一段话').source, 'generic');
  assert.equal(parseImportFile('notes.txt', '一段话').candidates.length, 1);
});

test('稳定 key：同一段话因空白差异不会被当成两条', () => {
  const a = candidateKey('generic', '帮我 看看\n这个报错');
  const b = candidateKey('generic', '帮我 看看 这个报错');
  assert.equal(a, b);
  assert.notEqual(a, candidateKey('generic', '另一段话'));
});

test('去重预览：与现有记忆重复的项标记 duplicate，文件内自重复也算', () => {
  const candidates = [
    { key: 'k1', title: '构建失败', summary: 's1', body: '构建失败的那段日志', source: 'generic' as const },
    { key: 'k2', title: '全新想法', summary: 's2', body: '一段没见过的内容', source: 'generic' as const },
    { key: 'k1', title: '构建失败', summary: 's1', body: '构建失败的那段日志', source: 'generic' as const },
  ];
  const preview = buildImportPreview(candidates, [
    { title: '构建失败', body: '构建失败的那段日志' },
  ]);
  assert.equal(preview.items.length, 3);
  // 第一条与现有记忆重复；第三条与文件内重复。
  assert.equal(preview.items[0]?.duplicate, true);
  assert.equal(preview.items[0]?.duplicateOf, '构建失败');
  assert.equal(preview.items[1]?.duplicate, false);
  assert.equal(preview.items[2]?.duplicate, true);
  assert.equal(preview.items[2]?.duplicateOf, '同一份文件里的重复段落');
  assert.equal(preview.duplicateCount, 2);
});

test('落库输入：只含被勾选的项，重复项默认不勾选就一条都不写', () => {
  const candidates = [
    { key: 'k1', title: '重复的', summary: 's1', body: '与现有记忆一样', source: 'generic' as const },
    { key: 'k2', title: '新的', summary: 's2', body: '全新内容', source: 'claude' as const },
  ];
  const preview = buildImportPreview(candidates, [{ title: '重复的', body: '与现有记忆一样' }]);
  // 默认勾选集 = 不重复的项。
  const defaultSelected = preview.items.filter((item) => !item.duplicate).map((item) => item.candidate.key);
  const inputs = toSaveMemoryInputs(preview.items, defaultSelected);
  assert.equal(inputs.length, 1, '重复项默认不写');
  assert.equal(inputs[0]?.title, '新的');
  // 来源标注：将来能一眼认出哪些是导入的。
  assert.deepEqual(inputs[0]?.tags, ['import:claude']);
  assert.equal(inputs[0]?.extractorVersion, 'import-claude');
  assert.equal(inputs[0]?.layer, 'fact');

  // 用户显式勾选重复项时才写。
  const withDuplicate = toSaveMemoryInputs(preview.items, ['k1', 'k2']);
  assert.equal(withDuplicate.length, 2);
  // 一个都不勾：一条都不写。
  assert.deepEqual(toSaveMemoryInputs(preview.items, []), []);
});

test('长文本：标题截断到 60 字、摘要截断到 140 字，带省略号', () => {
  const long = '字'.repeat(200);
  const result = parseGenericText(long);
  const item = result.candidates[0]!;
  assert.ok(item.title.endsWith('…'));
  assert.ok(item.title.length <= 61);
  assert.ok(item.summary.endsWith('…'));
  assert.ok(item.summary.length <= 141);
  // 正文原样保留：不因为标题/摘要截断就丢正文。
  assert.equal(item.body.length, 200);
});
