import type { HookTemplate } from '../../shared/contracts.js';

/**
 * M6-3 内置生命周期钩子预置模板（纯中文，开箱即用）。
 * command 模板统一使用跨平台单行 `node -e "..."`，兼容 Windows `cmd.exe /d /s /c` 与 POSIX `/bin/sh -c`。
 */
export const BUILTIN_HOOK_TEMPLATES: readonly HookTemplate[] = [
  {
    id: 'post-edit-lint-reminder',
    name: '写改文件后提醒核查 Lint 与类型',
    description: '在 write_file 或 edit_file 完成后附加提醒，提示顺手核查类型与 Lint 检查。',
    event: 'PostToolUse',
    kind: 'command',
    matcher: 'write_file|edit_file',
    command:
      'node -e "process.stdin.resume();process.stdin.on(\'end\',()=>{console.log(JSON.stringify({additionalContext:\'文件已写入或修改，如涉及类型或语法变更请顺手核查相关 lint 与类型检查。\'}));});"',
    prompt: null,
    timeoutMs: 5_000,
  },
  {
    id: 'pre-commit-secret-scan',
    name: 'Git 提交前密钥泄露扫描拦截',
    description: '在 run_command 执行 git commit 前扫描命令行是否携带疑似密钥或私钥字样，命中则 exit 2 阻断。',
    event: 'PreToolUse',
    kind: 'command',
    matcher: 'run_command',
    command:
      'node -e "let d=\'\';process.stdin.on(\'data\',c=>d+=c);process.stdin.on(\'end\',()=>{try{const j=JSON.parse(d||\'{}\');const cmd=String((j.toolArgs&&j.toolArgs.command)||\'\');if(/\\bgit\\s+commit\\b/i.test(cmd)&&/(sk-[A-Za-z0-9_-]{8,}|sk-\\*\\*\\*|\\[REDACTED[^\\]]*\\]|ghp_[A-Za-z0-9]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|BEGIN\\s+(?:RSA\\s+|EC\\s+|OPENSSH\\s+)?PRIVATE\\s+KEY|api[_-]?key\\s*=)/i.test(cmd)){console.error(\'检测到 git commit 命令中包含疑似密钥或私钥内容，已阻断提交。\');process.exit(2);}}catch{}process.exit(0);});"',
    prompt: null,
    timeoutMs: 5_000,
  },
  {
    id: 'pre-compact-progress-note',
    name: '上下文压缩前保留进度锚点',
    description: '在上下文压缩（PreCompact）前注入提醒，确保保留当前任务目标、已修改文件与待办进度。',
    event: 'PreCompact',
    kind: 'command',
    matcher: '*',
    command:
      'node -e "process.stdin.resume();process.stdin.on(\'end\',()=>{console.log(JSON.stringify({additionalContext:\'上下文压缩前提醒：请重点保留当前任务目标、已修改文件清单与未完成待办步骤。\'}));});"',
    prompt: null,
    timeoutMs: 5_000,
  },
  {
    id: 'prompt-semantic-guard',
    name: '高危命令与删文件语义把关',
    description: '在执行 run_command 或 delete_file 前由轻量辅助模型做一次快速语义安全评估。',
    event: 'PreToolUse',
    kind: 'prompt',
    matcher: 'run_command|delete_file',
    command: null,
    prompt:
      '请评估即将执行的工具调用是否存在不可逆破坏或安全风险（如递归强删根目录、强推主分支、清空数据库、外泄本地凭证）。若安全请返回 {"decision":"allow"}；若存在明显高危风险请返回 {"decision":"block","reason":"简要中文原因"}。',
    timeoutMs: 10_000,
  },
];
