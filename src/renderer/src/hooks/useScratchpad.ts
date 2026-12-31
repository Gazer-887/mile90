import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  SaveScratchpadNoteInput,
  ScratchpadColor,
  ScratchpadNote,
} from '@shared/contracts';
import { getBridgeOrNull } from '@renderer/services/host-bridge';

/**
 * 便签纸条墙（M12-2）。
 *
 * 关键约束：
 * 1. **桌面与归档箱分开读**：归档不是删除，「放回桌面」必须能原样找回
 *    （颜色、置顶、排序都还在）。所以两个列表各自读，不在前端做过滤——
 *    前端过滤一旦和后端口径漂移，归档的便签就再也找不回来。
 * 2. 同一便签串行写入，排队期间以最新本地快照合并编辑。
 * 3. 写后回读桌面和归档列表，回读期间保护仍待写入的快照。
 */
export interface ScratchpadState {
  available: boolean;
  notes: ScratchpadNote[];
  archivedNotes: ScratchpadNote[];
  loading: boolean;
  saving: boolean;
  refresh: () => Promise<void>;
  create: (input?: Partial<SaveScratchpadNoteInput>) => Promise<ScratchpadNote | null>;
  update: (id: string, patch: Partial<SaveScratchpadNoteInput>) => Promise<ScratchpadNote | null>;
  setColor: (id: string, color: ScratchpadColor) => Promise<void>;
  togglePin: (id: string) => Promise<void>;
  archive: (id: string) => Promise<void>;
  unarchive: (id: string) => Promise<void>;
  remove: (id: string) => Promise<boolean>;
  /** 按给定顺序重排桌面便签，写回每条的 sortOrder。 */
  reorder: (orderedIds: readonly string[]) => Promise<void>;
}

/** 便签作为附件导入会话时的最小载荷（零 Schema：正文与颜色都来自既有字段）。 */
export interface ScratchpadAttachmentNote {
  id: string;
  content: string;
  color: ScratchpadColor;
}

export function useScratchpad(): ScratchpadState {
  const [available, setAvailable] = useState(false);
  const [notes, setNotes] = useState<ScratchpadNote[]>([]);
  const [archivedNotes, setArchivedNotes] = useState<ScratchpadNote[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const requestSeq = useRef(0);
  const latestNotesRef = useRef(new Map<string, ScratchpadNote>());
  const writeQueues = useRef(new Map<string, Promise<unknown>>());
  const pendingSaves = useRef(0);

  const refresh = useCallback(async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.listScratchpadNotes) {
      setAvailable(false);
      return;
    }
    const seq = ++requestSeq.current;
    setLoading(true);
    try {
      const [desk, archived] = await Promise.all([
        bridge.listScratchpadNotes(false),
        bridge.listScratchpadNotes(true),
      ]);
      if (seq !== requestSeq.current) return;
      const next = new Map([...desk, ...archived].map((note) => [note.id, note]));
      for (const id of writeQueues.current.keys()) {
        const pending = latestNotesRef.current.get(id);
        if (pending) next.set(id, pending);
      }
      latestNotesRef.current = next;
      setAvailable(true);
      setNotes(desk);
      setArchivedNotes(archived);
    } catch {
      if (seq !== requestSeq.current) return;
      // 读取失败保留上一次内容：便签是用户手写的，清空比不刷新更糟。
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const bridge = getBridgeOrNull();
    if (!bridge?.onHarnessUiAction) return undefined;
    return bridge.onHarnessUiAction((event) => {
      if (event.kind === 'scratchpad_changed') {
        void refresh();
      }
    });
  }, [refresh]);

  const writeAndRefresh = useCallback(async <T,>(write: () => Promise<T>): Promise<T> => {
    pendingSaves.current += 1;
    setSaving(true);
    try {
      return await write();
    } finally {
      await refresh();
      pendingSaves.current -= 1;
      setSaving(pendingSaves.current > 0);
    }
  }, [refresh]);

  const enqueueById = useCallback(<T,>(id: string, write: () => Promise<T>): Promise<T> => {
    const previous = writeQueues.current.get(id);
    const task = previous ? previous.then(write, write) : Promise.resolve().then(write);
    writeQueues.current.set(id, task);
    return task.finally(() => {
      if (writeQueues.current.get(id) === task) writeQueues.current.delete(id);
    });
  }, []);

  const create = useCallback(async (input: Partial<SaveScratchpadNoteInput> = {}) => {
    const saveNote = getBridgeOrNull()?.saveScratchpadNote;
    if (!saveNote) return null;
    return writeAndRefresh(() => saveNote({ content: '', ...input }));
  }, [writeAndRefresh]);

  const patchNote = useCallback((id: string, patch: Partial<SaveScratchpadNoteInput>) => {
    const saveNote = getBridgeOrNull()?.saveScratchpadNote;
    const existing = latestNotesRef.current.get(id);
    if (!saveNote || !existing) return null;
    latestNotesRef.current.set(id, { ...existing, ...patch, id });
    return enqueueById(id, () => {
      const { content, color, pinned, sortOrder, projectId, sessionId } = latestNotesRef.current.get(id)!;
      return saveNote({
        id,
        content, color, pinned, sortOrder, projectId, sessionId,
        archived: patch.archived,
      });
    });
  }, [enqueueById]);

  const update = useCallback(async (id: string, patch: Partial<SaveScratchpadNoteInput>) => {
    const task = patchNote(id, patch);
    return task ? writeAndRefresh(() => task) : null;
  }, [patchNote, writeAndRefresh]);

  const setColor = useCallback(async (id: string, color: ScratchpadColor) => {
    await update(id, { color });
  }, [update]);
  const togglePin = useCallback(async (id: string) => {
    const existing = latestNotesRef.current.get(id);
    if (existing) await update(id, { pinned: !existing.pinned });
  }, [update]);
  const archive = useCallback(async (id: string) => { await update(id, { archived: true }); }, [update]);
  const unarchive = useCallback(async (id: string) => { await update(id, { archived: false }); }, [update]);

  const remove = useCallback(async (id: string) => {
    const deleteNote = getBridgeOrNull()?.deleteScratchpadNote;
    if (!deleteNote) return false;
    return writeAndRefresh(() => enqueueById(id, () => deleteNote(id)));
  }, [enqueueById, writeAndRefresh]);

  /**
   * 拖拽重排：只写 sortOrder，不碰正文/颜色/置顶。
   * 先一次性发出所有变化，再统一回读——逐条回读会让卡片在拖拽后闪跳。
   */
  const reorder = useCallback(async (orderedIds: readonly string[]) => {
    const writes = orderedIds.flatMap((id, index) => {
      const existing = latestNotesRef.current.get(id);
      const sortOrder = index * 10;
      if (!existing || existing.archivedAt || existing.sortOrder === sortOrder) return [];
      const task = patchNote(id, { sortOrder });
      return task ? [task] : [];
    });
    if (writes.length === 0) return;
    await writeAndRefresh(async () => {
      const results = await Promise.allSettled(writes);
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    });
  }, [patchNote, writeAndRefresh]);

  return {
    available, notes, archivedNotes, loading, saving,
    refresh, create, update, setColor, togglePin, archive, unarchive, remove, reorder,
  };
}
