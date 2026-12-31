#!/usr/bin/env node
// Electron 以 ELECTRON_RUN_AS_NODE=1 起 CLI 时，这个变量会被子 shell 继承，
// 把工具里 spawn 的普通 Node 进程也切进 Electron 的纯 Node 模式。先清掉再运行。
delete process.env.ELECTRON_RUN_AS_NODE;
const interruptPipe = process.env.M90_INTERRUPT_PIPE;
delete process.env.M90_INTERRUPT_PIPE;

const { runCli } = await import('./index.js');
const running = runCli(process.argv.slice(2));
const interrupt = process.platform === 'win32' && /^m90-interrupt-[a-f0-9]{32}$/.test(interruptPipe ?? '')
  ? (await import('node:net')).createConnection(`\\\\.\\pipe\\${interruptPipe}`)
  : null;
interrupt?.on('data', () => { process.emit('SIGINT'); });
interrupt?.on('error', () => {});
interrupt?.unref();
try {
  process.exitCode = await running;
} finally {
  interrupt?.destroy();
}
