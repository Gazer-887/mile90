import { unsupported } from '../../core/errors.js';
import type { BackgroundTaskChangeEvent } from '../../shared/contracts.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import { listScopedBackgroundTasksInputSchema, getBackgroundTaskTailInputSchema } from '../ipc-schemas.js';
import type { RegisterDesktopIpcOptions } from './router-types.js';
import { createEventPump, type EventPumpLifecycle } from './event-pump.js';
import type { IpcHandlerRegistrar, IpcInputParser, IpcTargetWebContents } from './registration.js';

export function registerBackgroundTaskHandlers(
  register: IpcHandlerRegistrar<IpcTargetWebContents>,
  parse: IpcInputParser,
  options: RegisterDesktopIpcOptions,
): EventPumpLifecycle {
  const service = () => {
    if (!options.hostActions.backgroundTasks) throw unsupported('backgroundTasks');
    return options.hostActions.backgroundTasks;
  };
  const pump = createEventPump<BackgroundTaskChangeEvent>({
    channel: IPC_CHANNELS.BACKGROUND_TASKS_EVENT,
    getWindowWebContents: options.getWindowWebContents,
    source: options.hostActions.backgroundTasks ? { subscribe: listener => service().subscribeBackgroundTasks(listener) } : undefined,
  });
  register(IPC_CHANNELS.BACKGROUND_TASKS_LIST, (_, raw) =>
    service().listScopedBackgroundTasks(parse(listScopedBackgroundTasksInputSchema, raw).sessionId));
  register(IPC_CHANNELS.BACKGROUND_TASKS_TAIL, (_, raw) =>
    service().getBackgroundTaskTail(parse(getBackgroundTaskTailInputSchema, raw)));
  register(IPC_CHANNELS.BACKGROUND_TASKS_SUBSCRIBE, wc => {
    service();
    pump.subscribeWindow(wc.id);
    return { subscribed: true };
  });
  register(IPC_CHANNELS.BACKGROUND_TASKS_UNSUBSCRIBE, wc => {
    service();
    pump.cleanupWindow(wc.id);
    return { subscribed: false };
  });
  return pump;
}
