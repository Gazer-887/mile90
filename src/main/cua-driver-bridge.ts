import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { normalizeDesktopAppToken, normalizeWindowTitle } from '../shared/i18n/desktop-automation.js';
import {
  BridgeProtocolError, type DesktopAutomationBridgePort, type DesktopAutomationTargetGuard,
} from './desktop-automation-service.js';
import { bounds, mapWindowRectsToImageRects, redactPngRects, type Rect } from './png-redact.js';
import { validationError } from '../core/errors.js';
import { forbiddenHotkey } from '../core/tools/desktop-tools.js';

const tools = ['check_permissions', 'list_windows', 'get_window_state', 'click', 'double_click', 'right_click',
  'set_value', 'type_text', 'press_key', 'hotkey', 'scroll', 'drag'] as const;
const errors = {
  foreground_unavailable: '目标窗口被遮挡，无法执行前台操作',
  background_unavailable: '目标不支持后台操作',
  stale_element_token: '控件已失效，请重新检查窗口',
  stale_revision: '窗口内容已变化，请重新检查窗口',
  background_uipi_blocked: 'Windows 权限隔离阻止了后台操作',
};

function failure(code: unknown, message: string) {
  const key = Object.keys(errors).find(k => (String(code) + ' ' + message).toLowerCase().includes(k)) as keyof typeof errors | undefined;
  return key ? new BridgeProtocolError(key.toUpperCase(), errors[key]) : new BridgeProtocolError(String(code ?? 'DRIVER_ERROR'), message);
}

interface Element {
  element_token: string;
  role?: string;
  label?: string;
  is_password?: boolean;
  enabled?: boolean;
  actions?: string[];
  frame?: Rect;
}

interface Result {
  isError?: boolean;
  content?: { type: string; text?: string; data?: string; mimeType?: string }[];
  structuredContent?: {
    code?: string;
    message?: string;
    error?: string;
    uia?: boolean;
    windows?: { window_id: number | string; pid: number; app_name: string; title: string; bounds: Rect; minimized?: boolean }[];
    elements?: Element[];
    ui_tree_revision?: string | number;
    truncated?: boolean;
  };
}

type Launch = (file: string, args: string[], options: { stdio: ['pipe', 'pipe', 'pipe']; windowsHide: true }) => ChildProcessWithoutNullStreams;

class Connection {
  private seq = 0;
  private pending = new Map<number, { resolve: (value: Result) => void; reject: (err: Error) => void }>();
  private closed = false;
  readonly ready: Promise<void>;

  constructor(readonly child: ChildProcessWithoutNullStreams, private readonly onClose: () => void) {
    const fail = (err: Error) => this.close(err);
    child.on('error', fail);
    child.once('exit', () => this.close());
    child.stdin.on('error', fail);
    child.stderr.on('error', fail).resume();
    const lines = createInterface({ input: child.stdout });
    lines.on('error', fail);
    lines.on('close', () => this.close());
    lines.on('line', line => {
      try {
        const packet = JSON.parse(line);
        const entry = this.pending.get(packet.id);
        if (!entry || packet.method) return;
        this.pending.delete(packet.id);
        if (packet.error) entry.reject(failure(packet.error.code, String(packet.error.message)));
        else if (!packet.result) entry.reject(Error('Invalid MCP result'));
        else entry.resolve(packet.result);
      } catch {
        this.close(Error('Invalid MCP response'));
      }
    });
    this.ready = this.request('initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'jiushililu', version: '1.0' },
    }).then(() => this.send({ method: 'notifications/initialized' })).catch(err => {
      this.close();
      throw err;
    });
  }

  private send(packet: object) {
    if (this.closed) throw Error('Driver closed');
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...packet }) + '\n');
  }

  request(method: string, params: object) {
    return new Promise<Result>((resolve, reject) => {
      const id = ++this.seq;
      const timer = setTimeout(() => this.close(Error('Driver request timed out')), 30000);
      this.pending.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: err => { clearTimeout(timer); reject(err); },
      });
      try { this.send({ id, method, params }); }
      catch { this.close(); clearTimeout(timer); this.pending.delete(id); reject(Error('Driver closed')); }
    });
  }

  close(err = Error('Driver closed')) {
    if (this.closed) return;
    this.closed = true;
    this.onClose();
    for (const entry of this.pending.values()) entry.reject(err);
    this.pending.clear();
    this.child.stdin.end();
    this.child.kill();
  }
}

const empty = { x: 0, y: 0, width: 0, height: 0 };

function parseWindowId(value: unknown): number | null {
  if (typeof value === 'string' && !/^(0x[\da-f]+|\d+)$/i.test(value)) return null;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function frame(result: Result, win: Rect, passwords: Rect[]) {
  const image = result.content?.find(item => item.type === 'image');
  const tree = result.structuredContent;
  if (!image?.data || (image.mimeType && image.mimeType !== 'image/png') ||
      !Array.isArray(tree?.elements) || tree.truncated || tree.elements.length >= 250) return null;
  const png = Buffer.from(image.data, 'base64');
  if (png.length < 24 || png.toString('hex', 0, 8) !== '89504e470d0a1a0a') return null;
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const mapped = mapWindowRectsToImageRects(passwords, win, width, height);
  const complete = mapped.length === passwords.length;
  const safe = redactPngRects(png, complete ? mapped : []);
  if (!safe) return null;
  return { width, height, mapped: complete ? mapped : null,
    url: complete ? 'data:image/png;base64,' + safe.toString('base64') : null };
}

function intersects(rect: Rect, x: number, y: number, endX: number, endY: number) {
  const box = bounds(rect);
  // 两轴在矩形内的参数区间须与线段 [0, 1] 有公共点，擦边也拒绝。
  let low = 0;
  let high = 1;
  for (const [start, delta, min, size] of [[x, endX - x, box.x, box.width], [y, endY - y, box.y, box.height]]) {
    if (!delta) {
      if (start < min || start > min + size) return false;
      continue;
    }
    const a = (min - start) / delta;
    const b = (min + size - start) / delta;
    low = Math.max(low, Math.min(a, b));
    high = Math.min(high, Math.max(a, b));
    if (low > high) return false;
  }
  return true;
}

export class CuaDriverBridge implements DesktopAutomationBridgePort {
  private connection?: Connection;
  private timer?: NodeJS.Timeout;
  private active = 0;
  private generation = 0;
  private cache = new Map<number, {
    fillNodeIds?: Set<string>; pid: number; revision?: string | number; passwordNodeIds: Set<string>; passwordRects: Rect[];
    imageWidth: number | null; imageHeight: number | null; passwordImageRects: Rect[] | null;
  }>();

  constructor(
    private readonly executablePath: string,
    private readonly idleShutdownMs = 60000,
    private readonly launch: Launch = spawn,
  ) {}

  dispose() {
    this.generation++;
    clearTimeout(this.timer);
    this.connection?.close();
    this.cache.clear();
  }

  private connect() {
    const child = this.launch(this.executablePath, ['mcp', '--direct'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const connection = new Connection(child, () => {
      if (this.connection !== connection) return;
      this.generation++;
      this.connection = undefined;
      this.cache.clear();
    });
    return connection;
  }

  private async call(name: typeof tools[number], args: object) {
    if (!tools.includes(name)) throw Error('Forbidden driver tool');
    clearTimeout(this.timer);
    const connection = this.connection ??= this.connect();
    this.active++;
    try {
      await connection.ready;
      const result = await connection.request('tools/call', { name, arguments: args });
      if (this.connection !== connection) throw Error('Driver closed');
      if (result.isError) {
        const data = result.structuredContent;
        throw failure(data?.code, [data?.message, data?.error, ...result.content?.map(c => c.text) ?? []].filter(Boolean).join(' ') || 'Driver error');
      }
      return result;
    } finally {
      if (!--this.active && this.connection) {
        this.timer = setTimeout(() => this.dispose(), this.idleShutdownMs);
        this.timer.unref();
      }
    }
  }

  async selfCheck() {
    try {
      const result = await this.call('check_permissions', {});
      const error = result.structuredContent?.error || result.content?.map(c => c.text).join(' ') || '';
      const available = result.structuredContent?.uia === true && !/session\s*0\b/i.test(JSON.stringify(result)) && !result.structuredContent.error;
      return { available, runtimeVersion: 'cua-driver', pid: this.connection?.child.pid, error: available ? null : error || 'UIA unavailable' };
    } catch (err) {
      return { available: false, runtimeVersion: null, error: String(err) };
    }
  }

  async listWindows(pid?: number) {
    const result = await this.call('list_windows', pid === undefined ? {} : { pid });
    return (result.structuredContent?.windows ?? []).flatMap(win => {
      const id = parseWindowId(win.window_id);
      return id === null ? [] : [{
        hwnd: '0x' + id.toString(16), pid: win.pid, processName: win.app_name,
        title: win.title, bounds: bounds(win.bounds ?? empty), isMinimized: Boolean(win.minimized),
      }];
    });
  }

  private async live(hwnd: string, guard?: DesktopAutomationTargetGuard) {
    const id = /^(0x[\da-f]+|\d+)$/i.test(hwnd) ? Number(hwnd) : 0;
    const win = Number.isSafeInteger(id) && id > 0
      ? (await this.listWindows(guard?.expectedPid)).find(item => Number(item.hwnd) === id) : undefined;
    if (!win || !Number.isSafeInteger(win.pid) || win.pid <= 0 || (guard && (
      win.pid !== guard.expectedPid || win.processName.trim().toLowerCase() !== guard.expectedProcessName.trim().toLowerCase() ||
      (guard.expectedTitle !== undefined && normalizeWindowTitle(win.title) !== guard.expectedTitle) ||
      guard.blockedPids.includes(win.pid) || guard.blockedProcessNames.some(n => normalizeDesktopAppToken(n) === normalizeDesktopAppToken(win.processName))
    ))) throw new BridgeProtocolError('WINDOW_IDENTITY_MISMATCH', '窗口身份已变化或已被禁止');
    return { pid: win.pid, window_id: id, windowBounds: win.bounds };
  }

  private async snapshot(hwnd: string, guard?: DesktopAutomationTargetGuard) {
    const generation = this.generation;
    const { pid, window_id, windowBounds } = await this.live(hwnd, guard);
    if (generation !== this.generation) throw Error('Driver closed');
    // 刷新失败时仍需保留普通动作的密码拦截信息，代填则必须等到完整快照。
    const previous = this.cache.get(window_id);
    if (previous) previous.fillNodeIds = undefined;
    const result = await this.call('get_window_state', { pid, window_id, tree_format: 'elements', max_elements: 250 });
    if (generation !== this.generation) throw Error('Driver closed');
    const data = result.structuredContent;
    if (!Array.isArray(data?.elements)) throw new BridgeProtocolError('DRIVER_ERROR', '驱动未返回控件树');
    if (data.truncated || data.elements.length >= 250) {
      throw new BridgeProtocolError('UI_TREE_TRUNCATED', '控件树不完整，已拒绝使用');
    }
    const nodes = data.elements.map(el => ({
      id: el.element_token, controlType: el.role ?? '', name: el.label ?? '', automationId: '',
      isPassword: Boolean(el.is_password), isEnabled: el.enabled !== false,
      supportedPatterns: Array.isArray(el.actions) ? el.actions : [], bounds: bounds(el.frame ?? empty),
    }));
    const passwords = nodes.filter(node => node.isPassword);
    const passwordRects = passwords.map(node => node.bounds);
    const image = frame(result, windowBounds, passwordRects);
    this.cache.set(window_id, {
      imageWidth: image?.width ?? null, imageHeight: image?.height ?? null,
      passwordImageRects: passwordRects.length ? image?.mapped ?? null : [],
      fillNodeIds: data.elements.every(el => el.is_password === undefined || typeof el.is_password === 'boolean')
        ? new Set(data.elements.filter(el => typeof el.is_password === 'boolean').map(el => el.element_token)) : undefined,
      pid, revision: data?.ui_tree_revision, passwordNodeIds: new Set(passwords.map(node => node.id)), passwordRects,
    });
    return { nodes, windowBounds, image };
  }

  async inspectWindow(hwnd: string, guard?: DesktopAutomationTargetGuard) {
    const { nodes, windowBounds, image } = await this.snapshot(hwnd, guard);
    return { hwnd, nodes, windowBounds, hasUiaTree: nodes.length > 0, frameDataUrl: image?.url ?? null };
  }

  async captureWindow(hwnd: string, guard?: DesktopAutomationTargetGuard) {
    const { windowBounds, image } = await this.snapshot(hwnd, guard);
    return { hwnd, bounds: windowBounds, frameDataUrl: image?.url ?? null, frameWidth: image?.width, frameHeight: image?.height };
  }

  async fillSecret(input: Parameters<NonNullable<DesktopAutomationBridgePort['fillSecret']>>[0]) {
    const { hwnd, guard, usernameNodeId, passwordNodeId } = input;
    try {
      const { pid, window_id } = await this.live(hwnd, guard);
      const cached = this.cache.get(window_id);
      if (!cached?.fillNodeIds || cached.pid !== pid || !String(cached.revision ?? '').trim())
        throw new BridgeProtocolError('STALE_REVISION', '请重新检查窗口');
      if (!cached.fillNodeIds.size) throw new BridgeProtocolError('NO_UIA_TREE', '控件树为空');
      if (usernameNodeId && !cached.fillNodeIds.has(usernameNodeId))
        throw new BridgeProtocolError('STALE_REVISION', '账号控件已变化');
      if (usernameNodeId && cached.passwordNodeIds.has(usernameNodeId))
        throw new BridgeProtocolError('PASSWORD_BLOCKED', '账号控件无效');
      if (passwordNodeId && !cached.passwordNodeIds.has(passwordNodeId))
        throw new BridgeProtocolError('NON_PASSWORD_CONTROL', '密码控件无效');
      if ((!usernameNodeId && !passwordNodeId) || (usernameNodeId && !input.username) || (passwordNodeId && !input.password))
        throw new Error();
      const write = async (element_token: string, value: string) => {
        input.check?.();
        if (!cached.fillNodeIds || this.cache.get(window_id) !== cached) throw new BridgeProtocolError('STALE_REVISION', '请重新检查窗口');
        await this.call('set_value', { pid, window_id, element_token, value,
          delivery_mode: 'background', ui_tree_revision: cached.revision });
      };
      if (usernameNodeId) {
        await write(usernameNodeId, input.username!);
        input.onUsername?.();
        if (passwordNodeId) {
          input.check?.();
          await this.live(hwnd, guard);
        }
      }
      if (passwordNodeId) await write(passwordNodeId, input.password!);
    } catch (err) {
      const rawCode = err instanceof BridgeProtocolError ? err.code.toUpperCase() : '';
      const normalized = rawCode === 'STALE_ELEMENT_TOKEN' ? 'STALE_REVISION' : rawCode;
      const code = ['STALE_REVISION', 'PASSWORD_BLOCKED', 'NON_PASSWORD_CONTROL', 'NO_UIA_TREE',
        'BACKGROUND_UNAVAILABLE', 'BACKGROUND_UIPI_BLOCKED', 'WINDOW_IDENTITY_MISMATCH'].includes(normalized)
        ? normalized : 'DRIVER_ERROR';
      throw new BridgeProtocolError(code, '桌面代填失败');
    }
  }

  async actWindow(input: Parameters<DesktopAutomationBridgePort['actWindow']>[0]) {
    const { hwnd, action, value, guard, deliveryMode = 'background',
      key, keys, modifiers, amount, by, button, durationMs, steps } = input;
    if (input.nodeId !== undefined &&
        (typeof input.nodeId !== 'string' || !input.nodeId.trim() || input.nodeId.length > 256)) {
      throw validationError('控件令牌无效');
    }
    const nodeId = input.nodeId?.trim() ?? '';
    if (!nodeId && !['scroll', 'press_key', 'hotkey', 'drag'].includes(action)) {
      throw validationError('当前动作必须指定目标控件');
    }
    if (action === 'press_key' && (typeof key !== 'string' || !/^\S{1,32}$/.test(key.trim()))) {
      throw validationError('单键参数无效');
    }
    if (action === 'hotkey' &&
        (!Array.isArray(keys) || keys.length < 2 || keys.length > 4 ||
          !keys.every(k => typeof k === 'string' && /^\S{1,32}$/.test(k)))) {
      throw validationError('组合键参数无效');
    }
    const generation = this.generation;
    const { pid, window_id } = await this.live(hwnd, guard);
    if (generation !== this.generation) throw Error('Driver closed');
    const cached = this.cache.get(window_id);
    if (cached && cached.pid !== pid) throw new BridgeProtocolError('WINDOW_IDENTITY_MISMATCH', '窗口进程已变化');
    if (!cached || cached.revision === undefined || cached.revision === null || !String(cached.revision).trim()) {
      throw new BridgeProtocolError('STALE_REVISION', '请先完整检查窗口再执行动作');
    }
    if (cached.passwordNodeIds.has(nodeId) ||
        (!nodeId && cached.passwordNodeIds.size && (action === 'press_key' || action === 'hotkey'))) {
      throw new BridgeProtocolError('PASSWORD_BLOCKED', '禁止向密码控件发送输入');
    }
    if ((action === 'hotkey' && forbiddenHotkey(keys ?? [])) ||
        (action === 'press_key' && forbiddenHotkey([...(modifiers ?? []), key ?? '']))) {
      throw new BridgeProtocolError('FORBIDDEN_HOTKEY', '禁止系统热键');
    }
    const base = { pid, window_id, ui_tree_revision: cached.revision, delivery_mode: deliveryMode };
    const element = nodeId ? { element_token: nodeId } : {};
    const mouse = button ? { button } : {};
    switch (action) {
      case 'invoke': case 'select': case 'toggle': case 'click': case 'expand':
        await this.call('click', { ...base, ...element, ...(action === 'expand' ? { action } : action === 'click' ? mouse : {}) });
        break;
      case 'double_click': case 'right_click':
        await this.call(action, { ...base, ...element });
        break;
      case 'set_value':
        await this.call(action, { ...base, ...element, value: value ?? '' });
        break;
      case 'type_text':
        await this.call(action, { ...base, ...element, text: value ?? '', literal: true });
        break;
      case 'press_key':
        await this.call(action, { ...base, ...element, key: key!.trim(), ...(modifiers?.length ? { modifiers } : {}) });
        break;
      case 'hotkey':
        await this.call(action, { ...base, ...element, keys });
        break;
      case 'scroll':
        await this.call(action, { ...base, ...element, direction: input.direction ?? (value || 'down'),
          ...(amount !== undefined ? { amount } : {}), ...(by ? { by } : {}) });
        break;
      case 'drag': {
        const { imageWidth, imageHeight, passwordImageRects } = cached;
        if (imageWidth === null || imageHeight === null) throw new BridgeProtocolError('STALE_REVISION', '缺少有效窗口截图');
        const { fromX = NaN, fromY = NaN, toX = NaN, toY = NaN } = input;
        if (![fromX, toX].every(x => Number.isFinite(x) && x >= 0 && x <= imageWidth) ||
            ![fromY, toY].every(y => Number.isFinite(y) && y >= 0 && y <= imageHeight)) {
          throw new BridgeProtocolError('INVALID_BOUNDS', '拖动超出窗口图像');
        }
        if (!passwordImageRects || passwordImageRects.some(rect => intersects(rect, fromX, fromY, toX, toY))) {
          throw new BridgeProtocolError('PASSWORD_BLOCKED', '无法排除拖动经过密码框');
        }
        await this.call(action, { ...base, from_x: fromX, from_y: fromY, to_x: toX, to_y: toY,
          ...(durationMs !== undefined ? { duration_ms: durationMs } : {}), ...(steps !== undefined ? { steps } : {}), ...mouse });
        break;
      }
      default: throw Error('Unsupported action');
    }
    return { acted: true, nodeId, action };
  }
}
