import { expect, test } from 'vitest';
import type { Session, SessionDetail } from '../../src/shared/contracts.js';
import { decodeQuoteChipPayload, encodeQuoteChip, parseQuoteSegments, quoteChipExcerpt, unwrapAllComposerChips, QUOTE_CHIP_OPEN, QUOTE_CHIP_CLOSE } from '../../src/shared/composer-chips.js';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import { createIpcTestHarness, seedBtwBranch } from './ipc-test-harness.js';

const side = { title: '支线标题', question: '触发提问' };

test('支线引用胶囊保留来源，含提问与仅结论往返一致且不丢原正文', () => {
  for (const includeQuestion of [false, true]) {
    const token = encodeQuoteChip({ sourceMessageId: 'msg_source', excerpt: '最终结论\n第二行', label: '标题 · 首句', side: { ...side, includeQuestion } });
    expect(token.startsWith(QUOTE_CHIP_OPEN) && token.endsWith(QUOTE_CHIP_CLOSE)).toBe(true);
    const decoded = decodeQuoteChipPayload(token.slice(QUOTE_CHIP_OPEN.length, -QUOTE_CHIP_CLOSE.length));
    expect(decoded).toMatchObject({ sourceMessageId: 'msg_source', excerpt: '最终结论\n第二行', label: '标题 · 首句', side: { ...side, includeQuestion } });
    const segments = parseQuoteSegments(`前缀 ${token} 后缀`);
    expect(segments.map(segment => segment.type)).toEqual(['text', 'quote', 'text']);
    const segment = segments[1];
    expect(segment?.type).toBe('quote');
    const expected = includeQuestion ? '提问：触发提问\n\n结论：最终结论\n第二行' : '最终结论\n第二行';
    expect(quoteChipExcerpt((segment as { quote: Parameters<typeof quoteChipExcerpt>[0] }).quote)).toBe(expected);
    expect(unwrapAllComposerChips(token)).toContain(expected.replaceAll('\n', '\n> '));
  }
  // 不带支线信息的旧引用保持原样。
  const legacyQuote = decodeQuoteChipPayload(encodeQuoteChip({ excerpt: '旧引用' }).slice(QUOTE_CHIP_OPEN.length, -QUOTE_CHIP_CLOSE.length));
  expect(legacyQuote).toMatchObject({ excerpt: '旧引用' });
  expect(Object.hasOwn(legacyQuote!, 'side')).toBe(false);
});

function completedTurn(h: ReturnType<typeof createIpcTestHarness>, sessionId: string, id: string, question: string, answer: string): void {
  const { storage } = h.runtime;
  const turn = storage.createTurn({ id, sessionId, providerId: null, modelId: null });
  storage.upsertMessage({ id: `${id}-q`, sessionId, turnId: turn.id, role: 'user', content: question, status: 'completed' });
  storage.upsertMessage({ id: `${id}-tool`, sessionId, turnId: turn.id, role: 'tool', content: 'Ran Analysis', status: 'completed' });
  storage.upsertMessage({ id: `${id}-a`, sessionId, turnId: turn.id, role: 'assistant', content: answer, status: 'completed' });
  storage.updateTurn(turn.id, { status: 'completed', endedAt: '2026-12-02T00:00:00.000Z' });
}

test('/btw 支线复制已完成前缀、默认只读，运行期间独立回复且不回灌主会话', async () => {
  const h = createIpcTestHarness();
  const { service, storage, layout } = h.runtime;
  try {
    const main = service.createSession({ title: '主会话', workspaceRoot: layout.defaultWorkspaceDir, permissionMode: 'full' });
    completedTurn(h, main.id, 't1', '第一问', '第一答');
    const running = storage.createTurn({ id: 't2', sessionId: main.id, providerId: null, modelId: null });
    storage.upsertMessage({ id: 't2-q', sessionId: main.id, turnId: running.id, role: 'user', content: '尚未完成的第二问', status: 'completed' });

    const side = await h.invoke<Session>(IPC_CHANNELS.SESSION_CREATE_SIDE, { parentSessionId: main.id, question: '支线追问' });
    expect(side).toMatchObject({ ok: true, data: { kind: 'side', permissionMode: 'readOnly', draftText: '支线追问' } });
    expect(side.ok).toBe(true);
    const branch = (side as { data: Session }).data;
    const detail = await h.invoke<SessionDetail>(IPC_CHANNELS.SESSION_GET, { sessionId: branch.id });
    expect(detail.ok).toBe(true);
    const prefix = (detail as { data: SessionDetail }).data;
    expect(prefix.btwPrefixTurnSeq).toBe(1);
    expect(prefix.messages.map(message => message.content)).toEqual(['第一问', 'Ran Analysis', '第一答']);
    expect(prefix.messages.every(message => message.turnId !== 't1')).toBe(true);
    expect(storage.getSession(main.id)).toMatchObject({ permissionMode: 'full', activeTurnId: null, draftText: '' });
    expect(storage.listMessages(main.id)).toHaveLength(4);
    // 支线创建时保存的提问草稿不触发宿主的只读守卫以外的写入。
    expect(await h.invoke(IPC_CHANNELS.SESSION_SET_PERMISSION_MODE, { sessionId: branch.id, mode: 'full' })).toMatchObject({ ok: true });
    const unlocked = await h.invoke<SessionDetail>(IPC_CHANNELS.SESSION_GET, { sessionId: branch.id });
    expect(unlocked.ok).toBe(true);
    expect((unlocked as { data: SessionDetail }).data.session.permissionMode).toBe('full');

    const legacy = storage.createSession({ kind: 'side', parentSessionId: main.id, workspaceRoot: main.workspaceRoot });
    expect(service.getSessionDetail(legacy.id)?.btwPrefixTurnSeq).toBeUndefined();
    expect(await h.invoke(IPC_CHANNELS.SESSION_SEND, { sessionId: legacy.id, text: '不应发送' })).toMatchObject({ ok: false });
    expect(storage.listMessages(legacy.id)).toHaveLength(0);
    expect(await h.invoke(IPC_CHANNELS.SESSION_SAVE_DRAFT, { sessionId: legacy.id, text: '不应保存' })).toMatchObject({ ok: false });
  } finally {
    h.cleanup();
  }
});

test('同一主会话的两条支线各自追问后，历史与草稿互不串台', async () => {
  const h = createIpcTestHarness();
  const { service, storage, layout } = h.runtime;
  try {
    const main = service.createSession({ title: '主会话', workspaceRoot: layout.defaultWorkspaceDir, permissionMode: 'full' });
    completedTurn(h, main.id, 'm1', '主问题', '主回答');

    const mk = async (question: string) => {
      const r = await h.invoke<Session>(IPC_CHANNELS.SESSION_CREATE_SIDE, { parentSessionId: main.id, question });
      expect(r.ok).toBe(true);
      return (r as { data: Session }).data;
    };
    const first = await mk('甲支线提问');
    const second = await mk('乙支线提问');
    expect(first.id).not.toBe(second.id);

    // 各自落一轮独立回复；两条支线都只应看到自己的问答。
    completedTurn(h, first.id, 's1', '甲追问', '甲回答');
    completedTurn(h, second.id, 's2', '乙追问', '乙回答');
    const firstText = storage.listMessages(first.id).map(m => m.content).join('|');
    const secondText = storage.listMessages(second.id).map(m => m.content).join('|');
    expect(firstText).toContain('甲回答');
    expect(firstText).not.toContain('乙回答');
    expect(secondText).toContain('乙回答');
    expect(secondText).not.toContain('甲回答');

    // 草稿按会话各自保存，切换支线不会把上一条的草稿带过来。
    expect(await h.invoke(IPC_CHANNELS.SESSION_SAVE_DRAFT, { sessionId: first.id, text: '甲草稿' })).toMatchObject({ ok: true });
    expect(storage.getSession(first.id)?.draftText).toBe('甲草稿');
    expect(storage.getSession(second.id)?.draftText).not.toBe('甲草稿');

    // 两条支线的往来都不回灌主会话。
    const mainText = storage.listMessages(main.id).map(m => m.content).join('|');
    expect(mainText).not.toContain('甲回答');
    expect(mainText).not.toContain('乙回答');
  } finally {
    h.cleanup();
  }
});

test('seedBtwBranch 夹具在父会话没有历史时仍可创建带边界的支线', () => {
  const h = createIpcTestHarness();
  try {
    const main = h.runtime.service.createSession({ title: '空主会话', workspaceRoot: h.runtime.layout.defaultWorkspaceDir });
    const branch = seedBtwBranch(h.runtime.service, { parentSessionId: main.id });
    expect(h.runtime.service.getSessionDetail(branch.id)).toMatchObject({ btwPrefixTurnSeq: 0 });
    expect(() => h.runtime.service.createSideSession({ parentSessionId: main.id })).toThrow(/请输入/);
    expect(() => h.runtime.service.createSideSession({ parentSessionId: branch.id, question: '嵌套' })).toThrow(/父会话/);
  } finally {
    h.cleanup();
  }
});
