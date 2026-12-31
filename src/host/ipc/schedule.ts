import { t } from '../../shared/i18n/index.js';
import { unsupported } from '../../core/errors.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import {
  personalScheduleIdInputSchema,
  personalScheduleToggleInputSchema,
  savePersonalScheduleInputSchema,
} from '../ipc-schemas.js';
import type { DesktopHostActions } from '../ipc-router.js';
import type { IpcHandlerRegistrar, IpcInputParser } from './registration.js';

/**
 * 个人定时任务宿主动作（全部可选：缺项即「当前宿主未提供定时服务」）。
 *
 * 用 `Pick` 取根路由既有公开类型，避免同一组方法在两处各写一份声明后漂移。
 */
export type ScheduleHostActions = Pick<
  DesktopHostActions,
  'scheduleList' | 'scheduleSave' | 'scheduleDelete' | 'scheduleToggle' | 'scheduleRunNow'
>;

/**
 * 个人定时任务 IPC 门面。
 *
 * 口径：宿主未接入定时服务时一律报 UNSUPPORTED，界面据此如实说明「当前宿主未提供定时服务」。
 */
export function registerScheduleHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  hostActions: ScheduleHostActions,
): void {
  registerHandler(IPC_CHANNELS.SCHEDULE_LIST, () => {
    if (!hostActions.scheduleList) {
      throw unsupported(t('errors.ipcHost.scheduleList'));
    }
    return hostActions.scheduleList();
  });
  registerHandler(IPC_CHANNELS.SCHEDULE_SAVE, (_wc, raw) => {
    const input = parseWithSchema(savePersonalScheduleInputSchema, raw);
    if (!hostActions.scheduleSave) {
      throw unsupported(t('errors.ipcHost.scheduleSave'));
    }
    return hostActions.scheduleSave(input);
  });
  registerHandler(IPC_CHANNELS.SCHEDULE_DELETE, (_wc, raw) => {
    const input = parseWithSchema(personalScheduleIdInputSchema, raw);
    if (!hostActions.scheduleDelete) {
      throw unsupported(t('errors.ipcHost.scheduleDelete'));
    }
    return hostActions.scheduleDelete(input);
  });
  registerHandler(IPC_CHANNELS.SCHEDULE_TOGGLE, (_wc, raw) => {
    const input = parseWithSchema(personalScheduleToggleInputSchema, raw);
    if (!hostActions.scheduleToggle) {
      throw unsupported(t('errors.ipcHost.scheduleToggle'));
    }
    return hostActions.scheduleToggle(input);
  });
  registerHandler(IPC_CHANNELS.SCHEDULE_RUN_NOW, (_wc, raw) => {
    const input = parseWithSchema(personalScheduleIdInputSchema, raw);
    if (!hostActions.scheduleRunNow) {
      throw unsupported(t('errors.ipcHost.scheduleRun'));
    }
    return hostActions.scheduleRunNow(input);
  });
}
