import { t } from '../shared/i18n/index.js';
import { notFound, unsupported } from '../core/errors.js';
import {
  UnsupportedWorkbenchPort,
  type StoragePort,
  type WorkbenchPort,
} from '../core/ports.js';
import type {
  FileChange,
  WorkbenchDiffInput,
  WorkbenchFileContent,
  WorkbenchPtyCreateInput,
  WorkbenchPtyEvent,
  WorkbenchPtySessionInfo,
  WorkbenchReadFileInput,
  WorkbenchReadFileRawInput,
  WorkbenchReadTreeInput,
  WorkbenchTreeNode,
  WorkbenchWriteFileInput,
} from '../shared/contracts.js';
import type { PtyHostService } from './pty-host.js';

export type WorkbenchFsPort = Pick<
  WorkbenchPort,
  'readFile' | 'readFileRaw' | 'writeFile' | 'readTree' | 'getDiff'
> & {
  restoreFileChange?: (input: { sessionId: string; changeId: string }) => Promise<FileChange>;
};

export class HostWorkbenchAdapter implements WorkbenchPort {
  private readonly storage: Pick<StoragePort, 'getSession'>;
  private readonly ptyHost: PtyHostService;
  private readonly fsPort: WorkbenchFsPort;

  constructor(options: {
    storage: Pick<StoragePort, 'getSession'>;
    ptyHost: PtyHostService;
    fsPort?: WorkbenchFsPort;
  }) {
    this.storage = options.storage;
    this.ptyHost = options.ptyHost;
    this.fsPort = options.fsPort ?? new UnsupportedWorkbenchPort();
  }

  async readFile(input: WorkbenchReadFileInput): Promise<WorkbenchFileContent> {
    return this.fsPort.readFile(input);
  }

  async readFileRaw(input: WorkbenchReadFileRawInput): Promise<WorkbenchFileContent> {
    return this.fsPort.readFileRaw(input);
  }

  async writeFile(input: WorkbenchWriteFileInput): Promise<FileChange> {
    return this.fsPort.writeFile(input);
  }

  async readTree(input: WorkbenchReadTreeInput): Promise<WorkbenchTreeNode[]> {
    return this.fsPort.readTree(input);
  }

  async getDiff(input: WorkbenchDiffInput): Promise<FileChange[]> {
    return this.fsPort.getDiff(input);
  }

  async restoreFileChange(input: {
    sessionId: string;
    changeId: string;
  }): Promise<FileChange> {
    if (!this.fsPort.restoreFileChange) {
      throw unsupported(t('errors.hostStage.snapshotRestoreUnavailable'));
    }
    return this.fsPort.restoreFileChange(input);
  }

  async ptyCreate(
    input: WorkbenchPtyCreateInput,
  ): Promise<WorkbenchPtySessionInfo> {
    return this.ptyHost.create(input, (sessionId) => {
      const session = this.storage.getSession(sessionId);
      if (!session) {
        throw notFound('Session', sessionId);
      }
      return session.workspaceRoot;
    });
  }

  async ptyWrite(ptyId: string, data: string): Promise<void> {
    this.ptyHost.write(ptyId, data);
  }

  async ptyResize(ptyId: string, cols: number, rows: number): Promise<void> {
    this.ptyHost.resize(ptyId, cols, rows);
  }

  async ptyClose(ptyId: string): Promise<void> {
    this.ptyHost.close(ptyId);
  }

  ptySubscribe(
    ptyId: string,
    listener: (event: WorkbenchPtyEvent) => void,
  ): () => void {
    return this.ptyHost.subscribe(ptyId, listener);
  }

  ptyStartTakeover(ptyId: string): { startedAt: string } {
    return this.ptyHost.startTakeover(ptyId);
  }

  ptyEndTakeover(ptyId: string): {
    startedAt: string;
    endedAt: string;
    inputs: string[];
    outputTail: string;
  } | null {
    return this.ptyHost.endTakeover(ptyId);
  }
}
