import type { PermissionMode, WorkMode } from '../../shared/contracts.js';
import type { ComposerDraft } from './input-engine.js';
import {
  displayWidth, graphemes, graphemeWidth, safeWidth, terminalText, truncateToWidth, wrapLinesByWidth,
} from './terminal-width.js';

const SYNC_START = '\x1b[?2026h';
const SYNC_END = '\x1b[?2026l';
const MOUSE_ON = '\x1b[?1000h\x1b[?1006h';
const MOUSE_OFF = '\x1b[?1000l\x1b[?1006l';
const ALT_ON = '\x1b[?1049h' + MOUSE_ON;
const ALT_OFF = MOUSE_OFF + '\x1b[?1049l';
const RESET = '\x1b[0m';

const PANEL_BG = '27;25;31';
const DIFF_ADD_BG = '23;39;32';
const DIFF_DEL_BG = '46;26;30';

export type LiveState = 'idle' | 'thinking' | 'tool' | 'approval' | 'lease-readonly';
export type TuiColorMode = 'truecolor' | 'ansi16' | 'none';
export type TuiTone =
  | 'text' | 'accent' | 'path' | 'success' | 'warning' | 'danger'
  | 'secondary' | 'muted' | 'line' | 'accentBorder' | 'amberBorder';

export interface TuiEngineStatus {
  kind: 'model' | 'route' | 'orchestrator';
  label?: string;
  model?: string;
  effort?: string;
  degraded?: boolean;
}

export interface TuiStatus {
  session: string;
  workspace: string;
  model: string;
  effort: string;
  permission: PermissionMode;
  context: number | null;
  contextMax?: number | null;
  tokens: number | null;
  cost: number | null;
  cache: number | null;
  outputRate?: number | null;
  state: LiveState;
  engine?: TuiEngineStatus;
  workMode?: WorkMode;
}

export interface TuiWelcome {
  workspace: string;
  git: string;
  mcp: number;
  skills: number;
  lastSession?: string;
  notes?: readonly string[];
}

export interface TuiTrayLine {
  text: string;
  tone?: TuiTone;
}

interface TuiView {
  draft: ComposerDraft;
  status: TuiStatus;
  panel?: readonly string[];
  panelOffset?: number;
  attention?: boolean;
  tray?: readonly TuiTrayLine[];
  /** Backwards-compatible single-line live preview. */
  live?: string;
  placeholder?: string;
}

type HistoryRole = 'user' | 'assistant' | 'thinking' | 'tool' | 'diff' | 'notice' | 'welcome';
interface HistoryEntry {
  role: HistoryRole;
  text: string;
  welcome?: TuiWelcome;
  /** 仅限内部自行着色（SGR）的通知；外部文本一律先经 terminalText 清洗。 */
  styled?: boolean;
}

interface Viewport {
  lines: string[];
  cursorRow: number;
  cursorCol: number;
  columns: number;
}

const TONE_STYLE: Record<TuiTone, { rgb: string; ansi: string }> = {
  text: { rgb: '242;238;238', ansi: '97' },
  accent: { rgb: '201;181;194', ansi: '95' },
  path: { rgb: '127;162;172', ansi: '96' },
  success: { rgb: '110;181;149', ansi: '92' },
  warning: { rgb: '217;160;91', ansi: '93' },
  danger: { rgb: '217;112;120', ansi: '91' },
  secondary: { rgb: '168;159;166', ansi: '37' },
  muted: { rgb: '108;101;108', ansi: '90' },
  line: { rgb: '53;48;56', ansi: '90' },
  accentBorder: { rgb: '148;127;140', ansi: '95' },
  amberBorder: { rgb: '165;122;72', ansi: '93' },
};

const PERMISSION_STYLE: Record<PermissionMode, {
  dot: string; zh: string; en: string; tone: TuiTone;
}> = {
  full: { dot: '●', zh: '极速', en: 'Full', tone: 'success' },
  autoEdit: { dot: '▪', zh: '自动', en: 'Auto', tone: 'path' },
  smart: { dot: '▫', zh: '智能', en: 'Smart', tone: 'accent' },
  ask: { dot: '○', zh: '询问', en: 'Ask', tone: 'secondary' },
  readOnly: { dot: '○', zh: '只读', en: 'Read-only', tone: 'muted' },
};

const BRAND_WORDMARK = [
  '███╗   ███╗██╗██╗     ███████╗ █████╗  ██████╗',
  '████╗ ████║██║██║     ██╔════╝██╔══██╗██╔═████╗',
  '██╔████╔██║██║██║     █████╗  ╚██████║██║██╔██║',
  '██║╚██╔╝██║██║██║     ██╔══╝   ╚═══██║████╔╝██║',
  '██║ ╚═╝ ██║██║███████╗███████╗ █████╔╝╚██████╔╝',
];

const TOOL_LABEL: Record<string, { zh: string; en: string }> = {
  read_file: { zh: '读取', en: 'Read' },
  list_dir: { zh: '浏览', en: 'List' },
  search_files: { zh: '搜索', en: 'Search' },
  edit_file: { zh: '编辑', en: 'Edit' },
  write_file: { zh: '编辑', en: 'Edit' },
  apply_patch: { zh: '编辑', en: 'Edit' },
  delete_file: { zh: '删除', en: 'Delete' },
  run_command: { zh: '执行', en: 'Run' },
  web_search: { zh: '联网', en: 'Web' },
  web_fetch: { zh: '联网', en: 'Web' },
  todo_write: { zh: '待办', en: 'Tasks' },
};

const EFFORT_ZH: Record<string, string> = {
  minimal: '极简', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最大', ultra: '极限', off: '关',
};

function painterFor(mode: TuiColorMode): TuiPainter {
  return new TuiPainter(mode);
}

class TuiPainter {
  constructor(readonly mode: TuiColorMode) {}

  get unicode(): boolean {
    return this.mode === 'truecolor';
  }

  fg(text: string, tone: TuiTone): string {
    if (!text || this.mode === 'none') return text;
    const style = TONE_STYLE[tone];
    return (this.mode === 'truecolor' ? `\x1b[38;2;${style.rgb}m` : `\x1b[${style.ansi}m`) + text + RESET;
  }

  fgBold(text: string, tone: TuiTone): string {
    if (!text || this.mode === 'none') return text;
    return '\x1b[1m' + this.fg(text, tone);
  }

  italic(text: string): string {
    return !text || this.mode === 'none' ? text : '\x1b[3m' + text + RESET;
  }

  bgBlock(text: string, rgb: string): string {
    if (!text || this.mode !== 'truecolor') return text;
    const open = `\x1b[48;2;${rgb}m`;
    return open + text.replaceAll(RESET, RESET + open) + RESET;
  }
}

const ESC = String.fromCharCode(27);
const ANSI_TOKENS = new RegExp(`${ESC}\\[[0-9;]*m|[^${ESC}]+|${ESC}`, 'gu');

function ansiTokens(text: string): string[] {
  return text.match(ANSI_TOKENS) ?? [];
}

/** ANSI 感知的横向裁剪；不会破坏最后一段颜色序列。 */
function cropAnsiToWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  let out = '';
  let width = 0;
  outer: for (const token of ansiTokens(text)) {
    if (token.startsWith('\x1b')) {
      out += token;
      continue;
    }
    for (const { segment } of graphemes.segment(token)) {
      if (segment === '\n') break outer;
      const cells = graphemeWidth(segment);
      if (width + cells > maxWidth) break outer;
      out += segment;
      width += cells;
    }
  }
  return out;
}

function clipColored(text: string, width: number, painter: TuiPainter): string {
  if (displayWidth(text) <= width) return text;
  const clipped = cropAnsiToWidth(text, Math.max(1, width - 1));
  return clipped + '…' + (painter.mode === 'none' ? '' : RESET);
}

/** ANSI 感知换行；颜色状态跨行保留（终端在 \r\n 后仍保持 SGR）。 */
function wrapAnsiByWidth(text: string, maxWidth: number): string[] {
  const limit = Math.max(1, Math.floor(maxWidth));
  const lines: string[] = [];
  let line = '';
  let width = 0;
  for (const token of ansiTokens(text)) {
    if (token.startsWith('\x1b')) {
      line += token;
      continue;
    }
    for (const { segment } of graphemes.segment(token)) {
      if (segment === '\n') {
        lines.push(line);
        line = '';
        width = 0;
        continue;
      }
      const cells = graphemeWidth(segment);
      if (width + cells > limit && width > 0) {
        lines.push(line);
        line = '';
        width = 0;
      }
      line += segment;
      width += cells;
    }
  }
  lines.push(line);
  return lines;
}

function centerAnsi(text: string, columns: number): string {
  const pad = Math.max(0, Math.floor((columns - displayWidth(text)) / 2));
  return ' '.repeat(pad) + text;
}

export function formatPermissionLabel(mode: PermissionMode, english = false): string {
  const style = PERMISSION_STYLE[mode] ?? PERMISSION_STYLE.full;
  return `${style.dot} ${english ? style.en : style.zh}`;
}

export function formatTokenCapacity(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '';
  if (value >= 1_000_000) {
    const millions = value / 1_000_000;
    return `${Number.isInteger(millions) ? millions.toFixed(0) : millions.toFixed(1)}M`;
  }
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`;
  return String(Math.round(value));
}

function formatEffort(effort: string | undefined, english: boolean): string {
  if (!effort || effort === 'default') return '';
  return english ? effort : EFFORT_ZH[effort] ?? effort;
}

export interface FormatTuiStatusOptions {
  colorMode?: TuiColorMode;
  /** 终端宽度小于 80 列时优先折叠组名、缓存率与输出速率。 */
  narrow?: boolean;
}

/** 状态栏最多按 4K 列排版；调用方误传超大值也不会撑爆 ' '.repeat。 */
const STATUS_MAX_COLUMNS = 4096;

function statusBudget(columns: number): number {
  const value = typeof columns === 'number' && Number.isFinite(columns) ? Math.floor(columns) : 80;
  return Math.max(1, Math.min(STATUS_MAX_COLUMNS, value) - 1);
}

export function formatTuiStatus(
  status: TuiStatus,
  columns: number,
  english = false,
  options: FormatTuiStatusOptions = {},
): string {
  const painter = painterFor(options.colorMode ?? 'truecolor');
  const budget = statusBudget(columns);
  const narrow = options.narrow ?? budget < 79;
  const permission = PERMISSION_STYLE[status.permission] ?? PERMISSION_STYLE.full;
  const permText = painter.fg(`${permission.dot} ${english ? permission.en : permission.zh}`, permission.tone);
  const planBadge = status.workMode === 'plan'
    ? painter.fg(`◇ ${english ? 'Plan' : '计划'}`, 'warning') : '';
  const goalBadge = status.workMode === 'goal'
    ? painter.fg(`◎ ${english ? 'Goal' : '持续推进'}`, 'accent') : '';

  const engine = status.engine;
  const model = engine?.model ?? status.model;
  const effort = formatEffort(engine?.effort ?? status.effort, english);
  const engineLabel = engine?.kind === 'route'
    ? `↔ ${engine.label ?? (english ? 'Route' : '路由')}`
    : engine?.kind === 'orchestrator'
      ? `● ${engine.label ?? (english ? 'Orch' : '编排')}`
      : '';
  const engineTone: TuiTone = engine?.degraded ? 'warning' : 'accent';

  const buildLeft = (includeGroup: boolean, includeEffort: boolean, includeBadges: boolean): string => {
    const head = [permText, ...(includeBadges ? [planBadge, goalBadge].filter(Boolean) : [])].join(' ');
    const bracket = painter.fg(`[⇄ ${model}${includeEffort && effort ? ` · ${effort}` : ''}]`, 'muted');
    const tail = [
      ...(includeGroup && engineLabel ? [painter.fg(engineLabel, engineTone)] : []),
      bracket,
    ].join(' ');
    return head + (tail ? '  ' + tail : '');
  };

  const contextRatio = status.context;
  const contextPercent = typeof contextRatio === 'number' && Number.isFinite(contextRatio)
    ? Math.round(contextRatio * 100) : null;
  const contextTone: TuiTone = contextPercent === null ? 'muted'
    : contextPercent > 80 ? 'danger' : contextPercent >= 60 ? 'warning' : 'secondary';
  const contextDot = contextPercent !== null && contextPercent > 80 ? '●' : '○';
  const capacity = formatTokenCapacity(status.contextMax);
  const contextText = contextPercent === null ? ''
    : `${capacity ? capacity + ' ' : ''}${contextDot} ${contextPercent}%`;

  const buildRight = (includeCache: boolean, includeRate: boolean): string => {
    const parts: string[] = [];
    if (contextText) parts.push(painter.fg(contextText, contextTone));
    if (includeCache && typeof status.cache === 'number' && Number.isFinite(status.cache)) {
      parts.push(painter.fg(`≡ ${Math.round(status.cache * 100)}%`, status.cache < 0.5 ? 'warning' : 'muted'));
    }
    if (includeRate && typeof status.outputRate === 'number' && Number.isFinite(status.outputRate)) {
      const running = status.state === 'thinking' || status.state === 'tool';
      parts.push(painter.fg(`${painter.unicode ? '⚡' : ''}${Math.round(status.outputRate)} t/s`,
        running ? 'success' : 'muted'));
    }
    return parts.join('  ');
  };

  if (narrow) {
    const left = buildLeft(false, false, false);
    const right = buildRight(false, false);
    return composeStatusRow(left, right, budget, painter);
  }

  const attempts: Array<[boolean, boolean, boolean, boolean]> = [
    [true, true, true, true],
    [true, true, true, false],
    [true, true, false, false],
    [false, false, false, false],
  ];
  let fallbackLeft = '';
  for (const [group, effortEnabled, cache, rate] of attempts) {
    const left = buildLeft(group, effortEnabled, group);
    const right = buildRight(cache, rate);
    fallbackLeft = left;
    const gap = budget - displayWidth(left) - displayWidth(right);
    if (!right) {
      if (displayWidth(left) <= budget) return left;
      continue;
    }
    if (gap >= 1) return left + ' '.repeat(gap) + right;
  }
  const right = buildRight(false, false);
  const room = budget - displayWidth(right) - 1;
  if (right && room >= 8) return clipColored(fallbackLeft, room, painter) + ' ' + right;
  return clipColored(fallbackLeft, budget, painter);
}

function composeStatusRow(left: string, right: string, budget: number, painter: TuiPainter): string {
  const safe = Math.max(1, Math.min(STATUS_MAX_COLUMNS, Number.isFinite(budget) ? Math.floor(budget) : 80));
  if (!right) return displayWidth(left) <= safe ? left : clipColored(left, safe, painter);
  const gap = safe - displayWidth(left) - displayWidth(right);
  if (gap >= 1) return left + ' '.repeat(gap) + right;
  const room = safe - displayWidth(right) - 1;
  if (room >= 8) return clipColored(left, room, painter) + ' ' + right;
  return clipColored(right, safe, painter);
}

function composerViewport(draft: ComposerDraft, width: number): {
  lines: string[]; cursorRow: number; cursorCol: number;
} {
  const budget = Math.max(1, width);
  const prefix = budget >= 4 ? '› ' : '';
  const blankPrefix = ' '.repeat(displayWidth(prefix));
  const lines = [prefix];
  let current = displayWidth(prefix);
  let cursorCol = current;
  let cursorRow = 0;
  for (let i = 0; i <= draft.parts.length; i += 1) {
    if (i === draft.cursor) {
      cursorCol = current;
      cursorRow = lines.length - 1;
    }
    const part = draft.parts[i];
    if (!part) break;
    let first = true;
    for (const { segment } of graphemes.segment(terminalText(part.display))) {
      const cells = graphemeWidth(segment);
      if (segment === '\n' || current + cells > budget) {
        lines.push(blankPrefix);
        current = blankPrefix.length;
        if (first && i === draft.cursor && segment !== '\n' && current + cells <= budget) {
          cursorCol = current;
          cursorRow = lines.length - 1;
        }
      }
      first = false;
      if (segment === '\n') continue;
      const value = current + cells > budget ? '�' : segment;
      lines[lines.length - 1] += value;
      current += value === segment ? cells : 1;
    }
  }
  return { lines, cursorRow, cursorCol };
}

export class TuiRenderer {
  private readonly painter: TuiPainter;
  private readonly history: HistoryEntry[] = [];
  private pending: HistoryEntry[] = [];
  private viewport: Viewport | undefined;
  private view: TuiView | undefined;
  private viewer: { title: string; lines?: readonly string[]; offset: number; singleLine: boolean } | undefined;
  private mouse = false;
  private cursorScreenRow: number | undefined;
  private awaitingPosition = false;
  private drawnPanel = { offset: 0, length: 0 };
  private detail = false;
  private title = '';

  constructor(
    private readonly write: (text: string) => void,
    private readonly dimensions: () => { columns: number; rows: number },
    private readonly options: { english?: boolean; colorMode?: TuiColorMode } = {},
  ) {
    this.painter = painterFor(options.colorMode ?? 'truecolor');
  }

  get viewing(): boolean {
    return this.viewer !== undefined;
  }

  get showingDetails(): boolean {
    return this.detail;
  }

  formatStatus(status: TuiStatus, columns: number): string {
    return formatTuiStatus(status, columns, this.options.english, {
      colorMode: this.painter.mode, narrow: false,
    });
  }

  /**
   * 追加历史条目。
   * 外部文本（工具输出、错误、插件回执）默认走 terminalText 清洗；
   * 只有内部自行生成 SGR 的调用方可传 styled=true。
   */
  append(role: HistoryRole, text: string, options: { styled?: boolean } = {}): void {
    if (!text || role === 'welcome') return;
    const entry: HistoryEntry = { role, text, ...(options.styled ? { styled: true } : {}) };
    this.history.push(entry);
    this.pending.push(entry);
    this.repaint();
  }

  appendWelcome(info: TuiWelcome): void {
    const entry: HistoryEntry = { role: 'welcome', text: '', welcome: info };
    this.history.push(entry);
    this.pending.push(entry);
    this.repaint();
  }

  resetHistory(): void {
    this.history.length = 0;
  }

  clearScreen(): void {
    this.viewport = undefined;
    this.cursorScreenRow = undefined;
    this.frame('\x1b[2J\x1b[H');
  }

  toggleDetails(): void {
    this.detail = !this.detail;
    this.repaint();
  }

  locateCursor(row: number): void {
    if (!this.awaitingPosition) return;
    this.awaitingPosition = false;
    if (row > 0 && row <= this.dimensions().rows) this.cursorScreenRow = row;
  }

  panelLineAt(row: number): number | undefined {
    if (!this.mouse || this.cursorScreenRow === undefined || !this.viewport) return undefined;
    const relative = row - (this.cursorScreenRow - this.viewport.cursorRow);
    return relative >= 0 && relative < this.drawnPanel.length ? this.drawnPanel.offset + relative : undefined;
  }

  openHistory(atTop = false): void {
    if (this.viewer) return;
    this.openViewer(this.options.english ? 'Conversation history' : '会话历史');
    if (atTop) this.scroll(-Number.MAX_SAFE_INTEGER);
  }

  openViewer(title: string, lines?: readonly string[], singleLine = false): void {
    if (!this.viewer) this.write(ALT_ON);
    this.viewer = { title, lines, offset: 0, singleLine };
    this.repaint();
  }

  scroll(lines: number): void {
    if (!this.viewer) return;
    this.viewer.offset -= lines;
    this.repaint();
  }

  closeViewer(): void {
    if (!this.viewer) return;
    this.viewer = undefined;
    this.write(ALT_OFF);
    this.mouse = false;
    this.cursorScreenRow = undefined;
    this.awaitingPosition = false;
    this.repaint();
  }

  render(view: TuiView): void {
    this.view = view;
    this.repaint();
  }

  finish(): void {
    if (this.viewer) {
      this.write(ALT_OFF);
      this.viewer = undefined;
    }
    const { columns } = this.dimensions();
    this.frame(this.eraseViewport(columns) + this.drainHistory(columns));
    this.view = undefined;
  }

  private frame(content: string): void {
    this.write(SYNC_START + content + SYNC_END);
  }

  private paint(text: string, tone: TuiTone): string {
    return this.painter.fg(text, tone);
  }

  private welcomeLines(info: TuiWelcome, columns: number): string[] {
    const budget = safeWidth(columns);
    const english = this.options.english === true;
    const label = (zh: string, en: string) => english ? en : zh;
    const lines: string[] = [''];
    const widest = Math.max(...BRAND_WORDMARK.map((line) => displayWidth(line)));
    if (budget >= widest + 2) {
      BRAND_WORDMARK.forEach((line, index) => {
        lines.push(centerAnsi(this.painter.fgBold(line, index < 3 ? 'text' : 'accent'), columns));
      });
    } else {
      lines.push(centerAnsi(this.painter.fgBold('MILE90', 'accent'), columns));
    }
    lines.push('');
    const slogan = english
      ? `${this.painter.fgBold('Mile90', 'text')}  ${this.painter.fg('·', 'muted')}  ${this.painter.fg('Everything will get better', 'accent')}`
      : `${this.painter.fgBold('九十里路', 'text')}  ${this.painter.fg('·', 'muted')}  ${this.painter.fg('一切都会越来越好', 'accent')}`;
    lines.push(centerAnsi(slogan, columns));
    lines.push(centerAnsi(this.painter.fg('─'.repeat(Math.min(54, budget)), 'line'), columns));
    lines.push('');

    const infoWidth = Math.min(88, budget);
    const infoPad = ' '.repeat(Math.max(0, Math.floor((columns - infoWidth) / 2)));
    const row = (segments: Array<{ text: string; tone: TuiTone }>): string => {
      const painted = segments.filter(({ text }) => text).map(({ text, tone }) => this.painter.fg(text, tone)).join('');
      const clipped = cropAnsiToWidth(painted, infoWidth);
      return infoPad + (this.painter.mode === 'none' ? clipped : clipped + RESET);
    };
    const last = info.lastSession
      ? `   ·   ${label('上次会话  ', 'Last session  ')}${info.lastSession} (/resume)`
      : '';
    lines.push(row([
      { text: label('目录  ', 'Workspace  '), tone: 'muted' },
      { text: info.workspace, tone: 'path' },
      { text: info.git, tone: 'muted' },
    ]));
    lines.push(row([
      { text: label('环境  ', 'Runtime    '), tone: 'muted' },
      { text: `${info.mcp} MCP · ${info.skills}${label(' 技能', ' skills')}`, tone: 'secondary' },
      { text: last, tone: 'muted' },
    ]));
    lines.push(row([
      { text: label('开始  ', 'Start      '), tone: 'accent' },
      {
        text: label('直接输入任务 · /model · /resume · /guide · Ctrl+/ 速查',
          'Type a task · /model · /resume · /guide · Ctrl+/ shortcuts'),
        tone: 'text',
      },
    ]));
    for (const note of info.notes ?? []) {
      lines.push(row([{ text: note, tone: 'warning' }]));
    }
    lines.push('');
    return lines;
  }

  private toolEntry(text: string): { name: string; body: string; summary: string } {
    const [name = '', ...rest] = terminalText(text).split('\n');
    const body = rest.join('\n');
    let summary: string;
    try {
      const payload = JSON.parse(body) as { input?: Record<string, unknown>; output?: unknown };
      const input = payload.input && typeof payload.input === 'object' && !Array.isArray(payload.input)
        ? payload.input : {};
      const command = typeof input.command === 'string' ? input.command : '';
      const args = Array.isArray(input.args) ? input.args.map(String).join(' ') : '';
      const target = typeof input.path === 'string' ? input.path : '';
      const output = typeof payload.output === 'string' ? payload.output : '';
      summary = command ? [command, args].filter(Boolean).join(' ') : target || output.split('\n').find((line) => line.trim()) || '';
    } catch {
      summary = body.split('\n').find((line) => line.trim()) ?? '';
    }
    return { name: name.trim(), body, summary };
  }

  private historyLines(entry: HistoryEntry, columns: number, detail = this.detail): string[] {
    const english = this.options.english === true;
    const painter = this.painter;
    const budget = safeWidth(columns);

    if (entry.role === 'welcome' && entry.welcome) return this.welcomeLines(entry.welcome, columns);

    if (entry.role === 'notice') {
      // 只有内部显式标记的通知才允许保留 ANSI；外部文本必须先清洗控制序列。
      if (entry.styled) {
        return entry.text.split('\n').flatMap((line) => wrapAnsiByWidth(line, budget));
      }
      return wrapLinesByWidth(terminalText(entry.text), budget)
        .map((line) => painter.fg(line, 'secondary'));
    }

    const plain = terminalText(entry.text);
    if (entry.role === 'user') {
      return wrapLinesByWidth(plain, Math.max(1, budget - 4)).map((line) =>
        `  ${painter.fg('│', 'accent')} ${painter.fg(line, 'text')}`);
    }

    if (entry.role === 'thinking') {
      if (detail) {
        return wrapLinesByWidth(plain, Math.max(1, budget - 4)).map((line) =>
          `  ${painter.fg('│', 'muted')} ${painter.italic(painter.fg(line, 'muted'))}`);
      }
      const summary = plain.split('\n').find((line) => line.trim()) ?? '';
      return [`  ${painter.fg('▸ ' + (english ? 'Thinking' : '思考'), 'muted')}${painter.fg(' · ', 'muted')}` +
        `${painter.fg(truncateToWidth(summary, Math.max(8, budget - 20)), 'secondary')}  ${painter.fg('(Ctrl+O)', 'muted')}`];
    }

    if (entry.role === 'tool') {
      const { name, body, summary } = this.toolEntry(entry.text);
      const label = TOOL_LABEL[name]?.[english ? 'en' : 'zh'] ?? (name || (english ? 'Tool' : '工具'));
      if (detail && body) {
        const head = `  ${painter.fg('✓', 'success')} ${painter.fg(label, 'secondary')} ${painter.fg(name, 'muted')}`;
        return [head, ...wrapLinesByWidth(body, Math.max(1, budget - 4)).map((line) => '    ' + painter.fg(line, 'muted'))];
      }
      const summaryText = truncateToWidth(summary, Math.max(8, budget - 24));
      return [`  ${painter.fg('✓', 'success')} ${painter.fg(label, 'secondary')}` +
        `${summaryText ? '  ' + painter.fg(summaryText, 'muted') : ''}  ${painter.fg('(Ctrl+O)', 'muted')}`];
    }

    if (entry.role === 'diff') {
      const [summary = '', ...patch] = plain.split('\n');
      const shown = detail ? patch : patch.slice(0, 8);
      const lines = [`  ${painter.fg(truncateToWidth(summary, budget), 'secondary')}`];
      for (const raw of shown) {
        const wrapped = wrapLinesByWidth(raw, Math.max(1, budget - 4));
        for (const line of wrapped) {
          const tone: TuiTone = line.startsWith('+') ? 'success' : line.startsWith('-') ? 'danger' : 'muted';
          const tint = line.startsWith('+') ? DIFF_ADD_BG : line.startsWith('-') ? DIFF_DEL_BG : null;
          const painted = painter.fg(line, tone);
          lines.push('    ' + (tint && painter.mode === 'truecolor' ? painter.bgBlock(painted, tint) : painted));
        }
      }
      if (shown.length < patch.length) lines.push(`  ${painter.fg(english ? '… Ctrl+O for full diff' : '… Ctrl+O 查看完整 Diff', 'muted')}`);
      return lines;
    }

    // assistant
    const result: string[] = [painter.fgBold('MILE90', 'accent')];
    let fence: string | undefined;
    let inDiff = false;
    for (const line of plain.split('\n')) {
      const mark = /^\s*([~]{3,}|\x60{3,})(\S*)/.exec(line);
      if (mark) {
        if (fence && mark[1]!.startsWith(fence)) {
          result.push(painter.fg('──', 'muted'));
          fence = undefined;
          inDiff = false;
          continue;
        }
        if (!fence) {
          fence = mark[1]!;
          inDiff = mark[2] === 'diff' || mark[2] === 'patch';
          result.push(painter.fg(`── ${mark[2] || 'code'}`, 'muted'));
          continue;
        }
      }
      const wrapped = wrapLinesByWidth(line, budget);
      for (const text of wrapped) {
        const tone: TuiTone = inDiff && text.startsWith('+') ? 'success'
          : inDiff && text.startsWith('-') ? 'danger' : 'text';
        const tint = inDiff && text.startsWith('+') ? DIFF_ADD_BG
          : inDiff && text.startsWith('-') ? DIFF_DEL_BG : null;
        const painted = painter.fg(text, tone);
        result.push(tint && painter.mode === 'truecolor' ? painter.bgBlock(painted, tint) : painted);
      }
    }
    return result;
  }

  private eraseViewport(columns: number): string {
    const previous = this.viewport;
    this.viewport = undefined;
    if (!previous) return '\r';
    const reflowRows = (text: string): number => wrapLinesByWidth(text, Math.max(1, columns)).length;
    const extraRows = columns < previous.columns
      ? previous.lines.slice(0, previous.cursorRow).reduce((sum, line) => sum + reflowRows(line) - 1, 0) +
        Math.floor(previous.cursorCol / Math.max(1, columns))
      : 0;
    const up = previous.cursorRow + extraRows;
    return `\r${up ? `\x1b[${up}A` : ''}\x1b[J`;
  }

  private drainHistory(columns: number): string {
    const completed = this.pending.flatMap((entry) => this.historyLines(entry, columns).concat(''));
    this.pending = [];
    return completed.length ? completed.join('\r\n') + '\r\n' : '';
  }

  private composerBox(draft: ComposerDraft, columns: number, rows: number, placeholder?: string): {
    lines: string[]; cursorRow: number; cursorCol: number; margin: number; innerWidth: number;
  } {
    const painter = this.painter;
    const boxWidth = Math.max(6, Math.min(96, columns - 1));
    const margin = Math.max(0, Math.floor((columns - boxWidth) / 2));
    const innerWidth = Math.max(1, boxWidth - 4);
    const border = (text: string) => painter.fg(text, 'accentBorder');
    const top = border('╭' + '─'.repeat(Math.max(0, boxWidth - 2)) + '╮');
    const bottom = border('╰' + '─'.repeat(Math.max(0, boxWidth - 2)) + '╯');
    const empty = draft.parts.length === 0;
    const hint = placeholder ?? (this.options.english
      ? 'Describe task, / commands, @ files or agents'
      : '输入任务，/ 命令，@ 文件或子智能体');
    const viewport = empty && hint
      ? {
          lines: wrapLinesByWidth('› ' + hint, innerWidth),
          cursorRow: 0,
          cursorCol: displayWidth('› '),
          placeholder: true,
        }
      : { ...composerViewport(draft, innerWidth), placeholder: false };
    const bodyLines = viewport.lines;
    const visibleCount = Math.max(1, Math.min(5, bodyLines.length, rows - 3));
    const bodyStart = Math.max(0, viewport.cursorRow - visibleCount + 1);
    const visible = bodyLines.slice(bodyStart, bodyStart + visibleCount);
    const body = visible.map((line) => {
      const content = line.startsWith('› ')
        ? painter.fg('›', 'accent') + painter.fg(line.slice(1), viewport.placeholder ? 'muted' : 'text')
        : painter.fg(line, viewport.placeholder ? 'muted' : 'text');
      const pad = ' '.repeat(Math.max(0, innerWidth - displayWidth(content)));
      const padded = painter.bgBlock(' ' + content + pad + ' ', PANEL_BG);
      return border('│') + padded + border('│');
    });
    return {
      lines: [top, ...body, bottom].map((line) => ' '.repeat(margin) + line),
      cursorRow: 1 + viewport.cursorRow - bodyStart,
      cursorCol: 2 + viewport.cursorCol,
      margin,
      innerWidth: Math.max(1, boxWidth - 2),
    };
  }

  private repaint(): void {
    const { columns, rows } = this.dimensions();
    const viewer = this.viewer;
    if (viewer) {
      const budget = safeWidth(columns);
      const content = viewer.lines
        ? viewer.lines.flatMap((line) => viewer.singleLine ? [truncateToWidth(line, columns)] : wrapLinesByWidth(line, budget))
        : this.history.flatMap((entry) => this.historyLines(entry, columns).concat(''));
      const page = Math.max(1, rows - 2);
      const maxOffset = Math.max(0, content.length - page);
      viewer.offset = Math.min(maxOffset, Math.max(0, viewer.offset));
      const head = maxOffset - viewer.offset;
      const hints = truncateToWidth('↑ ↓ · PgUp / PgDn · q / Esc', columns);
      const title = truncateToWidth(viewer.title, columns);
      this.frame('\x1b[?25l\x1b[H\x1b[2J' + [title, ...content.slice(head, head + page), hints].slice(0, rows).join('\r\n'));
      return;
    }
    const view = this.view;
    if (!view) return;

    const state = view.status.state;
    const point = state === 'idle' || state === 'lease-readonly' ? '○' : state === 'approval' ? '◇' : '●';
    const title = `${point} ${terminalText(view.status.workspace).replaceAll('\n', ' ')} · m90`;
    const titleUpdate = title === this.title ? '' : `\x1b]0;${title}\x07`;
    this.title = title;
    const mouseUpdate = this.mouse === Boolean(view.attention) ? '' : view.attention ? MOUSE_ON : MOUSE_OFF;
    this.mouse = Boolean(view.attention);

    const box = this.composerBox(view.draft, columns, rows, view.placeholder);
    const statusLine = rows >= 4
      ? formatTuiStatus(view.status, box.innerWidth, this.options.english, {
          colorMode: this.painter.mode, narrow: columns < 80,
        })
      : undefined;
    const fixedRows = box.lines.length + (statusLine ? 1 : 0);
    const panelCount = Math.max(0, rows - fixedRows);
    const tray = view.panel?.length ? undefined : view.tray;
    const panelSource: string[] = view.panel?.length
      ? [...view.panel]
      : tray?.length
        ? tray.flatMap(({ text, tone }) => wrapAnsiByWidth(this.paint(text, tone ?? 'secondary'), safeWidth(columns)))
        : view.live
          ? wrapLinesByWidth(view.live, safeWidth(columns)).map((line) => this.paint(line, 'secondary'))
          : [];
    const defaultOffset = view.panel?.length ? 0 : Math.max(0, panelSource.length - panelCount);
    const panelOffset = Math.min(Math.max(0, panelSource.length - panelCount), view.panelOffset ?? defaultOffset);
    const panel = panelSource.slice(panelOffset, panelOffset + panelCount).map((line) => {
      if (tray?.length) return line;
      if (view.attention) return this.paint(line, 'warning');
      return line.startsWith('›')
        ? this.paint('›', 'accent') + this.paint(line.slice(1), 'text')
        : line;
    });
    const lines = [...panel, ...box.lines];
    if (statusLine) lines.push(' '.repeat(box.margin + 1) + statusLine);
    const cursorRow = panel.length + box.cursorRow;
    const cursorCol = box.margin + box.cursorCol;

    const previous = this.viewport;
    const needsLocation = this.mouse && (!previous || this.pending.length > 0 ||
      this.cursorScreenRow === undefined || previous.cursorRow !== cursorRow ||
      previous.lines.length !== lines.length || previous.columns !== columns);
    if (!this.mouse || needsLocation) this.cursorScreenRow = undefined;
    if (!this.mouse) this.awaitingPosition = false;
    const old = this.eraseViewport(columns);
    const committed = this.drainHistory(columns);
    const up = lines.length - 1 - cursorRow;
    const position = `\r${up > 0 ? `\x1b[${up}A` : ''}${cursorCol > 0 ? `\x1b[${cursorCol}C` : ''}`;
    this.viewport = { lines, cursorRow, cursorCol, columns };
    this.drawnPanel = { offset: panelOffset, length: panel.length };
    this.frame('\x1b[?25l' + old + committed + titleUpdate + mouseUpdate + lines.join('\r\n') + position + '\x1b[?25h');
    if (needsLocation) {
      this.awaitingPosition = true;
      this.write('\x1b[6n');
    }
  }
}