import { useI18n } from '@renderer/i18n';
import React, { useEffect, useId, useRef, useState } from 'react';
import { ArrowLeft, ChevronDown, ChevronRight, Plus, Search } from 'lucide-react';
import { Button } from '@renderer/components/ui/Button';

/**
 * 设置页共用的「左精简清单 + 右独立滚动详情」骨架（R17 / R47#2）。
 *
 * 为什么复用同一骨架：七个设置页此前各写一套左栏宽度、搜索框、选中态与窄窗退化
 * （有的干脆没有），同页里还会出现「列表被详情撑长、详情被列表挤窄」的互相牵连。
 * 这里把三件事固定下来：
 * - 左栏约 210px、独立滚动，只放「彩点/图标 + 名称 + 极轻状态标」三元素；
 * - 右侧详情独立滚动，留足留白，不继承左栏滚动位置；
 * - 窄窗（< 880px）退化为「列表 / 详情」两态，选中即进详情、返回回列表。
 * 键盘：列表项支持 ↑/↓ 移动选中并把焦点带到目标行。
 */

export interface MasterDetailItem {
  id: string;
  label: string;
  /** 第二行极轻说明（来源、摘要、数量）。 */
  description?: string;
  /** 行尾状态标（默认、已停用、待安装等），保持轻量。 */
  badge?: React.ReactNode;
  /** 行首图标或彩点。 */
  icon?: React.ReactNode;
  /** 过滤用的附加关键词；不传时只匹配 label。 */
  keywords?: string;
  /** 行尾独立控件（开关、勾选等）。放在按钮外，避免嵌套可交互元素。 */
  trailing?: React.ReactNode;
}

/** 左栏分组：不同实体的平级分组（如「供应商 / 模型路由组」「自建 / 内置预设」）。 */
export interface MasterDetailSection {
  id: string;
  label: string;
  items: readonly MasterDetailItem[];
  /** 分组标题右侧的行内动作（如 `+ 新建路由组`）。 */
  action?: React.ReactNode;
  /** 是否支持折叠收起（用于内置技能、内置命令、内置预设等）。 */
  collapsible?: boolean;
  /** 受控折叠状态；未传时使用组件内部状态并以 defaultCollapsed 为初值。 */
  collapsed?: boolean;
  /** 非受控模式的默认折叠态。 */
  defaultCollapsed?: boolean;
  /** 点击折叠头时的回调。 */
  onToggleCollapsed?: (nextCollapsed: boolean) => void;
  /** 筛选强制展开时锁定折叠按钮，准确反映当前不可收起。 */
  collapseLocked?: boolean;
  /** 搜索为空且条目数为 0 时也保留分组头，用于清晰呈现 0 计数或折叠入口。 */
  keepWhenEmpty?: boolean;
}

export interface MasterDetailLayoutProps {
  /** 左栏清单的可访问名称（如「已安装插件」）。 */
  listLabel: string;
  /** 清单无任何条目时的空态内容；传 null 可让调用方自行呈现不可用状态。 */
  emptyListLabel?: React.ReactNode;
  /** 左栏清单底部常驻区（如在滚动区外固定的主操作）。 */
  listFooter?: React.ReactNode;
  /** 搜索框占位与可访问名。 */
  searchPlaceholder: string;
  /** 搜索框可访问名；不传时同 placeholder。兼容旧页对 aria-label 的精确断言。 */
  searchLabel?: string;
  /** 搜索词受控值；与 onQueryChange 配合由外部保存检索状态。 */
  query?: string;
  /** 搜索词变化回调；需要把过滤交给宿主（跨页查询）时使用。 */
  onQueryChange?: (query: string) => void;
  /** 搜索由宿主远端完成时关闭客户端二次过滤，避免跨页加载期误裁列表。 */
  remoteSearch?: boolean;
  /** 列表加载状态：在清单内联提示，不卸载搜索框或面板。 */
  loading?: boolean;
  loadingLabel?: string;
  /** 受控窄窗详情态（用于行内新建或自定义列表点击时切入详情）。 */
  detailOpen?: boolean;
  /** 窄窗点击「返回列表」时通知外部同步收起受控详情态。 */
  onDetailClose?: () => void;
  items: readonly MasterDetailItem[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  /** 右侧详情；`null` 表示还没有选中项。 */
  renderDetail: (id: string) => React.ReactNode;
  /** 未选中时右栏的空态文案；不传时显示默认提示。 */
  emptyDetail?: React.ReactNode;
  /** 左栏底部 `+ 新建` 入口。 */
  createAction?: {
    label: string;
    onClick: () => void;
    disabled?: boolean;
    /** 页面级主操作可用 primary；默认 secondary 保持列表内动作轻量。 */
    variant?: 'primary' | 'secondary';
  };
  /** 左栏列表上方的附加区（分组标题、筛选摘要等）。 */
  listHeader?: React.ReactNode;
  /** 右栏顶部工具区，与详情一起滚动。 */
  detailHeader?: React.ReactNode;
  /** 搜索框是否自动聚焦；默认不抢焦点。 */
  autoFocusSearch?: boolean;
  className?: string;
  /** 左栏分组清单；提供时忽略 `items` 的平铺渲染，搜索仍作用于全部分组。 */
  sections?: readonly MasterDetailSection[];
  /**
   * 自定义左栏列表实体。列表行自带开关/动作按钮时使用（`items` 仍决定搜索匹配与
   * 选中合法性），渲染方负责行内 `data-master-item` 与 ↑/↓ 键盘导航。
   */
  listContent?: React.ReactNode;
  /** 左栏宽度覆盖；默认 210px。 */
  listWidthClassName?: string;
  /** 编辑/钻取态隐藏左栏，把详情区当独立子页使用（返回由调用方的详情自带）。 */
  hideList?: boolean;
  /** 列表与详情是否各自承担纵向滚动；嵌入已有滚动容器时关掉，避免双滚动条。 */
  scrollable?: boolean;
  /**
   * 列表非空且当前无有效选中项时是否自动选中第一条可见项（默认 true）。
   * 仅同步选中态，不强切窄窗进入详情页；需要保留右侧总览面板的页面（如 MCP）显式传 false。
   */
  autoSelectFirst?: boolean;
}

export const MasterDetailLayout: React.FC<MasterDetailLayoutProps> = ({
  listLabel,
  emptyListLabel,
  listFooter,
  searchPlaceholder,
  searchLabel,
  query: queryProp,
  onQueryChange,
  remoteSearch = false,
  loading = false,
  loadingLabel,
  detailOpen = false,
  onDetailClose,
  items,
  selectedId,
  onSelect,
  renderDetail,
  emptyDetail,
  createAction,
  listHeader,
  detailHeader,
  autoFocusSearch = false,
  className = '',
  sections,
  listContent,
  listWidthClassName = 'min-[880px]:w-[210px]',
  hideList = false,
  scrollable = true,
  autoSelectFirst = true,
}) => {
  const { t } = useI18n();
  const [internalQuery, setInternalQuery] = useState('');
  const [narrowDetail, setNarrowDetail] = useState(false);
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  const query = queryProp !== undefined ? queryProp : internalQuery;
  const searchRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLElement | null>(null);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const listId = useId();

  useEffect(() => {
    if (autoFocusSearch) searchRef.current?.focus();
  }, [autoFocusSearch]);

  const normalized = query.trim().toLowerCase();
  const matches = (item: MasterDetailItem) =>
    remoteSearch ||
    !normalized ||
    `${item.label} ${item.keywords ?? ''} ${item.description ?? ''}`
      .toLowerCase()
      .includes(normalized);
  const allItems = sections ? sections.flatMap((section) => section.items) : items;
  const isSectionCollapsed = (section: MasterDetailSection): boolean => {
    if (!section.collapsible) return false;
    // 搜索词非空时自动展开含命中项的折叠分组，防止内置项漏搜。
    if (normalized.length > 0) return false;
    if (section.collapsed !== undefined) return section.collapsed;
    return collapsedSections[section.id] ?? Boolean(section.defaultCollapsed);
  };
  const visibleSections = sections
    ? sections
        .map((section) => {
          const filtered = remoteSearch ? [...section.items] : section.items.filter(matches);
          return { ...section, items: filtered, isCollapsed: isSectionCollapsed(section) };
        })
        // 空分组在带新建入口或显式保留时留下，其余在筛选无命中时收起。
        .filter((section) =>
          section.items.length > 0 ||
          (!normalized && (Boolean(section.action) || Boolean(section.keepWhenEmpty))),
        )
    : null;
  const visible = visibleSections
    ? visibleSections.flatMap((section) => (section.isCollapsed ? [] : section.items))
    : (remoteSearch ? allItems : allItems.filter(matches));
  const matchedAnyCount = visibleSections
    ? visibleSections.reduce((sum, section) => sum + section.items.length, 0)
    : visible.length;
  const firstVisibleId = visible[0]?.id ?? null;
  const selectionMatches = Boolean(selectedId && allItems.some(item => item.id === selectedId && matches(item)));
  const emptyListMessage =
    allItems.length === 0 && emptyListLabel !== undefined
      ? emptyListLabel
      : t('settings.a.masterDetail.noResults');
  const showDetailOnNarrow = detailOpen || (narrowDetail && selectionMatches);
  const fallbackId = autoSelectFirst && !loading && !selectionMatches ? firstVisibleId : null;
  const displayedId = detailOpen || hideList || selectionMatches ? selectedId : fallbackId;

  useEffect(() => {
    if (!detailOpen && !selectionMatches) {
      setNarrowDetail(false);
    }
  }, [detailOpen, selectionMatches]);

  useEffect(() => {
    if (hideList) setNarrowDetail(false);
  }, [hideList]);

  useEffect(() => {
    if (!hideList && !detailOpen && fallbackId) onSelectRef.current(fallbackId);
  }, [hideList, detailOpen, fallbackId]);

  const activeIndex = visible.findIndex((item) => item.id === displayedId);

  const moveSelection = (delta: number) => {
    if (visible.length === 0) return;
    const base = activeIndex >= 0 ? activeIndex : delta > 0 ? -1 : 0;
    const next = Math.min(visible.length - 1, Math.max(0, base + delta));
    const target = visible[next];
    if (!target) return;
    onSelect(target.id);
    // 不拼 CSS 选择器：条目 id 可能含引号/方括号，靠 dataset 比对最稳。
    const node = Array.from(
      listRef.current?.querySelectorAll<HTMLElement>('[data-master-item]') ?? [],
    ).find((element) => element.dataset.masterItem === target.id);
    node?.focus();
  };

  const selectItem = (id: string) => {
    onSelect(id);
    setNarrowDetail(true);
  };

  const scroller = scrollable ? 'overflow-y-auto thin-scrollbar' : '';

  const renderListItem = (item: MasterDetailItem) => {
    const selected = item.id === displayedId;
    return (
      <li key={item.id} className="flex min-w-0 items-center gap-1">
        <button
          type="button"
          data-master-item={item.id}
          aria-current={selected ? 'true' : undefined}
          onClick={() => selectItem(item.id)}
          className={[
            'flex w-full min-w-0 flex-1 items-center gap-2 rounded-[var(--radius-control)] px-2 py-1.5 text-left',
            'text-[length:var(--fs-sm)] transition-[background-color,box-shadow] duration-[var(--duration-micro)]',
            'focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]',
            selected
              ? 'bg-[var(--bg-active)] font-medium text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--border-strong)]'
              : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
          ].join(' ')}
        >
          {item.icon ? <span className="flex shrink-0 items-center" aria-hidden="true">{item.icon}</span> : null}
          <span className="min-w-0 flex-1">
            <span className="block truncate">{item.label}</span>
            {item.description ? (
              <span className="block truncate text-[length:var(--fs-count)] text-[var(--text-muted)]">
                {item.description}
              </span>
            ) : null}
          </span>
          {item.badge ?? null}
        </button>
        {item.trailing ? <span className="shrink-0">{item.trailing}</span> : null}
      </li>
    );
  };

  return (
    <div
      className={`flex min-h-0 min-w-0 flex-col gap-4 min-[880px]:flex-row min-[880px]:gap-6 ${className}`}
      data-master-detail=""
      data-narrow-detail={showDetailOnNarrow ? 'true' : 'false'}
    >
      {hideList ? null : (
      <aside
        aria-label={listLabel}
        className={[
          'flex min-h-0 min-w-0 flex-col gap-2 min-[880px]:shrink-0',
          listWidthClassName,
          'min-[880px]:border-r min-[880px]:border-[var(--border-hairline)] min-[880px]:pr-4',
          showDetailOnNarrow ? 'hidden min-[880px]:flex' : 'flex',
        ].join(' ')}
      >
        <div className="relative shrink-0">
          <Search
            className="icon-14 pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)]"
            aria-hidden="true"
          />
          <input
            ref={searchRef}
            type="search"
            value={query}
            onChange={(event) => {
              const next = event.currentTarget.value;
              if (queryProp === undefined) setInternalQuery(next);
              onQueryChange?.(next);
            }}
            placeholder={searchPlaceholder}
            aria-label={searchLabel ?? searchPlaceholder}
            aria-controls={listId}
            className="w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] pl-8 pr-2.5 py-1.5 text-[length:var(--fs-sm)] focus:border-[var(--border-strong)] focus:outline-none"
          />
        </div>
        {listHeader}
        {listContent !== undefined ? (
          <div
            ref={listRef as React.RefObject<HTMLDivElement>}
            id={listId}
            aria-label={listLabel}
            data-master-list=""
            className={`min-h-0 flex-1 ${createAction || listFooter ? 'pb-2' : ''} ${scroller}`}
          >
            {listContent}
            {loading ? (
              <div role="status" className="px-2 py-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {loadingLabel ?? t('settings.a.usageV2.loading')}
              </div>
            ) : visible.length === 0 ? (
              <div role="status" className="px-2 py-3 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                {emptyListMessage}
              </div>
            ) : null}
          </div>
        ) : (
          <div
            ref={listRef as React.RefObject<HTMLDivElement>}
            id={listId}
            aria-label={listLabel}
            data-master-list=""
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                moveSelection(1);
              } else if (event.key === 'ArrowUp') {
                event.preventDefault();
                moveSelection(-1);
              }
            }}
            className={`min-h-0 flex-1 ${createAction || listFooter ? 'pb-2' : ''} ${scroller}`}
          >
            {visibleSections ? (
              visibleSections.map((section) => {
                const toggleSection = () => {
                  const nextCollapsed = !section.isCollapsed;
                  if (section.onToggleCollapsed) section.onToggleCollapsed(nextCollapsed);
                  else setCollapsedSections((prev) => ({ ...prev, [section.id]: nextCollapsed }));
                };
                return (
                  <div key={section.id} className="mb-2 space-y-0.5" role="group" aria-label={section.label}>
                    <div
                      className={`flex min-h-[24px] items-center justify-between gap-x-2 gap-y-1 px-1 text-[length:var(--fs-count)] text-[var(--text-muted)] ${
                        section.collapsible ? '' : 'flex-wrap'
                      }`}
                    >
                      {section.collapsible ? (
                        <button
                          type="button"
                          aria-expanded={!section.isCollapsed}
                          disabled={Boolean(normalized) || Boolean(section.collapseLocked)}
                          onClick={toggleSection}
                          className="inline-flex min-w-0 flex-1 items-center justify-between gap-1 rounded-[var(--radius-tag)] border-0 bg-transparent px-1 py-0.5 text-left text-[length:var(--fs-count)] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer disabled:cursor-default disabled:opacity-75 disabled:hover:bg-transparent disabled:hover:text-[var(--text-secondary)] transition-colors duration-[var(--duration-micro)]"
                        >
                          <span className="truncate">{section.label}</span>
                          {section.isCollapsed ? (
                            <ChevronRight className="icon-12 shrink-0" aria-hidden="true" />
                          ) : (
                            <ChevronDown className="icon-12 shrink-0" aria-hidden="true" />
                          )}
                        </button>
                      ) : (
                        <span className="px-1 leading-[1.35]">{section.label}</span>
                      )}
                      {section.action ? <span className="shrink-0">{section.action}</span> : null}
                    </div>
                    {!section.isCollapsed && section.items.length > 0 ? (
                      <ul className="m-0 list-none space-y-0.5 p-0">
                        {section.items.map(renderListItem)}
                      </ul>
                    ) : null}
                  </div>
                );
              })
            ) : (
              <ul className="m-0 list-none space-y-0.5 p-0">
                {visible.map(renderListItem)}
              </ul>
            )}
            {loading ? (
              <div role="status" className="px-2 py-2 text-[length:var(--fs-xs)] text-[var(--text-muted)]">
                {loadingLabel ?? t('settings.a.usageV2.loading')}
              </div>
            ) : matchedAnyCount === 0 && listContent === undefined ? (
              <div role="status" className="px-2 py-3 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
                {emptyListMessage}
              </div>
            ) : null}
          </div>
        )}
        {listFooter}
        {createAction ? (
          <div className="shrink-0 border-t border-[var(--border-hairline)] pt-2">
            <Button
              size="sm"
              variant={createAction.variant ?? 'primary'}
              className="w-full justify-center"
              leftIcon={<Plus className="icon-14" aria-hidden="true" />}
              disabled={createAction.disabled}
              onClick={() => {
                createAction.onClick();
                setNarrowDetail(true);
              }}
            >
              {createAction.label}
            </Button>
          </div>
        ) : null}
      </aside>
      )}

      <section
        aria-label={listLabel}
        className={[
          'min-h-0 min-w-0 flex-1 flex-col',
          hideList || showDetailOnNarrow ? 'flex' : 'hidden min-[880px]:flex',
        ].join(' ')}
      >
        {hideList ? null : (
          <div className="shrink-0 pb-2 min-[880px]:hidden">
            <button
              data-master-back=""
              type="button"
              onClick={() => {
                setNarrowDetail(false);
                onDetailClose?.();
              }}
              className="inline-flex min-h-[32px] items-center gap-1.5 rounded-[var(--radius-control)] text-[length:var(--fs-sm)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <ArrowLeft className="icon-14" aria-hidden="true" />
              {t('settings.a.masterDetail.backToList')}
            </button>
          </div>
        )}
        <div className={`min-h-0 flex-1 space-y-4 pb-3 ${scroller}`}>
          {detailHeader}
          {displayedId
            ? renderDetail(displayedId)
            : ((!loading && allItems.length === 0 || !autoSelectFirst) && emptyDetail ? emptyDetail : (
              <div className="py-6 text-[length:var(--fs-sm)] text-[var(--text-secondary)]">
                {loading ? loadingLabel ?? t('settings.a.usageV2.loading') :
                  normalized && matchedAnyCount === 0 ? t('settings.a.masterDetail.noResults') :
                    t('settings.a.masterDetail.selectItem')}
              </div>
            ))}
        </div>
      </section>
    </div>
  );
};
