import React from 'react';
import { Box, Cpu, HardDrive, Mic, Palette, Puzzle, Smile, Sparkles } from 'lucide-react';
import { DISK_CLEANUP_PLUGIN_ID, HARDWARE_DIAGNOSTICS_PLUGIN_ID, type PluginIconName } from '@shared/plugin';

const ICONS: Record<PluginIconName, React.ElementType> = {
  puzzle: Puzzle,
  smile: Smile,
  mic: Mic,
  sparkles: Sparkles,
  box: Box,
  palette: Palette,
  cpu: Cpu,
  'hard-drive': HardDrive,
};

const OFFICIAL_FALLBACK_ICONS: ReadonlyMap<string, PluginIconName> = new Map([
  ['sticker-pack', 'smile'],
  ['voice-input', 'mic'],
  [HARDWARE_DIAGNOSTICS_PLUGIN_ID, 'cpu'],
  [DISK_CLEANUP_PLUGIN_ID, 'hard-drive'],
]);

export const PluginIconBadge: React.FC<{
  icon?: PluginIconName;
  pluginId: string;
}> = ({ icon, pluginId }) => {
  const normalized = typeof icon === 'string' ? icon.trim().toLowerCase() : '';
  const declared = Object.hasOwn(ICONS, normalized) ? (normalized as PluginIconName) : undefined;
  // 旧版官方插件清单没有图标声明。
  const fallback = OFFICIAL_FALLBACK_ICONS.get(pluginId);
  const resolvedName = declared ?? fallback;
  const Icon = ICONS[resolvedName ?? 'puzzle'];
  return (
    <span
      data-plugin-icon={declared ?? 'default'}
      aria-hidden="true"
      className="flex shrink-0 items-center justify-center rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]"
      style={{ width: 36, height: 36 }}
    >
      <Icon className="icon-16" />
    </span>
  );
};
