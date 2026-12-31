import { t } from '@shared/i18n/index.js';
import { TEAM_MEMBER_ROLES } from '@shared/contracts';
import type {
  CollaborationScope,
  SaveTeamTemplateInput,
  TeamMemberRole,
  TeamTemplate,
  TeamTemplateMember,
  TeamWorkspaceMode,
} from '@shared/contracts';

/** 模板编辑器里的成员草稿：字段与契约 TeamTemplateMember 一一对应，不做第二套命名。 */
export type TeamTemplateMemberDraft = TeamTemplateMember;

export interface TeamTemplateDraft {
  /** 有 id = 编辑既有；没有 = 新建（保存时不带 id，由存储层发号）。 */
  id?: string;
  name: string;
  defaultReadonly: boolean;
  members: TeamTemplateMemberDraft[];
  scope?: CollaborationScope;
  /** 打开编辑器时读到的修订号：保存必须带回它，别人中途改过就会被拒。 */
  revision?: number;
}

/** 模板里可选的角色：协调员由会话兼任、不进模板（建队时自动就位）。 */
export const TEMPLATE_ROLE_OPTIONS: readonly TeamMemberRole[] = TEAM_MEMBER_ROLES.filter(
  (role) => role !== 'coordinator',
);

export const TEAM_ROLE_LABELS: Record<TeamMemberRole, string> = {
  get coordinator() { return t('settings.c.team.coordinator'); },
  get executor() { return t('settings.c.team.executor'); },
  get verifier() { return t('settings.c.team.reviewer'); },
  get narrator() { return t('settings.c.team.narrator'); },
  get monitor() { return t('settings.c.team.monitor'); },
};

export const TEAM_WORKSPACE_MODE_LABELS: Record<TeamWorkspaceMode, string> = {
  get inherit() { return t('settings.c.team.useCurrentWorkspace'); },
  get share() { return t('settings.c.team.sharedCopySameRepository'); },
  get branch() { return t('settings.c.team.independentCopySeparateBranch'); },
};

export const TEAM_WORKSPACE_MODE_HINTS: Record<TeamWorkspaceMode, string> = {
  get inherit() { return t('settings.c.team.usesYourSessionDirectorySoEdits'); },
  get share() { return t('settings.c.team.givesThisMemberALightweightCopy'); },
  get branch() { return t('settings.c.team.createsASeparateRepositoryCopyYou'); },
};

export function newTeamMemberDraft(name = ''): TeamTemplateMemberDraft {
  return {
    name,
    role: 'executor',
    modelId: null,
    enableWrite: false,
    enableMcp: false,
    enableSubagent: false,
    workspaceMode: 'inherit',
    brief: null,
  };
}

export function newTeamTemplateDraft(): TeamTemplateDraft {
  return { name: '', defaultReadonly: false, members: [newTeamMemberDraft(t('settings.c.team.executor'))], scope: { kind: 'global' } };
}

export function teamTemplateToDraft(template: TeamTemplate): TeamTemplateDraft {
  return {
    id: template.id,
    name: template.name,
    defaultReadonly: template.defaultReadonly,
    scope: template.scope ?? { kind: 'global' },
    ...(template.revision !== undefined ? { revision: template.revision } : {}),
    // 深拷贝：编辑器里改草稿不能反向污染列表里的对象（列表还要用来渲染）。
    members: template.members.map((member) => ({ ...member })),
  };
}

export type TeamTemplateDraftAction =
  | { type: 'reset'; draft: TeamTemplateDraft }
  | { type: 'rename'; name: string }
  /**
   * 只换修订号，不动用户正在编辑的任何字段。
   *
   * 冲突时列表已经重读到了新版本，但草稿还带着旧版本号——不把它对齐，
   * 「草稿已保留、请重新加载后再保存」这句提示就是不可执行的：再点一次还是同一版冲突，
   * 唯一出路变成关掉编辑器丢掉改动。这里只对齐版本，合并留给用户自己看。
   */
  | { type: 'revision'; revision: number }
  | { type: 'defaultReadonly'; value: boolean }
  | { type: 'scope'; scope: CollaborationScope }
  | { type: 'addMember' }
  | { type: 'removeMember'; index: number }
  | { type: 'patchMember'; index: number; patch: Partial<TeamTemplateMemberDraft> };

/** 模板草稿归约：成员增删与字段修改只走这里，界面不各自 setState 拼对象。 */
export function teamTemplateDraftReducer(
  state: TeamTemplateDraft,
  action: TeamTemplateDraftAction,
): TeamTemplateDraft {
  switch (action.type) {
    case 'reset':
      return action.draft;
    case 'rename':
      return { ...state, name: action.name };
    case 'revision':
      // 只对齐版本号：成员、名字、范围都保持用户当前编辑的内容。
      return { ...state, revision: action.revision };
    case 'defaultReadonly':
      return { ...state, defaultReadonly: action.value };
    case 'scope':
      return { ...state, scope: action.scope };
    case 'addMember':
      // 名字留空、由用户填：自动编号（执行员2）在改名时就变成「猜哪来的」的噪音。
      return { ...state, members: [...state.members, newTeamMemberDraft()] };
    case 'removeMember':
      return { ...state, members: state.members.filter((_, i) => i !== action.index) };
    case 'patchMember':
      return {
        ...state,
        members: state.members.map((member, i) =>
          i === action.index ? { ...member, ...action.patch } : member,
        ),
      };
    default:
      return state;
  }
}

/**
 * 草稿校验：返回第一条错误（无错返回 null）。
 *
 * 口径与宿主 zod（ipc-schemas 的 teamMemberNameSchema）对齐——名字里的空白 / @ / #
 * 会被 @mention 解析误伤，在输入当场拦住比宿主报错后再回改体验好得多。
 */
export function validateTeamTemplateDraft(draft: TeamTemplateDraft): string | null {
  const name = draft.name.trim();
  if (!name) return t('settings.c.team.enterATemplateName');
  if (name.length > 200) return t('settings.c.team.templateNamesCanContainUpTo');
  if (draft.members.length > 64) return t('settings.c.team.aTemplateCanContainUpTo');
  const seen = new Set<string>();
  for (const member of draft.members) {
    const memberName = member.name.trim();
    if (!memberName) return t('settings.c.team.enterANameForEachMember');
    if (memberName.length > 64) return t('settings.c.team.memberNamesCanContainUpTo', { name: memberName.slice(0, 8) });
    if (/[\s@#]/.test(memberName)) return t('settings.c.team.memberNamesCannotContainSpacesOr', { name: memberName });
    if (seen.has(memberName)) return t('settings.c.team.duplicateMemberName', { name: memberName });
    seen.add(memberName);
  }
  return null;
}

/**
 * 这条错误是不是「队伍被别处改动」？
 *
 * 跨 contextBridge 后 Error 的 code/detail 由 host-bridge 还原（`bridge-error.ts` 的单一真源），
 * 所以这里读 detail 而不是猜文案。冲突要触发重读，普通校验失败不该顺带重扫列表。
 */
export function isTeamRevisionConflict(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { detail?: unknown }).detail === 'team_revision_conflict'
  );
}

/** 草稿 → bridge 入参。名字统一 trim，空 brief 落 null（存储层不接受空串语义）。 */
export function draftToSaveTeamTemplateInput(draft: TeamTemplateDraft): SaveTeamTemplateInput {
  const members = draft.members.map((member) => ({
    ...member,
    name: member.name.trim(),
    brief: member.brief && member.brief.trim() ? member.brief.trim() : null,
  }));
  return {
    ...(draft.id ? { id: draft.id } : {}),
    ...(draft.id && draft.revision !== undefined ? { expectedRevision: draft.revision } : {}),
    name: draft.name.trim(),
    members,
    defaultReadonly: draft.defaultReadonly,
    scope: draft.scope ?? { kind: 'global' },
  };
}

/** 模板一行摘要：执行 2 · 复核 1（协调员由会话兼任，不在模板里）。 */
export function summarizeTemplateMembers(members: readonly TeamTemplateMember[]): string {
  if (members.length === 0) return t('settings.c.team.noMembersYet');
  const counts = new Map<TeamMemberRole, number>();
  for (const member of members) {
    counts.set(member.role, (counts.get(member.role) ?? 0) + 1);
  }
  return TEMPLATE_ROLE_OPTIONS.filter((role) => (counts.get(role) ?? 0) > 0)
    .map((role) => `${TEAM_ROLE_LABELS[role]} ${counts.get(role)}`)
    .join(' · ');
}
