import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  updateManifestSchema,
  type UpdateManifest,
} from '../shared/update-manifest.js';

export const UPDATE_INSTALL_STATE_SCHEMA_VERSION = 1 as const;
export const UPDATE_INSTALL_STATE_FILENAME = 'update-install-state.json';

export const updateInstallStateSchema = z.object({
  schemaVersion: z.literal(UPDATE_INSTALL_STATE_SCHEMA_VERSION),
  targetVersion: z.string(),
  installerFileName: z.string(),
  size: z.number().int().positive().safe(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  manifest: updateManifestSchema,
  phase: z.enum(['launching', 'launched', 'interrupted', 'completed']),
  launchedAt: z.string(),
}).strict();

export type UpdateInstallState = z.infer<typeof updateInstallStateSchema>;

export function updateInstallerFileName(version: string): string {
  return `jiushililu-${version.replace(/[^a-zA-Z0-9._-]+/g, '_')}-setup.exe`;
}

export class AppUpdateInstallStateStore {
  readonly filePath: string;

  constructor(readonly downloadDir: string) {
    this.filePath = path.join(downloadDir, UPDATE_INSTALL_STATE_FILENAME);
  }

  read(): UpdateInstallState | null {
    try {
      if (!fs.lstatSync(this.downloadDir).isDirectory() || !fs.lstatSync(this.filePath).isFile()) return null;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = updateInstallStateSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) return null;
      const state = parsed.data;
      if (state.installerFileName !== updateInstallerFileName(state.manifest.version)) return null;
      if (state.targetVersion !== state.manifest.version) return null;
      if (state.size !== state.manifest.size || state.sha256 !== state.manifest.sha256) return null;
      return state;
    } catch {
      return null;
    }
  }

  write(state: UpdateInstallState): void {
    const parsed = updateInstallStateSchema.parse(state);
    fs.mkdirSync(this.downloadDir, { recursive: true });
    if (!fs.lstatSync(this.downloadDir).isDirectory()) throw new Error('更新目录必须为实际目录');
    const tempPath = `${this.filePath}.${randomUUID()}.tmp`;
    const file = fs.openSync(tempPath, 'wx', 0o600);
    try {
      try {
        fs.writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
      } finally {
        fs.closeSync(file);
      }
      fs.renameSync(tempPath, this.filePath);
    } catch (error) {
      fs.rmSync(tempPath, { force: true });
      throw error;
    }
  }

  clear(): void {
    if (!fs.lstatSync(this.downloadDir, { throwIfNoEntry: false })?.isDirectory()) return;
    fs.rmSync(this.filePath, { force: true });
  }

  installerPath(state: UpdateInstallState): string {
    return path.join(this.downloadDir, state.installerFileName);
  }
}

export function createUpdateInstallState(input: {
  manifest: UpdateManifest;
  installerPath: string;
  downloadDir: string;
  phase: UpdateInstallState['phase'];
  launchedAt: string;
}): UpdateInstallState {
  const installerFileName = path.basename(input.installerPath);
  if (!installerFileName || installerFileName === '.' || installerFileName === '..') {
    throw new Error('安装器文件名无效');
  }
  const expectedName = updateInstallerFileName(input.manifest.version);
  if (installerFileName !== expectedName) throw new Error('安装器文件名与更新清单不一致');
  if (path.dirname(path.resolve(input.installerPath)) !== path.resolve(input.downloadDir)) {
    throw new Error('安装器必须位于更新下载目录');
  }
  return {
    schemaVersion: UPDATE_INSTALL_STATE_SCHEMA_VERSION,
    targetVersion: input.manifest.version,
    installerFileName,
    size: input.manifest.size,
    sha256: input.manifest.sha256,
    manifest: input.manifest,
    phase: input.phase,
    launchedAt: input.launchedAt,
  };
}
