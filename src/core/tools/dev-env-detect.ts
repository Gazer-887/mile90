import fs from 'node:fs';
import path from 'node:path';
import type { DevelopmentEnvironmentSettings } from '../../shared/desktop.js';

function directory(value: string | undefined): string | null {
  return value && path.isAbsolute(value) ? path.normalize(value) : null;
}

function findBinary(root: string | null, ...names: string[]): string | null {
  if (!root) return null;
  for (const name of names) {
    const file = path.join(root, name);
    try {
      if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
    } catch { /* 可选工具链无法读取时继续使用现有环境。 */ }
  }
  return null;
}

function versions(root: string | null): string[] {
  if (!root) return [];
  try {
    return fs.readdirSync(root).filter(name => /^v\d+(?:\.\d+){1,2}$/.test(name))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      .map(name => path.join(root, name));
  } catch {
    return [];
  }
}

/** 只添加明确存在的工具链入口，返回子进程的环境副本。 */
export function detectDevelopmentEnvironment(
  base: Record<string, string>,
  source: NodeJS.ProcessEnv,
  prefs: DevelopmentEnvironmentSettings,
): Record<string, string> {
  if (!prefs.enabled) return base;
  const win = process.platform === 'win32';
  const home = directory(base.USERPROFILE ?? base.HOME);
  const underHome = (...parts: string[]) => home ? path.join(home, ...parts) : null;
  const keys = Object.keys(base);
  const pathKey = (win ? keys.find(key => key.toUpperCase() === 'PATH') : 'PATH') ?? 'PATH';
  const current = (base[pathKey] ?? '').split(path.delimiter).filter(Boolean);
  const extra: string[] = [];
  const active: string[] = [];
  const vars: Record<string, string> = {};
  const nodeName = win ? 'node.exe' : 'node';
  const pythonNames = win ? ['python.exe'] : ['python', 'python3'];

  if (prefs.conda) {
    const activeConda = directory(source.CONDA_PREFIX);
    const roots = [activeConda, ...['miniconda3', 'miniforge3', 'anaconda3', '.miniconda3'].map(name => underHome(name))];
    for (const root of roots) {
      if (!root) continue;
      const bin = win ? root : path.join(root, 'bin');
      if (!findBinary(bin, ...pythonNames)) continue;
      const chain = win ? [bin, path.join(root, 'Scripts'), path.join(root, 'Library', 'bin')] : [bin];
      if (root === activeConda) {
        active.push(...chain);
        vars.CONDA_PREFIX = root;
      } else {
        extra.push(...chain);
      }
      break;
    }
  }
  if (prefs.nvm) {
    const activeNode = directory(source.NVM_SYMLINK);
    const root = directory(win ? source.NVM_HOME : source.NVM_DIR)
      ?? (win ? (base.APPDATA ? directory(path.join(base.APPDATA, 'nvm')) : null) : underHome('.nvm'));
    const available = win ? versions(root) : versions(root ? path.join(root, 'versions', 'node') : null).map(item => path.join(item, 'bin'));
    const bin = [activeNode, ...available].find(item => findBinary(item, nodeName));
    if (bin) extra.push(bin);
  }
  if (prefs.pyenv) {
    const root = directory(source.PYENV_ROOT) ?? (win ? underHome('.pyenv', 'pyenv-win') : underHome('.pyenv'));
    if (root) {
      const shims = path.join(root, 'shims');
      if (findBinary(shims, ...(win ? ['python.bat', 'python.exe'] : pythonNames))) {
        extra.push(shims, path.join(root, 'bin'));
        vars.PYENV_ROOT = root;
      }
    }
  }
  if (prefs.uv) {
    const homeBins = [directory(source.UV_TOOL_BIN_DIR), underHome('.local', 'bin'), underHome('.cargo', 'bin')];
    const bin = homeBins.find(item => findBinary(item, win ? 'uv.exe' : 'uv'));
    if (bin) extra.push(bin);
  }
  if (active.length === 0 && extra.length === 0) return base;
  // 明确激活的 Conda 优先，其余探测结果补在现有 PATH 后。
  const seen = new Set<string>();
  const merged = [...active, ...current, ...extra].filter(item => {
    const key = win ? path.normalize(item).toLowerCase() : path.normalize(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { ...base, ...vars, [pathKey]: merged.join(path.delimiter) };
}
