import { getLocale, translate, type t as TranslateCurrent } from '../shared/i18n/index.js';
import fs from 'node:fs';
import type { EcosystemDoctorCheck, EcosystemDoctorReport } from '../shared/desktop.js';
import { redactSecrets } from '../core/provider/config.js';
import { redactSensitiveText } from '../core/security/redactor.js';
import { notFound } from '../core/errors.js';
import type { HostAppRuntime } from './app-runtime.js';

function accessibleDirectory(directory: string, mode: number): boolean {
  try {
    fs.accessSync(directory, mode);
    return fs.statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

const permissionLabels = { full: 'errors.doctor.permissionFull', autoEdit: 'errors.doctor.permissionEdit', smart: 'errors.doctor.permissionSmart', ask: 'errors.doctor.permissionAsk', readOnly: 'errors.doctor.permissionRead' } as const;

/** 通过本地目录、配置和现有连接状态体检。结果只包含状态和计数。 */
export async function runEcosystemDoctor(runtime: HostAppRuntime, sessionId?: string): Promise<EcosystemDoctorReport> {
  const locale = getLocale();
  const t: typeof TranslateCurrent = (key, ...args) => translate(locale, key, ...args);
  const session = sessionId ? runtime.storage.getSession(sessionId) : null;
  if (sessionId && (!session || session.deletedAt)) throw notFound('Session', sessionId);
  const workspace = session?.workspaceRoot ?? null;
  const settings = runtime.getSettings();
  const probe = async (
    category: EcosystemDoctorCheck['category'], title: string, target: string,
    measure: () => Omit<EcosystemDoctorCheck, 'id' | 'category' | 'title'> | Promise<Omit<EcosystemDoctorCheck, 'id' | 'category' | 'title'>>,
  ): Promise<EcosystemDoctorCheck> => {
    const fixAction = { label: t('errors.doctor.goTo', { title: target === 'agents-behavior' ? t('errors.doctor.behavior') : title }), targetSettingsSection: target };
    try {
      const result = await measure();
      const safe = (value: string) => redactSensitiveText(redactSecrets(value), { redactEnvAssignments: true }).text;
      return { id: category, category, title, status: result.status, summary: safe(result.summary),
        ...(result.detail ? { detail: safe(result.detail) } : {}), ...(result.status !== 'ok' ? { fixAction } : {}) };
    } catch {
      return { id: category, category, title, status: 'error', summary: t('errors.doctor.unreadable'), fixAction };
    }
  };
  return { checks: await Promise.all([
    probe('models', t('errors.doctor.models'), 'models', async () => {
      const providers = await runtime.service.listProviderConfigs();
      const selected = session?.providerId ?? settings.defaultProviderId;
      const model = session?.modelId ?? settings.defaultModelId;
      const active = providers.find((item) => item.id === selected);
      const ready = !!(active && model && (active.hasApiKey || ['localhost', '127.0.0.1', '[::1]'].includes(new URL(active.baseUrl).hostname)));
      return { status: ready ? 'ok' : 'warn', summary: t('errors.doctor.providers', { count: providers.length }),
        detail: ready ? t('errors.doctor.modelReady') : t('errors.doctor.modelUnavailable') };
    }),
    probe('mcp', t('errors.doctor.mcp'), 'agents-mcp', () => {
      const overview = runtime.mcpManager.listOverview(workspace);
      const connected = overview.servers.filter((item) => item.status === 'connected').length;
      const failed = overview.servers.filter((item) => item.status === 'failed').length;
      const untrusted = overview.servers.filter((item) => item.status === 'untrusted').length;
      return { status: failed || overview.issues.length ? 'error' : untrusted ? 'warn' : 'ok',
        summary: t('errors.doctor.mcpServers', { count: overview.servers.length, connected }),
        detail: t('errors.doctor.mcpDetails', { failed, untrusted, tools: overview.toolCount }) };
    }),
    probe('hooks', t('errors.doctor.hooks'), 'agents-hooks', () => {
      const hooks = runtime.hookEngine.listOverview(workspace);
      return { status: hooks.untrustedHookCount ? 'warn' : 'ok',
        summary: t('errors.doctor.hookDetails', { enabled: hooks.enabledHookCount, untrusted: hooks.untrustedHookCount }) };
    }),
    probe('extensions', t('errors.doctor.extensions'), 'agents-plugins', () => {
      const skills = runtime.skillRegistry.listOverview(workspace);
      const commands = runtime.commandRegistry.listOverview(workspace);
      const plugins = runtime.pluginHost?.list(workspace) ?? [];
      const blocked = plugins.filter((item) => !!item.loadError || item.trustState === 'revoked').length;
      return { status: blocked ? 'warn' : 'ok',
        summary: t('errors.doctor.extensionDetails', { skills: skills.effectiveSkillCount, commands: commands.effectiveCommandCount, plugins: plugins.filter((item) => item.enabled).length }),
        ...(blocked ? { detail: t('errors.doctor.extensionBlocked', { count: blocked }) } : {}) };
    }),
    probe('permissions', t('errors.doctor.permissions'), 'agents-behavior', () => {
      const enabled = runtime.getPathPolicy().permanentExternalRoots?.filter((root) => accessibleDirectory(root.path, fs.constants.R_OK)).length ?? 0;
      const total = settings.permanentExternalRoots.length;
      return { status: enabled < total ? 'warn' : 'ok',
        summary: t('errors.doctor.permissionSummary', { mode: t(permissionLabels[settings.defaultPermissionMode]), enabled, total }),
        detail: t('errors.doctor.permissionDetails', { sensitive: settings.sensitivePaths.length, denied: settings.deniedPaths.length }) };
    }),
    probe('environment', t('errors.doctor.environment'), 'data', () => {
      const writable = accessibleDirectory(runtime.layout.baseDataDir, fs.constants.W_OK);
      const shells = runtime.listAvailableShells();
      const tools = settings.developmentEnvironment;
      const active = tools.enabled ? (['conda', 'nvm', 'pyenv', 'uv'] as const).filter((tool) => tools[tool]) : [];
      const proxy = { system: t('errors.doctor.systemProxy'), direct: t('errors.doctor.direct'), custom: t('errors.doctor.customProxy') }[settings.proxy.mode];
      return { status: !writable ? 'error' : shells.length === 0 ? 'warn' : 'ok',
        summary: t(writable ? 'errors.doctor.dataWritable' : 'errors.doctor.dataReadOnly', { count: shells.length }),
        detail: active.length ? t('errors.doctor.detectionOn', { proxy, tools: locale.toLowerCase().startsWith('zh') ? active.join('、') : active.join(', ') }) : t('errors.doctor.detectionOff', { proxy }) };
    }),
  ]) };
}
