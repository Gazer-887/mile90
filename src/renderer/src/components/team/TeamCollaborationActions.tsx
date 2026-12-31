import { useI18n } from '@renderer/i18n';
import { t } from '@shared/i18n/index.js';
import React, { useEffect, useReducer, useState } from 'react';
import { RotateCcw, Save, UserPlus } from 'lucide-react';
import type { Project, ProviderConfigPublic, SubagentProfile, Team } from '@shared/contracts';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { Button } from '@renderer/components/ui/Button';
import { ModalDialog } from '@renderer/components/ui/Dialog';
import { DropdownItem, DropdownSeparator } from '@renderer/components/ui/DropdownMenu';
import { SelectMenu } from '@renderer/components/ui/SelectMenu';
import { CollaborationScopePicker } from '@renderer/components/settings/CollaborationScopePicker';
import {
  draftToSaveTeamTemplateInput, newTeamTemplateDraft, summarizeTemplateMembers,
  teamTemplateDraftReducer, validateTeamTemplateDraft,
} from '@renderer/components/settings/sections/team-template-draft';
import { refreshTeam } from './team-store';

const field = 'min-h-8 w-full rounded-[var(--radius-control)] border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 text-[var(--text-primary)]';

export function sanitizeRosterMemberName(rawName: string): string {
  return rawName.trim().replace(/[\s@#]+/g, '-');
}

export const TeamCollaborationActions: React.FC<{
  team: Team;
  sessionId: string;
  /** 保留入参：保存队伍弹窗收敛为「名称 + 范围」后不再列出模型，调用方仍按原契约传入。 */
  providers: ProviderConfigPublic[];
  onNotice?: (message: string) => void;
  compact?: boolean;
  renderMenu: (rosterActions: React.ReactNode) => React.ReactNode;
  getReturnFocus: () => HTMLElement | null;
}> = ({ team, sessionId, onNotice, compact, renderMenu, getReturnFocus }) => {
  useI18n();
  const [mode, setMode] = useState<'roster' | 'add' | null>(null);
  const [profiles, setProfiles] = useState<SubagentProfile[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [draft, dispatch] = useReducer(teamTemplateDraftReducer, newTeamTemplateDraft());
  const [draftReady, setDraftReady] = useState(false);
  const [selectedProfile, setSelectedProfile] = useState('');
  const [name, setName] = useState('');
  const [duty, setDuty] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [loadingDraft, setLoadingDraft] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!notice) return undefined;
    const timer = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const notifySuccess = (message: string): void => {
    if (onNotice) {
      onNotice(message);
      return;
    }
    setNotice(message);
  };

  const open = async (next: 'roster' | 'add') => {
    setMode(next);
    setLoadError(null);
    setSaveError(null);
    setDraftReady(false);
    setLoadingDraft(true);
    setSelectedProfile('');
    setName('');
    setDuty('');
    try {
      const bridge = getBridgeOrNull();
      if (!bridge?.collaborationCatalog || !bridge.getSession) throw new Error(t('team.collaborationCatalogUnavailable'));
      const detail = await bridge.getSession(sessionId);
      if (!detail) throw new Error(t('team.sessionProjectUnavailable'));
      const [catalog, projectList] = await Promise.all([
        bridge.collaborationCatalog(next === 'roster' ? { all: true } : { projectId: detail.session.projectId }),
        bridge.listProjects?.() ?? Promise.resolve([]),
      ]);
      setProfiles(catalog.profiles);
      setProjects(projectList);
      if (next === 'roster') {
        if (!bridge.teamRosterDraft) throw new Error(t('team.rosterDraftUnavailable'));
        const roster = await bridge.teamRosterDraft(team.id);
        dispatch({ type: 'reset', draft: { ...roster, defaultReadonly: roster.defaultReadonly ?? false } });
        setDraftReady(true);
      }
    } catch (reason) {
      setLoadError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setLoadingDraft(false);
    }
  };

  const save = async () => {
    const bridge = getBridgeOrNull();
    setSaveError(null);
    setSaving(true);
    try {
      if (mode === 'roster') {
        const rosterName = draft.name.trim();
        if (!rosterName) throw new Error(t('team.rosterNameRequired'));
        if (rosterName.length > 200) throw new Error(t('team.rosterNameTooLong'));
        // 成员在设置页逐条编辑，这里只改名称与范围、名单原样带回。
        // 但库里的席位若有形状问题（历史数据或被别处改坏），宿主会整份拒绝；
        // 弹窗里看不到那些字段，只吐内部报错等于把人卡死，所以先按同一口径自查并给出可点的下一步。
        const rosterIssue = validateTeamTemplateDraft({ name: rosterName, defaultReadonly: false, members: draft.members });
        if (rosterIssue) throw new Error(t('team.rosterIssue', { issue: rosterIssue }));
        if (!bridge?.teamTemplateSave) throw new Error(t('team.rosterSaveUnavailable'));
        const saved = await bridge.teamTemplateSave(draftToSaveTeamTemplateInput(draft));
        notifySuccess(t('team.rosterSaved', { name: saved.name }));
        setMode(null);
        return;
      }
      if (!bridge?.teamAddMember) throw new Error(t('team.memberAddUnavailable'));
      const trimmedName = name.trim();
      if (!trimmedName || !duty.trim()) throw new Error(t('team.memberNameAndDutyRequired'));
      if (/[\s@#]/.test(trimmedName)) throw new Error(t('team.memberNameInvalid'));
      const profile = profiles.find((item) => (item.assetId ?? item.slug) === selectedProfile);
      // brief 是「首条任务留言」，duty 是「队内分工」：用户在这里只填了分工，
      // 不能把它复制成 brief——否则两个字段从此分不开，看板也分不清哪句是任务。
      await bridge.teamAddMember({
        teamId: team.id, name: trimmedName, brief: '按团队分工就位，待协调员分配任务', duty: duty.trim(),
        ...(profile ? { profileId: profile.assetId ?? profile.slug } : {}),
      });
      await refreshTeam(sessionId);
      notifySuccess(t('team.memberAdded', { name: trimmedName }));
      setMode(null);
    } catch (reason) {
      setSaveError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSaving(false);
    }
  };

  const rosterActions = [
    { key: 'add', title: t('team.addTeamMember'), icon: <UserPlus className="icon-14" aria-hidden="true" />, select: () => void open('add') },
    { key: 'roster', title: t('team.saveRoster'), icon: <Save className="icon-14" aria-hidden="true" />, select: () => void open('roster') },
  ];

  return <>
    {compact ? null : rosterActions.map(({ key, title, icon, select }) => (
      <Button key={key} size="sm" variant="secondary" leftIcon={icon} onClick={select}>{title}</Button>
    ))}
    {renderMenu(compact ? <>
      {rosterActions.map(({ key, title, icon, select }) => <DropdownItem key={key} title={title} icon={icon} onSelect={select} />)}
      <DropdownSeparator />
    </> : null)}
    {!onNotice && notice ? (
      <span role="status" className="basis-full text-[length:var(--fs-xs)] text-[var(--status-success)]">
        {notice}
      </span>
    ) : null}
    <ModalDialog getReturnFocus={compact ? getReturnFocus : undefined} open={mode !== null} onOpenChange={(openValue) => { if (!openValue && !saving) setMode(null); }}
      title={mode === 'roster' ? t('team.saveCurrentRoster') : t('team.addTeamMember')} maxWidthClass="max-w-[480px]"
      footer={mode === 'roster' && draftReady ? <>
        <Button variant="ghost" size="sm" onClick={() => setMode(null)} disabled={saving}>{t('team.cancel')}</Button>
        <Button variant="primary" size="sm" loading={saving} onClick={() => void save()}>{t('team.saveRoster')}</Button>
      </> : mode === 'add' && !loadingDraft && !loadError ? <>
        <Button variant="ghost" size="sm" onClick={() => setMode(null)} disabled={saving}>{t('team.cancel')}</Button>
        <Button variant="primary" size="sm" loading={saving} onClick={() => void save()}>{t('team.joinTeam')}</Button>
      </> : undefined}>
      {mode === 'roster' && loadingDraft ? <div role="status">{t('team.loadingCurrentRoster')}</div> : null}
      {mode === 'roster' && draftReady ? <div className="space-y-3">
        <label className="block space-y-1 text-[length:var(--fs-xs)] text-[var(--text-secondary)]">
          {t('team.rosterName')}
          <input
            value={draft.name}
            onChange={(event) => {
              // 改名字就把上一条报错收掉：还留着旧错误会让人以为新名字也被拒了。
              if (saveError) setSaveError(null);
              dispatch({ type: 'rename', name: event.target.value });
            }}
            aria-label={t('team.rosterName')}
            className={field}
          />
        </label>
        <CollaborationScopePicker
          value={draft.scope ?? { kind: 'global' }}
          projects={projects}
          onChange={(scope) => dispatch({ type: 'scope', scope })}
        />
        <div className="text-[length:var(--fs-xs)] text-[var(--text-muted)]">
          {t('team.rosterMembers', { members: summarizeTemplateMembers(draft.members) })}
        </div>
        {saveError ? <div role="alert" className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">{saveError}</div> : null}
      </div> : null}
      {mode === 'add' && loadingDraft ? <div role="status">{t('team.loadingAvailableAgents')}</div> : null}
      {mode === 'add' && !loadingDraft && !loadError ? <div className="space-y-3">
        <label className="block space-y-1">{t('team.agentProfile')}
          <SelectMenu ariaLabel={t('team.chooseAgentProfile')} value={selectedProfile}
            onValueChange={(id) => {
              const profile = profiles.find((item) => (item.assetId ?? item.slug) === id);
              setSelectedProfile(id);
              setName(profile ? sanitizeRosterMemberName(profile.name) : '');
              setDuty(profile?.description ?? '');
            }}
            options={[
              { value: '', label: t('team.temporaryMember') },
              ...profiles.map((profile) => ({ value: profile.assetId ?? profile.slug, label: profile.name })),
            ]} />
        </label>
        <label className="block space-y-1">{t('team.memberName')}<input className={field} value={name} onChange={(event) => setName(event.target.value)} /></label>
        <label className="block space-y-1">{t('team.memberDuty')}<input className={field} value={duty} onChange={(event) => setDuty(event.target.value)} /></label>
        {saveError ? <div role="alert" className="text-[length:var(--fs-xs)] text-[var(--status-danger)]">{saveError}</div> : null}
      </div> : null}
      {loadError ? <div role="alert" className="flex items-center gap-2 text-[length:var(--fs-xs)] text-[var(--status-danger)]">
        <span>{loadError}</span>
        {mode ? <Button size="sm" leftIcon={<RotateCcw className="icon-14" aria-hidden="true" />} onClick={() => void open(mode)}>{t('team.reload')}</Button> : null}
      </div> : null}
    </ModalDialog>
  </>;
};
