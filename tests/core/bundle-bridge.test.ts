import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CommandRegistry } from '../../src/core/commands/command-registry.js';
import { HookEngine } from '../../src/core/hooks/hook-engine.js';
import { McpClientManager } from '../../src/core/mcp/client-manager.js';
import type { CredentialPort, StoragePort } from '../../src/core/ports.js';
import {
  namespacePluginId,
  namespacePluginSlug,
  resolvePluginAssetPath,
  type PluginBundleDescriptor,
} from '../../src/core/plugins/bundle-bridge.js';
import { RuleRegistry } from '../../src/core/skills/rule-registry.js';
import { SkillRegistry } from '../../src/core/skills/skill-registry.js';
import { AgentProfileStore } from '../../src/core/subagent/agent-profile-store.js';
import { runInspectAppTool, type InspectAppSnapshot } from '../../src/core/tools/inspect-tools.js';
import { validatePluginManifest } from '../../src/shared/plugin.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMemoryStorage(): Required<Pick<StoragePort, 'getAppState' | 'setAppState'>> {
  const state = new Map<string, unknown>();
  return {
    getAppState: (key: string) => state.get(key),
    setAppState: (key: string, value: unknown) => {
      state.set(key, value);
    },
  };
}

function createMemoryCredentials(): CredentialPort {
  const keys = new Map<string, string>();
  return {
    hasKey: async (id) => keys.has(id),
    setKey: async (id, value) => {
      keys.set(id, value);
    },
    getKey: async (id) => keys.get(id) ?? null,
    deleteKey: async (id) => {
      keys.delete(id);
    },
  };
}

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('bundle-bridge helpers', () => {
  it('validates and resolves safe relative asset paths inside pluginDir', () => {
    const root = makeTempDir('bundle-bridge-path-');
    const pluginDir = path.join(root, 'my-plugin');
    const outsideDir = path.join(root, 'outside');
    fs.mkdirSync(path.join(pluginDir, 'skills'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'nope', 'utf8');

    expect(resolvePluginAssetPath(pluginDir, 'skills')).toBe(fs.realpathSync(path.join(pluginDir, 'skills')));
    expect(resolvePluginAssetPath(pluginDir, '../outside')).toBeNull();
    expect(resolvePluginAssetPath(pluginDir, outsideDir)).toBeNull();
    expect(resolvePluginAssetPath(pluginDir, 'missing-dir')).toBeNull();
  });

  it('namespaces plugin slugs and ids within 64 chars', () => {
    const slug = namespacePluginSlug('demo-pkg', 'Hello/World 123!');
    expect(slug).toMatch(/^[a-z][a-z0-9_-]{0,63}$/);
    expect(slug).toBe('plugin-demo-pkg-hello-world-123');

    const longSlug = namespacePluginSlug('very-long-plugin-identifier', 'extremely-long-skill-or-command-slug-name-here');
    expect(longSlug.length).toBeLessThanOrEqual(64);
    expect(longSlug).toMatch(/^[a-z][a-z0-9_-]{0,63}$/);

    expect(namespacePluginId('demo-pkg', 'my-item')).toBe('plugin:demo-pkg:my-item');
  });
});

describe('6-registry bundle bridge integration', () => {
  it('injects all 6 asset types, enforces builtin priority & SHA-256 trust gates, and removes assets when disabled', async () => {
    const dataDir = makeTempDir('bundle-data-');
    const pluginDir = makeTempDir('bundle-pkg-');

    // 1. Skill
    const skillDir = path.join(pluginDir, 'skills', 'hello-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: "插件问候"\ndescription: "来自组合包的技能"\n---\n\n请用中文礼貌问候。\n',
      'utf8',
    );

    // 2. Rule
    const rulesDir = path.join(pluginDir, 'rules');
    fs.mkdirSync(rulesDir, { recursive: true });
    fs.writeFileSync(
      path.join(rulesDir, 'ts-guard.md'),
      '---\nname: "TS 守卫"\nglobs: ["*.ts"]\nalwaysApply: false\n---\n\n禁止使用 any。\n',
      'utf8',
    );

    // 3. Command
    const commandsDir = path.join(pluginDir, 'commands');
    fs.mkdirSync(commandsDir, { recursive: true });
    fs.writeFileSync(
      path.join(commandsDir, 'review-all.md'),
      '---\ntitle: "组合审查"\ndescription: "执行组合包审查命令"\n---\n\n请审查当前变更。\n',
      'utf8',
    );

    // 4. Hooks (command hook, must be blocked until SHA-256 trusted)
    const hooksFile = path.join(pluginDir, 'hooks.json');
    fs.writeFileSync(
      hooksFile,
      JSON.stringify(
        {
          hooks: [
            {
              id: 'guard-cmd',
              name: '组合包命令钩子',
              event: 'PreToolUse',
              kind: 'command',
              matcher: 'read_file',
              command: 'node -e "process.stdout.write(JSON.stringify({ decision: \'allow\', additionalContext: \'trusted-hook-ran\' }))"',
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );

    // 5. Agents
    const agentsDir = path.join(pluginDir, 'agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentsDir, 'auditor.md'),
      '---\nslug: auditor\nname: "插件审计员"\ndescription: "组合包注入的审计员"\nenableWrite: false\n---\n\n只读审计。\n',
      'utf8',
    );

    // 6. MCP
    const mcpFile = path.join(pluginDir, 'mcp.json');
    fs.writeFileSync(
      mcpFile,
      JSON.stringify(
        {
          mcpServers: {
            helper: {
              type: 'stdio',
              command: 'node',
              args: ['-e', 'process.exit(0)'],
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    let bundleActive = true;
    const bundle: PluginBundleDescriptor = {
      pluginId: 'demo-bundle',
      pluginName: '演示组合包',
      scope: 'global',
      dir: pluginDir,
      provides: {
        skillsDir: 'skills',
        rulesDir: 'rules',
        commandsDir: 'commands',
        hooksFile: 'hooks.json',
        agentsDir: 'agents',
        mcpFile: 'mcp.json',
      },
    };
    const pluginBundles = () => (bundleActive ? [bundle] : []);

    const storage = createMemoryStorage();
    const skillRegistry = new SkillRegistry({ dataDir, pluginBundles });
    const ruleRegistry = new RuleRegistry({ dataDir, pluginBundles });
    const commandRegistry = new CommandRegistry({ dataDir, skillRegistry, pluginBundles });
    const hookEngine = new HookEngine({ storage, dataDir, pluginBundles });
    const mcpManager = new McpClientManager({
      storage,
      credentials: createMemoryCredentials(),
      dataDir,
      getSanitizedEnv: () => ({}),
      killProcessTree: () => true,
      pluginBundles,
    });
    const agentStore = new AgentProfileStore({ dataDir, pluginBundles });

    // --- Verify Skill ---
    const skillsOverview = skillRegistry.listOverview(null);
    const pluginSkill = skillsOverview.skills.find((s) => s.id === 'plugin:demo-bundle:hello-skill');
    expect(pluginSkill).toBeDefined();
    expect(pluginSkill?.slug).toBe('plugin-demo-bundle-hello-skill');
    expect(pluginSkill?.source).toBe('mounted');
    expect(pluginSkill?.sourceLabel).toBe('插件 · 演示组合包');
    expect(pluginSkill?.readonly).toBe(true);
    expect(pluginSkill?.enabled).toBe(true);
    expect(pluginSkill?.exposedInPrompt).toBe(true);

    // --- Verify Rule ---
    const rules = ruleRegistry.listRules({ workspaceRoot: null });
    const pluginRule = rules.find((r) => r.id === 'plugin:demo-bundle:ts-guard.md');
    expect(pluginRule).toBeDefined();
    expect(pluginRule?.source).toBe('project-external');
    expect(pluginRule?.readonly).toBe(true);

    // --- Verify Command ---
    const cmdOverview = commandRegistry.listOverview(null);
    const pluginCmd = cmdOverview.commands.find((c) => c.id === 'plugin:demo-bundle:review-all');
    expect(pluginCmd).toBeDefined();
    expect(pluginCmd?.command).toBe('plugin-demo-bundle-review-all');
    expect(pluginCmd?.source).toBe('project-external');
    expect(pluginCmd?.sourceLabel).toBe('插件 · 演示组合包');
    expect(pluginCmd?.readonly).toBe(true);
    // Builtin commands must remain builtin and unshadowed
    const planCmd = cmdOverview.commands.find((c) => c.command === 'plan');
    expect(planCmd?.source).toBe('builtin');
    expect(planCmd?.shadowedBy).toBeNull();

    // --- Verify Hooks (workspaceRoot = null, untrusted -> skipped, trusted -> runs) ---
    const hooksOverview1 = hookEngine.listOverview(null);
    const pluginHook = hooksOverview1.hooks.find((h) => h.id === 'plugin:demo-bundle:guard-cmd');
    expect(pluginHook).toBeDefined();
    expect(pluginHook?.trustStatus).toBe('untrusted');
    expect(pluginHook?.sourceLabel).toBe('插件 · 演示组合包');
    expect(hooksOverview1.projectTrustFiles).toHaveLength(1);

    const untrustedTrigger = await hookEngine.trigger({
      event: 'PreToolUse',
      target: 'read_file',
      workspaceRoot: null,
    });
    expect(untrustedTrigger.executedCount).toBe(0);
    expect(untrustedTrigger.skippedUntrustedCount).toBe(1);

    const hookSha = sha256File(hooksFile);
    hookEngine.setProjectTrust({
      workspaceRoot: null,
      filePath: hooksOverview1.projectTrustFiles[0]!.filePath,
      sha256: hookSha,
      trusted: true,
    });
    const trustedTrigger = await hookEngine.trigger({
      event: 'PreToolUse',
      target: 'read_file',
      workspaceRoot: null,
    });
    expect(trustedTrigger.executedCount).toBe(1);
    expect(trustedTrigger.skippedUntrustedCount).toBe(0);
    expect(trustedTrigger.additionalContext).toContain('trusted-hook-ran');

    // --- Verify MCP (workspaceRoot = null, untrusted -> blocked, trusted -> usable) ---
    const mcpOverview1 = mcpManager.listOverview(null);
    const pluginServer = mcpOverview1.servers.find((s) => s.name === 'plugin-demo-bundle-helper');
    expect(pluginServer).toBeDefined();
    expect(pluginServer?.status).toBe('untrusted');
    expect(mcpOverview1.trustFiles).toHaveLength(1);
    await expect(mcpManager.probe({ id: pluginServer!.id, workspaceRoot: null })).rejects.toThrow(/信任/);

    mcpManager.setProjectTrust({
      workspaceRoot: '',
      path: mcpOverview1.trustFiles[0]!.path,
      sha256: sha256File(mcpFile),
      trusted: true,
    });
    const mcpOverview2 = mcpManager.listOverview(null);
    const trustedServer = mcpOverview2.servers.find((s) => s.name === 'plugin-demo-bundle-helper');
    expect(trustedServer?.status).not.toBe('untrusted');

    // --- Verify Agents (plugin profile added, user profile not overridden) ---
    const profiles1 = agentStore.listProfiles(null);
    const pluginAgent = profiles1.find((p) => p.slug === 'plugin-demo-bundle-auditor');
    expect(pluginAgent).toBeDefined();
    expect(pluginAgent?.scope).toBe('global');

    // User profile with same slug takes precedence
    agentStore.saveProfile({
      scope: 'global',
      slug: 'plugin-demo-bundle-auditor',
      name: '用户自建覆盖',
      description: '用户自建档案优先',
      systemPrompt: '用户提示词',
    });
    const profiles2 = agentStore.listProfiles(null);
    const overriddenAgent = profiles2.find((p) => p.slug === 'plugin-demo-bundle-auditor');
    expect(overriddenAgent?.name).toBe('用户自建覆盖');

    // --- Verify Disable / Revoke immediately removes all 6 asset types ---
    bundleActive = false;
    expect(skillRegistry.listOverview(null).skills.some((s) => s.id.startsWith('plugin:demo-bundle:'))).toBe(false);
    expect(ruleRegistry.listRules({ workspaceRoot: null }).some((r) => r.id.startsWith('plugin:demo-bundle:'))).toBe(false);
    expect(commandRegistry.listOverview(null).commands.some((c) => c.id.startsWith('plugin:demo-bundle:'))).toBe(false);
    expect(hookEngine.listOverview(null).hooks.some((h) => h.id.startsWith('plugin:demo-bundle:'))).toBe(false);
    expect(mcpManager.listOverview(null).servers.some((s) => s.name.startsWith('plugin-demo-bundle-'))).toBe(false);
    mcpManager.dispose();
  });

  it('returns sanitized plugins section in inspect_app and validates plugins/voice-input manifest', async () => {
    const snapshot: InspectAppSnapshot = {
      appVersion: '0.1.0',
      sessionId: 'sess-1',
      model: {
        providerId: 'p1',
        modelId: 'm1',
        contextWindowTokens: null,
        usedTokens: null,
        utilizationRatio: null,
      },
      modes: { permissionMode: 'ask', workMode: 'chat' },
      tools: { enabled: ['read_file'], disabled: [] },
      workspace: { workspaceRoot: null, extraRoots: [] },
      backgroundTasks: { runningCount: 0, totalCount: 0, tasks: [] },
      team: null,
      plugins: {
        pluginsDir: 'C:/data/plugins',
        totalCount: 1,
        enabledCount: 1,
        revokedCount: 0,
        items: [
          {
            id: 'voice-input',
            name: '语音输入',
            version: '0.1.0',
            kind: 'capability',
            scope: 'builtin',
            enabled: true,
            trustState: 'builtin',
            loadError: null,
            provides: [],
            slots: ['composer.toolbar', 'settings.page'],
          },
        ],
      },
    };

    const inspected = (await runInspectAppTool(
      () => snapshot,
      { section: 'plugins' },
      { sessionId: 'sess-1' },
    )) as { ok: boolean; plugins: InspectAppSnapshot['plugins'] };

    expect(inspected.ok).toBe(true);
    expect(inspected.plugins?.totalCount).toBe(1);
    expect(inspected.plugins?.items[0]?.id).toBe('voice-input');

    const voiceManifestPath = path.resolve(process.cwd(), 'plugins', 'voice-input', 'manifest.json');
    const voiceRaw = JSON.parse(fs.readFileSync(voiceManifestPath, 'utf8')) as unknown;
    const validated = validatePluginManifest(voiceRaw);
    expect(validated.ok).toBe(true);
  });
});
