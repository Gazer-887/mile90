import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listLiveRuntimeWriterLeases, resolveHostDataLayout } from '../../src/host/data-dir.js';
import { computeDiagnosticFingerprint, createRuntimeDiagnostics, MAX_FINGERPRINTS } from '../../src/main/runtime-diagnostics.js';
import { runRuntimeLogWrite } from '../../src/main/runtime-log-writer.js';

const rendererHtmlPath = 'out/renderer/index.html';
const renderer = { url: pathToFileURL(rendererHtmlPath).href };
const allowedOrigin = { rendererHtmlPath };
const target = {
  mainFrame: renderer,
  getURL: () => renderer.url,
  isDestroyed: () => false,
};
const ownError = { level: 'error', message: 'renderer diagnostic', frame: renderer };
const clock = new Date('2026-11-30T12:00:00.000Z');

afterEach(() => vi.useRealTimers());

function fixture(enabled = true) {
  let tick = 0;
  const append = vi.fn(async (_line: string, _signal: AbortSignal) => undefined);
  const diagnostics = createRuntimeDiagnostics({
    enabled, append, redact: (text) => text, monotonicNow: () => tick, now: () => clock,
  });
  return {
    diagnostics,
    append,
    capture(message: string) {
      diagnostics.captureRendererError(target, { ...ownError, message }, allowedOrigin);
    },
    setTick(value: number) { tick = value; },
    async sample(next: number) {
      tick = next;
      await vi.advanceTimersByTimeAsync(500);
    },
  };
}

describe('主进程运行诊断', () => {
  it('超过一秒才记主进程告警，同类限频，停机清除定时器', async () => {
    vi.useFakeTimers();
    const { diagnostics, append, sample } = fixture();
    try {
      await sample(500);
      await sample(2_000);
      expect(append).not.toHaveBeenCalled();
      await sample(3_501);
      expect(append).toHaveBeenCalledTimes(1);
      expect(JSON.parse(append.mock.calls[0]![0])).toEqual({
        at: clock.toISOString(), kind: 'event-loop-stall', level: 'warning', delayMs: 1_001,
      });
      await sample(5_002);
      expect(append).toHaveBeenCalledTimes(1);
      await sample(35_002);
      expect(append).toHaveBeenCalledTimes(2);
      diagnostics.stop();
      await sample(75_002);
      expect(append).toHaveBeenCalledTimes(2);
      expect(append.mock.calls[1]![1].aborted).toBe(true);
    } finally {
      diagnostics.stop();
    }
  });

  it('仅记录自家窗口主帧错误，普通消息、第三方页面及子帧均排除', async () => {
    vi.useFakeTimers();
    const { diagnostics, append } = fixture();
    const foreign = { url: 'https://example.invalid/' };
    const privateToken = ['fixture', 'local', 'only'].join('_');
    try {
      expect(diagnostics.captureRendererError(target, { ...ownError, level: 'info' }, allowedOrigin)).toBeNull();
      expect(diagnostics.captureRendererError(target, { ...ownError, frame: { ...renderer } }, allowedOrigin)).toBeNull();
      expect(diagnostics.captureRendererError(target, { ...ownError, frame: null }, allowedOrigin)).toBeNull();
      expect(diagnostics.captureRendererError(
        { ...target, mainFrame: foreign, getURL: () => foreign.url }, { ...ownError, frame: foreign }, allowedOrigin,
      )).toBeNull();
      await vi.advanceTimersByTimeAsync(0);
      expect(append).not.toHaveBeenCalled();
      const text = `请求失败 Bearer ${privateToken}\n第二行`;
      const sanitized = diagnostics.captureRendererError(target, { ...ownError, message: text }, allowedOrigin);
      expect(sanitized).toBe('请求失败 Bearer [REDACTED]\n第二行');
      diagnostics.captureRendererError(target, ownError, allowedOrigin);
      await vi.advanceTimersByTimeAsync(0);
      // 第二条来自同一主帧，但错误指纹不同，也应立即留证。
      expect(append).toHaveBeenCalledTimes(2);
      expect(JSON.parse(append.mock.calls[1]![0]).message).toBe(ownError.message);
      const line = append.mock.calls[0]![0];
      expect(line.split('\n')).toHaveLength(2);
      expect(JSON.parse(line)).toMatchObject({ kind: 'renderer-error', level: 'error', message: sanitized });
      expect(line).not.toContain(privateToken);
    } finally {
      diagnostics.stop();
    }
  });

  it('同一错误在排队和窗口内累计次数，下次写入后归零', async () => {
    vi.useFakeTimers();
    const { diagnostics, append, capture, setTick } = fixture();
    try {
      capture('failed 123456 app.js:1:2');
      capture('failed 234567 app.js:2:3');
      await vi.advanceTimersByTimeAsync(0);
      setTick(29_999);
      capture('failed  345678 app.js:3:4');
      await vi.advanceTimersByTimeAsync(0);
      expect(append).toHaveBeenCalledTimes(1);
      expect(JSON.parse(append.mock.calls[0]![0])).not.toHaveProperty('suppressedCount');
      setTick(30_000);
      capture('failed 456789 app.js:4:5');
      await vi.advanceTimersByTimeAsync(0);
      expect(JSON.parse(append.mock.calls[1]![0]).suppressedCount).toBe(2);
      setTick(60_000);
      capture('failed 456789 app.js:4:5');
      await vi.advanceTimersByTimeAsync(0);
      expect(JSON.parse(append.mock.calls[2]![0])).not.toHaveProperty('suppressedCount');
    } finally { diagnostics.stop(); }
  });

  it('相同时间的不同状态码分别写入，凭证变化不产生新指纹', async () => {
    vi.useFakeTimers();
    const { diagnostics, append, capture } = fixture();
    try {
      capture('HTTP 401 Bearer first');
      capture('HTTP 429 Bearer second');
      capture('HTTP 401 Bearer third');
      await vi.advanceTimersByTimeAsync(0);
      expect(append.mock.calls.map(([line]) => JSON.parse(line).message)).toEqual([
        'HTTP 401 Bearer [REDACTED]', 'HTTP 429 Bearer [REDACTED]',
      ]);
    } finally { diagnostics.stop(); }
  });

  it('第 65 个指纹淘汰最久未活跃项，其余保留项与被保留项的限频各自准确', async () => {
    vi.useFakeTimers();
    const { diagnostics, append, capture } = fixture();
    try {
      expect(MAX_FINGERPRINTS).toBe(64);
      for (let i = 0; i <= MAX_FINGERPRINTS; i++) capture('fault ' + i);
      await vi.advanceTimersByTimeAsync(0);
      expect(append).toHaveBeenCalledTimes(65);

      capture('fault 1');
      await vi.advanceTimersByTimeAsync(0);
      expect(append, 'fault 1 未被首次淘汰，仍在 30 秒窗口内被抑制').toHaveBeenCalledTimes(65);

      capture('fault 0');
      await vi.advanceTimersByTimeAsync(0);
      expect(append, 'fault 0 作为最早活跃项被淘汰后，窗口内重发立即落盘').toHaveBeenCalledTimes(66);
      expect(JSON.parse(append.mock.calls[65]![0]).message).toBe('fault 0');
    } finally { diagnostics.stop(); }
  });

  it('窗口内活跃热点刷新淘汰顺序不被 FIFO 误淘汰，抑制次数跨淘汰边界完整保留', async () => {
    vi.useFakeTimers();
    const { diagnostics, append, capture, setTick } = fixture();
    try {
      capture('hot fault');
      await vi.advanceTimersByTimeAsync(0);
      expect(append).toHaveBeenCalledTimes(1);

      setTick(100);
      for (let i = 0; i < MAX_FINGERPRINTS - 2; i++) capture('filler ' + i);
      await vi.advanceTimersByTimeAsync(0);
      expect(append).toHaveBeenCalledTimes(MAX_FINGERPRINTS - 1);

      setTick(200);
      capture('hot fault');
      await vi.advanceTimersByTimeAsync(0);
      expect(append, '前提校准：hot fault 在窗口内确实被抑制').toHaveBeenCalledTimes(MAX_FINGERPRINTS - 1);

      setTick(300);
      capture('tail A');
      capture('tail B');
      await vi.advanceTimersByTimeAsync(0);
      expect(append).toHaveBeenCalledTimes(MAX_FINGERPRINTS + 1);

      setTick(29_500);
      capture('hot fault');
      await vi.advanceTimersByTimeAsync(0);
      expect(append, '活跃热点 hot fault 不应被淘汰，窗口内不得重复落盘').toHaveBeenCalledTimes(MAX_FINGERPRINTS + 1);

      setTick(30_000);
      capture('hot fault');
      await vi.advanceTimersByTimeAsync(0);
      expect(append).toHaveBeenCalledTimes(MAX_FINGERPRINTS + 2);
      expect(JSON.parse(append.mock.calls.at(-1)![0])).toMatchObject({ message: 'hot fault', suppressedCount: 2 });
    } finally { diagnostics.stop(); }
  });

  it('在途慢写入与超上限并发去重，pending 串行链不插队、不重复落盘也不丢新指纹', async () => {
    vi.useFakeTimers();
    const gate = Promise.withResolvers<void>();
    let blockFirst = true;
    const append = vi.fn(async (_line: string, _signal: AbortSignal) => {
      if (blockFirst) {
        blockFirst = false;
        await gate.promise;
      }
    });
    const tick = 0;
    const diagnostics = createRuntimeDiagnostics({
      enabled: true, append, redact: (text) => text, monotonicNow: () => tick, now: () => clock,
    });
    try {
      captureSlow('slow first');
      for (let i = 0; i < MAX_FINGERPRINTS - 1; i++) captureSlow('fast ' + i);
      await vi.advanceTimersByTimeAsync(0);
      expect(append, '前提校准：首条 append 在途阻塞，其余排队').toHaveBeenCalledTimes(1);

      captureSlow('overflow newcomer');
      for (let i = 0; i < 5; i++) captureSlow('slow first');
      await vi.advanceTimersByTimeAsync(0);
      expect(append, '在途期间所有新触发排在 pending 串行链后，不并发插队').toHaveBeenCalledTimes(1);

      gate.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(append, '串行链排空后 64 个原指纹与 overflow newcomer 各落盘一次').toHaveBeenCalledTimes(MAX_FINGERPRINTS + 1);
      const written = append.mock.calls.map(([line]) => JSON.parse(line).message);
      expect(written.filter(message => message === 'slow first'), 'slow first 在途重复触发不得重复落盘').toHaveLength(1);
      expect(written.filter(message => message === 'overflow newcomer')).toHaveLength(1);
    } finally {
      gate.resolve();
      await diagnostics.stop();
    }

    function captureSlow(message: string) {
      diagnostics.captureRendererError(target, { ...ownError, message }, allowedOrigin);
    }
  });

  it('指纹函数内部先脱敏再哈希，且折叠时间戳/长 ID/行号列号但区分错误类型与状态码', () => {
    const base = { kind: 'renderer-error', level: 'error' } as const;
    const a = computeDiagnosticFingerprint({ ...base, message: 'HTTP 401 failed token=tokSecret111 2026-12-25T10:20:30.123Z id=123456 app.js:10:20' });
    const b = computeDiagnosticFingerprint({ ...base, message: 'HTTP 401 failed token=tokSecret222 2026-12-26T11:21:31.999Z id=789012 app.js:33:44' });
    const c = computeDiagnosticFingerprint({ ...base, message: 'HTTP 429 failed token=tokSecret111' });
    const d = computeDiagnosticFingerprint({ ...base, message: 'TypeError: cannot read properties of undefined' });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(d).not.toBe(computeDiagnosticFingerprint({ ...base, message: 'NetworkError: cannot read properties of undefined' }));
  });

  it('隔离模式关闭记录和采样，仍能处理自家窗口报错', async () => {
    vi.useFakeTimers();
    const { diagnostics, append, sample } = fixture(false);
    try {
      expect(diagnostics.captureRendererError(target, ownError, allowedOrigin)).toBe(ownError.message);
      await sample(10_000);
      expect(vi.getTimerCount()).toBe(0);
      expect(append).not.toHaveBeenCalled();
    } finally {
      diagnostics.stop();
    }
  });

  it('退出时等待在场日志子进程关闭，并在最后释放迁移可见的写租约', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-diagnostic-quit-'));
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir);
    const ready = path.join(root, 'child-ready');
    const finish = path.join(root, 'child-finish');
    const logPath = path.join(root, 'result.log');
    const childProgram = `
      const fs = require('node:fs');
      const [ready, finish, logPath] = process.argv.slice(1);
      fs.writeFileSync(ready, String(process.pid));
      const timer = setInterval(() => {
        if (!fs.existsSync(finish)) return;
        clearInterval(timer);
        fs.writeFileSync(logPath, 'finished');
        process.stdout.write(JSON.stringify({ ok: true, logPath }));
      }, 20);
    `;
    const write = vi.fn(() => runRuntimeLogWrite({
      kind: 'runtime-log-write',
      layout: resolveHostDataLayout({ explicitDataDir: dataDir, env: {} }),
      command: { executable: process.execPath, args: ['-e', childProgram, ready, finish, logPath], input: '', timeoutMs: 12_000 },
    }));
    const diagnostics = createRuntimeDiagnostics({ enabled: true, append: write, redact: (text) => text });
    try {
      diagnostics.captureRendererError(target, ownError, allowedOrigin);
      await vi.waitFor(() => expect(fs.existsSync(ready)).toBe(true), { timeout: 8_000 });
      const pid = Number(fs.readFileSync(ready, 'utf8'));
      expect(() => process.kill(pid, 0)).not.toThrow();
      expect(listLiveRuntimeWriterLeases(dataDir)).toEqual([expect.objectContaining({
        pid: process.pid, purpose: '写入运行诊断',
      })]);
      const stopped = diagnostics.stop();
      expect(stopped).not.toBeNull();
      let drained = false;
      void stopped?.then(() => { drained = true; });
      await Promise.resolve();
      expect(drained).toBe(false);
      expect(fs.existsSync(logPath)).toBe(false);
      expect(listLiveRuntimeWriterLeases(dataDir)).toHaveLength(1);
      diagnostics.captureRendererError(target, ownError, allowedOrigin);
      fs.writeFileSync(finish, 'close');
      await stopped;
      expect(write).toHaveBeenCalledTimes(1);
      expect(await write.mock.results[0]!.value).toBe(logPath);
      expect(fs.readFileSync(logPath, 'utf8')).toBe('finished');
      expect(listLiveRuntimeWriterLeases(dataDir)).toEqual([]);
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      if (!fs.existsSync(finish)) fs.writeFileSync(finish, 'close');
      await diagnostics.stop();
      await write.mock.results[0]?.value;
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 35_000);

  it('数据操作开始前等已提交写入完成，暂停期间跳过新记录，失败后恢复', async () => {
    vi.useFakeTimers();
    let tick = 0;
    const write = Promise.withResolvers<void>();
    const append = vi.fn(async (_line: string, _signal: AbortSignal) => write.promise);
    const diagnostics = createRuntimeDiagnostics({
      enabled: true, append, redact: (text) => text, monotonicNow: () => tick, now: () => clock,
    });
    try {
      diagnostics.captureRendererError(target, ownError, allowedOrigin);
      await vi.advanceTimersByTimeAsync(0);
      expect(append).toHaveBeenCalledTimes(1);
      const operation = Promise.withResolvers<void>();
      const start = vi.fn(() => operation.promise);
      const paused = diagnostics.withWritesPaused(start);
      await vi.advanceTimersByTimeAsync(0);
      expect(start).not.toHaveBeenCalled();
      write.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(start).toHaveBeenCalledTimes(1);
      tick = 31_000;
      diagnostics.captureRendererError(target, ownError, allowedOrigin);
      await vi.advanceTimersByTimeAsync(0);
      expect(append).toHaveBeenCalledTimes(1);
      const rejected = expect(paused).rejects.toThrow('隔离操作失败');
      operation.reject(new Error('隔离操作失败'));
      await rejected;
      diagnostics.captureRendererError(target, ownError, allowedOrigin);
      await vi.advanceTimersByTimeAsync(0);
      expect(append).toHaveBeenCalledTimes(2);
    } finally {
      diagnostics.stop();
    }
  });
});
