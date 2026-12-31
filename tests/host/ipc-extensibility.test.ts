import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, vi } from 'vitest';
import { createDefaultSkillsConfig, SKILLS_CONFIG_APP_STATE_KEY } from '../../src/core/skills/skill-registry.js';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import { hookTestInputSchema, pluginInvokeInputSchema, pluginSaveConfigInputSchema } from '../../src/host/ipc-schemas.js';
import { attachSkillIpcToService } from '../../src/host/ipc-router.js';
import type { CommandsOverviewSnapshot, HookEntry, HooksOverviewSnapshot, ResolveSlashCommandResult, SkillDetail, SkillEntry, SkillsOverviewSnapshot, SlashCommandDetail, SlashCommandEntry } from '../../src/shared/contracts.js';
import { createIpcTestHarness } from './ipc-test-harness.js';

test('插件参数、配置与钩子样例的 IPC 校验接受合法输入并拒绝越限', () => {
  const base = { pluginId: 'sample', method: 'run' };
  assert.equal(pluginInvokeInputSchema.safeParse({ ...base, args: { text: '正常' } }).success, true);
  assert.equal(pluginInvokeInputSchema.safeParse({ ...base, args: '中'.repeat(350_000) }).success, false);
  assert.equal(pluginInvokeInputSchema.safeParse({ ...base, method: 'transcribePcm', args: { samples: Array(50_000).fill(0) } }).success, true);
  const values = Object.fromEntries(Array.from({ length: 1025 }, (_, i) => [`k${i}`, i]));
  assert.equal(pluginSaveConfigInputSchema.safeParse({ pluginId: base.pluginId, values: { enabled: true } }).success, true);
  assert.equal(pluginSaveConfigInputSchema.safeParse({ pluginId: base.pluginId, values }).success, false);
  const sampleArgs = Array.from({ length: 33 }).reduce<unknown>((value) => [value], '深层');
  const draft = { name: '检查', event: 'PreToolUse', kind: 'prompt', prompt: '检查' };
  assert.equal(hookTestInputSchema.safeParse({ draft, sampleArgs: { message: '浅层' } }).success, true);
  assert.equal(hookTestInputSchema.safeParse({ draft, sampleArgs: { message: sampleArgs } }).success, false);
});

test('技能 IPC 使用注册时的会话绑定并保留严格挂载校验', async () => {
  const h = createIpcTestHarness();
  try {
    assert.equal(h.runtime.getAppInfo().isTestMode, true);
    const initialConfig = createDefaultSkillsConfig();
    initialConfig.autoDiscoverExternal.globalAgents = false;
    h.runtime.storage.setAppState(SKILLS_CONFIG_APP_STATE_KEY, initialConfig);
    const workspaceRoot = h.runtime.layout.defaultWorkspaceDir;
    const slug = 'isolated-ipc-skill';
    const skillFile = path.join(workspaceRoot, '.jiushililu', 'skills', slug, 'SKILL.md');
    assert.equal(fs.existsSync(skillFile), false);

    const lateOverview = vi.fn(h.runtime.skillIpc.listOverview);
    attachSkillIpcToService(h.runtime.service, { ...h.runtime.skillIpc, listOverview: lateOverview });
    const overview = await h.invoke<SkillsOverviewSnapshot>(IPC_CHANNELS.SKILL_LIST_OVERVIEW);
    assert.ok(overview.ok);
    assert.equal(overview.data.workspaceRoot, null);
    assert.ok(!overview.data.skills.some(entry => entry.slug === slug));
    assert.equal(lateOverview.mock.calls.length, 0);

    const body = '这是隔离技能正文。';
    const saved = await h.invoke<SkillEntry>(IPC_CHANNELS.SKILL_SAVE, {
      slug, name: '隔离技能', description: '验证技能的真实存取',
      body, scope: 'project', workspaceRoot, tags: ['验收'],
    });
    assert.ok(saved.ok);
    assert.equal(saved.data.id, `project:${slug}`);
    assert.ok(saved.data.filePath);
    assert.equal(fs.realpathSync(saved.data.filePath), fs.realpathSync(skillFile));
    assert.ok(fs.readFileSync(skillFile, 'utf8').includes(body));

    const detailInput = { skillId: saved.data.id, workspaceRoot };
    const detail = await h.invoke<SkillDetail | null>(IPC_CHANNELS.SKILL_READ_CONTENT, detailInput);
    assert.ok(detail.ok);
    assert.equal(detail.data?.body, body);
    assert.deepEqual(detail.data?.entry.tags, ['验收']);

    const mount = {
      id: 'isolated-mount', dirPath: fs.mkdtempSync(path.join(workspaceRoot, 'mount-')),
      enabled: false, indexMode: 'on-demand', addedAt: '2026-01-01T00:00:00.000Z',
    };
    const rejected = await h.invoke(IPC_CHANNELS.SKILL_UPDATE_CONFIG, {
      workspaceRoot, mounts: [{ ...mount, unexpected: true }],
    });
    assert.ok(!rejected.ok);
    assert.equal(rejected.error.code, 'VALIDATION_ERROR');
    assert.deepEqual(h.runtime.storage.getAppState(SKILLS_CONFIG_APP_STATE_KEY), initialConfig);

    const updated = await h.invoke<SkillsOverviewSnapshot>(IPC_CHANNELS.SKILL_UPDATE_CONFIG, {
      workspaceRoot, mounts: [mount], disabledSkillIds: [saved.data.id],
    });
    assert.ok(updated.ok);
    assert.equal(updated.data.workspaceRoot, workspaceRoot);
    assert.deepEqual(updated.data.config.mounts, [mount]);
    assert.equal(updated.data.skills.find(entry => entry.id === saved.data.id)?.enabled, false);
    assert.deepEqual(h.runtime.storage.getAppState(SKILLS_CONFIG_APP_STATE_KEY), updated.data.config);

    const deleted = await h.invoke(IPC_CHANNELS.SKILL_DELETE, { slug, scope: 'project', workspaceRoot });
    assert.deepEqual(deleted, { ok: true, data: { deleted: true } });
    assert.equal(fs.existsSync(skillFile), false);
    assert.deepEqual(await h.invoke(IPC_CHANNELS.SKILL_READ_CONTENT, detailInput), { ok: true, data: null });
  } finally {
    h.cleanup();
  }
});

test('技能 IPC 缺少会话绑定时先校验参数，再报告服务不可用', async () => {
  const h = createIpcTestHarness({ withoutServiceBindings: true });
  try {
    const channel = IPC_CHANNELS.SKILL_LIST_OVERVIEW;
    const invalid = await h.invoke(channel, { workspaceRoot: 42 });
    assert.ok(!invalid.ok);
    assert.equal(invalid.error.code, 'VALIDATION_ERROR');
    const unavailable = await h.invoke(channel, { workspaceRoot: null });
    assert.ok(!unavailable.ok);
    assert.equal(unavailable.error.code, 'UNSUPPORTED');
    assert.match(unavailable.error.message, /当前桌面应用未提供技能服务/);
  } finally {
    h.cleanup();
  }
});

test('命令 IPC 从已绑定宿主保存、列举并解析自定义命令', async () => {
  const h = createIpcTestHarness();
  try {
    const command = 'ipc-command-check';
    const slashText = `/${command}`;
    const commandFile = path.join(h.runtime.layout.baseDataDir, 'commands', `${command}.md`);
    assert.equal(h.runtime.getAppInfo().isTestMode, true);
    assert.equal(fs.existsSync(commandFile), false);
    const empty = await h.invoke<CommandsOverviewSnapshot>(IPC_CHANNELS.COMMAND_LIST_OVERVIEW);
    assert.ok(empty.ok);
    assert.equal(empty.data.workspaceRoot, null);
    assert.ok(!empty.data.commands.some(entry => entry.command === command));

    const body = '这是隔离 IPC 命令正文。';
    const saved = await h.invoke<SlashCommandEntry>(IPC_CHANNELS.COMMAND_SAVE, {
      command: slashText, description: '隔离命令', body, scope: 'global',
    });
    assert.ok(saved.ok);
    assert.equal(saved.data.command, command);
    assert.ok(saved.data.filePath);
    assert.equal(fs.realpathSync(saved.data.filePath), fs.realpathSync(commandFile));
    assert.ok(fs.readFileSync(commandFile, 'utf8').includes(body));

    const payload = { commandId: saved.data.id, workspaceRoot: null };
    const reads = await h.invoke<SlashCommandDetail | null>(IPC_CHANNELS.COMMAND_READ_CONTENT, payload);
    assert.ok(reads.ok);
    assert.equal(reads.data?.body, body);
    const workspaceRoot = h.runtime.layout.defaultWorkspaceDir;
    const listed = await h.invoke<CommandsOverviewSnapshot>(IPC_CHANNELS.COMMAND_LIST_OVERVIEW, { workspaceRoot });
    assert.ok(listed.ok);
    assert.equal(listed.data.workspaceRoot, workspaceRoot);
    assert.equal(listed.data.commands.find(entry => entry.id === saved.data.id)?.command, command);

    const resolved = await h.invoke<ResolveSlashCommandResult>(IPC_CHANNELS.COMMAND_RESOLVE, { text: slashText });
    assert.ok(resolved.ok);
    assert.ok(resolved.data.matched && resolved.data.kind === 'prompt');
    assert.equal(resolved.data.expandedPrompt, body);

    const disabled = await h.invoke<CommandsOverviewSnapshot>(IPC_CHANNELS.COMMAND_UPDATE_CONFIG, {
      disabledCommandIds: [saved.data.id], workspaceRoot: null,
    });
    assert.ok(disabled.ok);
    assert.equal(disabled.data.workspaceRoot, null);
    assert.equal(disabled.data.commands.find(entry => entry.id === saved.data.id)?.enabled, false);
    assert.deepEqual(await h.invoke(IPC_CHANNELS.COMMAND_RESOLVE, { text: slashText }), {
      ok: true, data: { matched: false },
    });

    const deleted = await h.invoke(IPC_CHANNELS.COMMAND_DELETE, { command, scope: 'global' });
    assert.deepEqual(deleted, { ok: true, data: { deleted: true } });
    assert.equal(fs.existsSync(commandFile), false);
    assert.deepEqual(await h.invoke(IPC_CHANNELS.COMMAND_READ_CONTENT, payload), { ok: true, data: null });
  } finally {
    h.cleanup();
  }
});

test('命令 IPC 未绑定宿主时先校验输入再报告能力缺失', async () => {
  const h = createIpcTestHarness({ withoutServiceBindings: true });
  try {
    const channel = IPC_CHANNELS.COMMAND_LIST_OVERVIEW;
    const invalid = await h.invoke(channel, { workspaceRoot: 42 });
    assert.ok(!invalid.ok);
    assert.equal(invalid.error.code, 'VALIDATION_ERROR');
    const unavailable = await h.invoke(channel, { workspaceRoot: null });
    assert.ok(!unavailable.ok);
    assert.equal(unavailable.error.code, 'UNSUPPORTED');
    assert.match(unavailable.error.message, /当前桌面应用未提供命令服务/);
  } finally {
    h.cleanup();
  }
});

test('命令 IPC 等待已绑定宿主的异步解析完成才回执', async () => {
  const h = createIpcTestHarness();
  const actions = h.runtime.commandIpc;
  const resolve = actions.resolve.bind(actions);
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  const spy = vi.spyOn(actions, 'resolve').mockImplementationOnce(async input => {
    await gate;
    return resolve(input);
  });
  try {
    const input = { text: '/ipc-missing-command', workspaceRoot: null };
    let settled = false;
    const pending = h.invoke(IPC_CHANNELS.COMMAND_RESOLVE, input).then(receipt => {
      settled = true;
      return receipt;
    });
    try {
      await new Promise<void>(done => setImmediate(done));
      assert.deepEqual(spy.mock.calls, [[input]]);
      assert.equal(settled, false, '解析未完成时不能回执');
    } finally {
      release();
      await pending;
    }
    assert.deepEqual(await pending, { ok: true, data: { matched: false } });
  } finally {
    spy.mockRestore();
    h.cleanup();
  }
});

test('钩子 IPC 通过会话绑定保存和移除隔离钩子', async () => {
  const h = createIpcTestHarness();
  try {
    const workspaceRoot = h.runtime.layout.defaultWorkspaceDir;
    const hookFile = path.join(h.runtime.layout.baseDataDir, 'hooks', 'hooks.json');
    const request = {
      name: '隔离钩子', event: 'PreToolUse', kind: 'prompt',
      prompt: '隔离钩子正文', scope: 'global', enabled: false,
    };
    assert.equal(h.runtime.getAppInfo().isTestMode, true);
    const initial = await h.invoke<HooksOverviewSnapshot>(IPC_CHANNELS.HOOK_LIST_OVERVIEW, { workspaceRoot });
    assert.ok(initial.ok);
    assert.equal(initial.data.workspaceRoot, workspaceRoot);
    assert.ok(!initial.data.hooks.some(entry => entry.name === request.name));
    assert.equal(fs.existsSync(hookFile), false);

    const invalid = await h.invoke(IPC_CHANNELS.HOOK_SAVE, { ...request, prompt: '' });
    assert.ok(!invalid.ok);
    assert.equal(invalid.error.code, 'VALIDATION_ERROR');
    assert.equal(fs.existsSync(hookFile), false);

    const saved = await h.invoke<HookEntry>(IPC_CHANNELS.HOOK_SAVE, request);
    assert.ok(saved.ok);
    assert.equal(saved.data.enabled, false);
    assert.ok(saved.data.filePath);
    assert.equal(fs.realpathSync(saved.data.filePath), fs.realpathSync(hookFile));
    assert.ok(fs.readFileSync(hookFile, 'utf8').includes(saved.data.id));
    const listed = await h.invoke<HooksOverviewSnapshot>(IPC_CHANNELS.HOOK_LIST_OVERVIEW);
    assert.ok(listed.ok);
    assert.equal(listed.data.workspaceRoot, null);
    assert.equal(listed.data.hooks.find(entry => entry.id === saved.data.id)?.prompt, request.prompt);

    const discover = !initial.data.config.autoDiscoverExternal.projectClaudeHooks;
    const updated = await h.invoke<HooksOverviewSnapshot>(IPC_CHANNELS.HOOK_UPDATE_CONFIG, {
      autoDiscoverExternal: { projectClaudeHooks: discover }, workspaceRoot,
    });
    assert.ok(updated.ok);
    assert.equal(updated.data.config.autoDiscoverExternal.projectClaudeHooks, discover);
    assert.equal(updated.data.workspaceRoot, workspaceRoot);
    const trust = await h.invoke(IPC_CHANNELS.HOOK_SET_TRUST, {
      filePath: path.join(workspaceRoot, 'missing-hooks.json'), sha256: '0'.repeat(64), trusted: false, workspaceRoot,
    });
    assert.ok(!trust.ok);
    assert.equal(trust.error.code, 'VALIDATION_ERROR');
    assert.match(trust.error.message, /候选清单/);

    const removed = await h.invoke(IPC_CHANNELS.HOOK_DELETE, { id: saved.data.id, scope: 'global' });
    assert.deepEqual(removed, { ok: true, data: { deleted: true } });
    assert.ok(!fs.readFileSync(hookFile, 'utf8').includes(saved.data.id));
    const missing = await h.invoke(IPC_CHANNELS.HOOK_TEST, { hookId: saved.data.id });
    assert.ok(!missing.ok);
    assert.equal(missing.error.code, 'VALIDATION_ERROR');
    assert.match(missing.error.message, /未找到钩子/);
    const cleared = await h.invoke<HooksOverviewSnapshot>(IPC_CHANNELS.HOOK_CLEAR_LOGS);
    assert.ok(cleared.ok);
    assert.equal(cleared.data.workspaceRoot, null);
    assert.deepEqual(cleared.data.recentLogs, []);
    assert.ok(!cleared.data.hooks.some(entry => entry.id === saved.data.id));
  } finally {
    h.cleanup();
  }
});

test('钩子 IPC 优先使用显式配置，并在交给宿主前校验输入', async () => {
  const requestedWorkspaces: Array<string | null | undefined> = [];
  const h = createIpcTestHarness({
    hooks: runtime => ({
      ...runtime.hookIpc,
      listOverview(workspaceRoot) {
        requestedWorkspaces.push(workspaceRoot);
        return runtime.hookIpc.listOverview(workspaceRoot);
      },
    }),
  });
  try {
    const channel = IPC_CHANNELS.HOOK_LIST_OVERVIEW;
    const invalid = await h.invoke(channel, { workspaceRoot: 42 });
    assert.ok(!invalid.ok);
    assert.equal(invalid.error.code, 'VALIDATION_ERROR');
    assert.deepEqual(requestedWorkspaces, []);
    const valid = await h.invoke<HooksOverviewSnapshot>(channel);
    assert.ok(valid.ok);
    assert.equal(valid.data.workspaceRoot, null);
    assert.deepEqual(requestedWorkspaces, [null]);
  } finally {
    h.cleanup();
  }
});

test('钩子 IPC 未绑定宿主时仍返回已登记通道的能力缺失回执', async () => {
  const h = createIpcTestHarness({ withoutServiceBindings: true });
  try {
    const result = await h.invoke(IPC_CHANNELS.HOOK_LIST_OVERVIEW);
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'UNSUPPORTED');
    assert.match(result.error.message, /当前桌面应用未提供钩子服务/);
  } finally {
    h.cleanup();
  }
});

test('MCP 管理通道严格拒绝额外字段和未登记工作区', async () => {
  const { cleanup, invoke, runtime } = createIpcTestHarness();
  try {
    const json = JSON.stringify({ mcpServers: { sample: { command: 'node' } } });
    const invalid = [
      [IPC_CHANNELS.MCP_LIST_OVERVIEW, {}],
      [IPC_CHANNELS.MCP_PREVIEW_CONFIG, { json }],
      [IPC_CHANNELS.MCP_SAVE_CONFIG, { json }],
      [IPC_CHANNELS.MCP_SET_ENABLED, { id: 'sample', enabled: true }],
      [IPC_CHANNELS.MCP_DELETE_SERVER, { id: 'sample' }],
      [IPC_CHANNELS.MCP_SET_PROJECT_TRUST, { workspaceRoot: runtime.layout.baseDataDir,
        path: 'test', sha256: 'a'.repeat(64), trusted: true }],
      [IPC_CHANNELS.MCP_PROBE, { id: 'sample' }],
    ] as const;
    for (const [channel, payload] of invalid) {
      const rejected = await invoke(channel, { ...payload, unexpected: 'do not log me' });
      assert.equal(rejected.ok, false, channel);
      if (!rejected.ok) {
        assert.equal(rejected.error.code, 'VALIDATION_ERROR');
        assert.ok(!JSON.stringify(rejected).includes('do not log me'));
      }
    }
    const unknownRoot = await invoke(IPC_CHANNELS.MCP_LIST_OVERVIEW, { workspaceRoot: runtime.layout.baseDataDir });
    assert.equal(unknownRoot.ok, false);
    assert.equal((await invoke(IPC_CHANNELS.MCP_PREVIEW_CONFIG, { json })).ok, true);
    const saved = await invoke(IPC_CHANNELS.MCP_SAVE_CONFIG, { json });
    assert.equal(saved.ok, true);
    assert.equal(runtime.mcpManager.listOverview().servers[0]?.name, 'sample');
  } finally {
    cleanup();
  }
});

test('Skill / Command / Hook / SubagentProfile 拒绝未登记工作区与受保护挂载路径', async () => {
  const h = createIpcTestHarness({ useRuntimePathPolicy: true });
  const rogueDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-unregistered-ws-'));
  try {
    const protectedRoot = h.runtime.layout.storageDir;

    for (const badRoot of [rogueDir, protectedRoot]) {
      const skillRes = await h.invoke(IPC_CHANNELS.SKILL_LIST_OVERVIEW, { workspaceRoot: badRoot });
      assert.equal(skillRes.ok, false, `SKILL_LIST_OVERVIEW 应拒绝 ${badRoot}`);
      if (!skillRes.ok) assert.equal(skillRes.error.code, 'VALIDATION_ERROR');

      const cmdRes = await h.invoke(IPC_CHANNELS.COMMAND_SAVE, {
        command: 'rogue-cmd',
        description: '不应落盘',
        body: 'body',
        scope: 'project',
        workspaceRoot: badRoot,
      });
      assert.equal(cmdRes.ok, false, `COMMAND_SAVE 应拒绝 ${badRoot}`);
      if (!cmdRes.ok) assert.equal(cmdRes.error.code, 'VALIDATION_ERROR');

      const hookRes = await h.invoke(IPC_CHANNELS.HOOK_SAVE, {
        name: 'rogue-hook',
        event: 'PreToolUse',
        kind: 'prompt',
        prompt: 'deny',
        scope: 'project',
        workspaceRoot: badRoot,
      });
      assert.equal(hookRes.ok, false, `HOOK_SAVE 应拒绝 ${badRoot}`);
      if (!hookRes.ok) assert.equal(hookRes.error.code, 'VALIDATION_ERROR');

      const subListRes = await h.invoke(IPC_CHANNELS.SUBAGENT_LIST_PROFILES, { workspaceRoot: badRoot });
      assert.equal(subListRes.ok, false, `SUBAGENT_LIST_PROFILES 应拒绝 ${badRoot}`);
      if (!subListRes.ok) assert.equal(subListRes.error.code, 'VALIDATION_ERROR');

      const subSaveRes = await h.invoke(IPC_CHANNELS.SUBAGENT_SAVE_PROFILE, {
        slug: 'rogue-sub',
        name: '未授权专员',
        description: '不应落盘',
        systemPrompt: 'deny',
        scope: 'project',
        workspaceRoot: badRoot,
      });
      assert.equal(subSaveRes.ok, false, `SUBAGENT_SAVE_PROFILE 应拒绝 ${badRoot}`);
      if (!subSaveRes.ok) assert.equal(subSaveRes.error.code, 'VALIDATION_ERROR');

      const subDelRes = await h.invoke(IPC_CHANNELS.SUBAGENT_DELETE_PROFILE, {
        slug: 'rogue-sub',
        scope: 'project',
        workspaceRoot: badRoot,
      });
      assert.equal(subDelRes.ok, false, `SUBAGENT_DELETE_PROFILE 应拒绝 ${badRoot}`);
      if (!subDelRes.ok) assert.equal(subDelRes.error.code, 'VALIDATION_ERROR');
    }

    assert.equal(fs.existsSync(path.join(rogueDir, '.jiushililu')), false);

    // SKILL_UPDATE_CONFIG 拒绝受保护目录作为 mount（防止借技能扫描读取应用存储/Vault）
    const protectedMount = await h.invoke(IPC_CHANNELS.SKILL_UPDATE_CONFIG, {
      mounts: [{
        id: 'bad-mount',
        dirPath: protectedRoot,
        enabled: true,
        indexMode: 'on-demand',
        addedAt: '2026-01-01T00:00:00.000Z',
      }],
    });
    assert.equal(protectedMount.ok, false);
    if (!protectedMount.ok) {
      assert.equal(protectedMount.error.code, 'VALIDATION_ERROR');
      assert.match(protectedMount.error.message, /受保护路径/);
    }
  } finally {
    h.cleanup();
    fs.rmSync(rogueDir, { recursive: true, force: true });
  }
});
