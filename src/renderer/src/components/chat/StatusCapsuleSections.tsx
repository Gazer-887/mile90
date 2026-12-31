import { t } from '@shared/i18n/index.js';
import { useI18n } from '@renderer/i18n';
import { useId, useState } from 'react';
import { ChevronDown, ChevronRight, FileDiff, Paperclip, Sparkles } from 'lucide-react';
import type { FileChange, Message } from '@shared/contracts';
import { CollapsibleSection } from '@renderer/components/ui/CollapsibleSection';
import { extractBaseName, extractDirPath } from '@renderer/utils/format';

/**
 * 状态胶囊的分组内容（E-13）。
 *
 * 为什么抽出来：`WorkspacePanel.tsx` 已 1,571 行，再往里塞产物/附件/技能三组
 * 加上折叠与「查看全部」会让它更难读；这里只管「一组可折叠的条目」这一件事。
 *
 * 三条统一口径：
 * ① **空组自动隐藏**：没有内容就不渲染分组，连标题都不占位；
 * ② **默认最多 4 条 + 「查看全部」**：长列表不撑破浮层，展开后限高滚动；
 * ③ **细线分块**而不是 `divide-y`：分组之间用 1px 细线，条目之间靠间距。
 */

export const SECTION_PREVIEW_LIMIT = 4;
const SECTION_MAX_HEIGHT_CLASS = 'max-h-56 overflow-y-auto thin-scrollbar';

/** 同路径合并后的改动条目：取最新一条的行数与 id，保留被合并的次数。 */
export interface MergedFileChange {
  /** 最新一条的 id：`ChangesPane` 按它定位。 */
  id: string;
  path: string;
  addedLines: number | null;
  removedLines: number | null;
  /** 同一路径被改过几次（>1 时显示次数徽标）。 */
  occurrences: number;
  /** 最新一条的完整记录：点开时要拿它去打开 diff。 */
  latest: FileChange;
}

/**
 * 按路径归并改动，**取最新一条**。
 *
 * 为什么必须合并：同一文件在一次会话里被改十几轮很常见，不合并的话浮层里
 * 会出现一长串同名条目，而用户想看的只有「它现在改成什么样了」。
 * 取最新一条而不是最早一条：diff 要展示的是当前状态。
 */
export function mergeFileChangesByPath(changes: readonly FileChange[]): MergedFileChange[] {
  const byPath = new Map<string, MergedFileChange>();
  for (const change of changes) {
    const existing = byPath.get(change.path);
    if (!existing) {
      byPath.set(change.path, {
        id: change.id,
        path: change.path,
        addedLines: change.addedLines,
        removedLines: change.removedLines,
        occurrences: 1,
        latest: change,
      });
      continue;
    }
    // createdAt 更新的那条胜出；时间相同则后出现的胜出（列表顺序即写入顺序）。
    const newer = change.createdAt >= existing.latest.createdAt ? change : existing.latest;
    byPath.set(change.path, {
      id: newer.id,
      path: change.path,
      addedLines: newer.addedLines,
      removedLines: newer.removedLines,
      occurrences: existing.occurrences + 1,
      latest: newer,
    });
  }
  return [...byPath.values()];
}

/** 附件按 `path + sha256` 去重：同一张图贴两次只显示一条。 */
export interface DedupedAttachment {
  key: string;
  path: string;
  name: string;
  sha256: string | null;
}

export function dedupeAttachments(messages: readonly Message[]): DedupedAttachment[] {
  const seen = new Map<string, DedupedAttachment>();
  for (const message of messages) {
    for (const attachment of message.attachments ?? []) {
      const key = `${attachment.path}|${attachment.sha256 ?? ''}`;
      if (seen.has(key)) continue;
      seen.set(key, {
        key,
        path: attachment.path,
        name: attachment.name ?? extractBaseName(attachment.path),
        sha256: attachment.sha256 ?? null,
      });
    }
  }
  return [...seen.values()];
}

/** 一组可折叠的条目：标题带数量徽章，默认最多 4 条。 */
function CapsuleGroup({
  section,
  title,
  count,
  children,
}: {
  section: 'file-changes' | 'artifacts' | 'attachments' | 'used-skills';
  title: 'team.fileChanges' | 'team.artifacts' | 'team.attachments' | 'team.usedSkills';
  count: number;
  children: (limit: number) => React.ReactNode;
}) {
  useI18n();
  const instanceId = useId();
  const [expanded, setExpanded] = useState(true);
  const [showAll, setShowAll] = useState(false);
  if (count === 0) return null;
  const overflow = count > SECTION_PREVIEW_LIMIT;
  const bodyId = `capsule-section-${section}-${instanceId}`;
  return (
    <div className="border-t border-[var(--border-hairline)] px-3 py-2 first:border-t-0">
      {/* 整组折叠：标题本身是带 aria-expanded 的按钮，数量徽章就在标题里。 */}
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={bodyId}
        onClick={() => setExpanded((value) => !value)}
        className="flex w-full items-center justify-between gap-2 rounded-[var(--radius-control)] px-2 py-1 text-left text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
      >
        <span className="flex items-center gap-1.5 font-medium">
          {expanded
            ? <ChevronDown className="icon-12 shrink-0" aria-hidden="true" />
            : <ChevronRight className="icon-12 shrink-0" aria-hidden="true" />}
          {t(title)}
          <span className="rounded-[var(--radius-tag)] bg-[var(--bg-subtle)] px-1 text-[length:var(--fs-count)] text-[var(--text-muted)]">
            {count}
          </span>
        </span>
      </button>
      <CollapsibleSection open={expanded} id={bodyId} innerClassName="mt-1">
        <div className={`space-y-0.5 ${SECTION_MAX_HEIGHT_CLASS}`}>
          {children(showAll ? count : SECTION_PREVIEW_LIMIT)}
        </div>
        {overflow ? (
          <button
            type="button"
            aria-expanded={showAll}
            onClick={() => setShowAll((value) => !value)}
            className="mt-1 inline-flex items-center gap-1 px-2 py-1 text-[length:var(--fs-xs)] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            {showAll ? t('team.collapse') : t('team.showAllItems', { count: count })}
          </button>
        ) : null}
      </CollapsibleSection>
    </div>
  );
}

function DiffProportion({ added, removed }: { added: number | null; removed: number | null }) {
  if (added === null || removed === null || added + removed <= 0) return null;
  const addedShare = added / (added + removed);
  return (
    <span aria-hidden="true" className="relative inline-block h-[3px] w-8 overflow-hidden rounded-full">
      <span className="absolute inset-0 origin-left bg-[var(--diff-add)]" style={{ transform: `scaleX(${addedShare})` }} />
      <span className="absolute inset-0 origin-right bg-[var(--diff-del)]" style={{ transform: `scaleX(${1 - addedShare})` }} />
    </span>
  );
}

export interface StatusCapsuleSectionsProps {
  fileChanges: readonly FileChange[];
  messages: readonly Message[];
  usedSkills: readonly string[];
  onOpenFileDiff: (change: FileChange) => void;
  onOpenAttachment?: (path: string, sha256: string | null) => void;
  /** 关闭浮层：点条目时先关 Popover（z-[60]）再开预览（z-[58..59]），否则预览被盖住。 */
  onBeforeOpenItem?: () => void;
}

export function StatusCapsuleSections({
  fileChanges,
  messages,
  usedSkills,
  onOpenFileDiff,
  onOpenAttachment,
  onBeforeOpenItem,
}: StatusCapsuleSectionsProps) {
  const merged = mergeFileChangesByPath(fileChanges);
  const attachments = dedupeAttachments(messages);
  // 产物：模型生成并落盘的 HTML（`dsh-ui` 围栏 + .html 改动）。
  const artifacts = merged.filter((item) => item.path.toLowerCase().endsWith('.html'));

  return (
    <>
      <CapsuleGroup section="file-changes" title="team.fileChanges" count={merged.length}>
        {(limit) => merged.slice(0, limit).map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => {
              onBeforeOpenItem?.();
              onOpenFileDiff(item.latest);
            }}
            className="flex w-full items-center justify-between gap-2 rounded-[var(--radius-control)] px-2 py-1 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <FileDiff className="icon-14 shrink-0 text-[var(--status-readonly)]" aria-hidden="true" />
              <span className="truncate text-[var(--text-primary)]">{extractBaseName(item.path)}</span>
              <span className="truncate text-[var(--text-faint)]">{extractDirPath(item.path)}</span>
              {item.occurrences > 1 ? (
                <span className="shrink-0 rounded-[var(--radius-tag)] bg-[var(--bg-subtle)] px-1 text-[length:var(--fs-count)] text-[var(--text-muted)]">
                  ×{item.occurrences}
                </span>
              ) : null}
            </span>
            <span className="inline-flex shrink-0 items-center gap-1 font-[family-name:var(--font-mono)]">
              <DiffProportion added={item.addedLines} removed={item.removedLines} />
              <span className="text-[var(--diff-add)]">
                {item.addedLines === null ? '+—' : `+${item.addedLines}`}
              </span>{' '}
              <span className="text-[var(--diff-del)]">
                {item.removedLines === null ? '-—' : `-${item.removedLines}`}
              </span>
            </span>
          </button>
        ))}
      </CapsuleGroup>

      <CapsuleGroup section="artifacts" title="team.artifacts" count={artifacts.length}>
        {(limit) => artifacts.slice(0, limit).map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => {
              onBeforeOpenItem?.();
              onOpenFileDiff(item.latest);
            }}
            className="flex w-full min-w-0 items-center gap-1.5 rounded-[var(--radius-control)] px-2 py-1 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <FileDiff className="icon-14 shrink-0 text-[var(--status-readonly)]" aria-hidden="true" />
            <span className="truncate text-[var(--text-primary)]">{extractBaseName(item.path)}</span>
          </button>
        ))}
      </CapsuleGroup>

      <CapsuleGroup section="attachments" title="team.attachments" count={attachments.length}>
        {(limit) => attachments.slice(0, limit).map((item) => (
          <button
            key={item.key}
            type="button"
            onClick={() => {
              // 先关 Popover 再开预览：Popover 是 z-[60]，预览 z-[58..59]，
              // 不先关就会出现「点了附件被浮层盖住」的 z-index 倒挂。
              onBeforeOpenItem?.();
              onOpenAttachment?.(item.path, item.sha256);
            }}
            className="flex w-full min-w-0 items-center gap-1.5 rounded-[var(--radius-control)] px-2 py-1 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <Paperclip className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
            <span className="truncate text-[var(--text-primary)]">{item.name}</span>
          </button>
        ))}
      </CapsuleGroup>

      <CapsuleGroup section="used-skills" title="team.usedSkills" count={usedSkills.length}>
        {(limit) => usedSkills.slice(0, limit).map((slug) => (
          <div key={slug} className="flex min-w-0 items-center gap-1.5 px-2 py-1">
            <Sparkles className="icon-14 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
            <span className="truncate text-[var(--text-secondary)]">{slug}</span>
          </div>
        ))}
      </CapsuleGroup>
    </>
  );
}
