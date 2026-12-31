import fs from 'node:fs';
import path from 'node:path';
import type {
  CollaborationCatalog, CollaborationCatalogInput, CollaborationScope, DeleteSubagentProfileInput,
  SaveSubagentProfileInput, SaveTeamTemplateInput, Session, SubagentProfile, SubagentScope, TeamTemplate, TeamTemplateMember,
} from '../shared/contracts.js';
import { scopeCovers, scopeIncludes, type CollaborationProfileRecord } from './collaboration-scope.js';
import { teamReferencesProfile } from '../shared/collaboration-reference.js';
import { notFound, validationError } from './errors.js';
import { resolveCanonicalPath } from './paths.js';
import { computeContentSha256 } from './security/path-guard.js';
import type { SqliteStorage } from './sqlite-storage.js';
import { assertValidSubagentSlug, type AgentProfileStore } from './subagent/agent-profile-store.js';

const globalScope: CollaborationScope = { kind: 'global' };

function rootKey(root: string | null | undefined): string {
  if (!root) return '';
  const resolved = path.resolve(root);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sourceKey(scope: SubagentProfile['scope'], root: string | null, slug: string): string {
  return JSON.stringify([scope, rootKey(root), slug]);
}

const presetTeams = [
  { id: 'builtin:engineering', name: '研发复核', members: [
    ['feature-engineer', '研发实现专员', '实现本次改动', 'executor'],
    ['code-reviewer', '代码审查专员', '独立复核正确性与边界', 'verifier'],
  ] },
  { id: 'builtin:diagnosis', name: '故障排查', members: [
    ['issue-investigator', '问题排查专员', '定位问题和复现条件', 'verifier'],
    ['feature-engineer', '研发实现专员', '按已核实根因修复', 'executor'],
    ['test-engineer', '测试验证专员', '执行回归并报告证据', 'executor'],
  ] },
  { id: 'builtin:creative', name: '创作接力', members: [
    ['research-analyst', '资料调研专员', '整理可用素材与证据', 'executor'],
    ['writer', '写作专员', '依据素材完成初稿', 'executor'],
    ['editor', '润色专员', '核对事实并润色成稿', 'verifier'],
  ] },
] as const;

function builtinTeams(): TeamTemplate[] {
  return presetTeams.map((team) => ({
    id: team.id,
    name: team.name,
    scope: globalScope,
    builtin: true,
    defaultReadonly: team.id === 'builtin:creative',
    createdAt: '',
    archivedAt: null,
    members: team.members.map(([slug, displayName, duty, role]) => ({
      name: displayName, role, duty, profileId: `builtin:${slug}`, modelId: null, brief: null,
      enableMcp: false, enableSubagent: false, enableWrite: role === 'executor' && team.id !== 'builtin:creative',
      workspaceMode: team.id === 'builtin:engineering' && role === 'verifier' ? 'share' : 'inherit',
    })),
  }));
}

/** 「这个档案被哪些持久队伍引用」的一条结果（设置页档案卡片的「所属团队」）。 */
export interface TeamProfileReference {
  /** 队伍模板 id：库里模板用 `team:<n>`，内置预设用 `builtin:<name>`。 */
  id: string;
  name: string;
  scope: CollaborationScope;
  /** 该档案在队伍里的席位职责，按成员顺序去重；成员没写职责时为空数组。 */
  duties: string[];
}

export interface ToolProfileSnapshot {
  profile: SubagentProfile;
  revision: string;
  source: CollaborationProfileRecord | null;
}

export class CollaborationLibrary {
  constructor(
    private readonly storage: SqliteStorage,
    private readonly profiles: AgentProfileStore,
    private readonly builtins: readonly SubagentProfile[],
  ) {}

  private indexReady = false;

  initialize(): void {
    this.discoverProfiles();
    this.indexReady = true;
  }

  /**
   * 打开选择面板、解析档案这类**读**调用只查索引，不再每次重扫磁盘并回写。
   *
   * 磁盘同步只在启动与写路径（保存/删除档案）发生；这样「看一眼有哪些专员」不会
   * 变成一串 INSERT。运行中手工往 `.jiushililu/agents/` 放文件，要等下次启动或任一
   * 档案保存后才会出现在列表里——这是刻意的取舍：读路径不带副作用优先。
   */
  private ensureIndexed(): CollaborationProfileRecord[] {
    if (!this.indexReady) {
      this.discoverProfiles();
      this.indexReady = true;
    }
    return this.storage.listCollaborationProfiles();
  }

  private discoverProfiles(): CollaborationProfileRecord[] {
    const indexed = this.storage.listCollaborationProfiles();
    const sources = new Set(indexed.map((item) => sourceKey(item.sourceScope, item.workspaceRoot, item.slug)));
    const discover = (sourceScope: SubagentProfile['scope'], workspaceRoot: string | null, scope: CollaborationScope) => {
      for (const profile of this.profiles.listFromSource(sourceScope, workspaceRoot)) {
        const key = sourceKey(sourceScope, workspaceRoot, profile.slug);
        if (sources.has(key)) continue;
        indexed.push(this.storage.saveCollaborationProfile({ slug: profile.slug, sourceScope, workspaceRoot, scope }));
        sources.add(key);
      }
    };
    discover('global', null, globalScope);
    for (const project of this.storage.listProjects()) {
      discover('project', project.rootPath, { kind: 'projects', projectIds: [project.id] });
    }
    return indexed;
  }

  private readProfile(record: CollaborationProfileRecord): SubagentProfile | null {
    try {
      const profile = this.profiles.getFromSource(record.sourceScope, record.slug, record.workspaceRoot);
      return profile ? {
        ...profile, assetId: record.id, assetScope: record.scope, tags: record.tags, providerId: record.providerId,
      } : null;
    } catch {
      return null;
    }
  }

  private catalogProfiles(input: CollaborationCatalogInput, allowIndexDiscovery: boolean): SubagentProfile[] {
    const projectId = input.projectId ?? null;
    const project = projectId !== null ? this.storage.getProject(projectId) : null;
    if (projectId !== null && !project) throw notFound('Project', projectId);
    const indexed = allowIndexDiscovery ? this.ensureIndexed() : this.storage.listCollaborationProfiles();
    const profiles = indexed
      .filter((entry) => input.all || scopeIncludes(entry.scope, projectId))
      .map((entry) => this.readProfile(entry))
      .filter((profile): profile is SubagentProfile => profile !== null);

    const existingSlugs = new Set(profiles.map((p) => p.slug));
    const pluginProfiles: SubagentProfile[] = [];
    const workspaceRoot = project?.rootPath ?? null;
    for (const p of this.profiles.listPluginProfiles(workspaceRoot)) {
      if (existingSlugs.has(p.slug)) continue;
      existingSlugs.add(p.slug);
      pluginProfiles.push({
        ...p,
        assetId: `plugin:${p.slug}`,
        assetScope: p.scope === 'project' && projectId
          ? { kind: 'projects', projectIds: [projectId] }
          : { kind: 'global' },
      });
    }

    return [...profiles, ...pluginProfiles, ...this.builtins];
  }

  catalog(input: CollaborationCatalogInput = {}): CollaborationCatalog {
    const profiles = this.catalogProfiles(input, true);
    const templates = this.storage.listTeamTemplates(input.all === true)
      .filter((team) => input.all || scopeIncludes(team.scope, input.projectId ?? null));
    return { profiles, teams: [...templates, ...builtinTeams()] };
  }

  listToolProfiles(projectId: string | null): SubagentProfile[] {
    // 模型读取和预览不能触发首次扫描补索引。
    return this.catalogProfiles({ projectId }, false);
  }

  getToolProfile(idOrSlug: string, projectId: string | null): ToolProfileSnapshot {
    const visible = this.listToolProfiles(projectId);
    const selected = visible.find((profile) => profile.assetId === idOrSlug) ?? this.selectProfileBySlug(visible, idOrSlug);
    const missing = () => validationError('找不到当前会话可用的专员档案，请用 list 获取可用的档案 ID。', 'subagent_profile_not_found');
    if (!selected) throw missing();
    const source = this.storage.listCollaborationProfiles().find((entry) => entry.id === selected.assetId) ?? null;
    if (!source) return { profile: selected, revision: computeContentSha256(JSON.stringify(selected)), source };
    const current = scopeIncludes(source.scope, projectId)
      ? this.profiles.readSourceProfile(source.sourceScope, source.slug, source.workspaceRoot) : null;
    if (!current) throw missing();
    return {
      profile: { ...current.profile, assetId: source.id, assetScope: source.scope, tags: source.tags, providerId: source.providerId },
      revision: computeContentSha256(JSON.stringify([source, current.revision])),
      source,
    };
  }

  resolveToolProfileRoot(session: Session, scope: SubagentScope, snapshot?: ToolProfileSnapshot): string | null {
    if (snapshot && !snapshot.source) throw validationError('内置或插件档案由其来源管理，不能在会话中修改或删除。', 'subagent_profile_readonly');
    const effectiveScope = snapshot?.source?.scope;
    const project = session.projectId ? this.storage.getProject(session.projectId) : null;
    if (effectiveScope?.kind === 'projects' &&
        (effectiveScope.projectIds.length !== 1 || effectiveScope.projectIds[0] !== project?.id)) {
      throw validationError('当前会话只能管理全局档案或仅在本项目生效的档案。', 'subagent_profile_scope_denied');
    }
    if (snapshot && snapshot.source?.slug !== snapshot.profile.slug) {
      throw validationError('档案文件名与正文标识不一致，请先在设置中修复。');
    }
    if (scope === 'global' && effectiveScope?.kind !== 'projects') return null;
    if (!project || rootKey(session.workspaceRoot) !== rootKey(project.rootPath) ||
        !fs.statSync(project.rootPath, { throwIfNoEntry: false })?.isDirectory() ||
        rootKey(project.rootPath) !== resolveCanonicalPath(project.rootPath) ||
        (scope === 'project' && snapshot && rootKey(snapshot.source?.workspaceRoot) !== rootKey(project.rootPath))) {
      throw validationError('项目档案只能在其所属项目的主会话中修改，且项目根目录须与登记位置一致。', 'subagent_profile_scope_denied');
    }
    return scope === 'project' ? project.rootPath : null;
  }

  validateToolProfileDestination(input: SaveSubagentProfileInput, projectId: string | null, current?: ToolProfileSnapshot): void {
    const slug = assertValidSubagentSlug(input.slug);
    const key = (value: string) => value.trim().normalize('NFKC').toLowerCase();
    const renamed = !current || slug !== current.source?.slug;
    if (renamed) {
      this.profiles.assertVacantProfile(input.scope, slug, input.workspaceRoot);
      if (this.storage.listCollaborationProfiles().some((entry) =>
        sourceKey(entry.sourceScope, entry.workspaceRoot, entry.slug) === sourceKey(input.scope, input.workspaceRoot ?? null, slug))) {
        throw validationError('该标识已被登记的子智能体档案占用', 'subagent_profile_conflict');
      }
      if (current && this.storage.listTeamTemplates(true).some((team) =>
        team.members.some((member) => member.profileId === current.source?.slug))) {
        throw validationError('有持久团队仍按标识引用该档案，请在设置中改名以同步团队引用。', 'subagent_profile_in_use');
      }
    }
    const nameChanged = !current || key(input.name) !== key(current.profile.name);
    if (!renamed && !nameChanged) return;
    const others = [
      ...this.listToolProfiles(projectId).filter((profile) => profile.assetId !== current?.profile.assetId),
      ...this.profiles.listFromSource(input.scope, input.workspaceRoot).filter((profile) => profile.filePath !== current?.profile.filePath),
    ];
    if (others.some((profile) => (renamed && profile.slug === slug) || (nameChanged && key(profile.name) === key(input.name)))) {
      throw validationError('档案标识或名称已经被使用，请换一个标识或名称。', 'subagent_profile_conflict');
    }
  }

  scopedProfiles(projectId: string | null): SubagentProfile[] {
    return this.catalog({ projectId }).profiles;
  }

  profilesForWorkspace(workspaceRoot?: string | null): SubagentProfile[] {
    const project = this.storage.listProjects().find((entry) => rootKey(entry.rootPath) === rootKey(workspaceRoot));
    return this.scopedProfiles(project?.id ?? null);
  }

  resolveProfile(id: string, projectId: string | null): SubagentProfile {
    const entries = this.scopedProfiles(projectId);
    const exact = entries.find((profile) => profile.assetId === id);
    if (exact) return exact;
    throw validationError(`子智能体「${id}」已停用、缺失或不在当前项目的生效范围内`);
  }

  findBySlug(slug: string, projectId: string | null): SubagentProfile {
    const selected = this.selectProfileBySlug(this.scopedProfiles(projectId), slug);
    if (!selected) throw notFound('SubagentProfile', slug);
    return selected;
  }

  private selectProfileBySlug(profiles: SubagentProfile[], slug: string): SubagentProfile | undefined {
    const matches = profiles.filter((profile) => profile.slug === slug);
    const projectMatches = matches.filter((profile) => profile.assetScope?.kind === 'projects');
    const userMatches = matches.filter((profile) => !profile.builtin);
    const eligible = projectMatches.length > 0 ? projectMatches : userMatches.length > 0 ? userMatches : matches;
    if (eligible.length > 1) throw validationError(`有多个同标识专员「${slug}」，请用 list 获取档案 ID`);
    return eligible[0];
  }

  /**
   * 队内席位升格时的「建议匹配」：只用内置种子的中文名做包含匹配，不写库、不设硬约束。
   *
   * 为什么不直接复用子代理那边的 `SPECIALIST_TEMPLATES` 正则：那份表同时含匹配模式与
   * 默认写权限，把它引进来会让团队服务依赖子代理服务的内部实现；而升格草稿本来就只是
   * 建议值（用户可改名字与职责），用现成的内置档案名做一次关键词命中足够。
   */
  matchBuiltinForText(text: string): SubagentProfile | null {
    const hay = text.trim().toLowerCase();
    if (!hay) return null;
    for (const profile of this.builtins) {
      const core = profile.name.replace(/专员$/, '').toLowerCase();
      if (core.length > 0 && hay.includes(core)) return profile;
    }
    return null;
  }

  /** 生成一个未被占用的 slug：内置与已登记档案都算占用，冲突时加数字后缀。 */
  suggestProfileSlug(base: string): string {
    const used = new Set(this.ensureIndexed().map((item) => item.slug));
    for (const profile of this.builtins) used.add(profile.slug);
    // 与档案规范同一条界（SUBAGENT_SLUG_REGEX：1-64 位）。这里留 50 位是给数字后缀让路：
    // suggestProfileSlug 冲突时会追加 `-2`、`-3`…，基名占满 64 位会让后缀越界。
    const safeBase = /^[a-z0-9][a-z0-9_-]{0,50}$/.test(base) ? base : 'team-member';
    let slug = safeBase;
    let suffix = 2;
    while (used.has(slug)) {
      slug = `${safeBase}-${suffix}`;
      suffix += 1;
    }
    return slug;
  }

  profileCovers(id: string, scope: CollaborationScope): boolean {
    if (this.builtins.some((profile) => profile.assetId === id)) return true;
    const record = this.ensureIndexed().find((profile) => profile.id === id);
    return record !== undefined && scopeCovers(record.scope, scope) && this.readProfile(record) !== null;
  }

  /** 队伍真源：库里存的模板 + 内置预设（内置不落库，只在 catalog 里合成，反查也得算上）。 */
  private allTeams(): TeamTemplate[] {
    return [...this.storage.listTeamTemplates(false), ...builtinTeams()];
  }

  /**
   * 反查：哪些持久队伍引用了这个档案。给设置页档案卡片的「所属团队」用。
   *
   * 纯读，只走 ensureIndexed()：它不像 discoverProfiles() 那样扫盘回写。打开设置页
   * 看一眼归属不该产生一串 INSERT；代价是运行中手工放进 `.jiushililu/agents/` 的档案
   * 要等下次启动或任一次档案保存之后才有归属可查——这与 catalog() 的可见性同源，
   * 否则会出现「列表里有这份档案，但反查永远说没被引用」的自相矛盾。
   *
   * 判定规则本身在 `src/shared/collaboration-reference.ts` 的 teamReferencesProfile 里，
   * 与设置页渲染层共用同一份实现；这里只负责「把这个标识展开成 assetId + slug，再喂给规则」。
   * 同名 slug 跨作用域重复时，两边的档案都会看到同一支队伍——这是引用本身就没有
   * 完整身份导致的歧义，显示出来比静默丢掉更诚实。
   */
  teamsReferencing(idOrSlug: string): TeamProfileReference[] {
    const key = idOrSlug.trim();
    if (!key) return [];
    const targets = new Set<string>([key]);
    const record = this.ensureIndexed().find((entry) => entry.id === key || entry.slug === key);
    if (record) {
      targets.add(record.id);
      targets.add(record.slug);
    }
    const builtin = this.builtins.find((profile) => profile.assetId === key || profile.slug === key);
    if (builtin?.assetId) targets.add(builtin.assetId);
    const ids = [...targets];
    const references: TeamProfileReference[] = [];
    for (const team of this.allTeams()) {
      const match = teamReferencesProfile(team, ids);
      if (!match) continue;
      references.push({ id: team.id, name: team.name, scope: team.scope ?? globalScope, duties: match.duties });
    }
    return references;
  }

  getTeam(id: string): TeamTemplate | null {
    return this.storage.getTeamTemplate(id) ?? builtinTeams().find((team) => team.id === id) ?? null;
  }

  saveTeam(input: SaveTeamTemplateInput): TeamTemplate {
    const existing = input.id ? this.storage.getTeamTemplate(input.id) : null;
    const scope = input.scope ?? existing?.scope ?? globalScope;
    this.storage.validateCollaborationScope(scope);
    for (const member of input.members) {
      if (member.role === 'coordinator') throw validationError('协调员使用当前主会话，无需保存在成员名单');
      if (member.profileId && !this.profileCovers(member.profileId, scope)) {
        throw validationError(`「${member.name}」的配置或生效范围不能覆盖这支队伍，请更换成员或调整范围`);
      }
    }
    return this.storage.saveTeamTemplate({
      ...input,
      scope,
      members: input.members.map((member): TeamTemplateMember => ({
        name: member.name.trim(), role: member.role, profileId: member.profileId ?? null,
        providerId: member.providerId ?? null, modelId: member.modelId, duty: member.duty?.trim() || null,
        enableWrite: member.enableWrite, enableMcp: member.enableMcp, enableSubagent: member.enableSubagent,
        workspaceMode: member.workspaceMode, brief: null,
      })),
    });
  }

  /**
   * 席位升格后，把已保存名单里对应的席位一并改成引用新档案。
   *
   * 为什么必须做：运行中的 `team_members` 回填了引用，但用户此前「保存队伍」留下的
   * `team_templates.members_json` 还是临时席位。下次按那份名单复用，这个人又变回临时帮手，
   * 而新档案在设置页显示「未被引用」——升格等于白做。
   *
   * 只改**同名且当前没有档案引用**的席位：已经指向别的档案的不动（那是用户自己的选择），
   * 名字不同的也不动（同名才是同一个人）。内置预设不落库，天然不在遍历范围内。
   * 返回实际改动的队伍数，供调用方如实汇报。
   */
  relinkRosterSeats(memberName: string, assetId: string): number {
    const name = memberName.trim();
    if (!name) return 0;
    let changed = 0;
    for (const team of this.storage.listTeamTemplates(false)) {
      if (!this.profileCovers(assetId, team.scope ?? globalScope)) continue;
      const seats = team.members.map((seat) =>
        seat.name.trim() === name && !seat.profileId ? { ...seat, profileId: assetId } : seat,
      );
      if (seats.every((seat, index) => seat === team.members[index])) continue;
      // 走 saveTeam 而不是裸 UPDATE：范围覆盖校验与修订号递增都由它统一负责。
      this.saveTeam({
        id: team.id,
        name: team.name,
        members: seats,
        defaultReadonly: team.defaultReadonly,
        scope: team.scope,
        expectedRevision: team.revision ?? 1,
      });
      changed += 1;
    }
    return changed;
  }

  saveProfile(input: SaveSubagentProfileInput, approvedToolChange = false): SubagentProfile {
    const indexed = approvedToolChange ? this.storage.listCollaborationProfiles() : this.discoverProfiles();
    const existing = input.assetId ? indexed.find((item) => item.id === input.assetId) : undefined;
    if (input.assetId && !existing) throw validationError('内置或不存在的子智能体须另存为新档案');
    const project = this.storage.listProjects().find((registered) =>
      rootKey(registered.rootPath) === rootKey(input.workspaceRoot));
    if (approvedToolChange && input.scope === 'project' && !project) throw validationError('所属项目已移除，请重新预览。');
    const sourceScope = existing?.sourceScope ?? (input.scope === 'project' && project ? 'project' : 'global');
    const workspaceRoot = existing?.workspaceRoot ?? (sourceScope === 'project' ? project?.rootPath ?? null : null);
    if (!existing && indexed.some((item) => sourceKey(item.sourceScope, item.workspaceRoot, item.slug)
      === sourceKey(sourceScope, workspaceRoot, input.slug))) {
      throw validationError('该档案已经存在，请打开原档案编辑，或者为新档案选择另一个名称标识');
    }
    const scope = input.assetScope ?? existing?.scope ??
      (sourceScope === 'project' && project ? { kind: 'projects', projectIds: [project.id] } : globalScope);
    this.storage.validateCollaborationScope(scope);
    const nextSlug = input.slug.trim();
    const isRename = Boolean(existing && nextSlug && nextSlug !== existing.slug);
    if (isRename && existing) {
      const normalizedTarget = sourceKey(sourceScope, workspaceRoot, nextSlug).toLowerCase();
      const conflict = indexed.some(
        (item) =>
          item.id !== existing.id &&
          sourceKey(item.sourceScope, item.workspaceRoot, item.slug).toLowerCase() ===
            normalizedTarget,
      );
      if (conflict) {
        throw validationError(`子智能体标识「${nextSlug}」已被同作用域下的其他档案占用`);
      }
    }
    const targetSlug = existing ? nextSlug || existing.slug : input.slug;
    const profile = this.profiles.saveProfile({
      ...input, slug: targetSlug, scope: sourceScope, workspaceRoot,
      relationMode: approvedToolChange ? input.relationMode : 'independent',
    }, approvedToolChange && (!existing || isRename));
    let record: CollaborationProfileRecord;
    if (existing && profile.slug !== existing.slug) {
      if (profile.slug.toLowerCase() !== existing.slug.toLowerCase()) {
        this.profiles.deleteProfile({
          scope: existing.sourceScope,
          slug: existing.slug,
          workspaceRoot: existing.workspaceRoot,
        });
      }
      record = this.storage.renameCollaborationProfile({
        id: existing.id,
        slug: profile.slug,
        scope,
        tags: input.tags ?? existing.tags ?? [],
        providerId: input.providerId === undefined ? existing.providerId ?? null : input.providerId,
      });
      // 工具预检会拦住依赖旧标识的重命名，避免顺带改动其他项目的团队。
      if (!approvedToolChange) this.storage.relinkTeamTemplateProfileSlug(existing.slug, profile.slug);
    } else {
      record = this.storage.saveCollaborationProfile({
        slug: profile.slug, sourceScope, workspaceRoot, scope,
        tags: input.tags ?? existing?.tags ?? [],
        providerId: input.providerId === undefined ? existing?.providerId ?? null : input.providerId,
      });
    }
    return { ...profile, assetId: record.id, assetScope: record.scope, tags: record.tags, providerId: record.providerId };
  }

  deleteProfile(input: DeleteSubagentProfileInput, approvedToolChange = false): { deleted: boolean } {
    const indexed = approvedToolChange ? this.storage.listCollaborationProfiles() : this.discoverProfiles();
    const existing = input.assetId ? indexed.find((item) => item.id === input.assetId)
      : indexed.find((item) => sourceKey(item.sourceScope, item.workspaceRoot, item.slug)
        === sourceKey(input.scope, input.workspaceRoot ?? null, input.slug));
    if (!existing) return { deleted: false };
    const outcome = this.profiles.deleteProfile({
      scope: existing.sourceScope, slug: existing.slug, workspaceRoot: existing.workspaceRoot,
    });
    if (outcome.deleted || !approvedToolChange) this.storage.deleteCollaborationProfile(existing.id);
    return outcome;
  }
}
