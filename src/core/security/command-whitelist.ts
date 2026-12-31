import { evaluatePath, type PathPolicyConfig } from './path-guard.js';

/**
 * smart 档的「只读命令」白名单。
 *
 * 为什么需要它：smart 此前只对写入做分层，命令一律逐次审批，导致 pwd/ls/git status
 * 这类最高频的只读动作每次都要点，smart 体感等同「变更前确认」。
 *
 * 安全边界（必须整体成立才放行）：
 * 1. 只认单条命令，不接受任何 shell 解释面：管道 / 串联 / 重定向 / 命令替换 / 引号 /
 *    反斜杠 / 换行一律拒绝（Windows 上命令经 cmd.exe /c 执行，这些字符会改变语义）。
 * 2. 每个非选项参数按真实路径过同一套 path-guard：跨工作区、受保护路径、Vault、
 *    危险路径语法（`..`、`~`、盘符、URL 形态）全部拒绝；符号链接越界也会被 canonical 校验拦下。
 * 3. 只允许固定的只读命令与 git 只读子命令；解释器、包管理器、任意可执行一律不在名单内。
 *
 * 已知边界：这是「命令名 + 参数形态」的白名单，不是 OS 沙箱。命令本身仍以当前用户身份
 * 运行（M8 才做隔离）；白名单只降低误触，不承诺防住刻意构造的合法参数滥用。
 */
const READONLY_COMMANDS = new Set([
  'pwd',
  'ls',
  'dir',
  'cat',
  'type',
  'head',
  'tail',
  'wc',
  'cygpath',
  'where',
  'which',
  'whoami',
  'hostname',
]);

/** 这些命令只允许裸调用；带参数可能改变行为（如 date -s 设置系统时间）。 */
const NO_ARG_COMMANDS = new Set(['pwd', 'whoami', 'hostname']);

const GIT_READONLY_SUBCOMMANDS = new Set([
  'status',
  'log',
  'diff',
  'show',
  'rev-parse',
  'ls-files',
]);

/** 单个词只允许安全字符：不含空格、引号、shell 元字符、盘符冒号、百分号与环境变量形态。 */
const SAFE_TOKEN = /^[A-Za-z0-9_./=@+~-]+$/;

export interface SmartCommandContext {
  workspaceRoot: string;
  policy?: PathPolicyConfig;
}

export function isSmartReadonlyCommand(
  command: string,
  context: SmartCommandContext,
): boolean {
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > 4000) {
    return false;
  }
  // shell 解释面：命令经 cmd.exe /c 执行，这些字符会让「看到的命令」不等于「实际执行」。
  if (/[;&|<>$`"'\\\n\r]/.test(trimmed)) {
    return false;
  }
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || !tokens.every((token) => SAFE_TOKEN.test(token))) {
    return false;
  }

  const executable = tokens[0]!.toLowerCase();
  if (executable === 'git') {
    const subcommand = tokens[1]?.toLowerCase();
    if (subcommand === undefined) {
      return false;
    }
    // git --version / --help 是纯阅读；其它 -- 顶层开关不放行。
    if (subcommand.startsWith('--')) {
      return subcommand === '--version' || subcommand === '--help';
    }
    if (!GIT_READONLY_SUBCOMMANDS.has(subcommand)) {
      return false;
    }
    return pathTokensAllowed(tokens.slice(2), context);
  }

  if (!READONLY_COMMANDS.has(executable)) {
    return false;
  }
  if (NO_ARG_COMMANDS.has(executable)) {
    return tokens.length === 1;
  }
  return pathTokensAllowed(tokens.slice(1), context);
}

/** 禁止出现在只读白名单中的危险选项前缀（可写盘、执行外部程序或篡改 git 工作树/配置）。 */
const FORBIDDEN_OPTION_RE =
  /^-(?:-output|-ext-diff|-textconv|-git-dir|-work-tree|-exec|-config|-upload-pack|-receive-pack|o|c|C)(?:=|$)/i;

/** 非选项参数逐一过路径守卫；选项本身校验危险开关与 `=` 右侧可能携带的路径。 */
function pathTokensAllowed(tokens: readonly string[], context: SmartCommandContext): boolean {
  for (const token of tokens) {
    if (token.startsWith('-')) {
      if (FORBIDDEN_OPTION_RE.test(token)) {
        return false;
      }
      const eqIdx = token.indexOf('=');
      if (eqIdx >= 0) {
        const rhs = token.slice(eqIdx + 1);
        if (!rhs) {
          return false;
        }
        // 若 `=` 右侧带有路径分隔符、相对跳转或主目录符号，必须通过路径守卫校验
        if (rhs.includes('/') || rhs.includes('..') || rhs.startsWith('~') || rhs.startsWith('.')) {
          const rhsEval = evaluatePath(rhs, context.workspaceRoot, context.policy);
          if (
            !rhsEval.ok ||
            rhsEval.isCrossWorkspace ||
            rhsEval.isProtectedPath ||
            rhsEval.isVaultPath
          ) {
            return false;
          }
        }
      }
      continue;
    }
    // cmd 的单字母开关写作 /b、/s；POSIX 路径不以「/单字母」形态出现，按开关跳过。
    if (/^\/[A-Za-z]$/.test(token)) {
      continue;
    }
    const evaluation = evaluatePath(token, context.workspaceRoot, context.policy);
    if (
      !evaluation.ok ||
      evaluation.isCrossWorkspace ||
      evaluation.isProtectedPath ||
      evaluation.isVaultPath
    ) {
      return false;
    }
  }
  return true;
}