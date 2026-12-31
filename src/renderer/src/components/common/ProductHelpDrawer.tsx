import { BUILTIN_COMMAND_METADATA } from '@shared/builtin-commands';
import { useLayoutEffect, useRef } from 'react';
import { useI18n } from '@renderer/i18n';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { getBuiltinCommandDisplay } from '@renderer/services/command-host';
import { SETTINGS_SECTIONS, type SettingsSectionId } from '@shared/settings-sections';
import { SHORTCUTS, type EffectiveShortcuts } from '@shared/shortcuts';
import { WORKBENCH_TAB_KINDS, workbenchTabDisplayTitle } from '@shared/workbench-window';
import { ShortcutKeycaps } from './ShortcutKeycaps';

export type ProductHelpMode = 'help' | 'guide';

interface Props {
  mode: ProductHelpMode | null;
  shortcuts: EffectiveShortcuts;
  onModeChange: (mode: ProductHelpMode | null) => void;
  onSelectGuideTopic: (topic: string) => void;
  onOpenSettings: (section: SettingsSectionId) => void;
  getReturnFocus?: () => HTMLElement | null;
}

const TOPICS = [
  'workbench.productGuideTopicModels',
  'workbench.productGuideTopicReview',
  'workbench.productGuideTopicCompaction',
  'workbench.productGuideTopicEcosystem',
] as const;

const sectionHeading = 'text-[length:var(--fs-sm)] font-semibold text-[var(--text-primary)]';
const secondaryText = 'text-[length:var(--fs-sm)] leading-[var(--lh-base)] text-[var(--text-secondary)]';

export function ProductHelpDrawer({ mode, shortcuts, onModeChange, onSelectGuideTopic, onOpenSettings, getReturnFocus }: Props) {
  const { t } = useI18n();
  const firstTopicRef = useRef<HTMLButtonElement>(null);
  const previousMode = useRef(mode);
  useLayoutEffect(() => {
    if (previousMode.current === 'help' && mode === 'guide') firstTopicRef.current?.focus();
    previousMode.current = mode;
  }, [mode]);
  if (!mode) return null;

  const isHelp = mode === 'help';
  const shortcut = shortcuts['app.shortcutCheatSheet'];
  const commands = (actions: readonly string[]) => BUILTIN_COMMAND_METADATA
    .filter(({ actionId }) => actions.includes(actionId))
    .map(({ command }) => `/${command}`);
  const settingsLabels = (ids: readonly SettingsSectionId[]) => SETTINGS_SECTIONS
    .filter(({ id }) => ids.includes(id))
    .map(({ id }) => t(`settings.a.nav.${id}`));
  const groups = isHelp ? [] : [
    {
      title: t('workbench.productGuideChat'),
      items: commands(['new_session', 'open_btw', 'toggle_plan', 'set_goal', 'open_team']),
    },
    {
      title: t('workbench.productGuideWorkbench'),
      items: [...commands(['open_review', 'open_external_cli']), ...WORKBENCH_TAB_KINDS.filter(kind => kind !== 'menu').map(workbenchTabDisplayTitle)],
    },
    {
      title: t('workbench.productGuideExtensions'),
      items: settingsLabels(['tools', 'agents-skills', 'agents-mcp', 'agents-hooks', 'agents-commands', 'agents-plugins']),
    },
    {
      title: t('workbench.productGuideModels'),
      items: [...settingsLabels(['models']), t('settings.b.modelRouteGroupsCard.modelRoutingGroups'), ...commands(['open_model_picker', 'compact_session'])],
    },
    {
      title: t('workbench.productGuideData'),
      items: SETTINGS_SECTIONS.filter(({ group }) => group === 'data').map(({ id }) => t(`settings.a.nav.${id}`)),
    },
  ];

  const openSettings = (section: SettingsSectionId) => {
    onModeChange(null);
    onOpenSettings(section);
  };

  return (
    <ModalDialog
      open
      variant="light"
      title={t(isHelp ? 'errors.hostStage.helpCommandTitle' : 'errors.hostStage.guideCommandTitle')}
      description={t(isHelp ? 'errors.hostStage.helpCommandDescription' : 'workbench.productGuideIntro')}
      onOpenChange={open => { if (!open) onModeChange(null); }}
      getReturnFocus={getReturnFocus}
      footer={isHelp ? (
        <div className="w-full min-w-0 space-y-2 border-t border-[var(--border-hairline)] pt-3">
          <p className={secondaryText}>{shortcut
            ? t('workbench.productHelpTiers', { shortcut })
            : t('workbench.productHelpTiersWithoutShortcut')}</p>
          <Button size="sm" onClick={() => onModeChange('guide')}>{t('workbench.productHelpTryGuide')}</Button>
        </div>
      ) : (
        <>
          <Button size="sm" onClick={() => openSettings('ecosystem-doctor')}>{t('workbench.productGuideDoctor')}</Button>
          <Button size="sm" onClick={() => openSettings('general')}>{t('workbench.productGuideSettings')}</Button>
        </>
      )}
    >
      <div className="min-w-0 space-y-4 [overflow-wrap:anywhere]">
        {isHelp ? (
          <>
            <section aria-label={t('workbench.productHelpCommands')}>
              <h2 className={sectionHeading}>{t('workbench.productHelpCommands')}</h2>
              <dl className="mt-1 divide-y divide-[var(--border-hairline)]">
                {BUILTIN_COMMAND_METADATA.map(({ command }) => {
                  const display = getBuiltinCommandDisplay(command);
                  if (!display) return null;
                  return (
                    <div key={command} className="min-w-0 space-y-0.5 py-2">
                      <dt className="flex flex-wrap items-baseline gap-x-2 text-[length:var(--fs-sm)]">
                        <code className="font-mono font-semibold">/{command}</code>
                        <span>{display.title}</span>
                        {display.argumentHint ? <span className="text-[var(--text-secondary)]">{display.argumentHint}</span> : null}
                      </dt>
                      <dd className={secondaryText}>{display.description}</dd>
                    </div>
                  );
                })}
              </dl>
            </section>
            <section aria-label={t('workbench.shortcutsTitle')}>
              <h2 className={sectionHeading}>{t('workbench.shortcutsTitle')}</h2>
              <dl className="mt-1 space-y-1">
                {SHORTCUTS.map(({ id, label }) => (
                  <div key={id} className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 text-[length:var(--fs-sm)]">
                    <dt className="min-w-0">{label}</dt>
                    <dd className="text-[var(--text-secondary)]"><ShortcutKeycaps binding={shortcuts[id]} compact /></dd>
                  </div>
                ))}
              </dl>
            </section>
          </>
        ) : (
          <>
            <section aria-label={t('workbench.productGuideTopics')}>
              <h2 className={sectionHeading}>{t('workbench.productGuideTopics')}</h2>
              <div className="mt-2 flex flex-wrap gap-2">
                {TOPICS.map((key, index) => (
                  <Button key={key} ref={index === 0 ? firstTopicRef : undefined} size="sm" className="max-w-full !whitespace-normal !rounded-full" onClick={() => {
                    onModeChange(null);
                    onSelectGuideTopic(t(key));
                  }}>{t(key)}</Button>
                ))}
              </div>
            </section>
            {groups.map(({ title, items }) => (
              <section key={title} aria-label={title} className="min-w-0 border-t border-[var(--border-hairline)] pt-3">
                <h2 className={sectionHeading}>{title}</h2>
                <ul className={`mt-1 flex flex-wrap gap-x-3 gap-y-1 ${secondaryText}`}>
                  {items.map(item => <li key={item}>{item.startsWith('/') ? <code>{item}</code> : item}</li>)}
                </ul>
              </section>
            ))}
          </>
        )}
      </div>
    </ModalDialog>
  );
}
