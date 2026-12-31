import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { computeUsageRowCost } from '../../core/analytics/usage-cost.js';
import { isCoreError } from '../../core/errors.js';
import { MODEL_METADATA_CACHE_APP_STATE_KEY } from '../../core/provider/generic-provider.js';
import type { HostAppRuntime } from '../../host/app-runtime.js';
import { ProviderExtrasStore } from '../../host/runtime/provider-extras-store.js';
import { createRuntimeUsageCostOptions } from '../../host/runtime/usage-host-actions.js';
import type {
  ApprovalRequest, Message, PermissionMode, RunEvent, Session, SessionDetail, TodoItem,
  UserQuestionRequest,
} from '../../shared/contracts.js';
import { PERMISSION_MODES } from '../../shared/contracts.js';
import type { AppSettings, ModelMetadata } from '../../shared/desktop.js';
import { resolveLocale } from '../../shared/i18n/index.js';
import { DEFAULT_USD_TO_CNY_RATE } from '../../shared/model-pricing.js';
import { retrySandboxCommand, SessionRunner } from '../session-runner.js';
import {
  ComposerDraft, installTerminalRestore, TERMINAL_INIT_SEQ, TuiInputParser,
  type TuiInputEvent, type TuiKey, type TuiSignals,
} from './input-engine.js';
import {
  formatPermissionLabel, formatTokenCapacity, TuiRenderer,
  type LiveState, type TuiColorMode, type TuiEngineStatus, type TuiStatus, type TuiTrayLine,
} from './renderer.js';
import { safeWidth, terminalText, wrapLinesByWidth } from './terminal-width.js';
import { VoiceBridge, type VoiceCapture } from './voice-bridge.js';
import {
  completeWorkspacePath, parseSandboxBlockedToolMessage, readGitStatus, resolveInitialWorkspace,
} from './workspace.js';

type TuiInput = Readable & { isRaw?: boolean; setRawMode?: (raw: boolean) => unknown };
type TuiOutput = Writable & { columns?: number; rows?: number };

export interface TuiTerminalOptions {
  stdin?: TuiInput;
  stdout?: TuiOutput;
  columns?: number;
  rows?: number;
  signals?: TuiSignals;
  capture?: VoiceCapture;
}

interface TuiOptions extends TuiTerminalOptions {
  runtime: HostAppRuntime;
  write?: (text: string) => void;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  title?: string;
  sessionId?: string;
  projectId?: string;
  permissionMode?: PermissionMode;
  providerId?: string;
  modelId?: string;
  thinkingMode?: 'enabled' | 'disabled';
  reasoningEffort?: string;
}

const commands = {
  help: ['显示命令与快捷键', 'Show commands and shortcuts'],
  model: ['选择模型或推理强度', 'Choose a model or reasoning effort'],
  think: ['切换推理强度档位', 'Switch the reasoning effort'],
  mode: ['查看或切换权限模式', 'View or change permissions'],
  sessions: ['查看并选择会话', 'Browse and select a session'],
  resume: ['续接最近会话或指定 ID', 'Resume the latest session or an ID'],
  new: ['开启新会话', 'Start a new session'],
  clear: ['清空当前对话视图，开始新会话', 'Clear the conversation view and start a new session'],
  compact: ['压缩会话上下文', 'Compact the session context'],
  cost: ['查看本会话用量与估算成本', 'Show session usage and estimated cost'],
  status: ['查看会话、模型与工作目录', 'Show session, model, and workspace'],
  guide: ['查看产品能力与高频场景导航', 'Open the product guide'],
  voice: ['启动语音输入或查看就绪状态', 'Start voice input or check availability'],
  quit: ['退出终端', 'Quit'],
} as const;

const cycleModes: readonly PermissionMode[] = ['full', 'autoEdit', 'smart', 'ask'];
const efforts = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

/** 真彩判定：NO_COLOR 全关；老旧 TERM 无 256/真彩能力时退 ANSI-16。 */
export function detectTuiColorMode(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): TuiColorMode {
  if (Object.hasOwn(env, 'NO_COLOR')) return 'none';
  const colorTerm = (env.COLORTERM ?? '').toLowerCase();
  if (colorTerm.includes('truecolor') || colorTerm.includes('24bit')) return 'truecolor';
  if (env.WT_SESSION || env.KITTY_WINDOW_ID || env.WEZTERM_PANE) return 'truecolor';
  const program = (env.TERM_PROGRAM ?? '').toLowerCase();
  if (program === 'apple_terminal') return 'ansi16';
  if (program) return 'truecolor';
  const term = (env.TERM ?? '').toLowerCase();
  if (term === 'dumb') return 'none';
  if (term && !term.includes('256color') && !term.includes('direct') && !term.includes('truecolor')) return 'ansi16';
  if (!term && !colorTerm) return platform === 'win32' ? 'truecolor' : 'ansi16';
  return 'truecolor';
}

type PendingCard =
  | { kind: 'approval'; request: ApprovalRequest }
  | { kind: 'question'; request: UserQuestionRequest };

interface Choice {
  label: string;
  apply: () => void;
}

interface Selection {
  title: string;
  options: Choice[];
  index: number;
  filter: string;
}

interface QuestionForm {
  index: number;
  focus: number;
  selected: Set<number>;
  answers: Record<string, string>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runInteractiveTui(options: TuiOptions): Promise<number> {
  return new InteractiveTui(options).run();
}

class InteractiveTui {
  private readonly runtime: HostAppRuntime;
  private readonly service: HostAppRuntime['service'];
  private readonly env: NodeJS.ProcessEnv;
  private readonly stdin: TuiInput;
  private readonly stdout: TuiOutput;
  private readonly write: (text: string) => void;
  private readonly english: boolean;
  private readonly colorMode: TuiColorMode;
  private readonly initialWorkspace: string;
  private readonly fallbackFrom: string | undefined;
  private settings: AppSettings;
  private readonly renderer: TuiRenderer;
  private readonly voice: VoiceBridge;
  private readonly draft: ComposerDraft;
  private readonly answerDraft: ComposerDraft;
  private readonly parser = new TuiInputParser();
  private readonly abort = new AbortController();
  private readonly history: string[] = [];
  private readonly cards: PendingCard[] = [];
  private readonly printed = new Set<string>();
  private readonly closed = Promise.withResolvers<number>();
  private readonly runner: SessionRunner;
  private readonly providerExtras: ProviderExtrasStore;
  private session: Session | null = null;
  private unsubscribe: (() => void) | undefined;
  private operation: Promise<void> | undefined;
  private turnDone: { id: string; complete: () => void; promise: Promise<void> } | undefined;
  private selection: Selection | undefined;
  private completions: Choice[] = [];
  private completionIndex = 0;
  private questionForm: QuestionForm | undefined;
  private approvalScroll = 0;
  private historyIndex = -1;
  private status: TuiStatus;
  private sessionDetail: SessionDetail | null = null;
  private todos: TodoItem[] = [];
  private turnChanges = { files: 0, added: 0, removed: 0 };
  private retry: { sessionId: string; messageId: string; command: string; cwd: string } | undefined;
  private git = '';
  private gitPending: Promise<void> | undefined;
  private notice = '';
  private liveText = '';
  private liveThinking = '';
  private tool = '';
  private startedAt = 0;
  private recording: { finish: AbortController; cancel: AbortController; startedAt: number } | undefined;
  private ctrlCAt = -Infinity;
  private exitCode: number | undefined;
  private restoredBySignal = false;
  private fatal: Error | undefined;
  private escapeTimer: ReturnType<typeof setTimeout> | undefined;
  private paintTimer: ReturnType<typeof setTimeout> | undefined;
  private nextGitCheck = 0;
  private target: { providerId?: string; modelId?: string };
  private effort: string | undefined;
  private thinkingMode: 'enabled' | 'disabled' | undefined;
  private submission: { text: string; accepted: boolean } | undefined;
  private pasteAtEnd = false;

  constructor(private readonly options: TuiOptions) {
    this.runtime = options.runtime;
    this.service = this.runtime.service;
    this.providerExtras = new ProviderExtrasStore(this.runtime.storage);
    this.env = options.env ?? process.env;
    this.settings = this.runtime.getSettings();
    this.stdin = options.stdin ?? process.stdin;
    this.stdout = options.stdout ?? process.stdout;
    this.write = options.write ?? ((value) => { this.stdout.write(value); });
    const systemLocale = this.env.LC_ALL ?? this.env.LC_MESSAGES ?? this.env.LANG ??
      Intl.DateTimeFormat().resolvedOptions().locale;
    this.english = resolveLocale(this.settings.locale,
      systemLocale.split('.')[0]?.replaceAll('_', '-')) === 'en-US';
    this.colorMode = detectTuiColorMode(this.env);
    const initial = resolveInitialWorkspace({
      explicitCwd: options.cwd,
      processCwd: process.cwd(),
      defaultWorkspaceDir: this.runtime.getDefaultWorkspaceDir(),
      systemRoot: this.env.SystemRoot,
    });
    this.initialWorkspace = initial.workspace;
    this.fallbackFrom = initial.fallbackFrom;
    this.renderer = new TuiRenderer(this.write, this.dimensions, {
      english: this.english, colorMode: this.colorMode,
    });
    this.voice = new VoiceBridge(this.runtime.layout.baseDataDir, options.capture, undefined, this.english);
    this.draft = new ComposerDraft(this.english);
    this.answerDraft = new ComposerDraft(this.english);
    this.runner = new SessionRunner({ runtime: this.runtime, env: this.env, interactive: true });
    this.target = { providerId: options.providerId, modelId: options.modelId };
    this.effort = options.reasoningEffort;
    this.thinkingMode = options.thinkingMode;
    this.status = {
      session: this.label('新会话', 'New session'), workspace: '', model: this.defaultModelId(),
      effort: this.effort ?? 'default',
      permission: options.permissionMode ?? this.settings.defaultPermissionMode,
      context: null, tokens: null, cost: null, cache: null, state: 'idle',
    };
  }

  private readonly dimensions = () => ({
    columns: Math.max(1, this.options.columns ?? this.stdout.columns ?? 80),
    rows: Math.max(1, this.options.rows ?? this.stdout.rows ?? 24),
  });

  private label(zh: string, en: string): string {
    return this.english ? en : zh;
  }

  private get cwd(): string {
    return this.session?.workspaceRoot ?? this.initialWorkspace;
  }

  private get leased(): boolean {
    if (!this.session) return false;
    const lease = this.runtime.storage.getSessionLease(this.session.id);
    return Boolean(lease && lease.holderProcessId !== this.service.processId && Date.parse(lease.expiresAt) > Date.now());
  }

  async run(): Promise<number> {
    const onData = (chunk: Buffer | string) => this.safely(() => {
      clearTimeout(this.escapeTimer);
      this.handleEvents(this.parser.feed(chunk));
      if (this.parser.awaitsEscape) {
        // 只消歧独立 Esc 与 ESC 前缀，不依据到达速度推断粘贴。
        this.escapeTimer = setTimeout(() => this.safely(() => this.handleEvents(this.parser.flushEscape())), 35);
      }
    });
    const onEnd = () => this.quit(0);
    const onError = (error: Error) => this.fail(error);
    const onResize = () => this.safely(() => {
      if (this.selection) this.paintSelection();
      else this.paint();
    });
    const wasPaused = this.stdin.isPaused();
    const restore = installTerminalRestore({
      write: this.write,
      setRawMode: this.stdin.setRawMode?.bind(this.stdin),
      wasRaw: this.stdin.isRaw,
      signals: this.options.signals,
      onSignal: () => {
        this.restoredBySignal = true;
        this.quit(130);
      },
    });
    const tick = setInterval(() => this.safely(() => {
      if (this.startedAt || this.recording || this.status.state === 'lease-readonly') this.paint();
      if (Date.now() >= this.nextGitCheck) this.refreshGit();
    }), 300);
    tick.unref();
    try {
      this.stdin.on('error', onError);
      this.stdout.on('error', onError);
      this.stdin.on('end', onEnd);
      this.stdin.on('close', onEnd);
      this.stdout.on('resize', onResize);
      this.git = await readGitStatus(this.cwd, this.env);
      this.nextGitCheck = Date.now() + 5_000;
      if (this.fatal) throw this.fatal;
      if (this.exitCode !== undefined) return this.exitCode;
      this.stdin.setRawMode?.(true);
      this.write(TERMINAL_INIT_SEQ);
      this.paint();
      this.welcome();
      if (this.options.sessionId) this.resume(this.options.sessionId);
      this.stdin.on('data', onData);
      this.stdin.resume();
      if (this.stdin.readableEnded || this.stdin.destroyed) onEnd();
      const exit = await this.closed.promise;
      await this.operation;
      await this.turnDone?.promise;
      if (this.fatal) throw this.fatal;
      if (!this.restoredBySignal) this.renderer.finish();
      return exit;
    } finally {
      clearInterval(tick);
      clearTimeout(this.escapeTimer);
      clearTimeout(this.paintTimer);
      this.stdin.off('data', onData);
      this.stdin.off('end', onEnd);
      this.stdin.off('close', onEnd);
      this.stdin.off('error', onError);
      this.stdout.off('error', onError);
      this.stdout.off('resize', onResize);
      if (wasPaused || this.stdin.listenerCount('data') === 0) this.stdin.pause();
      restore();
      this.unsubscribe?.();
      await this.gitPending;
      await this.voice.dispose();
    }
  }

  private safely(action: () => void): void {
    if (this.exitCode !== undefined) return;
    try { action(); } catch (error) { this.fail(error); }
  }

  private fail(error: unknown): void {
    this.fatal = error instanceof Error ? error : new Error(String(error));
    this.quit(1);
  }

  private quit(code: number): void {
    if (this.exitCode !== undefined) return;
    this.exitCode = code;
    this.abort.abort();
    this.recording?.cancel.abort();
    try {
      if (this.session && !this.leased) this.service.stop(this.session.id);
    } catch {
      // 其他进程可能刚接管会话，或当前没有可停止的轮次。
    } finally {
      this.closed.resolve(code);
    }
  }

  private schedulePaint(): void {
    if (this.paintTimer || this.exitCode !== undefined) return;
    this.paintTimer = setTimeout(() => {
      this.paintTimer = undefined;
      this.safely(() => this.paint());
    }, 25);
  }

  private welcome(): void {
    const latest = this.sessions()[0];
    const mcp = this.runtime.mcpManager.listOverview(this.cwd).servers.filter(({ enabled }) => enabled).length;
    const skills = this.runtime.skillRegistry.listAvailableSkills(this.cwd).length;
    const notes = this.fallbackFrom && !this.options.sessionId
      ? [this.label(
          `已从 ${this.fallbackFrom} 回退到默认工作区启动（--cwd 可指定工作区）`,
          `Started from ${this.fallbackFrom}; fell back to the default workspace (use --cwd to choose one).`,
        )]
      : [];
    this.renderer.appendWelcome({
      workspace: this.cwd,
      git: this.git,
      mcp,
      skills,
      lastSession: latest?.title,
      notes,
    });
  }

  private refreshGit(): void {
    if (this.gitPending) return;
    this.nextGitCheck = Date.now() + 5_000;
    const cwd = this.cwd;
    this.gitPending = readGitStatus(cwd, this.env).then((git) => {
      this.gitPending = undefined;
      this.safely(() => {
        if (cwd !== this.cwd) {
          this.refreshGit();
          return;
        }
        if (this.git && git !== this.git) {
          this.renderer.append('notice', this.label('工作区  ', 'Workspace  ') + cwd + git);
        }
        this.git = git;
        this.paint();
      });
    });
  }

  private defaultModelId(): string {
    const settings = this.settings;
    const providerId = this.target.providerId ?? settings.defaultProviderId;
    const configured = providerId
      ? this.runtime.storage.getProviderConfig(providerId)
      : this.runtime.storage.listProviderConfigs()[0];
    return this.target.modelId ||
      (this.target.providerId ? configured?.defaultModelId : settings.defaultModelId) ||
      configured?.defaultModelId || '—';
  }

  private updateUsage(): void {
    if (!this.session) return;
    const usage = this.service.getSessionUsage(this.session.id);
    const rows = this.runtime.storage.listUsageRecords(this.session.id);
    const pricingOverrides = this.providerExtras.listModelPricingOverrides();
    const costs = rows.map((row) => computeUsageRowCost(row, { pricingOverrides }).costUsd);
    this.status.context = usage.contextWindow.utilizationRatio;
    this.status.contextMax = usage.contextWindow.maxTokens;
    this.status.tokens = usage.total.totalTokens;
    this.status.outputRate = usage.latestMainTokensPerSecond;
    this.status.cache = usage.total.cacheHitRate;
    this.status.cost = costs.length && costs.every((cost) => cost !== null)
      ? costs.reduce<number>((sum, cost) => sum + (cost ?? 0), 0) : null;
  }

  private paint(): void {
    const session = this.session;
    const card = this.cards[0];
    const state: LiveState = this.leased ? 'lease-readonly' : card ? 'approval'
      : this.tool ? 'tool' : this.startedAt ? 'thinking' : 'idle';
    this.status = {
      ...this.status,
      session: session ? `${session.title} #${session.id.slice(-8)}` : this.label('新会话', 'New session'),
      workspace: (path.basename(this.cwd) || this.cwd) + this.git,
      effort: this.effort ?? 'default',
      engine: this.engineStatus(),
      workMode: session?.workMode ?? 'chat',
      state,
    };
    const form = this.questionForm;
    const panel = card ? this.cardLines(card) : this.completions.length
      ? this.completions.map((item, index) => (this.completionIndex === index ? '› ' : '  ') + item.label)
      : undefined;
    const tray = !card && !this.completions.length ? this.trayLines(state) : [];
    const panelCount = Math.max(1, this.dimensions().rows - 3);
    const panelOffset = card?.kind === 'approval' ? this.approvalScroll : card?.kind === 'question' && form
      ? Math.max(0, form.focus + 3 - panelCount)
      : panel ? Math.max(0, this.completionIndex + 1 - panelCount) : 0;
    this.renderer.render({
      draft: card?.kind === 'question' ? this.answerDraft : this.draft, status: this.status,
      panel, panelOffset, attention: Boolean(card), tray,
      placeholder: card?.kind === 'question'
        ? this.label('输入回答，Enter 确认', 'Type an answer, Enter to confirm')
        : undefined,
    });
  }

  private engineStatus(): TuiEngineStatus {
    const settings = this.settings;
    const model = this.status.model;
    const effort = this.effort ?? settings.defaultReasoningEffort ?? undefined;
    const orchestrator = this.sessionDetail?.orchestrator;
    if (orchestrator?.enabled) {
      return {
        kind: 'orchestrator',
        label: orchestrator.phase === 'plan' ? this.label('编排·规划', 'Orch·Plan') : this.label('编排·执行', 'Orch·Exec'),
        model,
        effort: effort ?? undefined,
      };
    }
    const groupId = this.session?.routeGroupId;
    const group = groupId ? settings.modelRouteGroups.find((item) => item.id === groupId) : undefined;
    if (group) return { kind: 'route', label: group.name, model, effort: effort ?? undefined };
    return { kind: 'model', model, effort: effort ?? undefined };
  }

  private refreshTodos(): void {
    this.todos = this.session ? this.service.listTodos(this.session.id) : [];
  }

  private currentTodoLine(state: LiveState): TuiTrayLine | undefined {
    const todos = this.todos;
    if (!todos.length || todos.every((todo) => todo.status === 'completed')) return undefined;
    const inProgress = todos.findIndex((todo) => todo.status === 'in_progress');
    const active = inProgress >= 0 ? inProgress : todos.findIndex((todo) => todo.status === 'pending');
    if (active < 0) return undefined;
    const todo = todos[active]!;
    if (todo.status === 'in_progress' || this.startedAt || state !== 'idle') {
      return { text: `● [${active + 1}/${todos.length}] ${todo.content}   (Ctrl+T)`, tone: 'secondary' };
    }
    return {
      text: `○ [${active + 1}/${todos.length}] ${this.label('待续：', 'Next: ')}${todo.content}`,
      tone: 'muted',
    };
  }

  private backgroundLine(): TuiTrayLine | undefined {
    const session = this.session;
    if (!session) return undefined;
    const tasks = this.runtime.backgroundTasks.list({ sessionId: session.id })
      .filter((task) => task.status === 'running');
    if (!tasks.length) return undefined;
    const names = tasks.slice(0, 2).map((task) => {
      const executable = task.command.trim().split(/\s+/)[0] ?? task.command;
      const started = Date.parse(task.startedAt);
      const elapsed = Number.isFinite(started) ? Math.max(0, Math.floor((Date.now() - started) / 1_000)) : 0;
      return `${path.basename(executable)} (${elapsed}s)`;
    });
    const extra = tasks.length > 2 ? ` +${tasks.length - 2}` : '';
    return {
      text: `○ ${this.label('后台', 'Background')} ${tasks.length} ${this.label('个', 'tasks')}：` +
        `${names.join(' · ')}${extra}   Ctrl+B ${this.label('管理', 'manage')}`,
      tone: 'path',
    };
  }

  /** 托盘文本可能混入工具输出、模型文本或任务名，统一剥离控制序列后再交给 ANSI 感知换行。 */
  private sanitizeTray(lines: TuiTrayLine[]): TuiTrayLine[] {
    return lines.map((line) => ({ ...line, text: terminalText(line.text) }));
  }

  private trayLines(state: LiveState): TuiTrayLine[] {
    const lines: TuiTrayLine[] = [];
    if (this.recording) {
      const seconds = ((Date.now() - this.recording.startedAt) / 1_000).toFixed(1);
      const meter = ['▃▅▇▅▂▁▄▆▃▅', '▁▄▆▃▅▇▅▂▁▄', '▅▂▁▄▆▃▅▇▅▂'][Math.floor(Date.now() / 300) % 3]!;
      lines.push({
        text: `● ${this.label('录音中', 'Recording')}  ${meter}  ${seconds}s  ·  ` +
          this.label('Enter 结束 · Esc 取消', 'Enter finish · Esc cancel'),
        tone: 'danger',
      });
      return this.sanitizeTray(lines);
    }
    if (this.notice) lines.push({ text: this.notice, tone: 'accent' });
    if (this.startedAt) {
      const spinner = ['|', '/', '-', '\\'][Math.floor(Date.now() / 150) % 4]!;
      const seconds = ((Date.now() - this.startedAt) / 1_000).toFixed(1);
      const changes = this.turnChanges.files
        ? `   ${this.turnChanges.files} ${this.label('文件', 'files')} +${this.turnChanges.added} -${this.turnChanges.removed}`
        : '';
      lines.push({
        text: `${spinner} ${this.tool || this.label('生成中', 'Working')} · ${seconds}s${changes} · ` +
          this.label('Esc 停', 'Esc stop'),
        tone: 'accent',
      });
    }
    const session = this.session;
    const queued = session && this.startedAt ? this.service.listQueuedMessages(session.id) : [];
    for (const message of queued.slice(0, 2)) {
      lines.push({
        text: `» ${this.label('排队：', 'Queued: ')}${message.text.split('\n')[0]}   (↑ ${this.label('取回编辑', 'edit')})`,
        tone: 'secondary',
      });
    }
    if (queued.length > 2) lines.push({ text: `+${queued.length - 2} ${this.label('条排队', 'queued')}`, tone: 'muted' });
    const todo = this.currentTodoLine(state);
    if (todo) lines.push(todo);
    const background = this.backgroundLine();
    if (background) lines.push(background);
    if (this.retry) {
      lines.push({
        // command 来自工具输出，必须先清洗控制序列再进托盘。
        text: `◇ ${this.label('沙箱拦截', 'Sandbox blocked')}  ${terminalText(this.retry.command)}   ·  ` +
          `Ctrl+R ${this.label('直跑重试', 'direct retry')} · Esc ${this.label('忽略', 'dismiss')}`,
        tone: 'warning',
      });
    }
    if (this.startedAt && this.liveText) {
      for (const line of this.liveText.split('\n').slice(-2)) {
        if (line.trim()) lines.push({ text: line, tone: 'muted' });
      }
    }
    return this.sanitizeTray(lines);
  }

  private retrySandboxBlocked(): void {
    const pending = this.retry;
    if (!pending) return;
    if (this.operation) {
      this.notice = this.label('请等当前操作结束再直跑重试', 'Wait for the current operation before retrying directly.');
      this.schedulePaint();
      return;
    }
    this.retry = undefined;
    this.launch(async () => {
      const result = await retrySandboxCommand(
        this.runtime, pending.sessionId, pending.messageId, async () => true, this.abort.signal,
      );
      // 直跑输出属于外部文本：先剥离 ANSI/控制序列，避免注入终端。
      const output = terminalText(result.output).trim().slice(-4_000) ||
        this.label('（无输出）', '(no output)');
      this.renderer.append('notice',
        `${result.ok ? '✓' : '✗'} ${this.label('直跑重试', 'Direct retry')} · exit ${result.exitCode ?? '—'} · ${result.durationMs}ms\n${output}`);
    });
  }

  private selectSession(session: Session | null, replay = false): void {
    const oldCwd = this.cwd;
    this.unsubscribe?.();
    this.cards.length = 0;
    this.questionForm = undefined;
    this.printed.clear();
    if (replay || !session) this.renderer.resetHistory();
    this.session = session;
    this.settings = this.runtime.getSettings();
    this.sessionDetail = session ? this.service.getSessionDetail(session.id) : null;
    this.todos = session ? this.service.listTodos(session.id) : [];
    this.turnChanges = { files: 0, added: 0, removed: 0 };
    this.retry = undefined;
    this.target = session
      ? { providerId: session.providerId ?? undefined, modelId: session.modelId ?? undefined }
      : { providerId: this.options.providerId, modelId: this.options.modelId };
    this.status.permission = session?.permissionMode ?? this.status.permission;
    this.status.model = this.defaultModelId();
    this.status.context = null;
    this.status.tokens = null;
    this.status.outputRate = null;
    this.status.cost = null;
    this.status.cache = null;
    if (oldCwd !== this.cwd) {
      this.git = '';
      this.nextGitCheck = 0;
    }
    if (!session) return;
    this.unsubscribe = this.service.subscribe(session.id, (event) => {
      if (this.exitCode === undefined || event.type.startsWith('turn.')) this.onRunEvent(event);
    });
    if (replay) {
      const detail = this.sessionDetail;
      if (detail) {
        this.status.model = this.target.modelId ?? detail.turns.at(-1)?.modelId ?? this.status.model;
        const recalled = detail.messages.filter(({ role, visibility, content }) =>
          role === 'user' && visibility !== 'internal' && content).map(({ content }) => content).reverse();
        this.history.unshift(...recalled.slice(0, 50));
        for (const message of detail.messages) this.appendMessage(message);
      }
    }
    this.updateUsage();
  }

  private appendMessage(message: Message): void {
    if (this.printed.has(message.id) || message.visibility === 'internal' || message.role === 'system') return;
    this.printed.add(message.id);
    if (message.role === 'user' && this.submission?.text === message.content) this.submission.accepted = true;
    if (message.role === 'tool') this.renderer.append('tool', [message.toolName, message.content].filter(Boolean).join('\n'));
    else {
      if (message.role === 'assistant' && message.reasoningVisible && message.reasoning) {
        this.renderer.append('thinking', message.reasoning);
      }
      this.renderer.append(message.role, message.content);
    }
  }

  private onRunEvent(event: RunEvent): void {
    switch (event.type) {
      case 'turn.started': {
        const turn = event.payload.turn;
        const done = Promise.withResolvers<void>();
        this.turnDone = { id: turn.id, promise: done.promise, complete: done.resolve };
        this.startedAt = Date.now();
        this.turnChanges = { files: 0, added: 0, removed: 0 };
        this.retry = undefined;
        this.refreshTodos();
        this.status.model = turn.modelId ?? this.status.model;
        this.notice = '';
        break;
      }
      case 'turn.model_switched':
        this.status.model = event.payload.to.modelId;
        break;
      case 'message.delta':
        if (event.payload.role === 'tool') this.tool = event.owner.label ?? this.label('正在使用工具', 'Using tool');
        else {
          if (event.payload.contentDelta) {
            this.tool = '';
            this.liveText = (this.liveText + event.payload.contentDelta).slice(-4_000);
          }
          if (event.payload.reasoningDelta) this.liveThinking = (this.liveThinking + event.payload.reasoningDelta).slice(-4_000);
        }
        break;
      case 'message.completed':
        if (event.payload.message.role === 'assistant') {
          this.liveText = '';
          this.liveThinking = '';
        }
        if (event.payload.message.role === 'tool') {
          this.tool = '';
          const message = event.payload.message;
          if (message.toolName === 'run_command' && this.startedAt) {
            const blocked = parseSandboxBlockedToolMessage(message.content);
            if (blocked) {
              this.retry = {
                sessionId: message.sessionId,
                messageId: message.id,
                command: blocked.command,
                cwd: blocked.cwd,
              };
            }
          }
          if (message.toolName === 'todo_write') this.refreshTodos();
        }
        this.appendMessage(event.payload.message);
        break;
      case 'approval.requested':
        this.addCard({ kind: 'approval', request: event.payload.request });
        break;
      case 'question.requested':
        this.addCard({ kind: 'question', request: event.payload.request });
        break;
      case 'approval.resolved':
        this.removeCard(event.payload.audit.approvalId);
        break;
      case 'question.resolved':
        this.removeCard(event.payload.requestId);
        break;
      case 'usage.recorded':
        this.updateUsage();
        this.status.model = event.payload.usage.role === 'main' ? event.payload.usage.modelId : this.status.model;
        break;
      case 'file.changed': {
        const { path, patch, addedLines, removedLines } = event.payload.fileChange;
        this.turnChanges.files += 1;
        this.turnChanges.added += addedLines ?? 0;
        this.turnChanges.removed += removedLines ?? 0;
        const summary = `${path}  +${addedLines ?? '—'} −${removedLines ?? '—'}`;
        this.renderer.append('diff', patch ? summary + '\n' + patch : summary);
        break;
      }
      case 'turn.completed':
      case 'turn.stopped':
      case 'turn.failed':
        if (this.turnDone?.id === event.payload.turn.id) {
          this.turnDone.complete();
          this.turnDone = undefined;
        }
        this.startedAt = 0;
        this.tool = '';
        this.liveText = '';
        this.liveThinking = '';
        if (this.exitCode === undefined) {
          this.clearCards();
          this.updateUsage();
          this.refreshTodos();
          this.sessionDetail = this.session ? this.service.getSessionDetail(this.session.id) : null;
          this.nextGitCheck = 0;
          if (event.type === 'turn.failed') this.renderer.append('notice', event.payload.error.message);
          if (event.type === 'turn.stopped') this.notice = this.label('已停止当前轮次', 'Turn stopped');
        }
        break;
      case 'queue.failed':
        this.renderer.append('notice', event.payload.reason);
        break;
      case 'queue.paused':
        if (event.payload.pendingCount > 0) {
          this.notice = this.label('队列已暂停，按 ↑ 取回排队消息', 'Queue paused. Press ↑ to retrieve a queued message.');
        }
        break;
      default:
        break;
    }
    this.schedulePaint();
  }

  private addCard(card: PendingCard): void {
    if (this.cards.some(({ request }) => request.id === card.request.id)) return;
    this.cards.push(card);
    if (this.cards.length === 1) this.resetQuestion();
    this.selection = undefined;
    this.renderer.closeViewer();
    this.notice = '';
  }

  private removeCard(id: string): void {
    const index = this.cards.findIndex(({ request }) => request.id === id);
    if (index < 0) return;
    this.cards.splice(index, 1);
    if (index === 0) this.resetQuestion();
  }

  private clearCards(): void {
    this.cards.length = 0;
    this.resetQuestion();
  }

  private resetQuestion(): void {
    this.approvalScroll = 0;
    this.questionForm = this.cards[0]?.kind === 'question'
      ? { index: 0, focus: -1, selected: new Set(), answers: Object.create(null) as Record<string, string> }
      : undefined;
    this.answerDraft.reset();
  }

  private cardLines(card: PendingCard): string[] {
    if (card.kind === 'approval') {
      const { request } = card;
      const body = [
        this.label('◇ 需要审批', '◇ Approval required') + ' · ' + request.summary,
        request.consequence,
        request.action.command ?? request.action.normalizedPath ?? '',
        request.isProtectedPath ? this.label('受保护路径', 'Protected path') : '',
        request.sendsToModel ? this.label('内容将发送给模型', 'Content will be sent to the model') : '',
      ].filter(Boolean).flatMap((line) => wrapLinesByWidth(line, safeWidth(this.dimensions().columns)));
      return [...body,
        this.label('[Y] 允许', '[Y] Allow'),
        this.label('[N] 拒绝', '[N] Deny'),
        this.label('[A] 本会话放行', '[A] Allow for this session'),
        ...(this.notice ? [this.notice] : []),
      ];
    }
    const form = this.questionForm!;
    const question = card.request.questions[form.index]!;
    return [
      `◇ ${form.index + 1}/${card.request.questions.length}  ${question.question}`,
      ...question.options.map((option, index) => {
        const selected = form.selected.has(index) ? '✓ ' : '';
        const focus = form.focus === index ? '› ' : '  ';
        return `${focus}[${index + 1}] ${selected}${option.label}${option.description ? ' · ' + option.description : ''}`;
      }),
      question.choiceOnly ? this.label('数字键 / ↑↓ 选择 · Enter 确认 · Esc 取消', 'Number keys / ↑↓ select · Enter confirm · Esc cancel')
        : this.label('数字键 / ↑↓ 选择，或直接输入 · Enter 确认 · Esc 取消', 'Choose a number / ↑↓, or type an answer · Enter confirm · Esc cancel'),
      this.notice,
    ].filter(Boolean);
  }

  private handleCard(card: PendingCard, event: TuiInputEvent): boolean {
    const key = event.type === 'key' ? event.key : undefined;
    const clicked = event.type === 'mouse' && event.pressed && (event.button & 67) === 0
      ? this.renderer.panelLineAt(event.y) : undefined;
    if (key === 'ctrl-c' || key === 'ctrl-d') return false;
    if (card.kind === 'approval') {
      const lines = this.cardLines(card);
      const wheel = event.type === 'mouse' && event.pressed ? event.button & 65 : 0;
      if (key === 'up' || key === 'page-up' || wheel === 64) this.approvalScroll = Math.max(0, this.approvalScroll - 3);
      if (key === 'down' || key === 'page-down' || wheel === 65) {
        this.approvalScroll = Math.min(lines.length - 1, this.approvalScroll + 3);
      }
      const actionStart = lines.length - 3 - Number(Boolean(this.notice));
      const click = clicked === undefined ? undefined : ['y', 'n', 'a'][clicked - actionStart];
      const choice = event.type === 'text' ? event.text.toLowerCase() : key === 'escape' ? 'n' : click;
      if (choice !== 'y' && choice !== 'n' && choice !== 'a') return true;
      try {
        this.runtime.respondApproval({
          sessionId: card.request.sessionId,
          approvalId: card.request.id,
          decision: choice === 'n' ? 'denied' : 'approved',
          grantScope: choice === 'a' ? 'session' : 'once',
        });
        this.removeCard(card.request.id);
      } catch (error) {
        this.notice = errorMessage(error);
      }
      return true;
    }

    const form = this.questionForm!;
    const question = card.request.questions[form.index]!;
    const select = (index: number) => {
      form.focus = index;
      this.answerDraft.reset();
      if (!question.multiSelect) form.selected.clear();
      if (form.selected.has(index)) form.selected.delete(index);
      else form.selected.add(index);
    };
    const numeric = event.type === 'text' && /^[1-9]$/.test(event.text) ? Number(event.text) - 1 : -1;
    if (clicked !== undefined && clicked >= 1 && clicked <= question.options.length) select(clicked - 1);
    else if (numeric >= 0 && numeric < question.options.length && !this.answerDraft.parts.length) select(numeric);
    else if (event.type === 'text' && event.text === ' ' && form.focus >= 0 && !this.answerDraft.parts.length) select(form.focus);
    else if (key === 'up' || key === 'down') {
      form.focus = Math.max(0, Math.min(question.options.length - 1, form.focus + (key === 'up' ? -1 : 1)));
    } else if (key === 'enter' || key === 'escape') {
      const cancelled = key === 'escape';
      if (!cancelled) {
        const chosen = form.selected.size ? [...form.selected].sort((a, b) => a - b)
          : form.focus >= 0 ? [form.focus] : [];
        const answer = this.answerDraft.expand().trim() || chosen.map((index) => question.options[index]!.label).join('、');
        if (!answer) return true;
        form.answers[question.question] = answer;
        if (form.index + 1 < card.request.questions.length) {
          form.index += 1;
          form.focus = -1;
          form.selected.clear();
          this.answerDraft.reset();
          return true;
        }
      }
      try {
        this.service.submitUserQuestion({
          sessionId: card.request.sessionId, requestId: card.request.id,
          answers: cancelled ? {} : form.answers, cancelled,
        });
        this.removeCard(card.request.id);
      } catch (error) {
        this.notice = errorMessage(error);
      }
    } else if (!question.choiceOnly) {
      if (event.type === 'text' || event.type === 'paste') this.answerDraft.insert(event.text, event.type === 'paste');
      else if (key) this.edit(this.answerDraft, key);
    }
    return true;
  }

  private handleEvents(events: TuiInputEvent[]): void {
    if (events.some(({ type }) => type !== 'position')) this.notice = '';
    let repaint = false;
    for (const event of events) {
      if (this.exitCode !== undefined) break;
      if (event.type === 'position') {
        this.renderer.locateCursor(event.row);
        continue;
      }
      repaint = true;
      try { this.handle(event); } catch (error) { this.notice = errorMessage(error); }
    }
    if (repaint && this.exitCode === undefined) this.paint();
  }

  private handle(event: TuiInputEvent): void {
    const key = event.type === 'key' ? event.key : undefined;
    if (key === 'ctrl-c') {
      const now = Date.now();
      if (now - this.ctrlCAt <= 2_000) return this.quit(130);
      this.ctrlCAt = now;
      if (this.cards[0]?.kind === 'question' && this.answerDraft.parts.length) this.answerDraft.reset();
      else if (!this.cards.length && this.draft.parts.length) this.draft.reset();
      else this.notice = this.label('再按一次 Ctrl+C 退出 m90', 'Press Ctrl+C again to exit m90');
      this.completions = [];
      return;
    }
    if (key === 'ctrl-d' && !this.draft.parts.length && !this.cards.length) return this.quit(0);
    const card = this.cards[0];
    if (card && this.handleCard(card, event)) return;

    if (this.renderer.viewing) {
      this.handleViewer(event);
      return;
    }
    if (this.recording) {
      if (key === 'enter') this.recording.finish.abort();
      if (key === 'escape') this.recording.cancel.abort();
      return;
    }
    if (event.type === 'mouse' || event.type === 'position') return;
    if (this.completions.length) {
      if (key === 'tab' || key === 'down' || key === 'up') {
        const count = this.completions.length;
        this.completionIndex = (this.completionIndex + (key === 'up' ? count - 1 : 1)) % count;
        return;
      }
      if (key === 'enter' || key === 'right') {
        this.completions[this.completionIndex]?.apply();
        this.completions = [];
        return;
      }
      this.completions = [];
      if (key === 'escape') return;
    }
    if (event.type === 'text' || event.type === 'paste') {
      this.draft.insert(event.text, event.type === 'paste');
      this.pasteAtEnd = event.type === 'paste' && this.draft.cursor === this.draft.parts.length;
      this.historyIndex = -1;
      return;
    }
    switch (key) {
      case 'enter': this.submit(); break;
      case 'shift-tab':
        this.changeMode(cycleModes[(cycleModes.indexOf(this.status.permission) + 1) % cycleModes.length]!);
        break;
      case 'tab': this.complete(); break;
      case 'ctrl-l':
        this.renderer.clearScreen();
        break;
      case 'ctrl-o':
        this.renderer.toggleDetails();
        if (this.renderer.showingDetails && !this.startedAt) this.renderer.openHistory();
        break;
      case 'ctrl-u': this.renderer.openHistory(); break;
      case 'page-up': this.renderer.openHistory(); this.renderer.scroll(-Math.max(1, this.dimensions().rows - 2)); break;
      case 'page-down': break;
      case 'ctrl-t': this.showTodos(); break;
      case 'ctrl-b': this.showBackground(); break;
      case 'ctrl-r': this.retrySandboxBlocked(); break;
      case 'shortcuts': this.showShortcuts(); break;
      case 'alt-v': this.recordVoice(); break;
      case 'escape':
        // 运行中的轮次优先响应停止（TUI 规范 §六.6），不能被重试横幅吞掉按键。
        if (this.session && this.startedAt && !this.leased) {
          this.service.stop(this.session.id);
          break;
        }
        if (this.retry) {
          this.retry = undefined;
          break;
        }
        break;
      case 'up':
      case 'down':
        if (!this.moveBetweenLines(key)) this.recall(key);
        break;
      default:
        if (key) this.edit(this.draft, key);
    }
  }

  private edit(draft: ComposerDraft, key: TuiKey): void {
    switch (key) {
      case 'left': draft.move(-1); break;
      case 'right': draft.move(1); break;
      case 'home':
        while (draft.cursor > 0 && !draft.parts[draft.cursor - 1]?.display.includes('\n')) draft.move(-1);
        break;
      case 'end':
        while (draft.cursor < draft.parts.length && !draft.parts[draft.cursor]?.display.includes('\n')) draft.move(1);
        break;
      case 'delete': draft.delete(); break;
      case 'backspace': draft.backspace(); break;
      case 'newline': draft.insert('\n'); break;
      default: break;
    }
  }

  private moveBetweenLines(key: 'up' | 'down'): boolean {
    const { parts, cursor } = this.draft;
    if (!parts.some(({ display }) => display.includes('\n'))) return false;
    let start = cursor;
    let end = cursor;
    while (start > 0 && !parts[start - 1]?.display.includes('\n')) start -= 1;
    while (end < parts.length && !parts[end]?.display.includes('\n')) end += 1;
    if (key === 'up' && start > 0) {
      let target = start - 1;
      while (target > 0 && !parts[target - 1]?.display.includes('\n')) target -= 1;
      this.draft.cursor = Math.min(start - 1, target + cursor - start);
    } else if (key === 'down' && end < parts.length) {
      let target = end + 1;
      while (target < parts.length && !parts[target]?.display.includes('\n')) target += 1;
      this.draft.cursor = Math.min(target, end + 1 + cursor - start);
    }
    return true;
  }

  private recall(key: 'up' | 'down'): void {
    if (this.historyIndex < 0 && (key === 'down' || this.draft.parts.length)) return;
    if (key === 'up' && this.historyIndex < 0 && this.session && !this.leased) {
      const id = this.session.id;
      const queued = this.service.listQueuedMessages(id).at(-1);
      if (queued && !queued.attachmentCount &&
        this.service.removeQueuedMessage(id, queued.id)) {
        this.draft.reset(queued.text);
        return;
      }
    }
    this.historyIndex = Math.min(this.history.length - 1, Math.max(-1, this.historyIndex + (key === 'up' ? 1 : -1)));
    this.draft.reset(this.history[this.historyIndex] ?? '');
  }

  private changeMode(mode: PermissionMode): void {
    if (this.leased) throw new Error(this.label('另一进程正在运行此会话', 'Another process is running this session.'));
    if (this.session) this.session = this.service.setPermissionMode(this.session.id, mode);
    this.status.permission = mode;
    this.notice = this.label('权限模式  ', 'Permission  ') + formatPermissionLabel(mode, this.english);
  }

  private submit(): void {
    const text = this.draft.expand();
    if (text.endsWith('\\') && this.draft.cursor === this.draft.parts.length && !this.pasteAtEnd) {
      this.draft.backspace();
      this.draft.insert('\n');
      return;
    }
    if (!text.trim()) return;
    const pasted = this.pasteAtEnd;
    this.pasteAtEnd = false;
    const snapshot = this.draft.parts.slice();
    const cursor = this.draft.cursor;
    const restoreDraft = () => {
      if (this.draft.parts.length === 0) {
        this.draft.restore(snapshot, cursor);
        this.pasteAtEnd = pasted;
      }
    };
    if (text.startsWith('/') && !snapshot[0]?.capsule) {
      this.draft.reset();
      try { this.command(text.trim()); } catch (error) { restoreDraft(); throw error; }
      return;
    }
    if (this.leased) throw new Error(this.label('会话只读，另一进程持有运行租约', 'Read-only session. Another process holds the run lease.'));
    if (this.operation && !this.startedAt) {
      this.notice = this.label('操作进行中，输入已保留', 'Working. Draft preserved.');
      return;
    }
    if (this.startedAt && this.session) {
      const sessionId = this.session.id;
      this.draft.reset();
      this.history.unshift(text);
      this.historyIndex = -1;
      void this.service.send({
        sessionId, text, ...this.target, thinkingMode: this.thinkingMode, reasoningEffort: this.effort, sendMode: 'inject',
      }).catch((error: unknown) => {
        restoreDraft();
        this.report(error);
      });
      return;
    }
    this.draft.reset();
    this.history.unshift(text);
    this.historyIndex = -1;
    this.launch(async () => {
      const submission = { text: text.trim(), accepted: false };
      this.submission = submission;
      try {
        this.abort.signal.throwIfAborted();
        if (!this.session) {
          this.selectSession(this.service.createSession({
            title: this.options.title ?? submission.text.split(/\r?\n/)[0]?.slice(0, 40),
            workspaceRoot: this.cwd, projectId: this.options.projectId, permissionMode: this.status.permission,
            orchestratorEnabled: this.target.providerId || this.target.modelId ? false : undefined,
            ...this.target,
          }));
        }
        await this.runner.run({
          prompt: text, sessionId: this.session!.id,
          ...this.target, thinkingMode: this.thinkingMode, reasoningEffort: this.effort, signal: this.abort.signal,
        });
      } finally {
        this.submission = undefined;
        if (!submission.accepted) restoreDraft();
      }
    });
  }

  private launch(action: () => Promise<void>): void {
    if (this.operation) throw new Error(this.label('请等当前操作结束', 'Wait for the current operation to finish.'));
    this.operation = Promise.resolve().then(action).catch((error: unknown) => this.report(error)).finally(() => {
      this.operation = undefined;
      this.schedulePaint();
    });
  }

  private report(error: unknown): void {
    this.safely(() => {
      if (isCoreError(error) && error.code === 'LEASE_CONFLICT') this.status.state = 'lease-readonly';
      this.renderer.append('notice', errorMessage(error));
      this.paint();
    });
  }

  private sessions(): Session[] {
    return this.service.listSessions(this.options.projectId)
      .filter((session) => !session.deletedAt && !session.archivedAt && session.kind === 'main')
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  private assertIdle(): void {
    if (this.operation || this.startedAt) throw new Error(this.label('请先等待或停止当前轮次', 'Wait for the turn or stop it first.'));
  }

  private resume(filter: string): void {
    this.assertIdle();
    const sessions = this.sessions();
    const exact = filter && this.service.getSession(filter);
    const matches = filter ? sessions.filter(({ id }) => id.startsWith(filter) || id.endsWith(filter)) : sessions.slice(0, 1);
    if (!exact && matches.length > 1) throw new Error(this.label('会话 ID 匹配多条记录', 'More than one session matches that ID.'));
    const selected = exact || matches[0];
    if (!selected || selected.deletedAt) throw new Error(this.label('找不到会话', 'Session not found.'));
    this.selectSession(selected, true);
    this.notice = this.label('已打开会话  ', 'Opened session  ') + selected.title;
    if (this.leased || (selected.status !== 'running' && selected.status !== 'waitingApproval')) return;
    this.launch(async () => {
      await this.runner.run({
        action: 'resume', sessionId: selected.id, prompt: '', ...this.target, signal: this.abort.signal,
      });
      this.session = this.service.getSession(selected.id);
      this.updateUsage();
    });
  }

  private command(raw: string): void {
    const [, command, args = ''] = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(raw) ?? [];
    switch (command) {
      case 'help':
        this.renderer.append('notice', Object.entries(commands).map(([name, label]) =>
          `/${name.padEnd(10)} ${label[this.english ? 1 : 0]}`).join('\n'));
        break;
      case 'status': {
        this.updateUsage();
        const { columns } = this.dimensions();
        const styled = this.renderer.formatStatus(this.status, columns);
        // 会话/目录来自外部数据，先清洗控制序列；只有状态栏本身是内部着色。
        this.renderer.append('notice', [
          terminalText(this.label('会话  ', 'Session  ') + (this.session?.id ?? '—')),
          terminalText(this.label('目录  ', 'Workspace  ') + this.cwd + this.git),
          styled,
        ].join('\n'), { styled: true });
        break;
      }
      case 'cost':
        this.updateUsage();
        this.renderer.append('notice',
          `${this.label('会话用量', 'Session usage')}  ${this.status.tokens ?? '—'} tok · ` +
          `${this.label('预估', 'Estimated')} ${this.costLabel()}`);
        break;
      case 'guide': this.showGuide(); break;
      case 'mode': {
        const mode = PERMISSION_MODES.find((value) => value.toLowerCase() === args.toLowerCase());
        if (mode) this.changeMode(mode);
        else if (!args) this.renderer.append('notice',
          `${formatPermissionLabel(this.status.permission, this.english)} · /mode ${PERMISSION_MODES.join(' | ')}`);
        else throw new Error(this.label('未知权限模式：', 'Unknown permission mode: ') + args);
        break;
      }
      case 'new':
      case 'clear':
        this.assertIdle();
        this.selectSession(null);
        if (command === 'clear') this.renderer.clearScreen();
        this.notice = this.label('新会话', 'New session');
        break;
      case 'sessions':
        this.openSelection(this.label('会话', 'Sessions'), this.sessions().map((session) => ({
          label: `${session.title}  #${session.id.slice(-8)} · ${path.basename(session.workspaceRoot)}`,
          apply: () => this.resume(session.id),
        })));
        break;
      case 'resume': this.resume(args); break;
      case 'compact': {
        const sessionId = this.session?.id;
        if (!sessionId) throw new Error(this.label('当前无可压缩的会话', 'No session to compact.'));
        this.assertIdle();
        if (this.leased) throw new Error(this.label('会话处于只读状态', 'Session is read-only.'));
        this.launch(async () => {
          this.notice = this.label('正在压缩上下文…', 'Compacting context…');
          this.schedulePaint();
          const result = await this.service.compactSessionWithHooks({ sessionId, focus: args || null });
          this.updateUsage();
          this.renderer.append('notice', result.message);
          this.notice = '';
        });
        break;
      }
      case 'model': this.chooseModel(args); break;
      case 'think': {
        if (!args) {
          this.renderer.append('notice', `/think ${efforts.join(' | ')}`);
          break;
        }
        if (!efforts.includes(args)) throw new Error(this.label('未知推理档位：', 'Unknown reasoning effort: ') + args);
        this.effort = args === 'off' ? undefined : args;
        this.thinkingMode = args === 'off' ? 'disabled' : 'enabled';
        this.notice = args;
        break;
      }
      case 'voice':
        if (args === 'install') {
          this.notice = this.label('请在桌面端安装语音输入插件及模型', 'Install the voice extension and model in the desktop app.');
          break;
        }
        if (args === 'status') this.launch(async () => {
          const status = await this.voice.status();
          this.notice = status.message + (status.canCapture ? '' : this.label(' · 本终端无麦克风采集', ' · No microphone capture'));
        });
        else if (!args) this.recordVoice();
        else throw new Error('/voice [status|install]');
        break;
      case 'quit': this.quit(0); break;
      default: throw new Error(this.label('未知命令，输入 /help 查看可用命令', 'Unknown command. See /help.'));
    }
  }

  private chooseModel(args: string): void {
    this.settings = this.runtime.getSettings();
    const settings = this.settings;
    const options: Choice[] = [];
    const useModel = (providerId: string, modelId: string, routeGroupId?: string) => {
      this.assertIdle();
      if (this.session) this.session = this.service.setSessionModel(this.session.id, {
        providerId, modelId, routeGroupId, disableOrchestration: true,
      });
      this.target = { providerId, modelId };
      this.status.model = modelId;
      this.notice = modelId;
    };
    if (settings.orchestrator.planner && settings.orchestrator.executor) {
      options.push({
        label: this.label('编排器', 'Orchestrator') + ' (orch)',
        apply: () => {
          this.assertIdle();
          const session = this.session ?? this.service.createSession({ workspaceRoot: this.cwd, permissionMode: this.status.permission });
          const detail = this.service.setSessionOrchestrator({ sessionId: session.id, enabled: true });
          this.selectSession(detail.session);
        },
      });
    }
    for (const group of settings.modelRouteGroups) {
      const lead = group.members[0];
      if (lead) options.push({ label: '↔ ' + group.name, apply: () => {
        if (!this.session) this.selectSession(this.service.createSession({ workspaceRoot: this.cwd, permissionMode: this.status.permission }));
        useModel(lead.providerId, lead.modelId, group.id);
      } });
    }
    const cached = this.cachedModels();
    if (cached.length) {
      for (const model of cached) {
        options.push({
          label: this.modelLabel(model),
          apply: () => useModel(model.providerId, model.modelId),
        });
      }
    } else {
      for (const provider of this.runtime.storage.listProviderConfigs()) {
        for (const model of new Set([provider.defaultModelId, ...(provider.models ?? [])])) {
          options.push({ label: `${model}  ·  ${provider.id}`, apply: () => useModel(provider.id, model) });
        }
      }
    }
    if (efforts.includes(args)) {
      this.effort = args === 'off' ? undefined : args;
      this.thinkingMode = args === 'off' ? 'disabled' : 'enabled';
      this.notice = args;
      return;
    }
    const matching = args ? options.filter((item) => item.label.toLowerCase().includes(args.toLowerCase())) : options;
    if (args && matching.length === 1) matching[0]!.apply();
    else this.openSelection(
      this.label('模型 · 编排器 / 路由组 / 已缓存模型', 'Models · orchestrator / routes / cached'),
      matching,
    );
  }

  private cachedModels(): ModelMetadata[] {
    const raw = this.runtime.storage.getAppState(MODEL_METADATA_CACHE_APP_STATE_KEY) as {
      providers?: Record<string, unknown>;
    } | null;
    const configured = new Set(this.runtime.storage.listProviderConfigs().map((provider) => provider.id));
    const entries = Object.entries(raw?.providers ?? {});
    entries.sort(([left], [right]) => Number(!configured.has(left)) - Number(!configured.has(right)));
    const seen = new Set<string>();
    const models: ModelMetadata[] = [];
    for (const [providerId, list] of entries) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const meta = item as Partial<ModelMetadata>;
        if (typeof meta.modelId !== 'string' || !meta.modelId.trim()) continue;
        const effectiveProvider = typeof meta.providerId === 'string' && meta.providerId
          ? meta.providerId : providerId;
        if (!configured.has(effectiveProvider)) continue;
        const key = `${effectiveProvider}::${meta.modelId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        models.push({
          providerId: effectiveProvider,
          modelId: meta.modelId,
          displayName: typeof meta.displayName === 'string' && meta.displayName ? meta.displayName : meta.modelId,
          contextWindowTokens: typeof meta.contextWindowTokens === 'number' ? meta.contextWindowTokens : null,
          reasoningEfforts: Array.isArray(meta.reasoningEfforts)
            ? meta.reasoningEfforts.filter((value): value is string => typeof value === 'string') : null,
          defaultReasoningEffort: typeof meta.defaultReasoningEffort === 'string' ? meta.defaultReasoningEffort : null,
          supportsStreaming: meta.supportsStreaming === true,
          supportsReasoning: typeof meta.supportsReasoning === 'boolean' ? meta.supportsReasoning : null,
          supportsToolCalling: typeof meta.supportsToolCalling === 'boolean' ? meta.supportsToolCalling : null,
        });
      }
    }
    return models;
  }

  private modelLabel(model: ModelMetadata): string {
    const name = model.displayName && model.displayName !== model.modelId
      ? `${model.displayName} (${model.modelId})` : model.modelId;
    const context = formatTokenCapacity(model.contextWindowTokens) || this.label('窗口未知', 'window n/a');
    const efforts = model.reasoningEfforts?.length
      ? model.reasoningEfforts.join('/')
      : model.supportsReasoning === false ? this.label('无思考', 'no reasoning') : this.label('思考未声明', 'reasoning n/a');
    return `${name}  ·  ${context}  ·  ${efforts}  ·  ${model.providerId}`;
  }

  private costLabel(): string {
    const session = this.session;
    if (!session) return this.label('未定价', 'Unpriced');
    const rows = this.runtime.storage.listUsageRecords(session.id);
    if (!rows.length) return this.label('未定价', 'Unpriced');
    const options = createRuntimeUsageCostOptions(this.runtime);
    const costs = rows.map((row) => computeUsageRowCost(row, options));
    const priced = costs.flatMap((cost) => cost.costUsd === null ? [] : [cost.costUsd]);
    const unpriced = costs.length - priced.length;
    if (!priced.length) return this.label('未定价', 'Unpriced');
    const settings = this.runtime.getSettings();
    const totalUsd = priced.reduce((sum, value) => sum + value, 0);
    const currency = settings.usageMonthlyBudget.currency;
    const rate = settings.usdToCnyRate ?? DEFAULT_USD_TO_CNY_RATE;
    const amount = currency === 'CNY' ? `¥${(totalUsd * rate).toFixed(2)}` : `$${totalUsd.toFixed(4)}`;
    return unpriced ? `${amount} + ${unpriced} ${this.label('项未定价', 'unpriced')}` : amount;
  }

  private showGuide(): void {
    const english = this.english;
    const lines = english ? [
      'Chat        Type a task · @ files · / commands · Shift+Enter newline',
      'Models      /model (orchestrator · routes · cached models) · /think',
      'Sessions    /new · /resume · /sessions · /compact · /status · /cost',
      'Ecosystem   /voice readiness · manage MCP & plugins in the desktop app',
      'Inspection  /status · /cost · Ctrl+T tasks · Ctrl+B background · Ctrl+/ shortcuts',
      'Safety      approvals are inline; blocked sandbox commands offer Ctrl+R direct retry',
    ] : [
      '对话   直接输入任务 · @ 文件 · / 命令 · Shift+Enter 换行',
      '模型   /model（编排器 · 路由组 · 已缓存模型）· /think',
      '会话   /new · /resume · /sessions · /compact · /status · /cost',
      '生态   /voice 语音就绪 · MCP 与插件在桌面端管理',
      '检视   /status · /cost · Ctrl+T 待办 · Ctrl+B 后台 · Ctrl+/ 速查',
      '安全   审批卡就地处理；沙箱拦截命令可按 Ctrl+R 直跑重试',
    ];
    this.renderer.openViewer(english ? 'Guide' : '指南', lines, true);
  }

  private showBackground(): void {
    const session = this.session;
    const tasks = session ? this.runtime.backgroundTasks.list({ sessionId: session.id }) : [];
    const todos = session ? this.service.listTodos(session.id) : [];
    const queued = session ? this.service.listQueuedMessages(session.id) : [];
    const lines = [this.label('后台任务', 'Background tasks')];
    if (!tasks.length) lines.push('  ' + this.label('无', 'none'));
    for (const task of tasks) {
      const dot = task.status === 'running' ? '●' : '○';
      const exit = task.exitCode !== null ? ` · exit ${task.exitCode}` : '';
      lines.push(`  ${dot} ${task.command}  ${task.status}${exit}`);
    }
    lines.push('', this.label('待办', 'Tasks'));
    if (!todos.length) lines.push('  ' + this.label('无', 'none'));
    for (const todo of todos) {
      const dot = todo.status === 'completed' ? '✓' : todo.status === 'in_progress' ? '●' : '○';
      lines.push(`  ${dot} ${todo.content}`);
    }
    lines.push('', this.label('排队中', 'Queued'));
    if (!queued.length) lines.push('  ' + this.label('无', 'none'));
    for (const message of queued) lines.push(`  » ${message.text.split('\n')[0]}`);
    this.renderer.openViewer(this.label('后台与待办', 'Background & tasks'), lines);
  }

  private openSelection(title: string, options: Choice[]): void {
    this.selection = { title, options, index: 0, filter: '' };
    this.paintSelection();
  }

  private paintSelection(): Choice[] {
    const selection = this.selection!;
    const choices = selection.options.filter(({ label }) => label.toLowerCase().includes(selection.filter.toLowerCase()));
    selection.index = Math.max(0, Math.min(choices.length - 1, selection.index));
    const page = Math.max(1, this.dimensions().rows - 2);
    const start = Math.max(0, selection.index - page + 1);
    const lines = choices.slice(start, start + page).map(({ label }, index) =>
      (start + index === selection.index ? '› ' : '  ') + label);
    this.renderer.openViewer(selection.title + (selection.filter ? '  / ' + selection.filter : ''),
      lines.length ? lines : [this.label('无匹配项', 'No matches')], true);
    return choices;
  }

  private handleViewer(event: TuiInputEvent): void {
    const key = event.type === 'key' ? event.key : undefined;
    const wheel = event.type === 'mouse' && event.pressed ? event.button & 65 : 0;
    const page = Math.max(1, this.dimensions().rows - 2);
    if (key === 'escape' || (event.type === 'text' && event.text === 'q' && !this.selection)) {
      this.selection = undefined;
      this.renderer.closeViewer();
      return;
    }
    const movement = wheel === 64 ? -3 : wheel === 65 ? 3 : key === 'up' ? -1 : key === 'down' ? 1
      : key === 'page-up' ? -page : key === 'page-down' ? page : 0;
    const selection = this.selection;
    if (!selection) {
      if (movement) this.renderer.scroll(movement);
      if (key === 'ctrl-o') this.renderer.toggleDetails();
      return;
    }
    const mouseChoice = event.type === 'mouse' && event.pressed && (event.button & 67) === 0 &&
      event.y >= 2 && event.y <= page + 1;
    if (movement) selection.index += movement;
    else if (mouseChoice) selection.index = Math.max(0, selection.index - page + 1) + event.y - 2;
    else if ((event.type === 'text' && event.text !== ' ') || event.type === 'paste') selection.filter += event.text;
    else if (key === 'backspace') selection.filter = Array.from(selection.filter).slice(0, -1).join('');
    const choices = this.paintSelection();
    if (key === 'enter' || mouseChoice || (event.type === 'text' && event.text === ' ')) {
      const choice = choices[selection.index];
      if (choice) {
        this.selection = undefined;
        this.renderer.closeViewer();
        choice.apply();
      }
    }
  }

  private complete(): void {
    const cursor = this.draft.cursor;
    const before = this.draft.parts.slice(0, cursor).map(({ display }) => display).join('');
    if (/^\/\w*$/.test(before)) {
      this.completions = Object.keys(commands).filter((name) => name.startsWith(before.slice(1)))
        .map((name) => ({ label: '/' + name, apply: () => this.draft.replace(0, cursor, '/' + name + ' ') }));
      this.applySingleCompletion();
      return;
    }
    const match = /(?:^|\s)@(?:"([^"\n]*)"?|([^\s"]*))$/.exec(before);
    if (!match) return;
    const fragment = (match[1] ?? match[2] ?? '').replaceAll('\\', '/');
    const split = fragment.lastIndexOf('/') + 1;
    const prefix = fragment.slice(0, split);
    const partial = fragment.slice(split);
    const cwd = this.cwd;
    const token = match[0].trimStart();
    let start = cursor;
    let units = 0;
    while (start > 0 && units < token.length) units += this.draft.parts[--start]!.display.length;
    void completeWorkspacePath(cwd, prefix, partial).then((paths) => this.safely(() => {
      if (this.cwd !== cwd || this.draft.cursor !== cursor ||
        this.draft.parts.slice(0, cursor).map(({ display }) => display).join('') !== before) return;
      this.completions = paths.map((file) => ({
        label: '@' + file,
        apply: () => {
          const insertion = /\s/.test(file) ? '@"' + file + (file.endsWith('/') ? '' : '"') : '@' + file;
          this.draft.replace(start, cursor - start, insertion + (file.endsWith('/') ? '' : ' '));
        },
      }));
      if (!paths.length) this.notice = this.label('没有匹配的工作区文件', 'No matching workspace files');
      this.applySingleCompletion();
      this.paint();
    }));
  }

  private applySingleCompletion(): void {
    this.completionIndex = 0;
    if (this.completions.length !== 1) return;
    this.completions[0]!.apply();
    this.completions = [];
  }

  private showTodos(): void {
    this.refreshTodos();
    const todos = this.todos;
    this.renderer.openViewer(this.label('待办', 'Tasks'), todos.map((todo) =>
      (todo.status === 'completed' ? '✓ ' : todo.status === 'in_progress' ? '● ' : '○ ') + todo.content));
  }

  private showShortcuts(): void {
    this.renderer.openViewer(this.label('快捷键', 'Shortcuts'), [
      this.label('Enter 发送 · Shift+Enter / Ctrl+J 换行', 'Enter send · Shift+Enter / Ctrl+J newline'),
      this.label('Tab 补全 · Shift+Tab 切换权限', 'Tab complete · Shift+Tab switch permissions'),
      this.label('Ctrl+O 展开详细记录 · Ctrl+T 待办', 'Ctrl+O toggle details · Ctrl+T tasks'),
      this.label('Ctrl+U / PgUp 历史 · Esc 停止', 'Ctrl+U / PgUp history · Esc stop'),
      this.label('Ctrl+C 清空 / 连按退出', 'Ctrl+C clear / press twice to exit'),
    ], true);
  }

  private recordVoice(): void {
    this.launch(async () => {
      const status = await this.voice.status();
      if (this.exitCode !== undefined) return;
      if (!status.ready || !status.canCapture) {
        this.notice = status.message + (status.canCapture ? '' : this.label(' · 本终端无麦克风采集', ' · No microphone capture'));
        return;
      }
      const finish = new AbortController();
      const cancel = new AbortController();
      this.recording = { finish, cancel, startedAt: Date.now() };
      this.schedulePaint();
      try {
        const text = await this.voice.record(finish.signal, cancel.signal);
        if (!cancel.signal.aborted && this.exitCode === undefined) this.draft.insert(text);
      } catch (error) {
        if (!cancel.signal.aborted) throw error;
      } finally {
        this.recording = undefined;
      }
    });
  }
}
