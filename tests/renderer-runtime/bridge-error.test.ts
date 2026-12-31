import { describe, expect, it } from 'vitest';
import {
  createBridgeErrorPayload,
  decodeIpcEnvelope,
  isBridgeErrorPayload,
} from '../../src/shared/bridge-error';
import {
  createNormalizedBridge,
  decodeBridgeError,
  normalizeBridgeError,
} from '../../src/renderer/src/services/host-bridge';

const payload = (code: string, message: string, recoverable = false, detail: string | null = null) =>
  createBridgeErrorPayload({ code, message, recoverable, detail } as Parameters<
    typeof createBridgeErrorPayload
  >[0]);

describe('桥接错误运输与还原（修复 contextBridge 边界丢 code）', () => {
  it('共享载荷可被识别，字段完整', () => {
    const p = payload('LEASE_CONFLICT', '会话正被写入', true, 'holder=proc_1');
    expect(isBridgeErrorPayload(p)).toBe(true);
    expect(p).toMatchObject({
      __jsllBridgeError: true,
      code: 'LEASE_CONFLICT',
      message: '会话正被写入',
      recoverable: true,
      detail: 'holder=proc_1',
    });
  });

  it('decodeBridgeError 只认标记载荷，其余返回 null', () => {
    expect(decodeBridgeError(payload('PROVIDER_ERROR', 'Key 无效'))?.code).toBe('PROVIDER_ERROR');
    expect(decodeBridgeError(new Error('普通错误'))).toBeNull();
    expect(decodeBridgeError({ code: 'X', message: 'y' })).toBeNull();
    expect(decodeBridgeError({ __jsllBridgeError: false, code: 'X', message: 'y' })).toBeNull();
    expect(decodeBridgeError(null)).toBeNull();
    expect(decodeBridgeError('nope')).toBeNull();
  });

  it('normalizeBridgeError 还原为带 code/name/detail 的真实 Error', () => {
    const err = normalizeBridgeError(payload('PROVIDER_ERROR', 'Key 无效', true, 'provider=deepseek'));
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe('CoreError');
    expect((err as Error).message).toBe('Key 无效');
    expect(err).toMatchObject({ code: 'PROVIDER_ERROR', recoverable: true, detail: 'provider=deepseek' });
  });

  it('normalizeBridgeError 对未知错误原样返回（不吞真错误）', () => {
    const original = new Error('其他');
    expect(normalizeBridgeError(original)).toBe(original);
  });

  it('createNormalizedBridge 把被拒载荷转换为带 code 的 Error', async () => {
    const raw = {
      send: async () => {
        throw payload('LEASE_CONFLICT', '会话正被另一进程写入', true);
      },
      subscribe: () => () => {},
      value: 42,
    };
    const bridge = createNormalizedBridge(raw);
    await expect(bridge.send()).rejects.toMatchObject({
      name: 'CoreError',
      code: 'LEASE_CONFLICT',
      message: '会话正被另一进程写入',
    });
    expect(bridge.subscribe()).toBeInstanceOf(Function);
    expect(bridge.value).toBe(42);
    expect(bridge).not.toBe(raw);
  });

  it('createNormalizedBridge 对非标记错误经 Promise 拒绝时原样透传', async () => {
    const original = new Error('端口未注册');
    const bridge = createNormalizedBridge({
      boom: async () => {
        throw original;
      },
    });
    await expect(bridge.boom()).rejects.toBe(original);
  });

  it('包装非可配置/非可写方法属性不触发 Proxy 不变量（模拟 contextBridge 暴露对象）', async () => {
    const raw: Record<string, unknown> = {};
    Object.defineProperty(raw, 'ping', {
      value: async () => 'pong',
      writable: false,
      configurable: false,
      enumerable: true,
    });
    const bridge = createNormalizedBridge(raw as { ping: () => Promise<string> });
    expect(() => bridge.ping).not.toThrow();
    await expect(bridge.ping()).resolves.toBe('pong');
  });

  it('复制覆盖符号键与不可枚举自有键', async () => {
    const sym = Symbol('probe');
    const raw: Record<string | symbol, unknown> = { ping: async () => 'pong' };
    Object.defineProperty(raw, sym, { value: async () => 'via-symbol', configurable: true });
    Object.defineProperty(raw, 'hidden', { value: 7, configurable: true });
    const bridge = createNormalizedBridge(raw as { ping: () => Promise<string> }) as unknown as Record<
      string | symbol,
      unknown
    >;
    expect(typeof bridge[sym]).toBe('function');
    await expect((bridge[sym] as () => Promise<string>)()).resolves.toBe('via-symbol');
    expect(bridge.hidden).toBe(7);
  });

  it('对同一原始对象返回同一包装（稳定身份），并保留成功路径返回值', async () => {
    const raw = { ping: async () => 'pong' };
    expect(createNormalizedBridge(raw)).toBe(createNormalizedBridge(raw));
    await expect(createNormalizedBridge(raw).ping()).resolves.toBe('pong');
  });
});

describe('IPC 信封解码（T-2：畸形信封不得伪装成业务错误）', () => {
  it('ok:true 返回 data；ok:false 时 ErrorInfo 与标记载荷都能还原', () => {
    expect(decodeIpcEnvelope({ ok: true, data: { granted: true } })).toEqual({ granted: true });
    const bad = payload('INTERNAL_ERROR', '宿主内部错误');
    expect(() => decodeIpcEnvelope({ ok: false, error: bad })).toThrow();
    try {
      decodeIpcEnvelope({ ok: false, error: bad });
    } catch (err) {
      expect(isBridgeErrorPayload(err)).toBe(true);
    }
    // 路由层直接返回 ErrorInfo（无标记）时也要还原成带 code 的载荷。
    try {
      decodeIpcEnvelope({
        ok: false,
        error: { code: 'VALIDATION_ERROR', message: '参数不对', recoverable: true, detail: null },
      });
      expect.unreachable('ok:false 必须抛错');
    } catch (err) {
      expect(isBridgeErrorPayload(err)).toBe(true);
      expect((err as { code: string }).code).toBe('VALIDATION_ERROR');
    }
  });

  it('裸对象（handler 少包一层信封）给出明确的 INTERNAL_ERROR，而不是 undefined.code', () => {
    for (const malformed of [{ granted: true }, { ok: false }, { ok: false, error: 'x' }]) {
      try {
        decodeIpcEnvelope(malformed);
        expect.unreachable('畸形信封必须抛错');
      } catch (err) {
        expect(isBridgeErrorPayload(err)).toBe(true);
        expect((err as { code: string }).code).toBe('INTERNAL_ERROR');
        expect((err as { message: string }).message).not.toContain("reading 'code'");
      }
    }
  });

  it('保留 retryAfterMs / providerId / modelId 跨桥接载荷，并过滤非有限 retryAfterMs', async () => {
    const coolingInfo = {
      code: 'PROVIDER_ERROR' as const,
      message: '路由组成员都在冷却中',
      recoverable: true,
      detail: 'route_group_cooling',
      retryAfterMs: 45_000,
      providerId: 'p1',
      modelId: 'model-backup',
    };
    const p = createBridgeErrorPayload(coolingInfo);
    expect(p).toMatchObject({
      retryAfterMs: 45_000,
      providerId: 'p1',
      modelId: 'model-backup',
    });

    let thrown: unknown;
    try {
      decodeIpcEnvelope({ ok: false, error: coolingInfo });
    } catch (err) {
      thrown = err;
    }
    expect(isBridgeErrorPayload(thrown)).toBe(true);
    const normalized = normalizeBridgeError(thrown);
    expect(normalized).toMatchObject({
      code: 'PROVIDER_ERROR',
      detail: 'route_group_cooling',
      retryAfterMs: 45_000,
      providerId: 'p1',
      modelId: 'model-backup',
    });

    const bridge = createNormalizedBridge({
      send: async () => {
        throw createBridgeErrorPayload({
          code: 'PROVIDER_ERROR',
          message: '限流',
          recoverable: true,
          detail: 'http_429',
          retryAfterMs: Number.POSITIVE_INFINITY,
          providerId: 'p0',
          modelId: 'm0',
        });
      },
    });
    try {
      await bridge.send();
      expect.unreachable('should reject');
    } catch (err) {
      expect(err).toMatchObject({ detail: 'http_429', providerId: 'p0', modelId: 'm0' });
      expect((err as { retryAfterMs?: unknown }).retryAfterMs).toBeUndefined();
    }
  });
});
