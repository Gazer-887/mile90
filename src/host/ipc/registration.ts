import type { ZodType } from 'zod';
import type { IpcWebContentsLike } from '../ipc-security.js';

export interface IpcTargetWebContents extends IpcWebContentsLike {
  send(channel: string, payload: unknown): void;
  isDestroyed?(): boolean;
}

export type IpcInputParser = <T>(schema: ZodType<T>, raw: unknown) => T;

export type IpcHandlerRegistrar<Sender = unknown> = <T>(
  channel: string,
  handler: (sender: Sender, rawArg: unknown) => Promise<T> | T,
) => void;
