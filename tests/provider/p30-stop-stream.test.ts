import assert from 'node:assert/strict';
import { test } from 'vitest';
import { iterateSseEvents } from '../../src/core/provider/protocol-http.js';

test('停止挂起的 SSE 时不等待取消回调，并释放读锁', async () => {
  const controller = new AbortController();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(new TextEncoder().encode('data: hello\n\n'));
    },
    cancel() {
      cancelled = true;
      return new Promise<void>(() => {});
    },
  });
  const reader = iterateSseEvents(body, controller.signal)[Symbol.asyncIterator]();
  assert.equal((await reader.next()).value.data, 'hello');
  const pending = reader.next();
  controller.abort();
  assert.equal((await pending).done, true);
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
}, 300);
