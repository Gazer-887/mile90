import { validationError } from '../core/errors.js';
import { EnvCredentialPort } from '../host/credential-cli.js';

/**
 * `m90 auth status|set|delete` 的独立实现。
 *
 * 凭证只写系统凭据库/主存储，任何路径都不回显明文；非交互 set 必须走
 * `--key-stdin`（管道），交互式 set 用隐藏回显读取。输出只报「已配置/未配置」。
 */

export interface AuthCommandIo {
  stdout(text: string): void;
  stderr(text: string): void;
  isTTY: boolean;
}

export interface AuthCommandService {
  hasProviderKey(providerId: string): Promise<{ hasKey: boolean }>;
  listProviderConfigs(): Promise<Array<{ id: string; hasApiKey: boolean }>>;
  setProviderKey(input: { providerId: string; apiKey: string }): Promise<unknown>;
  deleteProviderKey(providerId: string): Promise<unknown>;
}

export interface AuthCommandContext {
  io: AuthCommandIo;
  env: NodeJS.ProcessEnv;
  service: AuthCommandService;
  /** 从标准输入读取（测试可注入；缺省由调用方提供 fd 0 读取）。 */
  readStdin: () => Promise<string>;
  keyStdin: boolean;
}

/** TTY 下隐藏回显读取密钥；Ctrl+C 取消。 */
function promptHiddenSecret(question: string): Promise<string> {
  const stdin = process.stdin as NodeJS.ReadStream & {
    isRaw?: boolean;
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => void;
  };
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    return Promise.reject(
      validationError('当前终端不支持隐藏输入，请改用 --key-stdin 从标准输入提供 API Key'),
    );
  }
  process.stderr.write(question);
  return new Promise<string>((resolve, reject) => {
    let value = '';
    const wasRaw = Boolean(stdin.isRaw);
    const cleanup = (): void => {
      stdin.off('data', onData);
      try {
        stdin.setRawMode?.(wasRaw);
      } catch {
        // 恢复原始终端模式失败不影响已经读到的内容
      }
      stdin.pause();
    };
    const onData = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          process.stderr.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          process.stderr.write('\n');
          reject(new Error('已取消输入'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            process.stderr.write('\b \b');
          }
          continue;
        }
        value += ch;
        process.stderr.write('*');
      }
    };
    stdin.setRawMode?.(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    stdin.on('data', onData);
  });
}

export async function runAuthCommand(
  positionals: readonly string[],
  context: AuthCommandContext,
): Promise<number> {
  const { io, env, service } = context;
  const sub = positionals[0]?.trim();
  const providerId = positionals[1]?.trim();
  if (sub !== 'status' && sub !== 'set' && sub !== 'delete') {
    io.stderr('auth 支持 status | set | delete，例如：m90 auth status\n');
    return 2;
  }

  if (sub === 'status') {
    if (providerId) {
      const status = await service.hasProviderKey(providerId);
      io.stdout(`${providerId}\t${status.hasKey ? '已配置' : '未配置'}\n`);
      return 0;
    }
    const configs = await service.listProviderConfigs();
    if (configs.length === 0) {
      const envName = new EnvCredentialPort(env).getEnvVarName('deepseek');
      io.stdout(
        env[envName]?.trim()
          ? `deepseek\t已配置（环境变量 ${envName}）\n`
          : '暂无供应商配置。\n',
      );
      return 0;
    }
    for (const config of configs) {
      io.stdout(`${config.id}\t${config.hasApiKey ? '已配置' : '未配置'}\n`);
    }
    return 0;
  }

  if (!providerId) {
    io.stderr(`auth ${sub} 需要提供 <provider>，例如：m90 auth ${sub} deepseek\n`);
    return 2;
  }

  if (sub === 'set') {
    let apiKey: string;
    if (context.keyStdin) {
      apiKey = (await context.readStdin()).trim();
      if (!apiKey) {
        io.stderr('标准输入中没有读到 API Key。\n');
        return 2;
      }
    } else if (io.isTTY) {
      try {
        apiKey = (
          await promptHiddenSecret(`请输入 ${providerId} 的 API Key（不回显，回车确认）：`)
        ).trim();
      } catch (err) {
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
      if (!apiKey) {
        io.stderr('API Key 不能为空。\n');
        return 2;
      }
    } else {
      io.stderr('非交互环境下请使用 --key-stdin 从标准输入提供 API Key。\n');
      return 2;
    }
    await service.setProviderKey({ providerId, apiKey });
    io.stdout(`已保存 ${providerId} 的凭证（不回显明文）。\n`);
    return 0;
  }

  await service.deleteProviderKey(providerId);
  io.stdout(`已删除 ${providerId} 的凭证。\n`);
  const envName = new EnvCredentialPort(env).getEnvVarName(providerId);
  if (env[envName]?.trim()) {
    io.stderr(`注意：环境变量 ${envName} 仍然存在，运行时会优先使用它。\n`);
  }
  return 0;
}