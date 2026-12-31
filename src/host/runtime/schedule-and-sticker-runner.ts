import { t } from '../../shared/i18n/index.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { ClockPort } from '../../core/clock.js';
import { isCoreError, toErrorInfo, validationError } from '../../core/errors.js';
import type { ProviderPort } from '../../core/ports.js';
import type { GenericMultiProtocolProvider } from '../../core/provider/index.js';
import { win32LockedReadFile } from '../../core/security/index.js';
import type { PersonalScheduleExecutor } from '../../core/scheduler/personal-schedule-service.js';
import type {
  PersonalScheduleRun,
  PersonalScheduleTask,
  SavePersonalScheduleInput,
} from '../../shared/contracts.js';
import { assertDataDirWritableForRuntime } from '../data-dir.js';
import type { HostAppRuntime } from '../app-runtime.js';
import { runWithFiniteApprovalTimeout } from '../../core/session/approval-and-question.js';

export class ScheduleAndStickerRunner {
  constructor(
    private readonly host: HostAppRuntime,
    private readonly genericProvider: GenericMultiProtocolProvider | null,
    private readonly providerPort: ProviderPort,
    private readonly clock: ClockPort,
    private readonly isDisposed: () => boolean,
    private readonly isFrozen: () => boolean,
  ) {}

  resolveEffectiveScheduleTarget(task: {
    providerId: string | null;
    modelId: string | null;
  }): { providerId: string; modelId: string } {
    const normalize = (v: string | null | undefined): string | null => {
      const trimmed = typeof v === 'string' ? v.trim() : '';
      return trimmed && trimmed.toLowerCase() !== 'default' ? trimmed : null;
    };

    const settings = this.host.settingsStore.load();
    const configs = this.host.storage.listProviderConfigs();
    const requestedProviderId = normalize(task.providerId);
    const settingsProviderId = normalize(settings.defaultProviderId);

    const resolveFromConfig = (cfgId: string | null) =>
      cfgId ? configs.find((c) => c.id === cfgId) ?? null : null;

    const chosenCfg: {
      id: string;
      name?: string | null;
      defaultModelId?: string | null;
      models?: readonly string[];
    } | null = requestedProviderId
      ? resolveFromConfig(requestedProviderId) ?? this.host.storage.getProviderConfig(requestedProviderId) ?? null
      : resolveFromConfig(settingsProviderId) ??
        (settingsProviderId ? this.host.storage.getProviderConfig(settingsProviderId) ?? null : null) ??
        configs.find((c) => Boolean(normalize(c.defaultModelId) ?? normalize(c.models?.[0]))) ??
        configs[0] ??
        null;

    if (!chosenCfg) {
      throw validationError(
        requestedProviderId
          ? t('errors.scheduleRuntime.providerDeleted', { provider: requestedProviderId })
          : t('errors.scheduleRuntime.providerRequired'),
      );
    }

    const providerId = chosenCfg.id;

    const requestedModelId = normalize(task.modelId);
    const settingsModelId =
      providerId === settingsProviderId ? normalize(settings.defaultModelId) : null;
    const cfgDefaultModel = normalize(chosenCfg.defaultModelId);
    const cfgFirstModel = normalize(chosenCfg.models?.[0]);

    const modelId = requestedModelId ?? settingsModelId ?? cfgDefaultModel ?? cfgFirstModel;
    if (!modelId) {
      throw validationError(
        t('errors.scheduleRuntime.modelRequired', { provider: chosenCfg.name ?? providerId }),
      );
    }

    return { providerId, modelId };
  }

  buildScheduleExecutor(): PersonalScheduleExecutor {
    return async (task, context) => {
      if (this.isDisposed() || this.isFrozen()) {
        throw validationError(t('errors.scheduleRuntime.hostClosing'));
      }

      let boundProjectId: string | null = null;
      let workspaceRoot: string;
      if (task.projectId) {
        const project = this.host.storage.getProject(task.projectId);
        let projectDirOk = false;
        if (project?.rootPath?.trim()) {
          try {
            projectDirOk = fs.statSync(project.rootPath).isDirectory();
          } catch {
            projectDirOk = false;
          }
        }
        if (!project || !projectDirOk) {
          throw validationError(
            t('errors.scheduleRuntime.projectUnavailable', { project: task.projectId }),
          );
        }
        boundProjectId = project.id;
        workspaceRoot = project.rootPath;
      } else {
        workspaceRoot =
          (task.workspaceRoot && fs.existsSync(task.workspaceRoot) ? task.workspaceRoot : null) ||
          this.host.getDefaultWorkspaceDir();
      }

      const { providerId, modelId } = this.resolveEffectiveScheduleTarget(task);

      const session = this.host.service.createSession({
        title: t('errors.scheduleRuntime.sessionTitle', { task: task.name }),
        workspaceRoot,
        ...(boundProjectId ? { projectId: boundProjectId } : {}),
        permissionMode: task.permissionMode,
        providerId,
        modelId,
      });
      context.attachSession?.(session.id);
      try {
        const res = await runWithFiniteApprovalTimeout(session.id, () => this.host.service.send({
          sessionId: session.id, text: task.prompt, providerId, modelId,
        }));
        const summary = res.assistantMessage?.content?.trim().slice(0, 200);
        if (res.turn.status === 'stopped') {
          return { sessionId: session.id, status: 'stopped', summary: summary || t('errors.scheduleRuntime.stoppedSession') };
        }
        if (res.turn.status === 'failed') {
          return { sessionId: session.id, status: 'failed', summary, error: res.turn.error?.message };
        }
        return { sessionId: session.id, summary: summary || t('errors.scheduleRuntime.completedSession', { session: session.id }) };
      } catch (error) {
        return isCoreError(error) && error.code === 'ABORTED'
          ? { sessionId: session.id, status: 'stopped', summary: t('errors.scheduleRuntime.stoppedSession') }
          : { sessionId: session.id, status: 'failed', error: toErrorInfo(error).message };
      }
    };
  }

  startPersonalScheduleLoop(): void {
    if (this.isDisposed() || this.isFrozen()) return;
    this.host.personalScheduleService.start(this.buildScheduleExecutor());
  }

  savePersonalSchedule(input: SavePersonalScheduleInput): PersonalScheduleTask {
    if (this.isFrozen()) {
      throw validationError(t('errors.scheduleRuntime.scheduleFrozen'));
    }
    assertDataDirWritableForRuntime(this.host.layout.baseDataDir, t('errors.scheduleRuntime.scheduleEdit'));
    return this.host.personalScheduleService.saveTask(input);
  }

  deletePersonalSchedule(id: string): { deleted: boolean } {
    if (this.isFrozen()) {
      throw validationError(t('errors.scheduleRuntime.scheduleFrozen'));
    }
    assertDataDirWritableForRuntime(this.host.layout.baseDataDir, t('errors.scheduleRuntime.scheduleEdit'));
    return this.host.personalScheduleService.deleteTask(id);
  }

  togglePersonalSchedule(id: string, enabled: boolean): PersonalScheduleTask {
    if (this.isFrozen()) {
      throw validationError(t('errors.scheduleRuntime.scheduleFrozen'));
    }
    assertDataDirWritableForRuntime(this.host.layout.baseDataDir, t('errors.scheduleRuntime.scheduleEdit'));
    return this.host.personalScheduleService.toggleTask(id, enabled);
  }

  async runPersonalScheduleNow(id: string): Promise<PersonalScheduleRun> {
    if (this.isFrozen()) {
      throw validationError(t('errors.scheduleRuntime.scheduleRunFrozen'));
    }
    assertDataDirWritableForRuntime(this.host.layout.baseDataDir, t('errors.scheduleRuntime.scheduleRun'));
    return this.host.personalScheduleService.runNow(id, this.buildScheduleExecutor());
  }

  async runStickerAiTagging(input?: {
    limit?: number;
    onlyUntagged?: boolean;
  }): Promise<{ tagged: number; skipped: number; failed: number; message: string }> {
    await this.host.waitForPluginsReady();
    if (!this.host.pluginHost || !this.host.pluginHost.isActivated('sticker-pack')) {
      return { tagged: 0, skipped: 0, failed: 0, message: t('errors.scheduleRuntime.stickerPluginUnavailable') };
    }
    const targetProvider =
      this.genericProvider ?? (this.providerPort.name !== 'unsupported' ? this.providerPort : null);
    if (!targetProvider?.completeOnceDetailed) {
      return {
        tagged: 0,
        skipped: 0,
        failed: 0,
        message: t('errors.scheduleRuntime.stickerVisionUnavailable'),
      };
    }
    const settings = this.host.settingsStore.load();
    const rawProvider =
      settings.defaultProviderId ?? this.host.storage.listProviderConfigs()[0]?.id ?? null;
    if (!rawProvider || rawProvider.toLowerCase() === 'default') {
      return {
        tagged: 0,
        skipped: 0,
        failed: 0,
        message: t('errors.scheduleRuntime.stickerProviderRequired'),
      };
    }
    const cfg = this.host.storage.getProviderConfig(rawProvider);
    const rawModel = settings.defaultModelId ?? cfg?.defaultModelId ?? null;
    if (!rawModel || rawModel.toLowerCase() === 'default') {
      return {
        tagged: 0,
        skipped: 0,
        failed: 0,
        message: t('errors.scheduleRuntime.stickerModelRequired', { provider: rawProvider }),
      };
    }
    const indexedRaw = (await this.host.pluginHost.invoke(
      'sticker-pack',
      'listIndexedStickers',
      {},
    )) as {
      configured?: boolean;
      entries?: Array<{ id: string; pack: string; fileName: string; aiTags?: string[] }>;
      emptyHint?: string;
      directoryKey?: string;
    };
    if (!indexedRaw?.configured) {
      return {
        tagged: 0,
        skipped: 0,
        failed: 0,
        message: indexedRaw?.emptyHint || t('errors.scheduleRuntime.stickerFolderRequired'),
      };
    }
    const entries = Array.isArray(indexedRaw.entries) ? indexedRaw.entries : [];
    const onlyUntagged = input?.onlyUntagged !== false;
    const limit = Math.min(40, Math.max(1, Number(input?.limit) || 20));
    const candidates = entries.filter(
      (e) => !onlyUntagged || !Array.isArray(e.aiTags) || e.aiTags.length === 0,
    );
    const batch = candidates.slice(0, limit);
    if (batch.length === 0) {
      return {
        tagged: 0,
        skipped: entries.length,
        failed: 0,
        message: t('errors.scheduleRuntime.stickersAlreadyTagged'),
      };
    }
    const itemsToSave: Array<{ id: string; aiTags: string[]; expectedSha256: string }> = [];
    let failed = 0;
    let lastError: string | null = null;
    for (const entry of batch) {
      try {
        const resolved = (await this.host.pluginHost.invoke('sticker-pack', 'resolveStickerFile', {
          id: entry.id,
          expectedDirectoryKey: indexedRaw.directoryKey,
          includeDataBase64: true,
        })) as {
          filePath?: string;
          mimeType?: string;
          bytes?: number;
          dataBase64?: string;
          contentSha256?: string;
          rootReal?: string;
          rootIdentity?: string;
        } | null;
        if (
          !resolved?.filePath ||
          !resolved.mimeType ||
          typeof resolved.dataBase64 !== 'string' ||
          resolved.dataBase64.length === 0 ||
          (typeof resolved.bytes === 'number' && resolved.bytes > 4 * 1024 * 1024)
        ) {
          failed += 1;
          continue;
        }
        const resolvedBuf = Buffer.from(resolved.dataBase64, 'base64');
        let verifiedDataBase64 = resolved.dataBase64;
        let verifiedBuffer: Buffer = resolvedBuf;
        if (process.platform === 'win32') {
          if (
            typeof resolved.rootReal !== 'string' ||
            resolved.rootReal.length === 0 ||
            typeof resolved.rootIdentity !== 'string' ||
            resolved.rootIdentity.length === 0
          ) {
            failed += 1;
            continue;
          }
          const rootStat = fs.lstatSync(resolved.rootReal, { bigint: true });
          const rootRealLive = fs.realpathSync.native(resolved.rootReal);
          if (
            rootStat.isSymbolicLink() ||
            !rootStat.isDirectory() ||
            rootRealLive.toLowerCase() !== resolved.rootReal.toLowerCase() ||
            `${rootStat.dev.toString()}:${rootStat.ino.toString()}` !== resolved.rootIdentity
          ) {
            failed += 1;
            continue;
          }
          const lockedRead = await win32LockedReadFile({
            targetCanonical: resolved.filePath,
            workspaceRootReal: resolved.rootReal,
            isCrossWorkspace: false,
            maxBytes: 4 * 1024 * 1024 + 1,
          });
          if (
            lockedRead.truncated ||
            lockedRead.sizeBytes > 4 * 1024 * 1024 ||
            lockedRead.buffer.length > 4 * 1024 * 1024 ||
            Buffer.compare(lockedRead.buffer, resolvedBuf) !== 0
          ) {
            failed += 1;
            continue;
          }
          verifiedDataBase64 = lockedRead.buffer.toString('base64');
          verifiedBuffer = lockedRead.buffer;
        }
        const verifiedSha256 = crypto.createHash('sha256').update(verifiedBuffer).digest('hex');
        if (
          typeof resolved.contentSha256 === 'string' &&
          resolved.contentSha256.trim().toLowerCase() !== verifiedSha256
        ) {
          failed += 1;
          continue;
        }
        const controller = new AbortController();
        const res = await targetProvider.completeOnceDetailed({
          providerId: rawProvider,
          modelId: rawModel,
          system:
            '你是表情包语义打标助手。请查看这张表情包图片，结合画面情绪、动作、文字与常用聊天语境，仅输出 1 行 JSON 数组（3 到 6 个简短中文标签），例如 ["开心","比心","谢谢"]，不要输出任何额外解释。',
          prompt: `表情文件名：${entry.fileName}，分组：${entry.pack}。请生成简短中文标签数组：`,
          images: [{ mimeType: resolved.mimeType, dataBase64: verifiedDataBase64 }],
          maxOutputTokens: 160,
          timeoutMs: 25_000,
          operation: 'judge',
          sessionId: null,
          signal: controller.signal,
        });
        if (res.usage) {
          this.host.service.recordAuxiliaryUsage({
            ...res.usage,
            providerId: rawProvider,
            modelId: rawModel,
            sessionId: null,
            turnId: null,
            callId: `sticker_tag_${Date.now()}`,
            role: 'auxiliary',
            status: 'completed',
            createdAt: this.clock.nowIso(),
          });
        }
        const match = res.text.match(/\[[\s\S]*\]/);
        if (!match) {
          failed += 1;
          continue;
        }
        const parsed = JSON.parse(match[0]) as unknown;
        if (!Array.isArray(parsed)) {
          failed += 1;
          continue;
        }
        const cleanTags = [
          ...new Set(
            parsed
              .filter((t): t is string => typeof t === 'string')
              .map((t) => t.trim())
              .filter((t) => t.length > 0 && t.length <= 20),
          ),
        ].slice(0, 8);
        if (cleanTags.length > 0) {
          itemsToSave.push({ id: entry.id, aiTags: cleanTags, expectedSha256: verifiedSha256 });
        } else {
          failed += 1;
        }
      } catch (err) {
        failed += 1;
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
    const skipped = entries.length - candidates.length;
    let tagged = 0;
    let staleCount = 0;
    if (itemsToSave.length > 0) {
      const saved = await this.host.pluginHost.invoke('sticker-pack', 'setAiTags', {
        items: itemsToSave,
        expectedDirectoryKey: indexedRaw.directoryKey,
        requireContentHash: true,
      }) as { updatedCount?: number; staleCount?: number; directoryChanged?: boolean };
      if (saved?.directoryChanged) {
        return { tagged: 0, skipped, failed: failed + itemsToSave.length, message: t('errors.scheduleRuntime.stickerFolderChanged') };
      }
      tagged = saved?.updatedCount ?? 0;
      staleCount = typeof saved?.staleCount === 'number'
        ? saved.staleCount
        : Math.max(0, itemsToSave.length - tagged);
      failed += staleCount;
    }
    const message =
      tagged > 0
        ? (failed > 0
          ? t('errors.hostStage.stickersTaggedPartial', { tagged, failed })
          : t('errors.hostStage.stickersTagged', { tagged }))
        : staleCount > 0 && !lastError
          ? t('errors.scheduleRuntime.stickerFileChanged')
          : lastError
            ? t('errors.scheduleRuntime.stickerTagFailed', { detail: lastError })
            : t('errors.scheduleRuntime.stickerNoTags');
    return { tagged, skipped, failed, message };
  }
}
