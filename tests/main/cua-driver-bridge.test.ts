import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { crc32, deflateSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { CuaDriverBridge } from '../../src/main/cua-driver-bridge.js';

const guard = { expectedPid: 7, expectedProcessName: 'Editor', expectedTitle: 'doc', blockedPids: [], blockedProcessNames: [] };
const box = { x: 10, y: 20, w: 1, h: 1 };
function pixel(value: number, size = 1) {
  const chunk = (name: string, data: Buffer) => {
    const bytes = Buffer.concat([Buffer.alloc(4), Buffer.from(name), data, Buffer.alloc(4)]);
    bytes.writeUInt32BE(data.length);
    bytes.writeUInt32BE(crc32(bytes.subarray(4,-4)), bytes.length - 4);
    return bytes;
  };
  const row = Buffer.alloc(1 + size * 4);
  row.fill(Buffer.from([value, value, value, 255]), 1);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),
    chunk('IHDR', Buffer.from([0,0,0,size,0,0,0,size,8,6,0,0,0])),
    chunk('IDAT', deflateSync(Buffer.concat(Array(size).fill(row)))), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

function harness() {
  const children: ChildProcessWithoutNullStreams[] = [];
  const requests: { method: string; params: { name: string; arguments: object } }[] = [];
  const state = {
    withUser: false, password: true, image: pixel(255), code: '', hang: false, session: '',
    windowId: 16 as number | string, truncated: false, frame: box,
    extraElements: [] as Array<Record<string, unknown>>, revision: 'rev' as unknown,
    title: 'doc', failOnToken: '', failMessage: '',
  };
  const launch = vi.fn(() => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 42, kill: vi.fn(),
    });
    child.stdin.on('data', line => {
      const req = JSON.parse(String(line));
      requests.push(req);
      if (!req.id || state.hang) return;
      const name = req.params.name;
      const result = name === 'list_windows' ? { structuredContent: {
        windows: [{ window_id: state.windowId, pid: 7, app_name: 'Editor', title: state.title, bounds: box }],
      } } : name === 'get_window_state' ? {
        structuredContent: {
          ui_tree_revision: state.revision, truncated: state.truncated,
          elements: [{ element_token: 'e', role: 'edit', frame: state.frame, is_password: state.password },
            ...(state.withUser ? [{ element_token: 'u', role: 'edit', frame: state.frame, is_password: false }] : []),
            ...state.extraElements],
        },
        content: [{ type: 'image', data: state.image }],
      } : name === 'check_permissions' ? { structuredContent: { uia: true, error: state.session } }
        : state.code && (!state.failOnToken || req.params.arguments.element_token === state.failOnToken)
          ? { isError: true, structuredContent: { code: state.code, message: state.failMessage } }
          : { isError: false, structuredContent: {} };
      child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\n');
    });
    const port = child as unknown as ChildProcessWithoutNullStreams;
    children.push(port);
    return port;
  });
  return { bridge: new CuaDriverBridge('driver.exe', 500, launch), launch, state, children, requests };
}

it('私有握手、权限、会话隔离和窗口映射', async () => {
  const { bridge, launch, requests, state } = harness();
  expect(await bridge.selfCheck()).toMatchObject({ available: true, pid: 42 });
  expect(launch).toHaveBeenCalledWith('driver.exe', ['mcp','--direct'], { windowsHide: true, stdio: ['pipe','pipe','pipe'] });
  expect(requests.map(r => r.method)).toEqual(['initialize','notifications/initialized','tools/call']);
  expect(requests[0].params).toMatchObject({ protocolVersion: '2024-11-05' });
  state.session = 'Session 0';
  expect((await bridge.selfCheck()).available).toBe(false);
  expect(await bridge.listWindows()).toMatchObject([{ hwnd: '0x10', pid: 7, processName: 'Editor', bounds: { width: 1 } }]);
  for (const windowId of ['0x10', '16']) {
    state.windowId = windowId;
    expect(await bridge.listWindows()).toMatchObject([{ hwnd: '0x10' }]);
  }
  bridge.dispose();
});

it('身份不符或命中黑名单时不取树也不发送动作', async () => {
  const { bridge, requests } = harness();
  for (const patch of [{ expectedPid: 8 }, { expectedTitle: 'other' }, { expectedProcessName: 'other' },
    { blockedPids: [7] }, { blockedProcessNames: ['editor.exe'] }]) {
    await expect(bridge.inspectWindow('16', { ...guard, ...patch })).rejects.toMatchObject({ code: 'WINDOW_IDENTITY_MISMATCH' });
  }
  expect(requests.slice(2).every(req => req.params.name === 'list_windows')).toBe(true);
  bridge.dispose();
});

it('检查与抓屏各自刷新密码区域，损坏帧不外传，密码节点不执行', async () => {
  const { bridge, state, requests } = harness();
  state.password = false;
  expect((await bridge.inspectWindow('16', guard)).frameDataUrl).toContain(pixel(255));
  state.password = true;
  expect((await bridge.captureWindow('0x10', guard)).frameDataUrl).toBe('data:image/png;base64,' + pixel(0));
  await expect(bridge.actWindow({ hwnd: '16', nodeId: 'e', action: 'invoke', guard })).rejects.toMatchObject({ code: 'PASSWORD_BLOCKED' });
  expect(requests.at(-1)?.params.name).toBe('list_windows');
  state.image = 'bad';
  expect((await bridge.inspectWindow('16', guard)).frameDataUrl).toBeNull();
  state.image = pixel(255);
  for (const frame of [{ x: 500, y: 500, w: 10, h: 10 }, { x: 10, y: 20, w: 0, h: 1 }]) {
    state.frame = frame;
    expect((await bridge.inspectWindow('16', guard)).frameDataUrl).toBeNull();
  }
  bridge.dispose();
});

it('截断控件树不覆盖密码缓存，动作必须基于最近完整检查', async () => {
  const { bridge, state, requests } = harness();
  await bridge.inspectWindow('16', guard);
  state.password = false;
  state.truncated = true;
  await expect(bridge.inspectWindow('16', guard)).rejects.toMatchObject({ code: 'UI_TREE_TRUNCATED' });
  await expect(bridge.fillSecret({ hwnd: '16', guard, passwordNodeId: 'e', password: 'synthetic' }))
    .rejects.toMatchObject({ code: 'STALE_REVISION' });
  await expect(bridge.actWindow({ hwnd: '16', nodeId: 'e', action: 'invoke', guard }))
    .rejects.toMatchObject({ code: 'PASSWORD_BLOCKED' });
  expect(requests.at(-1)?.params.name).toBe('list_windows');
  bridge.dispose();
});

it('未经完整检查不发送任何控件动作', async () => {
  const { bridge, requests } = harness();
  await expect(bridge.actWindow({ hwnd: '16', nodeId: 'e', action: 'set_value', value: 'x', guard }))
    .rejects.toMatchObject({ code: 'STALE_REVISION' });
  expect(requests.at(-1)?.params.name).toBe('list_windows');
  bridge.dispose();
});

it('严格传递后台动作、令牌与树版本，翻译驱动错误', async () => {
  const { bridge, state, requests } = harness();
  state.password = false;
  await bridge.inspectWindow('16', guard);
  const input = { hwnd: '16', nodeId: 'e', guard };
  const token = { element_token: 'e' };
  const cases: [Parameters<typeof bridge.actWindow>[0], string, object][] = [
    [{ ...input, action: 'invoke' }, 'click', token],
    [{ ...input, action: 'toggle' }, 'click', token],
    [{ ...input, action: 'select' }, 'click', token],
    [{ ...input, action: 'expand' }, 'click', { ...token, action: 'expand' }],
    [{ ...input, action: 'click', button: 'middle' }, 'click', { ...token, button: 'middle' }],
    [{ ...input, action: 'double_click' }, 'double_click', token],
    [{ ...input, action: 'right_click' }, 'right_click', token],
    [{ ...input, action: 'set_value' }, 'set_value', { ...token, value: '' }],
    [{ ...input, action: 'type_text', value: '{a}' }, 'type_text', { ...token, text: '{a}', literal: true }],
    [{ ...input, action: 'press_key', key: 'a', modifiers: ['ctrl'] }, 'press_key', { ...token, key: 'a', modifiers: ['ctrl'] }],
    [{ ...input, action: 'hotkey', keys: ['ctrl','a'] }, 'hotkey', { ...token, keys: ['ctrl','a'] }],
    [{ ...input, action: 'scroll', direction: 'up', amount: 2, by: 'page' }, 'scroll',
      { ...token, direction: 'up', amount: 2, by: 'page' }],
    [{ hwnd: '16', action: 'drag', fromX: 0, fromY: 0, toX: 1, toY: 1, durationMs: 0, steps: 2, button: 'left' },
      'drag', { from_x: 0, from_y: 0, to_x: 1, to_y: 1, duration_ms: 0, steps: 2, button: 'left' }],
  ];
  for (const [args, name, params] of cases) {
    expect((await bridge.actWindow(args)).nodeId).toBe(args.nodeId ?? '');
    expect(requests.at(-1)?.params).toEqual({ name,
      arguments: { pid: 7, window_id: 16, ui_tree_revision: 'rev', delivery_mode: 'background', ...params } });
  }
  await bridge.actWindow({ ...input, action: 'click', deliveryMode: 'foreground' });
  expect(requests.at(-1)?.params.arguments).toMatchObject({ delivery_mode: 'foreground' });
  for (const code of ['foreground_unavailable','background_unavailable','stale_element_token','stale_revision','background_uipi_blocked']) {
    state.code = code;
    await expect(bridge.actWindow({ ...input, action: 'invoke' })).rejects.toMatchObject({ code: code.toUpperCase() });
  }
  bridge.dispose();
});

it('销毁拒绝挂起请求，旧进程事件不污染重连，空闲回收', async () => {
  vi.useFakeTimers();
  try {
    const { bridge, children, state } = harness();
    await bridge.selfCheck();
    state.hang = true;
    const pending = bridge.listWindows();
    await Promise.resolve();
    bridge.dispose();
    await expect(pending).rejects.toThrow();
    state.hang = false;
    await bridge.selfCheck();
    children[0].emit('exit', 1);
    children[0].emit('error', Error('late'));
    expect(await bridge.listWindows()).toHaveLength(1);
    expect(children).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(501);
    expect(children[1].kill).toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

if (process.env.JIUSHILILU_CUA_LIVE_PATH) {
  it('本机私有 MCP 自检与窗口枚举使用真实协议', async () => {
    const bridge = new CuaDriverBridge(process.env.JIUSHILILU_CUA_LIVE_PATH!, 1000);
    try {
      expect(await bridge.selfCheck()).toMatchObject({ available: true });
      const windows = await bridge.listWindows();
      expect(windows.length).toBeGreaterThan(0);
      expect(windows.every(win => /^0x[\da-f]+$/.test(win.hwnd) && Number.isSafeInteger(Number(win.hwnd)))).toBe(true);
    } finally {
      bridge.dispose();
    }
  }, 30000);
}

it('拒绝越界、盲拖、密码框不可映射、端点命中和穿越，放行安全路径', async () => {
  const { bridge, state, requests } = harness();
  const drag = { hwnd: '16', action: 'drag' as const, fromX: 0, fromY: 5, toX: 10, toY: 5 };
  state.image = '';
  await bridge.inspectWindow('16');
  await expect(bridge.actWindow(drag)).rejects.toMatchObject({ code: 'STALE_REVISION' });
  state.image = pixel(255, 10);
  state.frame = { ...box, x: 100 };
  await bridge.inspectWindow('16');
  await expect(bridge.actWindow(drag)).rejects.toMatchObject({ code: 'PASSWORD_BLOCKED' });
  state.frame = { x: 10.4, y: 20.4, w: 0.2, h: 0.2 };
  await bridge.inspectWindow('16');
  await expect(bridge.actWindow({ ...drag, toX: 11 })).rejects.toMatchObject({ code: 'INVALID_BOUNDS' });
  for (const toX of [5, 10]) {
    await expect(bridge.actWindow({ ...drag, toX })).rejects.toMatchObject({ code: 'PASSWORD_BLOCKED' });
  }
  expect(requests.some(r => r.method === 'tools/call' && r.params.name === 'drag')).toBe(false);
  await bridge.actWindow({ ...drag, fromY: 1, toY: 1 });
  expect(requests.at(-1)?.params.name).toBe('drag');
  bridge.dispose();
});

it('含密码框拒绝盲按及指向密码节点的按键，桥独立拒绝危险组合', async () => {
  const { bridge, state, requests } = harness();
  await bridge.inspectWindow('16');
  for (const nodeId of [undefined, 'e']) {
    for (const action of ['hotkey','press_key'] as const) {
      await expect(bridge.actWindow({ hwnd: '16', action, nodeId, key: 'a', keys: ['ctrl','v'] }))
        .rejects.toMatchObject({ code: 'PASSWORD_BLOCKED' });
    }
  }
  state.password = false;
  await bridge.inspectWindow('16');
  for (const keys of [['ctrl','alt','del'], ['Control','Alt','Delete'], ['win','l'], ['Windows','L']]) {
    await expect(bridge.actWindow({ hwnd: '16', action: 'hotkey', keys })).rejects.toMatchObject({ code: 'FORBIDDEN_HOTKEY' });
  }
  expect(requests.some(r => r.method === 'tools/call' && ['press_key','hotkey'].includes(r.params.name))).toBe(false);
  bridge.dispose();
});

const driverActionCalls = (requests: { method: string; params: { name: string; arguments: object } }[]) =>
  requests.filter(r => r.method === 'tools/call' && !['list_windows', 'get_window_state', 'check_permissions'].includes(r.params.name));

it('桥层拒绝缺失或空白 nodeId 的非可选动作与非法按键参数，且不发送任何驱动动作', async () => {
  const { bridge, state, requests } = harness();
  state.password = false;
  await bridge.inspectWindow('16', guard);
  await bridge.actWindow({ hwnd: '16', nodeId: 'e', action: 'click', guard });
  expect(driverActionCalls(requests).map(r => r.params.name)).toEqual(['click']);

  const beforeInvalid = driverActionCalls(requests).length;
  for (const action of ['set_value', 'click', 'double_click', 'right_click', 'type_text'] as const) {
    for (const badNode of [undefined, '', '   ']) {
      await expect(bridge.actWindow({ hwnd: '16', action, value: 'x', nodeId: badNode, guard }))
        .rejects.toThrow();
    }
  }
  for (const action of ['scroll', 'press_key', 'hotkey'] as const) {
    await expect(bridge.actWindow({ hwnd: '16', action, nodeId: '  ', key: 'a', keys: ['ctrl', 'a'], guard }))
      .rejects.toThrow();
  }
  await expect(bridge.actWindow({ hwnd: '16', action: 'press_key', key: ' ', guard })).rejects.toThrow();
  await expect(bridge.actWindow({ hwnd: '16', action: 'hotkey', keys: ['ctrl'], guard })).rejects.toThrow();
  expect(driverActionCalls(requests)).toHaveLength(beforeInvalid);
  bridge.dispose();
});

it('桥层与工具层一样拦截乱序/别名/额外修饰键危险组合，普通组合放行', async () => {
  const { bridge, state, requests } = harness();
  state.password = false;
  await bridge.inspectWindow('16', guard);
  await bridge.actWindow({ hwnd: '16', action: 'hotkey', keys: ['ctrl', 'l'], guard });
  await bridge.actWindow({ hwnd: '16', action: 'press_key', key: 'l', modifiers: ['alt'], guard });
  expect(driverActionCalls(requests).map(r => r.params.name)).toEqual(['hotkey', 'press_key']);

  for (const keys of [
    ['l', 'win'], ['L', 'Windows'], ['shift', 'l', 'win'], ['win', 'win', 'l'],
    ['delete', 'ctrl', 'alt'], ['alt', 'Control', 'Del'], ['ctrl', 'alt', 'shift', 'delete'],
  ]) {
    await expect(bridge.actWindow({ hwnd: '16', action: 'hotkey', keys })).rejects.toMatchObject({ code: 'FORBIDDEN_HOTKEY' });
  }
  const pressKeyCases: Array<[string, string[]]> = [
    ['l', ['windows']], ['L', ['WIN']], ['del', ['alt', 'control']], ['Delete', ['ctrl', 'alt', 'shift']],
  ];
  for (const [key, modifiers] of pressKeyCases) {
    await expect(bridge.actWindow({ hwnd: '16', action: 'press_key', key,
      modifiers: modifiers as Parameters<typeof bridge.actWindow>[0]['modifiers'] }))
      .rejects.toMatchObject({ code: 'FORBIDDEN_HOTKEY' });
  }
  expect(driverActionCalls(requests)).toHaveLength(2);
  bridge.dispose();
});

it('drag 线段与密码矩形相交判定覆盖零长点、共线擦边、对角穿透及包围盒误判', async () => {
  const { bridge, state, requests } = harness();
  state.image = pixel(255, 100);
  state.frame = { x: 10.25, y: 20.25, w: 0.25, h: 0.25 };
  await bridge.inspectWindow('16');
  const base = { hwnd: '16', action: 'drag' as const };
  for (const [fromX, fromY, toX, toY] of [
    [35, 35, 35, 35],
    [25, 25, 25, 25],
    [10, 25, 60, 25],
    [50, 10, 50, 50],
    [0, 0, 60, 60],
    [50, 25, 80, 80],
  ]) {
    await expect(bridge.actWindow({ ...base, fromX, fromY, toX, toY })).rejects.toMatchObject({ code: 'PASSWORD_BLOCKED' });
  }
  const safeSegments: [number, number, number, number][] = [
    [0, 24, 24, 0],
    [50.5, 0, 50.5, 60],
    [0, 30, 30, 0],
    [0, 0, 100, 24],
  ];
  for (const [fromX, fromY, toX, toY] of safeSegments) {
    await bridge.actWindow({ ...base, fromX, fromY, toX, toY });
    expect(requests.at(-1)).toMatchObject({
      method: 'tools/call',
      params: { name: 'drag', arguments: { from_x: fromX, from_y: fromY, to_x: toX, to_y: toY } },
    });
  }
  expect(driverActionCalls(requests)).toHaveLength(safeSegments.length);
  bridge.dispose();
});

it('代填只走后台 set_value，角色错配、快照缺失与驱动泄密均被拦截', async () => {
  const { bridge, requests, state } = harness();
  const base = { hwnd: '0x10', guard, passwordNodeId: 'e', password: 'synthetic-password' };
  await expect(bridge.fillSecret(base)).rejects.toMatchObject({ code: 'STALE_REVISION' });
  await bridge.inspectWindow(base.hwnd, guard);
  await expect(bridge.fillSecret({ ...base, usernameNodeId: 'e', username: 'user' })).rejects.toMatchObject({ code: 'PASSWORD_BLOCKED' });
  await expect(bridge.fillSecret({ ...base, passwordNodeId: 'other' })).rejects.toMatchObject({ code: 'NON_PASSWORD_CONTROL' });
  await bridge.fillSecret(base);
  expect(requests.filter(r => r.params?.name === 'set_value').map(r => r.params.arguments)).toEqual([
    { window_id: 16, pid: 7, element_token: 'e', ui_tree_revision: 'rev', delivery_mode: 'background', value: base.password },
  ]);
  state.code = base.password;
  await expect(bridge.fillSecret(base)).rejects.toMatchObject({ code: 'DRIVER_ERROR', message: '桌面代填失败' });
  expect(requests.some(r => ['type_text', 'click'].includes(r.params?.name))).toBe(false);
  bridge.dispose();
});

it('账号写入后急停，不得继续发送密码', async () => {
  const { bridge, state, requests } = harness();
  state.withUser = true;
  await bridge.inspectWindow('0x10', guard);
  let stopped = false;
  await expect(bridge.fillSecret({
    hwnd: '0x10', guard, usernameNodeId: 'u', passwordNodeId: 'e', username: 'private-user', password: 'private-pass',
    onUsername: () => { stopped = true; },
    check: () => { if (stopped) throw Error('private-user'); },
  })).rejects.toMatchObject({ message: '桌面代填失败' });
  expect(requests.filter(r => r.params?.name === 'set_value').map(r => r.params.arguments))
    .toEqual([expect.objectContaining({ element_token: 'u', value: 'private-user', delivery_mode: 'background' })]);
  expect(JSON.stringify(requests)).not.toContain('private-pass');
  bridge.dispose();
});

it('账号目标必须是显式标注角色的控件，缺失 is_password 或非密码密码框均零写入拒绝', async () => {
  const { bridge, state, requests } = harness();
  state.withUser = true;
  state.extraElements = [
    { element_token: 'btn', role: 'Button', frame: box },
    { element_token: 'unknown-edit', role: 'edit', frame: box },
  ];
  await bridge.inspectWindow('0x10', guard);
  const base = { hwnd: '0x10', guard };
  const rejected: Array<[Parameters<typeof bridge.fillSecret>[0], string]> = [
    [{ ...base, usernameNodeId: 'btn', username: 'u' }, 'STALE_REVISION'],
    [{ ...base, usernameNodeId: 'unknown-edit', username: 'u' }, 'STALE_REVISION'],
    [{ ...base, passwordNodeId: 'u', password: 's3cret' }, 'NON_PASSWORD_CONTROL'],
    [{ ...base, passwordNodeId: 'btn', password: 'p' }, 'NON_PASSWORD_CONTROL'],
    [{ ...base, passwordNodeId: 'unknown-edit', password: 'p' }, 'NON_PASSWORD_CONTROL'],
    [{ ...base, usernameNodeId: 'u', username: '' }, 'DRIVER_ERROR'],
    [{ ...base }, 'DRIVER_ERROR'],
  ];
  for (const [args, code] of rejected) {
    await expect(bridge.fillSecret(args)).rejects.toMatchObject({ code, message: '桌面代填失败' });
  }
  expect(driverActionCalls(requests)).toEqual([]);

  // 成对断言：同一快照下合法账号+密码控件确实能按序后台写入
  await bridge.fillSecret({ ...base, usernameNodeId: 'u', username: 'alice', passwordNodeId: 'e', password: 's3cret' });
  expect(requests.filter(r => r.params?.name === 'set_value').map(r => r.params.arguments)).toEqual([
    expect.objectContaining({ element_token: 'u', value: 'alice', delivery_mode: 'background' }),
    expect.objectContaining({ element_token: 'e', value: 's3cret', delivery_mode: 'background' }),
  ]);

  // 缺失或空白 revision 拒绝，数值 0 是合法 revision
  for (const rev of [undefined, '   ']) {
    state.revision = rev;
    await bridge.inspectWindow('0x10', guard);
    await expect(bridge.fillSecret({ ...base, passwordNodeId: 'e', password: 's3cret' }))
      .rejects.toMatchObject({ code: 'STALE_REVISION' });
  }
  state.revision = 0;
  await bridge.inspectWindow('0x10', guard);
  await expect(bridge.fillSecret({ ...base, passwordNodeId: 'e', password: 's3cret' })).resolves.toBeUndefined();
  bridge.dispose();
});

it('两段写入之间窗口标题漂移中止密码投递，驱动回显秘密与令牌失效码均脱敏归一', async () => {
  const { bridge, state, requests } = harness();
  state.withUser = true;
  await bridge.inspectWindow('0x10', guard);
  const err = await bridge.fillSecret({
    hwnd: '0x10', guard, usernameNodeId: 'u', passwordNodeId: 'e', username: 'private-user', password: 'private-pass',
    onUsername: () => { state.title = 'Other Window'; },
  }).catch(e => e);
  expect(err).toMatchObject({ code: 'WINDOW_IDENTITY_MISMATCH', message: '桌面代填失败' });
  expect(String(err?.message)).not.toContain('private-');
  expect(requests.filter(r => r.params?.name === 'set_value').map(r => (r.params.arguments as { element_token?: string }).element_token)).toEqual(['u']);

  // 新会话快照，驱动在密码写入时返回含明文秘密的 stale_element_token 报错
  const second = harness();
  second.state.withUser = true;
  await second.bridge.inspectWindow('0x10', guard);
  second.state.code = 'stale_element_token';
  second.state.failOnToken = 'e';
  second.state.failMessage = 'token rejected for private-user / private-pass';
  const leakErr = await second.bridge.fillSecret({
    hwnd: '0x10', guard, usernameNodeId: 'u', passwordNodeId: 'e', username: 'private-user', password: 'private-pass',
  }).catch(e => e);
  expect(leakErr).toMatchObject({ code: 'STALE_REVISION', message: '桌面代填失败' });
  expect(String(leakErr?.message)).not.toContain('private-');
  expect(second.requests.some(r => ['type_text', 'click'].includes(r.params?.name))).toBe(false);
  bridge.dispose();
  second.bridge.dispose();
});
