import { expect, test, vi } from 'vitest';
import { fetchWithRateLimitRetry, iterateSseEvents, sseFirstFrameTimeoutMs } from '../../src/core/provider/protocol-http.js';

const encoder = new TextEncoder();

function openStream() {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ start(controller) { source = controller; }, cancel });
  return { body, cancel, push: (text: string) => source.enqueue(encoder.encode(text)) };
}

test.each([[undefined, undefined, 120_000], ['enabled', undefined, 240_000], [undefined, 'high', 240_000]] as const)(
  '首块响应按思考和推理档位使用正确超时，保持活动注释不延后首块超时', async (thinking, effort, deadline) => {
    vi.useFakeTimers();
    const signal = new AbortController();
    const { body, cancel, push } = openStream();
    const iterator = iterateSseEvents(body, signal.signal, sseFirstFrameTimeoutMs(thinking, effort))[Symbol.asyncIterator]();
    try {
      const expectation = expect(iterator.next()).rejects.toMatchObject({ code: 'PROVIDER_ERROR', detail: 'stream_idle_timeout', recoverable: true });
      await vi.advanceTimersByTimeAsync(deadline - 1);
      push(': keep-alive\n\n');
      await vi.advanceTimersByTimeAsync(0);
      expect(cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expectation;
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(body.locked).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      signal.abort();
      await iterator.return?.();
      vi.useRealTimers();
    }
  },
);

test('首块之后注释刷新 60 秒看门狗，静默后中止并释放 reader', async () => {
  vi.useFakeTimers();
  const signal = new AbortController();
  const { body, cancel, push } = openStream();
  const iterator = iterateSseEvents(body, signal.signal)[Symbol.asyncIterator]();
  try {
    push('data: {"first":true}\n\n');
    await expect(iterator.next()).resolves.toMatchObject({ value: { data: '{"first":true}' } });
    const expectation = expect(iterator.next()).rejects.toMatchObject({ detail: 'stream_idle_timeout' });
    await vi.advanceTimersByTimeAsync(55_000);
    push(': keep-alive\n\n');
    await vi.advanceTimersByTimeAsync(59_999);
    expect(cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expectation;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(body.locked).toBe(false);
  } finally {
    signal.abort();
    await iterator.return?.();
    vi.useRealTimers();
  }
});

test('用户停止挂起的 reader 时立即退出，清除看门狗', async () => {
  vi.useFakeTimers();
  const signal = new AbortController();
  const { body, cancel } = openStream();
  const iterator = iterateSseEvents(body, signal.signal)[Symbol.asyncIterator]();
  try {
    const next = iterator.next();
    expect(body.locked).toBe(true);
    signal.abort();
    await expect(next).resolves.toMatchObject({ done: true });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    signal.abort();
    await iterator.return?.();
    vi.useRealTimers();
  }
});

test('Retry-After 优先，用户停止等待时只发一次请求', async () => {
  vi.useFakeTimers();
  const signal = new AbortController();
  const fetch = vi.fn(async () => new Response(null, { status: 503, headers: { 'Retry-After': '3' } }));
  try {
    const expectation = expect(fetchWithRateLimitRetry(fetch, 'http://127.0.0.1/test', {}, signal.signal, Date.now))
      .rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    signal.abort();
    await expectation;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    signal.abort();
    vi.useRealTimers();
  }
});
