import type { TeamTemplate } from './contracts.js';

/**
 * 「这支持久队伍是否引用了某份子智能体档案」的判定规则 —— 全仓唯一一份。
 *
 * 为什么放在 shared：这条规则同时被两端消费，而两端编译在不同的 composite 项目里。
 * core 侧是 `CollaborationLibrary#teamsReferencing`（宿主反查），渲染侧是设置页档案卡片的
 * 「所属团队」。判定规则如果各写一份，同一个档案在界面和宿主里会报出两种归属；而 core
 * 目录不在 `tsconfig.web.json` 的 include 里（渲染层 import core 会直接 TS6307），
 * `src/shared` 是两个项目唯一共同编译的目录，所以规则落在这里。
 *
 * 这里刻意不引入任何依赖（连 node:path 都不要）：它要能被主进程、渲染层与单测原样加载。
 */

/**
 * 判定一支队伍是否引用了某份档案：引用则返回该档案在队里的席位职责（按成员顺序去重），
 * 不引用返回 null。
 *
 * `idOrSlug` 允许传一组标识：调用入口落库写的是 `profile.assetId ?? profile.slug`，
 * 内置档案的 assetId 形如 `builtin:feature-engineer`。只认其中一种，会让历史行或内置预设
 * 被误报成「未被引用」。
 *
 * 已归档的队伍一律不算引用（归档即退役），这条判断放在函数内部，调用方不需要也不允许绕过。
 */
export function teamReferencesProfile(
  team: TeamTemplate,
  idOrSlug: string | readonly string[],
): { duties: string[] } | null {
  if (team.archivedAt) return null;
  return matchProfileSeats(team, idOrSlug);
}

/**
 * 同上，但**不排除已归档队伍**。
 *
 * 为什么要有这一份：归档不算「在役引用」是对的，可它仍然是引用——档案被删掉之后，
 * 用户取消归档那支队伍，席位就指向一份不存在的档案。所以界面必须能说出
 * 「另有 N 支已归档队伍引用」，而不是把这种档案显示成「未被引用」诱导用户删除。
 * 判定逻辑与上面共用 `matchProfileSeats`，不允许各写一份。
 */
export function archivedTeamReferencesProfile(
  team: TeamTemplate,
  idOrSlug: string | readonly string[],
): { duties: string[] } | null {
  if (!team.archivedAt) return null;
  return matchProfileSeats(team, idOrSlug);
}

/** 席位匹配的唯一实现：按标识集合命中，职责按成员顺序去重。 */
function matchProfileSeats(
  team: TeamTemplate,
  idOrSlug: string | readonly string[],
): { duties: string[] } | null {
  const ids = new Set(typeof idOrSlug === 'string' ? [idOrSlug] : idOrSlug);
  if (ids.size === 0) return null;
  const duties: string[] = [];
  let referenced = false;
  for (const member of team.members) {
    if (!member.profileId || !ids.has(member.profileId)) continue;
    referenced = true;
    const duty = member.duty?.trim();
    if (duty && !duties.includes(duty)) duties.push(duty);
  }
  return referenced ? { duties } : null;
}
