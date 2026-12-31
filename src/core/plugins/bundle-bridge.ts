import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  isSafePluginRelativePath,
  type PluginProvides,
  type PluginScope,
} from '../../shared/plugin.js';

export interface PluginBundleDescriptor {
  pluginId: string;
  pluginName: string;
  scope: PluginScope;
  dir: string;
  provides: PluginProvides;
}

export type PluginBundleProvider = (
  workspaceRoot?: string | null,
) => PluginBundleDescriptor[];

function normalizePathForCompare(targetPath: string): string {
  return process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
}

/**
 * 解析并锁定插件内相对路径，防止目录穿越与符号链接逃逸到 `pluginDir` 之外。
 * 返回真实路径（realpath）；不存在、不安全或越界时返回 `null`。
 */
export function resolvePluginAssetPath(
  pluginDir: string,
  relPath: string,
): string | null {
  if (!pluginDir || !isSafePluginRelativePath(relPath)) {
    return null;
  }
  try {
    const pluginReal = fs.realpathSync(pluginDir);
    const candidate = path.resolve(pluginReal, relPath.trim());
    const targetReal = fs.realpathSync(candidate);
    const normRoot = normalizePathForCompare(pluginReal);
    const normTarget = normalizePathForCompare(targetReal);
    const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
    if (normTarget === normRoot || !normTarget.startsWith(prefix)) {
      return null;
    }
    const relFromRoot = path.relative(pluginReal, targetReal).replace(/\\/g, '/');
    if (
      relFromRoot.split('/').some((seg) => seg.trim().toLowerCase() === '.git') ||
      relPath.replace(/\\/g, '/').split('/').some((seg) => seg.trim().toLowerCase() === '.git')
    ) {
      return null;
    }
    return targetReal;
  } catch {
    return null;
  }
}

function sanitizeSlugSegment(raw: string, fallbackPrefix: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .replace(/-{2,}/g, '-');
  if (cleaned) {
    return cleaned;
  }
  const hash = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 8);
  return `${fallbackPrefix}-${hash}`;
}

/**
 * 生成合规的插件命名空间 slug：`plugin-${pluginId}-${sanitizedRaw}`，
 * 仅含 `[a-z0-9_-]`、以字母开头且总长度不超过 64 字符。
 */
export function namespacePluginSlug(pluginId: string, rawSlug: string): string {
  const safePluginId = sanitizeSlugSegment(pluginId, 'pkg');
  const safeRaw = sanitizeSlugSegment(rawSlug, 'item');
  const combined = `plugin-${safePluginId}-${safeRaw}`;
  if (combined.length <= 64) {
    return combined;
  }
  const suffix = crypto.createHash('sha1').update(combined).digest('hex').slice(0, 8);
  const head = combined.slice(0, 55).replace(/[-_]+$/, '');
  return `${head}-${suffix}`;
}

/**
 * 生成插件资产的唯一内部 ID：`plugin:${pluginId}:${rawId}`。
 */
export function namespacePluginId(pluginId: string, rawId: string): string {
  return `plugin:${pluginId.trim()}:${rawId.trim()}`;
}
