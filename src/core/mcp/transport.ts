import { translate } from '../../shared/i18n/index.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { localizedValidationError } from '../errors.js';
import { wrapWindowsMcpLaunch } from './windows-job.js';

interface TransportOptions {
  signal: AbortSignal;
  timeoutMs: number;
  beforeSend(): void;
  onFailure(error: Error): void;
  onToolsChanged(): Promise<void>;
}

type StdioOptions = {
  type: 'stdio';
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  killProcessTree(pid: number): void;
};

type HttpOptions = {
  type: 'http' | 'sse';
  fetchImpl?: typeof globalThis.fetch;
  url: string;
  headers: Record<string, string>;
};

export function validateMcpUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpUrlInvalid'));
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.hash ||
    (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))) {
    throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpUrlPolicy'));
  }
  return url;
}

class ManagedStdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private child?: ChildProcessWithoutNullStreams;
  private readonly buffer = new ReadBuffer({ maxBufferSize: 4_194_304 });

  constructor(private readonly options: TransportOptions & StdioOptions) {}

  async start(): Promise<void> {
    const { cwd, beforeSend } = this.options;
    const { command, args, env } = process.platform === 'win32'
      ? wrapWindowsMcpLaunch(this.options)
      : this.options;
    beforeSend();
    const child = spawn(command, args, {
      cwd, env, detached: process.platform !== 'win32', windowsHide: true, shell: false,
    });
    this.child = child;
    child.stderr.resume();
    child.stdin.on('error', () => this.onerror?.(new Error('本地服务器输入流中断')));
    child.stdout.on('error', () => this.onerror?.(new Error('本地服务器输出流中断')));
    child.stdout.on('data', (chunk: Buffer) => {
      try {
        this.buffer.append(chunk);
        for (let message = this.buffer.readMessage(); message; message = this.buffer.readMessage()) {
          this.onmessage?.(message);
        }
      } catch {
        this.onerror?.(new Error('本地服务器返回了无效协议消息'));
      }
    });
    child.once('exit', () => { void this.close(); });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.on('error', () => {
        const error = new Error('无法启动本地服务器，请检查程序和启动参数');
        reject(error);
        this.onerror?.(error);
      });
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    this.options.beforeSend();
    const child = this.child;
    if (!child) throw new Error('本地服务器连接已关闭');
    await new Promise<void>((resolve, reject) => {
      child.stdin.write(serializeMessage(message), (error) => {
        if (error) reject(new Error('无法向本地服务器发送消息'));
        else resolve();
      });
    });
  }

  async close(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    if (child.pid) this.options.killProcessTree(child.pid);
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    this.buffer.clear();
    this.onclose?.();
  }
}

function createHttpTransport(options: TransportOptions & HttpOptions): Transport {
  const url = validateMcpUrl(options.url);
  const guardedFetch = (target: string | URL, init?: RequestInit) => {
    const resolved = validateMcpUrl(String(target));
    if (resolved.origin !== url.origin) throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpCrossOrigin'));
    options.beforeSend();
    return (options.fetchImpl ?? fetch)(resolved, { ...init, redirect: 'error', credentials: 'omit' });
  };
  const requestInit: RequestInit = { headers: options.headers };
  if (options.type === 'sse') {
    return new SSEClientTransport(url, { requestInit, fetch: guardedFetch });
  }
  return new StreamableHTTPClientTransport(url, {
    requestInit, fetch: guardedFetch, redirectPolicy: 'follow',
    reconnectionOptions: {
      maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000,
      reconnectionDelayGrowFactor: 1,
    },
  });
}

export async function connectMcp(options: TransportOptions & (StdioOptions | HttpOptions)): Promise<Client> {
  const transport = options.type === 'stdio'
    ? new ManagedStdioTransport(options)
    : createHttpTransport(options);
  const client = new Client({ name: 'jiushililu', version: '1.0' }, {
    listChanged: { tools: { onChanged: options.onToolsChanged, autoRefresh: false } },
  });
  client.onerror = () => options.onFailure(new Error('服务器连接或协议异常'));
  client.onclose = () => options.onFailure(new Error('服务器连接已断开'));
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]);
  signal.throwIfAborted();
  let abort: () => void = () => {};
  try {
    await Promise.race([
      client.connect(transport, { timeout: options.timeoutMs, signal }),
      new Promise<never>((_resolve, reject) => {
        abort = () => reject(new Error('服务器连接超时或已取消'));
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      }),
    ]);
    return client;
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
