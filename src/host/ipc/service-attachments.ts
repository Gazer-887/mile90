import type { SessionService } from '../../core/session-service.js';
import type { DesktopCommandActions } from './command.js';
import type {
  DesktopMemoryActions,
  DesktopSubagentActions,
} from './host-actions.js';
import type { DesktopHookActions } from './hooks.js';
import type { DesktopReviewActions } from './review.js';
export type { DesktopReviewActions } from './review.js';
import type { DesktopSkillActions } from './skill.js';

/**
 * 运行时能力与 `SessionService` 的绑定表（attach/get 门面）。
 *
 * 为什么用 WeakMap 而不是普通 Map：能力实现与 `SessionService` 同生命周期，
 * 服务被回收时绑定随之消失，不留悬挂引用（普通 Map 会一直持有强引用）。
 *
 * 语义（不可变）：`attach*` 覆盖式写入；`get*` 在未绑定时返回 `undefined`，
 * 由调用方（路由组装根）决定是报 UNSUPPORTED 还是回落到别处。
 */
const attachedSubagentIpcMap = new WeakMap<SessionService, DesktopSubagentActions>();
const attachedMemoryIpcMap = new WeakMap<SessionService, DesktopMemoryActions>();
const attachedSkillIpcMap = new WeakMap<SessionService, DesktopSkillActions>();
const attachedCommandIpcMap = new WeakMap<SessionService, DesktopCommandActions>();
const attachedHookIpcMap = new WeakMap<SessionService, DesktopHookActions>();
const attachedReviewIpcMap = new WeakMap<SessionService, DesktopReviewActions>();

export function attachSubagentIpcToService(
  service: SessionService,
  actions: DesktopSubagentActions,
): void {
  attachedSubagentIpcMap.set(service, actions);
}

export function getAttachedSubagentIpc(
  service: SessionService,
): DesktopSubagentActions | undefined {
  return attachedSubagentIpcMap.get(service);
}

export function attachMemoryIpcToService(
  service: SessionService,
  actions: DesktopMemoryActions,
): void {
  attachedMemoryIpcMap.set(service, actions);
}

export function getAttachedMemoryIpc(
  service: SessionService,
): DesktopMemoryActions | undefined {
  return attachedMemoryIpcMap.get(service);
}

export function attachSkillIpcToService(
  service: SessionService,
  actions: DesktopSkillActions,
): void {
  attachedSkillIpcMap.set(service, actions);
}

export function getAttachedSkillIpc(
  service: SessionService,
): DesktopSkillActions | undefined {
  return attachedSkillIpcMap.get(service);
}

export function attachCommandIpcToService(
  service: SessionService,
  actions: DesktopCommandActions,
): void {
  attachedCommandIpcMap.set(service, actions);
}

export function getAttachedCommandIpc(
  service: SessionService,
): DesktopCommandActions | undefined {
  return attachedCommandIpcMap.get(service);
}

export function attachHookIpcToService(
  service: SessionService,
  actions: DesktopHookActions,
): void {
  attachedHookIpcMap.set(service, actions);
}

export function getAttachedHookIpc(
  service: SessionService,
): DesktopHookActions | undefined {
  return attachedHookIpcMap.get(service);
}

export function attachReviewIpcToService(
  service: SessionService,
  actions: DesktopReviewActions,
): void {
  attachedReviewIpcMap.set(service, actions);
}

export function getAttachedReviewIpc(
  service: SessionService,
): DesktopReviewActions | undefined {
  return attachedReviewIpcMap.get(service);
}
