import { desktopPathKey } from '@shared/desktop-path-key';

const WORKBENCH_FILE_DRAG = 'application/x-jiushililu-workbench-file';

export function writeWorkbenchFileDrag(transfer: DataTransfer, path: string): void {
  transfer.setData(WORKBENCH_FILE_DRAG, path);
  transfer.effectAllowed = 'copy';
}

export function isWorkbenchFileDrag(transfer: Pick<DataTransfer, 'types'> | null): boolean {
  return transfer?.types.includes(WORKBENCH_FILE_DRAG) ?? false;
}

export function readWorkbenchFileDrag(transfer: DataTransfer): string {
  return transfer.getData(WORKBENCH_FILE_DRAG);
}

export function isFileLikeDrag(transfer: Pick<DataTransfer, 'types'> | null): boolean {
  return !!transfer && (isWorkbenchFileDrag(transfer) || transfer.types.includes('Files'));
}

export function filterExplorerImportFiles(
  transfer: DataTransfer,
  workspaceRoot: string,
  resolvePath: (file: File) => string | null | undefined,
): File[] {
  if (isWorkbenchFileDrag(transfer)) return [];
  const root = desktopPathKey(workspaceRoot);
  const prefix = root.endsWith('/') ? root : root + '/';
  return Array.from(transfer.files).filter((file) => {
    const target = resolvePath(file);
    if (!target || !root) return true;
    const key = desktopPathKey(target);
    // Windows 原生拖拽只带文件路径，落回同一工作区时不会携带应用内标记。
    return key !== root && !key.startsWith(prefix);
  });
}
