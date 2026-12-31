import { afterEach, describe, expect, it } from 'vitest';
import { classifyError, CoreError, getErrorDisplayMessage, toErrorInfo } from '../../src/core/errors.js';
import { approvalDenied, notFound, validationError } from '../../src/core/errors.js';
import { sanitizeProviderError } from '../../src/core/provider/config.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { SessionService } from '../../src/core/session-service.js';
import type { ProviderPort, ProviderTurnRequest } from '../../src/core/ports.js';
import type { RunEvent } from '../../src/shared/contracts.js';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop.js';
import { createIsolatedTestContext } from './test-helpers.js';
import { serializeSafeError } from '../../src/host/ipc-schemas.js';
import { redactErrorText } from '../../src/shared/contracts/session.js';
import { getLocale, setActiveLocale, t } from '../../src/shared/i18n/index.js';

const initialLocale = getLocale();
afterEach(() => setActiveLocale(initialLocale));

const cases = [
  ['SQLITE_BUSY', 'sqlite_busy'], ['database is locked', 'sqlite_busy'],
  ['ENOSPC', 'disk_full'], ['disk full', 'disk_full'], ['no space left', 'disk_full'],
  ['EACCES', 'permission'], ['EPERM', 'permission'], ['permission denied', 'permission'],
  ['ERR_PROXY_CONNECTION_FAILED', 'network_proxy'], ['ECONNREFUSED', 'network_proxy'],
  ['fetch failed', 'network_proxy'], ['ERR_TUNNEL_CONNECTION_FAILED', 'network_proxy'],
  ['ENOTFOUND', 'network_proxy'], ['ECONNRESET', 'network_proxy'], ['EAI_AGAIN', 'network_proxy'],
  ['401', 'auth'], ['http_403', 'auth'], ['http_402', 'balance'], ['402', 'balance'],
  ['429', 'rate_limit'], ['rate limit', 'rate_limit'], ['ABORTED', 'cancelled'],
  ['AbortError', 'cancelled'], ['ETIMEDOUT', 'timeout'], ['ERR_TIMED_OUT', 'timeout'],
  ['VALIDATION_ERROR', 'validation'], ['NOT_FOUND', 'not_found'],
  ['LEASE_CONFLICT', 'conflict'], ['FILE_CHANGED_EXTERNALLY', 'conflict'],
] as const;

describe.each(['zh-CN', 'en-US'] as const)('错误投影 %s', locale => {
  it.each(cases)('%s 统一分类并过滤凭证', (signal, category) => {
    setActiveLocale(locale);
    const err = new Error(signal + ' sk-sample123 Bearer privateValue token=hiddenValue');
    for (const info of [toErrorInfo(err), serializeSafeError(err)]) {
      expect(info).toMatchObject({
        category, displayMessage: t(`errors.recovery.${category}`), actionHint: t(`errors.hint.${category}`),
      });
      for (const text of [info.displayMessage, info.actionHint]) {
        expect(/[\u4e00-\u9fff]/.test(text!)).toBe(locale === 'zh-CN');
      }
      expect(JSON.stringify(info)).not.toMatch(/sample123|privateValue|hiddenValue/);
    }
  });

  it('供应商缺省文案中性，显式标签仍可用', () => {
    setActiveLocale(locale);
    for (const err of ['', new Error('fetch failed'), ...[401, 403, 402, 429, 500].map(status => ({ status, message: 'failure' }))]) {
      expect(JSON.stringify(sanitizeProviderError(err).toErrorInfo())).not.toContain('DeepSeek');
    }
    const netErr = sanitizeProviderError(Error('fetch failed'));
    expect(netErr.toErrorInfo()).toMatchObject({ category: 'network_proxy', actionHint: t('errors.hint.network_proxy') });
    expect(getErrorDisplayMessage(netErr)).toBe('fetch failed');
    expect(getErrorDisplayMessage(sanitizeProviderError(''))).toBe(t('errors.coreExt.provider.requestFailed'));
    expect(getErrorDisplayMessage(sanitizeProviderError({ status: 401 }))).toContain(t('errors.coreExt.provider.genericName'));
    expect(getErrorDisplayMessage(sanitizeProviderError({ status: 403 }, [], undefined, 'DeepSeek'))).toContain('DeepSeek');
  });
});

it('错误回调与详情一并脱敏，投影抛错时沿用安全原文', () => {
  const err = new CoreError('APPROVAL_DENIED', 'denied sk-secrettest', {
    detail: 'api_key=secretDetail', displayMessage: () => 'request Bearer secretCallback',
  });
  expect(err.message).not.toContain('secrettest');
  expect(err.detail).not.toContain('secretDetail');
  for (const info of [err.toErrorInfo(), toErrorInfo(err)]) {
    expect(info.category).toBe('permission');
    expect(info.displayMessage).toContain('request');
    expect(JSON.stringify(info)).not.toContain('secret');
  }
  const ipcInfo = serializeSafeError(err);
  expect(ipcInfo).toEqual({ code: 'APPROVAL_DENIED', message: expect.any(String), recoverable: false, detail: expect.any(String) });
  expect(JSON.stringify(ipcInfo)).not.toContain('secret');
  expect(serializeSafeError(new Error('EACCES: permission denied')).category).toBe('permission');
  const broken = new CoreError('ABORTED', 'stopped', { displayMessage: () => { throw Error('broken'); } });
  expect(getErrorDisplayMessage(broken)).toBe('stopped');
  expect(serializeSafeError(broken)).toMatchObject({ code: 'ABORTED', displayMessage: 'stopped', category: 'cancelled' });
});

it('已知密钥仅存在于回调时也必须过滤', () => {
  const err = new CoreError('PROVIDER_ERROR', 'plain', { displayMessage: () => 'privateExample' });
  expect(getErrorDisplayMessage(sanitizeProviderError(err, ['privateExample']))).toBe('[REDACTED]');
  setActiveLocale('en-US');
  expect(getErrorDisplayMessage(sanitizeProviderError({ status: 401 }))).toContain('Bearer or x-api-key');
});

it('普通错误保持原结构，支持系统码、嵌套原因和 HTTP 状态', () => {
  expect(toErrorInfo(Error('ordinary'))).toEqual({
    code: 'INTERNAL_ERROR', message: 'ordinary', detail: null, recoverable: false,
  });
  expect(classifyError({ statusCode: 429, message: 'network' })).toBe('rate_limit');
  expect(toErrorInfo(new Error('write', { cause: { code: 'ENOSPC' } })).category).toBe('disk_full');
  expect(serializeSafeError(Object.assign(Error('read'), { code: 'SQLITE_BUSY' })).category).toBe('sqlite_busy');
});

describe('B2-R1 审修复核回归', () => {
  it('HTTP 数字只在明确状态上下文识别，不误判路径、行号、单号或耗时，同时识别超时与中止码', () => {
    for (const text of [
      "ENOENT: no such file or directory, open '/home/user/401/config.json'",
      "ENOENT: no such file or directory, open 'D:\\work\\402\\notes.txt'",
      'write failed on line 429 of parser.js',
      'order #401 payment step failed',
      'invalid record 403 in batch 7',
    ]) {
      expect(classifyError(new Error(text)), text).toBeNull();
      expect(toErrorInfo(new Error(text)).category, text).toBeUndefined();
    }
    expect(classifyError(new Error('Timeout waiting for lock after 401 ms'))).toBe('timeout');
    expect(classifyError(new Error('Request timed out'))).toBe('timeout');
    expect(classifyError(Object.assign(new Error('request aborted by client'), { code: 'ABORT_ERR' }))).toBe('cancelled');
    expect(classifyError(new Error('net::ERR_ABORTED'))).toBe('cancelled');

    expect(classifyError(new Error('HTTP 401 Unauthorized'))).toBe('auth');
    expect(classifyError(new Error('request failed with status 403'))).toBe('auth');
    expect(classifyError(new Error('401'))).toBe('auth');
    expect(classifyError(new Error('402'))).toBe('balance');
    expect(classifyError(new Error('429'))).toBe('rate_limit');
    expect(classifyError(new Error('HTTP 429 Too Many Requests'))).toBe('rate_limit');
    expect(classifyError({ statusCode: 402, message: 'payment failed' })).toBe('balance');
    expect(toErrorInfo(new Error('outer failure', { cause: new Error('inner', { cause: { code: 'ENOSPC' } }) })).category)
      .toBe('disk_full');
  });

  it('中文 401 认证方式提示不被脱敏误伤，普通编号与 token 计数保留', () => {
    setActiveLocale('zh-CN');
    const authErr = sanitizeProviderError({ status: 401 });
    for (const text of [authErr.message, getErrorDisplayMessage(authErr), serializeSafeError(authErr).displayMessage]) {
      expect(text).toContain('Bearer / x-api-key');
      expect(text).not.toContain('[REDACTED]');
    }
    expect(redactErrorText('认证方式（Bearer or x-api-key）是否匹配')).toBe('认证方式（Bearer or x-api-key）是否匹配');
    expect(toErrorInfo(new Error('used token=128 tokens; counter token: 42 done')).message)
      .toBe('used token=128 tokens; counter token: 42 done');
    expect(toErrorInfo(new Error('SK-2024 report missing for task sk-1')).message)
      .toBe('SK-2024 report missing for task sk-1');
  });

  it('凭证与引号内 JSON secret 全量脱敏且 JSON 结构完整可解析', () => {
    const payload = JSON.stringify({
      apiKey: 'sk-liveSecretKey123456',
      password: '{{PASSWORD_fo3tiupw}}',
      token: 'tokSecretValue99',
    });
    const raw = `upstream rejected: ${payload} Bearer rawBearerValue123 api_key=shortKey`;
    const info = toErrorInfo(new Error(raw));
    const ipc = serializeSafeError(new CoreError('PROVIDER_ERROR', raw, { detail: payload }));
    for (const candidate of [info, ipc, errInfoFromCallback(raw)]) {
      const serialized = JSON.stringify(candidate);
      for (const secret of ['liveSecretKey123456', '{{PASSWORD_6cr5uaav}}', 'tokSecretValue99', 'rawBearerValue123', 'shortKey']) {
        expect(serialized).not.toContain(secret);
      }
    }
    const jsonOnly = toErrorInfo(new Error(payload)).message;
    const parsed = JSON.parse(jsonOnly) as Record<string, string>;
    expect(Object.keys(parsed).sort()).toEqual(['apiKey', 'password', 'token']);
    expect(Object.values(parsed).every(value => value.includes('[REDACTED'))).toBe(true);
  });

  it('畸形、循环引用或属性读取抛错的输入不会使错误投影函数抛错', () => {
    const cyclic: Record<string, unknown> = { label: 'loop' };
    cyclic.self = cyclic;
    const nullProto = Object.create(null) as Record<string, unknown>;
    const throwingGetter = Object.defineProperty({}, 'message', { get() { throw new Error('getter boom'); } });
    const throwingToString = Object.create(null, { toString: { value() { throw new Error('toString boom'); } } });
    for (const input of [null, undefined, 0, '401', Symbol('x'), cyclic, nullProto, throwingGetter, throwingToString]) {
      expect(() => toErrorInfo(input)).not.toThrow();
      expect(() => serializeSafeError(input)).not.toThrow();
      expect(toErrorInfo(input).code).toBeTypeOf('string');
    }
    expect(toErrorInfo(cyclic).message).toBe('[object Object]');
  });

  it('既有固定回执码的 IPC 序列化保持原精确形状，同时目标恢复类别仍携带三字段', () => {
    const nf = serializeSafeError(notFound('Session', 'sess_missing'));
    expect(nf).toEqual({ code: 'NOT_FOUND', message: nf.message, recoverable: false, detail: null });
    expect(nf.message).toContain('sess_missing');
    expect(serializeSafeError(approvalDenied('拒绝删除目标文件'))).toEqual({
      code: 'APPROVAL_DENIED', message: '拒绝删除目标文件', recoverable: true, detail: null,
    });
    expect(serializeSafeError(validationError('名称不能为空'))).toEqual({
      code: 'VALIDATION_ERROR', message: '名称不能为空', recoverable: true, detail: null,
    });

    for (const [err, category] of [
      [new Error('SQLITE_BUSY: database is locked'), 'sqlite_busy'],
      [new Error('ENOSPC: no space left on device'), 'disk_full'],
      [new Error('EACCES: permission denied, open config'), 'permission'],
      [new Error('connect ECONNREFUSED 127.0.0.1:7890'), 'network_proxy'],
      [{ status: 429, message: 'slow down' }, 'rate_limit'],
    ] as const) {
      expect(serializeSafeError(err)).toMatchObject({
        category,
        displayMessage: expect.any(String),
        actionHint: expect.any(String),
      });
    }
  });

  it('英文供应商缺省名在句首大写、句中小写自然，网络错误保留具体原因且恢复建议准确', () => {
    setActiveLocale('en-US');
    for (const input of [{ status: 402 }, { status: 400, message: 'bad' }, { status: 404 }, { status: 422 }, { status: 503, message: 'down' }]) {
      const display = getErrorDisplayMessage(sanitizeProviderError(input));
      expect(display).toMatch(/^The current provider\b/);
      expect(display).not.toContain('DeepSeek');
    }
    expect(getErrorDisplayMessage(sanitizeProviderError({ status: 401 }))).toContain('for the current provider');

    const net = sanitizeProviderError(new Error('connect ECONNREFUSED 127.0.0.1:11434'));
    expect(getErrorDisplayMessage(net)).toContain('ECONNREFUSED');
    expect(net.toErrorInfo()).toMatchObject({
      category: 'network_proxy', actionHint: t('errors.hint.network_proxy'), detail: 'network',
    });
    const customFallback = sanitizeProviderError(new Error('fetch failed'), [], '工具 web_search 执行失败');
    expect(customFallback.toErrorInfo()).toMatchObject({
      category: 'network_proxy', actionHint: t('errors.hint.network_proxy'),
    });
    expect(customFallback.message).toBe('fetch failed');
    expect(serializeSafeError(customFallback).message).toBe('fetch failed');
    expect(getErrorDisplayMessage(customFallback)).toBe(customFallback.toErrorInfo().displayMessage);
  });
});

it('路径中的 network 目录与 ENOENT 不误判为网络或超时故障，结构化 network 标记仍识别', () => {
  expect(classifyError(new Error("ENOENT: no such file or directory, open '/home/network/timeout/a.txt'"))).toBeNull();
  expect(classifyError(new Error("open '/workspace/network/config.json' failed"))).toBeNull();
  expect(classifyError({ detail: 'network', message: 'request failed' })).toBe('network_proxy');
  expect(classifyError(new Error('network error: socket hang up'))).toBe('network_proxy');
});

it('真入口轮次失败：turn.failed 载荷与落库 error 透传分类三字段，session.status.reason 保留脱敏原文', async () => {
  setActiveLocale('zh-CN');
  const ctx = createIsolatedTestContext('b2-r1-turn-');
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true });
  const providerPort: ProviderPort = {
    name: 'b2-r1-failing',
    async *streamTurn(_request: ProviderTurnRequest) {
      throw new Error('database is locked while writing token=TurnSecretValue99');
      yield { type: 'finish', finishReason: 'stop' } as const;
    },
  };
  const service = new SessionService({
    storage, providerPort, readSettings: () => ({ ...DEFAULT_HOST_APP_SETTINGS, defaultReasoningEffort: 'high' }),
  });
  const session = service.createSession({ workspaceRoot: ctx.workspaceDir, providerId: 'p', modelId: 'm' });
  const events: RunEvent[] = [];
  const unsub = service.subscribe(session.id, (ev) => { events.push(ev); });
  try {
    await expect(service.send({ sessionId: session.id, text: '触发写冲突', providerId: 'p', modelId: 'm' }))
      .rejects.toThrow('database is locked');

    const failedEvent = events.find(event => event.type === 'turn.failed');
    expect(failedEvent, '前提校准：确实发出了 turn.failed 失败事件').toBeDefined();
    if (!failedEvent || failedEvent.type !== 'turn.failed') throw new Error('unreachable');
    const info = failedEvent.payload.error;
    expect(info).toMatchObject({
      category: 'sqlite_busy', actionHint: t('errors.hint.sqlite_busy'), message: expect.stringContaining('database is locked'),
    });
    expect(typeof info.displayMessage).toBe('string');
    expect(JSON.stringify(info)).not.toContain('TurnSecretValue99');
    expect(failedEvent.payload.turn.error).toMatchObject({ category: 'sqlite_busy', actionHint: t('errors.hint.sqlite_busy') });

    const statusEvent = events.find(event => event.type === 'session.status' && event.payload.status === 'failed');
    expect(statusEvent && statusEvent.type === 'session.status' ? statusEvent.payload.reason : null).toBe(info.message);
  } finally {
    unsub();
    service.disposeGoalRecovery();
    storage.close();
    ctx.cleanup();
  }
});

function errInfoFromCallback(text: string): ErrorInfoLike {
  return new CoreError('INTERNAL_ERROR', 'summary', { displayMessage: () => text }).toErrorInfo();
}

interface ErrorInfoLike {
  message: string;
  displayMessage?: string | null;
  detail: string | null;
}
