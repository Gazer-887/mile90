import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import {
  PtyHostService,
  resolveUnpackedModulePath,
} from '../../src/host/pty-host.js';
import { detectAvailableShells } from '../../src/host/shells.js';
import type { WorkbenchPtyEvent } from '../../src/shared/contracts.js';

test('resolveUnpackedModulePath 在 app.asar 打包态优先重定向到 app.asar.unpacked', () => {
  const asarPath =
    'C:\\App\\resources\\app.asar\\node_modules\\node-pty\\lib\\index.js';
  const expectedUnpacked =
    'C:\\App\\resources\\app.asar.unpacked\\node_modules\\node-pty\\lib\\index.js';

  assert.equal(
    resolveUnpackedModulePath(asarPath, (p) => p === expectedUnpacked),
    expectedUnpacked,
  );
  assert.equal(
    resolveUnpackedModulePath(asarPath, () => false),
    asarPath,
  );
  assert.equal(
    resolveUnpackedModulePath(expectedUnpacked, () => true),
    expectedUnpacked,
  );
});

test('Shell 探测：未找到 Git Bash 时不显示支持，找到时才列为可用', () => {
  const fakeEnv = { SystemRoot: 'C:\\Windows' };
  const psOnly = detectAvailableShells({
    platform: 'win32',
    env: fakeEnv,
    existsSync: (p) =>
      p.toLowerCase().endsWith('windowspowershell\\v1.0\\powershell.exe'),
    execFileSync: () => {
      throw new Error('not found');
    },
  });
  assert.deepEqual(
    psOnly.map((s) => s.id),
    ['powershell'],
  );

  const ptyNoGitBash = new PtyHostService({
    shellDetector: () => psOnly,
  });
  assert.deepEqual(ptyNoGitBash.listAvailableShellIds(), ['powershell']);
  assert.throws(
    () =>
      ptyNoGitBash.create(
        { sessionId: 's1', shell: 'git-bash' },
        () => os.tmpdir(),
      ),
    (err) => isCoreError(err) && err.code === 'UNSUPPORTED',
  );

  const withGitBash = detectAvailableShells({
    platform: 'win32',
    env: { ...fakeEnv, ProgramFiles: 'C:\\Program Files' },
    existsSync: (p) =>
      p.toLowerCase().endsWith('powershell.exe') ||
      p.toLowerCase().endsWith('git\\bin\\bash.exe'),
    execFileSync: () => {
      throw new Error('skip');
    },
  });
  assert.deepEqual(
    withGitBash.map((s) => s.id),
    ['powershell', 'git-bash'],
  );
});

test('PtyHostService：ConPTY 启动失败时自动回退 winpty，只重试一次', () => {
  // 非交互会话/安全软件会让 conpty.node 抛 "Cannot launch conpty"。
  // 这里注入假的 node-pty 模块，锁住「首发 conpty → 失败 → 仅一次 useConpty:false 重试」，
  // 防止以后又把回退删掉、让终端面板整块打不开。
  const spawnOptions: Array<{ useConpty?: boolean }> = [];
  const fakeProc = {
    pid: 4242,
    write() {},
    resize() {},
    kill() {},
    onData() {
      return { dispose() {} };
    },
    onExit() {
      return { dispose() {} };
    },
  };
  const fakeModule = {
    spawn(_file: string, _args: string[] | string, options: { useConpty?: boolean }) {
      spawnOptions.push(options);
      if (options.useConpty !== false) {
        throw new Error('Cannot launch conpty');
      }
      return fakeProc;
    },
  };
  const ptyHost = new PtyHostService({
    shellDetector: () => [
      {
        id: 'powershell',
        label: 'PowerShell',
        executablePath: 'powershell.exe',
        args: [],
        isDefault: true,
        source: 'test',
      },
    ],
    nodePtyLoader: () => fakeModule,
  });

  try {
    const info = ptyHost.create(
      { sessionId: 'sess_pty_fallback', shell: 'powershell', cwd: os.tmpdir() },
      () => os.tmpdir(),
    );
    assert.equal(info.backend, 'winpty', '回退后必须如实标注实际后端');
    assert.equal(spawnOptions.length, 2, '只允许重试一次，不能反复拉起');
    assert.equal(spawnOptions[0]?.useConpty, undefined, '首发应保持默认 ConPTY');
    assert.equal(spawnOptions[1]?.useConpty, false, '重试必须显式关掉 ConPTY');
  } finally {
    ptyHost.disposeAll();
  }
});

test('PtyHostService：非 conpty 的启动错误照旧抛出，不被回退掩盖', () => {
  const fakeModule = {
    spawn() {
      throw new Error('spawn EACCES');
    },
  };
  const ptyHost = new PtyHostService({
    shellDetector: () => [
      {
        id: 'powershell',
        label: 'PowerShell',
        executablePath: 'powershell.exe',
        args: [],
        isDefault: true,
        source: 'test',
      },
    ],
    nodePtyLoader: () => fakeModule,
  });
  assert.throws(
    () =>
      ptyHost.create(
        { sessionId: 'sess_pty_bad', shell: 'powershell', cwd: os.tmpdir() },
        () => os.tmpdir(),
      ),
    /spawn EACCES/,
  );
});

test('PtyHostService：已有订阅者时产生的事件仍进回放环，后加入的订阅者能补齐（拖出回嵌不丢输出）', () => {
  // 真实时序：主窗订阅 → 拖出（主窗退订、独立窗订阅）→ 回嵌（独立窗销毁、主窗重新订阅）。
  // 若只在「无订阅者」时缓冲，独立窗期间产生的输出会直接发给独立窗而不进环，
  // 回嵌后主窗终端就是一片空白。这里用假 node-pty 手动推事件，锁住回放环语义。
  const dataListeners: Array<(data: string) => void> = [];
  const emit = (data: string): void => {
    for (const listener of dataListeners) listener(data);
  };
  const sizes: number[][] = [];
  const fakeProc = {
    pid: 777,
    write() {},
    resize(cols: number, rows: number) { sizes.push([cols, rows]); },
    kill() {},
    onData(listener: (data: string) => void) {
      dataListeners.push(listener);
      return { dispose() {} };
    },
    onExit() {
      return { dispose() {} };
    },
  };
  const ptyHost = new PtyHostService({
    shellDetector: () => [
      {
        id: 'powershell',
        label: 'PowerShell',
        executablePath: 'powershell.exe',
        args: [],
        isDefault: true,
        source: 'test',
      },
    ],
    nodePtyLoader: () => ({ spawn: () => fakeProc }),
  });

  try {
    const info = ptyHost.create(
      { sessionId: 'sess_pty_backlog', shell: 'powershell', cwd: os.tmpdir() },
      () => os.tmpdir(),
    );
    assert.equal(dataListeners.length, 1, 'create 后必须挂上 onData');

    ptyHost.resize(info.ptyId, 100, 24);
    ptyHost.resize(info.ptyId, 99, 23);
    ptyHost.resize(info.ptyId, 99, 23);
    assert.deepEqual(sizes, [[99, 23]]);

    const mainBeforeDetach: string[] = [];
    const unsubscribeMain = ptyHost.subscribe(info.ptyId, (evt) => {
      if (evt.type === 'data') mainBeforeDetach.push(evt.data);
    });
    emit('DS4_BEFORE_DETACH');
    assert.deepEqual(mainBeforeDetach, ['DS4_BEFORE_DETACH']);

    // 拖出：主窗退订，独立窗接手订阅。新订阅者要补齐拖出前的历史，终端内容不丢。
    unsubscribeMain();
    const detached: string[] = [];
    const unsubscribeDetached = ptyHost.subscribe(info.ptyId, (evt) => {
      if (evt.type === 'data') detached.push(evt.data);
    });
    emit('DS4_WHILE_DETACHED');
    assert.deepEqual(
      detached,
      ['DS4_BEFORE_DETACH', 'DS4_WHILE_DETACHED'],
      '独立窗接手时必须回放拖出前历史并继续实时收输出',
    );

    // 回嵌：独立窗销毁（退订）后主窗重新订阅，必须补齐自己缺席期间的输出。
    unsubscribeDetached();
    const mainAfterReattach: string[] = [];
    const offMain = ptyHost.subscribe(info.ptyId, (evt) => {
      if (evt.type === 'data') mainAfterReattach.push(evt.data);
    });
    assert.deepEqual(
      mainAfterReattach,
      ['DS4_BEFORE_DETACH', 'DS4_WHILE_DETACHED'],
      '回嵌后主窗必须回放完整历史，而不是只拿到后续事件',
    );

    // 并存订阅者不再重复回放：否则同一终端会被写入两份历史。
    const secondWhileActive: string[] = [];
    const offSecond = ptyHost.subscribe(info.ptyId, (evt) => {
      if (evt.type === 'data') secondWhileActive.push(evt.data);
    });
    assert.deepEqual(
      secondWhileActive,
      [],
      '已有订阅者时，后加入者不应再收到整段历史回放',
    );
    offSecond();
    const lines = Array.from({ length: 20 }, (_, i) => 'line-' + i);
    lines.forEach(emit);
    offMain();
    const replay: string[] = [];
    ptyHost.subscribe(info.ptyId, (evt) => {
      if (evt.type !== 'data') return;
      replay.push(evt.data);
      if (evt.data === lines[0]) emit('during-replay');
    });
    emit('live');
    assert.deepEqual(replay, ['DS4_BEFORE_DETACH', 'DS4_WHILE_DETACHED', ...lines, 'during-replay', 'live']);
  } finally {
    ptyHost.disposeAll();
  }
});

test('PtyHostService：回放边界标记按当前 PTY 尺寸成对定向投递且不污染回放环', () => {
  const dataListeners: Array<(data: string) => void> = [];
  const fakeProc = {
    pid: 778,
    write() {},
    resize() {},
    kill() {},
    onData(listener: (data: string) => void) {
      dataListeners.push(listener);
      return { dispose() {} };
    },
    onExit() {
      return { dispose() {} };
    },
  };
  const ptyHost = new PtyHostService({
    shellDetector: () => [
      {
        id: 'powershell',
        label: 'PowerShell',
        executablePath: 'powershell.exe',
        args: [],
        isDefault: true,
        source: 'test',
      },
    ],
    nodePtyLoader: () => ({ spawn: () => fakeProc }),
  });
  try {
    const info = ptyHost.create(
      { sessionId: 'sess_replay_marker', shell: 'powershell', cwd: os.tmpdir(), cols: 116, rows: 36 },
      () => os.tmpdir(),
    );
    ptyHost.resize(info.ptyId, 113, 32);
    for (const l of dataListeners) l('history-a');
    for (const l of dataListeners) l('history-b');

    const firstSeen: WorkbenchPtyEvent[] = [];
    const offFirst = ptyHost.subscribe(info.ptyId, (evt) => firstSeen.push(evt));
    assert.deepEqual(firstSeen, [
      { type: 'replay', phase: 'start', ptyId: info.ptyId, cols: 113, rows: 32 },
      { type: 'data', ptyId: info.ptyId, data: 'history-a' },
      { type: 'data', ptyId: info.ptyId, data: 'history-b' },
      { type: 'replay', phase: 'end', ptyId: info.ptyId, cols: 113, rows: 32 },
    ]);
    assert.equal(firstSeen.filter((e) => e.type === 'replay').length, 2);

    // 并存第二订阅者收到 start/end 空批次，首订阅者不再收到第二轮回放标记。
    const secondData: string[] = [];
    const offSecond = ptyHost.subscribe(info.ptyId, (evt) => {
      if (evt.type === 'data') secondData.push(evt.data);
    });
    assert.deepEqual(secondData, []);
    assert.equal(firstSeen.filter((e) => e.type === 'replay').length, 2);
    offSecond();
    offFirst();

    // 再次回嵌回放环里仍只有原始历史，不含标记本身。
    const reattachData: string[] = [];
    const markers: string[] = [];
    ptyHost.subscribe(info.ptyId, (evt) => {
      if (evt.type === 'data') reattachData.push(evt.data);
      else if (evt.type === 'replay') markers.push(evt.phase);
    });
    assert.deepEqual(reattachData, ['history-a', 'history-b']);
    assert.deepEqual(markers, ['start', 'end']);
  } finally {
    ptyHost.disposeAll();
  }
});

test('PtyHostService 真实 node-pty 回显、UTF-8、环境净化（密钥不可见）、resize 与 exit/close 整树清理', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-pty-'));
  const fakeKey = 'sk-pty-leak-check-123456';
  const ptyHost = new PtyHostService({
    envSource: {
      ...process.env,
      DEEPSEEK_API_KEY: fakeKey,
      MY_SECRET_TOKEN: 'secret-token-xyz',
    },
    knownSecretsProvider: () => [fakeKey],
  });

  try {
    const info = ptyHost.create(
      {
        sessionId: 'sess_pty_test',
        shell: 'powershell',
        cwd: tmp,
        cols: 100,
        rows: 24,
      },
      () => tmp,
    );
    assert.ok(info.ptyId.startsWith('pty_'));
    assert.equal(info.shell, 'powershell');
    assert.equal(ptyHost.getActivePtyCount(), 1);

    let receivedText = '';
    const exitInfo = await new Promise<{ exitCode: number }>((resolve, reject) => {
      const timer = setTimeout(() => {
        // 全量并行跑时 56 个测试文件抢 CPU，PowerShell 冷启动 + 退出可能远超 20s；
        // 阈值放宽到 45s 只影响「等不到就失败」的时长，不放宽任何断言。
        reject(new Error(`PTY 超时未退出，当前输出：${receivedText}`));
      }, 45000);

      ptyHost.subscribe(info.ptyId, (evt: WorkbenchPtyEvent) => {
        if (evt.type === 'data') {
          receivedText += evt.data;
        } else if (evt.type === 'exit') {
          clearTimeout(timer);
          resolve({ exitCode: evt.exitCode });
        }
      });

      ptyHost.resize(info.ptyId, 120, 32);
      // 输出：包含假密钥变量检查 + 明确成功标记，然后 exit 0
      ptyHost.write(
        info.ptyId,
        'Write-Output ("KEY=[" + $env:DEEPSEEK_API_KEY + "] TOK=[" + $env:MY_SECRET_TOKEN + "] PTY_ECHO_OK_中文"); exit 0\r',
      );
    });

    assert.equal(exitInfo.exitCode, 0);
    assert.ok(receivedText.includes('KEY=[] TOK=[] PTY_ECHO_OK_中文'));
    assert.equal(receivedText.includes(fakeKey), false);
    assert.equal(receivedText.includes('secret-token-xyz'), false);

    ptyHost.close(info.ptyId);
    assert.equal(ptyHost.getActivePtyCount(), 0);
  } finally {
    ptyHost.disposeAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 60_000);
