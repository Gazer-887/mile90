import type { Message } from '../../shared/contracts.js';

export const REFLECT_TRANSCRIPT_WINDOW = 10;

const COMPACTION_TEXT_RE =
  /对话压缩摘要|早期压缩摘要|已压缩的早期对话摘要|早期对话接力摘要|\[auto-compact\]|<\/?(?:context|conversation|compact)_summary\b/i;

// 消息级判定只认正文开头的摘要头，避免工具 stdout 或源码 diff 里出现标记字样就被误当压缩摘要剔除。
const COMPACTION_MESSAGE_HEAD_RE =
  /^\s*(?:#{1,4}\s*)?(?:\[auto-compact\]|(?:\[(?:对话压缩摘要|已压缩的早期对话摘要|早期压缩摘要)\])|<\/?(?:context|conversation|compact)_summary\b|(?:对话压缩摘要|已压缩的早期对话摘要|早期对话接力摘要|早期压缩摘要)(?=[\s:：\]】（(]|$))/i;

export function isCompactionSummaryText(text: string): boolean {
  return COMPACTION_TEXT_RE.test(text);
}

export function isCompactionOrSyntheticMessage(
  msg: Pick<Message, 'role' | 'content' | 'visibility'>,
): boolean {
  return msg.role === 'system' || msg.visibility === 'internal' || COMPACTION_MESSAGE_HEAD_RE.test(msg.content);
}

export function sortMessagesChronologically(messages: readonly Message[]): Message[] {
  // 只对正序号子序列做稳定排序并填回原槽位，缺序号消息原位不动；混合 0/正序号时避免非传递比较器乱序。
  const hasSeq = (m: Message) => Number.isFinite(m.seq) && m.seq > 0;
  const ordered = messages.filter(hasSeq).sort((a, b) => a.seq - b.seq);
  let index = 0;
  return messages.map((m) => (hasSeq(m) ? ordered[index++]! : m));
}

function timeline(messages: readonly Message[]): Message[] {
  return sortMessagesChronologically(messages.filter((m) => !isCompactionOrSyntheticMessage(m)));
}

export function hasChronologicalErrorRecovery(turnMessages: readonly Message[]): boolean {
  let failed = false;
  for (const m of timeline(turnMessages)) {
    if (m.role !== 'tool') continue;
    if (m.status === 'failed') failed = true;
    if (failed && m.status === 'completed') return true;
  }
  return false;
}

const edit = /^(?:(?:write|edit|delete|replace|create|update|patch|append|move|rename|multi_edit)_file|apply_?(?:patch|diff)|write|edit|multiedit|replace)$/i;
const check = /^(?:run_command|read_file|bash|shell|test|lint|typecheck|build|check|exec|execute_command|search|grep|verify|run_tests?)$/i;
const commandTool = /^(?:run_command|bash|shell|exec|execute_command|command)$/i;
const commandCheck = /^(?:run_command|bash|shell|exec|execute_command|command|test|lint|typecheck|build|check|verify|run_tests?)$/i;
const PLAIN_NON_COMMAND_WORDS = new Set([
  'failed', 'failure', 'error', 'passed', 'pass', 'ok', 'success', 'stderr', 'stdout', 'updated', 'exit',
]);

function isEdit(m: Message): boolean {
  return edit.test(m.toolName ?? '');
}

function isVerification(m: Message): boolean {
  if (isEdit(m)) return false;
  // background=true 只返回 taskId，命令尚未跑完，不能充当复验。
  const payload = parseToolPayload(m.content);
  if (payload?.background) return false;
  return check.test(m.toolName ?? '') ||
    /通过|\b(?:exit(?: code)?[:= ]+0|passed|succeeded)\b/i.test(m.content);
}

const NONZERO_EXIT_RE = /\bexit(?:[\s_-]*code)?\s*[:= ]\s*[+-]?0*[1-9]\d*\b/i;
const TRAILING_EXIT_RE = /\s+exit(?:[\s_-]*code)?\s*[:= ]\s*[+-]?\d+\s*$/i;

function hasNonZeroExitCode(text: string): boolean {
  return NONZERO_EXIT_RE.test(text);
}

export function contradictsSuccess(m: Message): boolean {
  const payload = parseToolPayload(m.content);
  if (payload?.isError || (!payload && m.content.trimStart().startsWith('{'))) return true;
  const output = payload?.output;
  if (payload && commandTool.test(m.toolName ?? '') && output == null) return true;
  if (output && typeof output === 'object') {
    const result = output as Record<string, unknown>;
    if (result.ok === false || result.success === false || result.timedOut === true || result.background === true ||
        result.cancelled === true || ('exitCode' in result && result.exitCode !== 0) ||
        ('exit_code' in result && result.exit_code !== 0)) return true;
  }
  // 结构化结果只认状态字段，避免把命令参数和 stdout 中的示例当作进程退出码。
  if (payload) return typeof output === 'string' && hasNonZeroExitCode(output);
  return hasNonZeroExitCode(m.content);
}

interface ToolPayload {
  input?: Record<string, unknown>;
  output?: unknown;
  background: boolean;
  isError: boolean;
}

function parseToolPayload(content: string): ToolPayload | null {
  const trimmed = content.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const input = rec.input && typeof rec.input === 'object' && !Array.isArray(rec.input)
      ? (rec.input as Record<string, unknown>)
      : undefined;
    if (!input && !('phase' in rec) && !('output' in rec)) return null;
    return { input, output: rec.output, background: input?.background === true, isError: rec.isError === true };
  } catch {
    return null;
  }
}

function normalizePath(raw: string): string {
  return raw.trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/^\.\//, '');
}

function filesFromText(text: string): Set<string> {
  const normalized = text.replace(/\\/g, '/');
  const files = new Set<string>();
  for (const match of normalized.matchAll(/(?:^|[\s"'=:([,，：])((?:[a-z]:\/|\/|\.\/)?(?:[\w@一-龥.-]+\/)*[\w@一-龥.-]+\.[a-z][\w-]*)/gi)) {
    files.add(normalizePath(match[1]!));
  }
  return files;
}

function extractCommands(text: string): Set<string> {
  const commands = new Set<string>();
  for (const m of text.matchAll(/\b(npm|pnpm|yarn)\s+run\s+([\w:-]+)/gi)) {
    commands.add(`${m[1]!.toLowerCase()} run ${m[2]!.toLowerCase()}`);
  }
  for (const m of text.matchAll(/\b(npm|pnpm|yarn)\s+(test|start|stop|restart)\b/gi)) {
    commands.add(`${m[1]!.toLowerCase()} run ${m[2]!.toLowerCase()}`);
  }
  for (const m of text.matchAll(/\b(npm|pnpm|yarn)\s+(install|ci|add|remove|uninstall|publish|pack|exec|ls)\b/gi)) {
    commands.add(`${m[1]!.toLowerCase()} ${m[2]!.toLowerCase()}`);
  }
  for (const m of text.matchAll(/\bgit\s+[\w-]+/gi)) {
    commands.add(m[0].toLowerCase().replace(/\s+/g, ' '));
  }
  for (const m of text.matchAll(/\b(vitest|tsc|eslint|pytest|jest)\b/gi)) {
    commands.add(m[1]!.toLowerCase());
  }
  return commands;
}

function fallbackExecutable(commandLine: string, plainText: boolean): string | null {
  const tokens = commandLine.trim().split(/\s+/);
  const first = (tokens[0] ?? '').toLowerCase();
  if (plainText && PLAIN_NON_COMMAND_WORDS.has(first)) return null;
  if (!/^(?:\.{0,2}\/)?[a-z][\w.\\-]*$/.test(first)) return null;
  const clean = first.replace(/\\/g, '/').replace(/^\.\//, '');
  const second = (tokens[1] ?? '').toLowerCase();
  return second && /^[a-z][\w-]*$/i.test(second) ? `${clean} ${second}` : clean;
}

function targets(m: Message) {
  const payload = parseToolPayload(m.content);
  const files = new Set<string>();
  const commands = new Set<string>();
  const symbols = new Set<string>();

  if (payload) {
    // 结构化工具事件只认显式入参字段：path 与 command；绝不把 newText/stdout 里的文件名或命令当执行目标。
    const input = payload.input;
    if (input) {
      const rawPath = input.path ?? input.filePath ?? input.file_path;
      if (typeof rawPath === 'string' && rawPath.trim()) files.add(normalizePath(rawPath));
      if (typeof input.command === 'string' && input.command.trim()) {
        const cmdLine = Array.isArray(input.args)
          ? [input.command, ...input.args.filter((a): a is string => typeof a === 'string')].join(' ')
          : input.command;
        for (const cmd of extractCommands(cmdLine)) commands.add(cmd);
        if (!commands.size) {
          const fallback = fallbackExecutable(cmdLine, false);
          if (fallback) commands.add(fallback);
        }
        for (const file of filesFromText(cmdLine)) files.add(file);
      }
    }
  } else {
    const text = m.content.replace(/\\/g, '/');
    for (const file of filesFromText(text)) files.add(file);
    for (const cmd of extractCommands(text)) commands.add(cmd);
    if (!commands.size && commandTool.test(m.toolName ?? '')) {
      const fallback = fallbackExecutable(text, true);
      if (fallback) commands.add(fallback);
    }
    for (const s of text.match(/[a-zA-Z_$][\w$]{3,}/g) ?? []) {
      if (/[a-z][A-Z]|[a-z]_[a-z]/.test(s) && s !== m.toolName) symbols.add(s);
    }
  }
  return { files, commands, symbols };
}

// 完整请求只用于内存中核对，避免将命令的原始参数写入经验标签。
function commandIdentity(m: Message): string | undefined {
  const payload = parseToolPayload(m.content);
  if (!payload) {
    return m.content.trim().replace(/\s+(?:failed|passed|succeeded)\s*$/i, '').replace(TRAILING_EXIT_RE, '').replaceAll('\\', '/');
  }
  const input = payload.input;
  if (typeof input?.command !== 'string' || !input.command.trim()) return undefined;
  return JSON.stringify([
    input.command.trim().replaceAll('\\', '/'), input.args ?? [],
    input.cwd ?? null, input.workingDirectory ?? null, input.shell ?? null,
  ]);
}

type Targets = ReturnType<typeof targets>;

function shared(a: Targets, b: Targets): string[] {
  const files = [...a.files].filter((f) => {
    const fl = f.toLowerCase();
    return [...b.files].some((g) => {
      const gl = g.toLowerCase();
      return fl === gl;
    });
  });
  // 明确不同的文件优先于相同的测试命令，避免把两个测试套件串起来。
  if (!files.length && a.files.size && b.files.size) return [];
  const commands = [...a.commands].filter((cmd) => b.commands.has(cmd));
  if (files.length || commands.length) return [...files, ...commands];
  const symbols = [...a.symbols].filter((s) => b.symbols.has(s));
  return symbols.length >= 2 ? symbols : [];
}

export function formatToolEvidenceSummary(m: Message): string {
  const payload = parseToolPayload(m.content);
  if (!payload) return m.content;
  const parts: string[] = [];
  const input = payload.input;
  if (input && typeof input.command === 'string' && input.command.trim()) {
    parts.push(`命令 ${input.command.trim().slice(0, 200)}`);
  }
  if (input) {
    const rawPath = input.path ?? input.filePath ?? input.file_path;
    if (typeof rawPath === 'string' && rawPath.trim()) parts.push(`路径 ${normalizePath(rawPath)}`);
  }
  const output = payload.output;
  if (typeof output === 'string') {
    if (output.trim()) parts.push(output.replace(/\s+/g, ' ').slice(0, 200));
  } else if (output && typeof output === 'object') {
    const o = output as Record<string, unknown>;
    if (typeof o.exitCode === 'number') parts.push(`exitCode=${o.exitCode}`);
    const text = o.stderr || o.stdout || o.message || o.error;
    if (typeof text === 'string' && text.trim()) parts.push(text.replace(/\s+/g, ' ').slice(0, 200));
  }
  return parts.length ? parts.join('，') : m.content.slice(0, 200);
}

interface CausalEvidence {
  status: 'verified' | 'recovered' | 'unattributable' | 'no_recovery';
  reason: string;
  failedTool?: Message;
  repairTools?: Message[];
  verifyTool?: Message;
  sharedTargets?: string[];
  truncatedWindow?: boolean;
}

export function analyzeTurnCausalEvidence(
  turnMessages: readonly Message[],
  options?: { windowLimit?: number; enforceWindowTruncation?: boolean },
): CausalEvidence {
  const messages = timeline(turnMessages);
  const tools = messages.filter((m) => m.role === 'tool');
  const failures = tools.filter((m) => m.status === 'failed');
  const failedTool = failures.at(-1);
  const firstFailure = tools.findIndex((m) => m.status === 'failed');
  if (!failedTool || tools.findLastIndex((m) => m.status === 'completed') <= firstFailure) {
    return { status: 'no_recovery', reason: 'no_failure_or_success_before_failure' };
  }
  const reject = (reason: string): CausalEvidence => ({ status: 'unattributable', reason });
  const target = targets(failedTool);
  const command = commandTool.test(failedTool.toolName ?? '') || target.commands.size > 0;
  const identity = command ? commandIdentity(failedTool) : undefined;
  if (command && (!identity || failures.some(m => commandIdentity(m) !== identity))) {
    return reject('multi_target_ambiguous');
  }
  if (failures.slice(0, -1).some((m) => !shared(target, targets(m)).length)) {
    return reject('multi_target_ambiguous');
  }

  const after = tools.slice(tools.lastIndexOf(failedTool) + 1).filter((m) => m.status === 'completed');
  if (!after.length) return reject('tail_still_failed');
  const limit = options?.windowLimit ?? REFLECT_TRANSCRIPT_WINDOW;
  if (options?.enforceWindowTruncation !== false && messages.indexOf(failures[0]!) < messages.length - limit) {
    return { ...reject('truncated_window'), truncatedWindow: true };
  }

  const repairTools = after.filter(isEdit);
  if (repairTools.some(contradictsSuccess)) return reject('repair_failed');
  const repairs = repairTools.map(targets);
  if (repairs.some((r, i) => r.files.size > 1 || (i > 0 && !shared(repairs[0]!, r).length))) {
    return reject('multi_target_ambiguous');
  }
  if (repairs.some((r) => !r.files.size || (target.files.size > 0 && !shared(target, r).length))) {
    return reject('unrelated_success');
  }

  const lastEdit = repairTools.at(-1);
  const checks = after.slice(lastEdit ? after.lastIndexOf(lastEdit) + 1 : 0).filter(isVerification);
  if (lastEdit && !checks.length) return reject('edit_without_verification');
  for (const verifyTool of checks.reverse()) {
    const verified = targets(verifyTool);
    if (command && commandIdentity(verifyTool) !== identity) continue;
    const sharedTargets = shared(target, verified);
    if (!sharedTargets.length) continue;
    const sameCommand = [...target.commands].some((cmd) => verified.commands.has(cmd));
    // 命令失败必须由命令/检查工具命中同一命令复验；读文件、搜索、后台启动或正文提及命令名都不算。
    if (target.commands.size > 0 && (!commandCheck.test(verifyTool.toolName ?? '') || !sameCommand)) continue;
    // 明确的失败结论只影响该目标，不能跳过它继续拿更早的成功作证。
    if (contradictsSuccess(verifyTool)) {
      return { status: 'unattributable', reason: 'contradictory_result', failedTool, verifyTool, sharedTargets };
    }
    if (!lastEdit && failedTool.toolName !== verifyTool.toolName && !sameCommand) continue;
    if (!lastEdit) return { status: 'recovered', reason: 'retry_without_repair', failedTool, verifyTool };
    if (!commandCheck.test(verifyTool.toolName ?? '')) continue;
    return {
      status: 'verified', reason: 'verified_fail_fix_verify',
      failedTool, repairTools, verifyTool, sharedTargets,
    };
  }
  return reject('unrelated_success');
}
