import path from 'node:path';
import { expect, test, vi } from 'vitest';
import type { CompleteOnceRequest, CompleteOnceResult, ProviderPort, ProviderTurnRequest } from '../../src/core/ports.js';
import { SessionService, SESSION_COMPACT_KEY_PREFIX } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop.js';
import { createIsolatedTestContext } from './test-helpers.js';

const modes = ['规则摘要', '模型摘要', '超时回退'] as const;

test.each(modes)('自动压缩在切换小窗口前落盘且重开后沿用同一摘要 · %s', async mode => {
  const priorTemp = process.env.TEMP;
  if (process.env.LOCALAPPDATA) process.env.TEMP = path.join(process.env.LOCALAPPDATA, 'Temp');
  const fixture = createIsolatedTestContext('jsll-auto-compact-');
  const open = () => new SqliteStorage({ dataDir: fixture.dataDir, workspaceRoots: [fixture.workspaceDir], requireTestMarker: true });
  let storage = open();
  const requests: ProviderTurnRequest[] = [];
  let compactBeforeSmallRequest: unknown;
  const complete = vi.fn(async (_request: CompleteOnceRequest): Promise<CompleteOnceResult> => {
    if (mode === '超时回退') throw new DOMException('本地辅助模型模拟超时', 'TimeoutError');
    return { text: '模型生成的工作接力摘要', usage: null, truncated: false, finishReason: 'stop' };
  });
  const provider: ProviderPort = {
    name: 'compact-fixture', completeOnceDetailed: complete,
    async *streamTurn(request) {
      requests.push(request);
      if (request.modelId === 'small') {
        compactBeforeSmallRequest = storage.getAppState(SESSION_COMPACT_KEY_PREFIX + request.sessionId);
      }
      yield { type: 'text-delta', delta: '按当前上下文继续' };
      yield { type: 'finish', finishReason: 'stop' };
    },
  };
  const makeService = () => new SessionService({ storage, providerPort: provider,
    readSettings: () => ({ ...DEFAULT_HOST_APP_SETTINGS,
      compressionModelOverride: mode === '规则摘要' ? null : { providerId: 'p', modelId: 'summary' },
    }),
  });
  try {
    storage.saveProviderConfig({ id: 'p', name: '压缩验收', protocol: 'openai-compatible', baseUrl: 'http://127.0.0.1:10000/v1',
      defaultModelId: 'large', authMode: 'bearer', modelOptions: {
        large: { smart: false, overrides: { contextWindow: 128000 } },
        small: { smart: false, overrides: { contextWindow: 6400 } },
      },
    });
    const service = makeService();
    const session = service.createSession({ title: '持续压缩会话', workspaceRoot: fixture.workspaceDir });
    const key = SESSION_COMPACT_KEY_PREFIX + session.id;
    for (let i = 0; i < 10; i++) {
      const turn = storage.createTurn({ id: `history-${i}`, sessionId: session.id, providerId: 'p', modelId: 'large' });
      storage.upsertMessage({ id: `${turn.id}-q`, sessionId: session.id, turnId: turn.id, role: 'user', status: 'completed', content: `历史要求 ${i} ` + 'x'.repeat(1200) });
      storage.upsertMessage({ id: `${turn.id}-a`, sessionId: session.id, turnId: turn.id, role: 'assistant', status: 'completed', content: `历史答复 ${i} ` + 'y'.repeat(1200) });
      storage.updateTurn(turn.id, { status: 'completed' });
    }
    const send = (s: SessionService, modelId: string, text: string) => s.send({ sessionId: session.id, providerId: 'p', modelId, text });
    await send(service, 'large', '大窗继续');
    expect(storage.getAppState(key)).toBeUndefined();
    await send(service, 'small', '切到小窗');
    const persisted = storage.getAppState(key) as { compactedBeforeSeq: number; summary: string };
    expect(persisted?.compactedBeforeSeq).toBeGreaterThan(0);
    expect(compactBeforeSmallRequest).toEqual(persisted);
    expect(persisted.summary.startsWith('[auto-compact] 早期对话接力摘要\n')).toBe(true);
    expect(persisted.summary.includes('模型生成的工作接力摘要')).toBe(mode === '模型摘要');
    expect(persisted.summary).not.toContain('估算');
    expect(requests[1]).toMatchObject({ modelId: 'small' });
    expect(requests[1]?.messages).toContainEqual({ role: 'system', content: persisted.summary });
    expect(requests[1]?.messages.map(m => m.content).join('\n')).not.toContain('x'.repeat(1200) + '\n历史答复 0');
    expect(requests[1]?.messages).not.toContainEqual(requests[0]?.messages.find(m => String(m.content).startsWith('历史要求 0')));
    expect(storage.listMessages(session.id).some(m => m.id === 'history-0-q')).toBe(true);
    expect(complete).toHaveBeenCalledTimes(mode === '规则摘要' ? 0 : 1);
    if (mode !== '规则摘要') expect(complete.mock.calls[0]?.[0]).toMatchObject({ operation: 'compact_summary', timeoutMs: 15000, sessionId: session.id });

    storage.close();
    storage = open();
    await send(makeService(), 'small', '重开继续');
    expect(storage.getAppState(key)).toEqual(persisted);
    expect(requests[2]?.messages.filter(m => m.role === 'system' && String(m.content).startsWith('[auto-compact]'))).toEqual([{ role: 'system', content: persisted.summary }]);
  } finally {
    storage.close();
    fixture.cleanup();
    if (priorTemp === undefined) delete process.env.TEMP;
    else process.env.TEMP = priorTemp;
  }
});
