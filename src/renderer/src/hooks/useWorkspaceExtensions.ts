import { t } from '@shared/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { SlashCommandEntry } from '@shared/contracts';
import type { PluginSummary } from '@shared/plugin';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { COMMANDS_CHANGED_EVENT, commandListOverview } from '@renderer/services/command-host';
import { type useWindowState } from './useThemeAndWindowSync';
import { type useSessionState } from './useSessionController';

export const PLUGINS_CHANGED_EVENT = 'jsll:plugins-changed';

export function useWorkspaceExtensions(
  windowState: Pick<ReturnType<typeof useWindowState>, 'settingsOpen'>,
  sessionState: Pick<ReturnType<typeof useSessionState>, 'activeWorkspaceRoot'>,
) {
  const { settingsOpen } = windowState;
  const { activeWorkspaceRoot } = sessionState;

  const [slashResult, setSlashResult] = useState<{
    workspace: typeof activeWorkspaceRoot;
    commands: SlashCommandEntry[];
  } | null>(null);
  const [plugins, setPlugins] = useState<PluginSummary[]>([]);
  const [pluginsWorkspace, setPluginsWorkspace] = useState<string | null | undefined>(undefined);
  const slashRefreshSeqRef = useRef(0);
  const pluginsRefreshSeqRef = useRef(0);
  const workspaceRef = useRef(activeWorkspaceRoot);
  workspaceRef.current = activeWorkspaceRoot;

  const refreshPlugins = useCallback(async (): Promise<PluginSummary[]> => {
    if (workspaceRef.current !== activeWorkspaceRoot) throw new Error(t('errors.hookWorkspaceChanged'));
    const seq = ++pluginsRefreshSeqRef.current;
    const bridge = getBridgeOrNull();
    if (!bridge?.listPlugins) throw new Error(t('errors.hookPluginStatusUnavailable'));
    const result = await bridge.listPlugins(activeWorkspaceRoot);
    if (workspaceRef.current !== activeWorkspaceRoot || seq !== pluginsRefreshSeqRef.current) {
      throw new Error(t('errors.hookPluginListChanged'));
    }
    if (!Array.isArray(result.plugins)) throw new Error(t('errors.hookPluginListMissing'));
    setPlugins(result.plugins);
    setPluginsWorkspace(activeWorkspaceRoot);
    return result.plugins;
  }, [activeWorkspaceRoot]);

  useEffect(() => {
    const onPluginsChanged = () => {
      // 后台更新失败时保留最近一次读取的扩展，显式调用者可自行处理错误。
      void refreshPlugins().catch(() => undefined);
    };
    onPluginsChanged();
    window.addEventListener(PLUGINS_CHANGED_EVENT, onPluginsChanged);
    return () => window.removeEventListener(PLUGINS_CHANGED_EVENT, onPluginsChanged);
  }, [refreshPlugins]);

  const refreshSlashCommands = useCallback(async () => {
    if (workspaceRef.current !== activeWorkspaceRoot) return;
    const seq = ++slashRefreshSeqRef.current;
    const res = await commandListOverview(activeWorkspaceRoot);
    if (seq !== slashRefreshSeqRef.current || workspaceRef.current !== activeWorkspaceRoot) return;
    if (res.ok && res.data) {
      setSlashResult({ workspace: activeWorkspaceRoot, commands: res.data.commands });
    }
  }, [activeWorkspaceRoot]);

  useEffect(() => {
    setSlashResult(null);
    void refreshSlashCommands();
    return () => { slashRefreshSeqRef.current += 1; };
  }, [refreshSlashCommands]);
  // 事件订阅里用引用调用，避免把它加进订阅依赖、导致切换工作区时重复订阅
  const refreshSlashCommandsRef = useRef(refreshSlashCommands);
  refreshSlashCommandsRef.current = refreshSlashCommands;

  useEffect(() => {
    if (!settingsOpen) {
      void refreshSlashCommands();
    }
  }, [settingsOpen, refreshSlashCommands]);

  useEffect(() => {
    const onChanged = () => {
      void refreshSlashCommands();
    };
    window.addEventListener(COMMANDS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(COMMANDS_CHANGED_EVENT, onChanged);
  }, [refreshSlashCommands]);

  return {
    slashCommands: slashResult?.workspace === activeWorkspaceRoot ? slashResult.commands : [],
    plugins, refreshSlashCommandsRef, refreshPlugins,
    pluginsReady: pluginsWorkspace === activeWorkspaceRoot,
  };
}
