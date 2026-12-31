import { computeEffectivenessAdjustment, shouldSuppressHarmfulRecall } from './ace-effectiveness.js';
import type { MemoryEffectivenessRecord } from '../../shared/contracts.js';
import crypto from 'node:crypto';
import type {
  MemoryEntry,
  MemoryMoodProjection,
  Session,
  SessionHandoff,
  UserProfileCategory,
  UserProfileItem,
} from '../../shared/contracts.js';
import { redactSensitiveText } from '../security/index.js';

export interface StaticPrefixCacheEntry {
  text: string | null;
  revocationEpoch: number;
  projectId: string | null;
  injectedProfileIds: string[];
  injectedProfileVersions: Record<string, number>;
  injectedFactIds: string[];
  companionFingerprint: string;
}

export interface DynamicTurnContextResult {
  text: string | null;
  injectedEntryIds: string[];
  trimmedCount: number;
  episodeCount: number;
}

const CATEGORY_LABELS: Record<UserProfileCategory, string> = {
  identity: '身份与称呼',
  tone: '沟通语气',
  workflow: '工作习惯',
  taboo: '禁忌边界',
  companion: '搭档人格',
};

const HOST_PATH_REGEX = /(?:[a-zA-Z]:[\\/][^\s"'`<>]+|\/(?:Users|home|var|tmp|etc|opt|mnt)\/[^\s"'`<>]+)/g;

export function sanitizeMemoryJournalText(raw: string): string {
  const redacted = redactSensitiveText(raw, { redactEnvAssignments: true }).text;
  return redacted.replace(HOST_PATH_REGEX, '[path]');
}

export function isProfileInSessionScope(
  item: Pick<UserProfileItem, 'scope' | 'projectId' | 'enabled' | 'revokedAt'>,
  sessionProjectId: string | null,
): boolean {
  if (!item.enabled || item.revokedAt !== null) return false;
  if (item.scope === 'global') return true;
  return sessionProjectId !== null && item.projectId === sessionProjectId;
}

export function isEntryInSessionScope(
  entry: Pick<MemoryEntry, 'scope' | 'projectId' | 'status'>,
  sessionProjectId: string | null,
): boolean {
  if (entry.status !== 'active') return false;
  if (entry.scope === 'global') return true;
  return sessionProjectId !== null && entry.projectId === sessionProjectId;
}

export function computeCompanionFingerprint(profiles: readonly UserProfileItem[]): string {
  const companionItems = profiles
    .filter((p) => p.category === 'companion' && p.revokedAt === null)
    .map((p) => `${p.id}:${p.version}:${p.enabled ? 1 : 0}:${p.scope}:${p.projectId ?? ''}`)
    .sort();
  return crypto.createHash('sha256').update(companionItems.join('|')).digest('hex').slice(0, 16);
}

export function buildStaticPrefixSnapshot(params: {
  session: Session;
  profiles: readonly UserProfileItem[];
  entries: readonly MemoryEntry[];
  revocationEpoch: number;
  cached?: StaticPrefixCacheEntry | null;
  maxStableFacts?: number;
}): StaticPrefixCacheEntry {
  const { session, profiles, entries, revocationEpoch, cached } = params;
  if (session.kind !== 'main') {
    return {
      text: null,
      revocationEpoch,
      projectId: session.projectId ?? null,
      injectedProfileIds: [],
      injectedProfileVersions: {},
      injectedFactIds: [],
      companionFingerprint: '',
    };
  }

  const sessionProjectId = session.projectId ?? null;
  const currentCompanionFp = computeCompanionFingerprint(profiles);
  const profileById = new Map(profiles.map((p) => [p.id, p]));
  const entryById = new Map(entries.map((e) => [e.id, e]));

  if (cached) {
    const epochMatches = cached.revocationEpoch === revocationEpoch;
    const projectMatches = cached.projectId === sessionProjectId;
    const companionMatches = cached.companionFingerprint === currentCompanionFp;
    const injectedProfilesStillValid = cached.injectedProfileIds.every((id) => {
      const p = profileById.get(id);
      if (!p) return false;
      if (!isProfileInSessionScope(p, sessionProjectId)) return false;
      return cached.injectedProfileVersions[id] === p.version;
    });
    const injectedFactsStillValid = cached.injectedFactIds.every((id) => {
      const e = entryById.get(id);
      return Boolean(e && isEntryInSessionScope(e, sessionProjectId));
    });

    if (
      epochMatches &&
      projectMatches &&
      companionMatches &&
      injectedProfilesStillValid &&
      injectedFactsStillValid
    ) {
      return cached;
    }
  }

  const activeProfiles = profiles.filter((p) => isProfileInSessionScope(p, sessionProjectId));
  const stableFacts = entries
    .filter((e) => e.layer === 'fact' && isEntryInSessionScope(e, sessionProjectId))
    .sort((a, b) => {
      if (b.hitCount !== a.hitCount) return b.hitCount - a.hitCount;
      return b.updatedAt.localeCompare(a.updatedAt);
    })
    .slice(0, params.maxStableFacts ?? 5);

  if (activeProfiles.length === 0 && stableFacts.length === 0) {
    return {
      text: null,
      revocationEpoch,
      projectId: sessionProjectId,
      injectedProfileIds: [],
      injectedProfileVersions: {},
      injectedFactIds: [],
      companionFingerprint: currentCompanionFp,
    };
  }

  const lines: string[] = ['[长期用户画像与稳定环境基线]'];
  if (activeProfiles.length > 0) {
    const grouped = new Map<UserProfileCategory, UserProfileItem[]>();
    for (const item of activeProfiles) {
      const list = grouped.get(item.category) ?? [];
      list.push(item);
      grouped.set(item.category, list);
    }
    for (const category of ['identity', 'tone', 'workflow', 'taboo', 'companion'] as const) {
      const list = grouped.get(category);
      if (!list || list.length === 0) continue;
      lines.push(`- ${CATEGORY_LABELS[category]}：`);
      for (const item of list) {
        lines.push(`  · ${item.label}: ${item.value}`);
      }
    }
  }

  if (stableFacts.length > 0) {
    lines.push('- 稳定环境事实：');
    for (const fact of stableFacts) {
      lines.push(`  · [${fact.title}] ${fact.summary}`);
    }
  }

  const injectedProfileVersions: Record<string, number> = {};
  for (const p of activeProfiles) {
    injectedProfileVersions[p.id] = p.version;
  }

  return {
    text: lines.join('\n'),
    revocationEpoch,
    projectId: sessionProjectId,
    injectedProfileIds: activeProfiles.map((p) => p.id),
    injectedProfileVersions,
    injectedFactIds: stableFacts.map((f) => f.id),
    companionFingerprint: currentCompanionFp,
  };
}

export function tokenizeForRecall(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();

  // 英文/数字/标识符 token
  const asciiMatches = lower.match(/[a-z0-9_.-]{2,}/g);
  if (asciiMatches) {
    for (const m of asciiMatches) {
      tokens.add(m);
      for (const sub of m.split(/[_.-]+/)) {
        if (sub.length >= 2) tokens.add(sub);
      }
    }
  }

  // 中文连续字块（提取 2-gram 与 3-gram）
  const cjkBlocks = lower.match(/[\u4e00-\u9fff]+/g);
  if (cjkBlocks) {
    for (const block of cjkBlocks) {
      if (block.length <= 4) {
        tokens.add(block);
      }
      for (let i = 0; i <= block.length - 2; i += 1) {
        tokens.add(block.slice(i, i + 2));
      }
      for (let i = 0; i <= block.length - 3; i += 1) {
        tokens.add(block.slice(i, i + 3));
      }
    }
  }

  return tokens;
}

const PERSONAL_OR_EMOTIONAL_RE =
  /(心情|情绪|好累|好烦|烦躁|疲惫|累了|好困|熬夜|失眠|压力好大|焦虑|难过|委屈|开心|高兴|兴奋|想你|陪我|安慰|鼓励|聊聊我们|还记得|记得吗|上次我们|那天我们|纪念日|生日|跨年|一起吃|一起喝|抱抱|辛苦了|崩溃了|心态|状态不好)/i;

const TECHNICAL_SIGNAL_RE =
  /(typescript|vitest|sqlite|sql|bug|stack|error|compile|build|lint|refactor|schema|migration|ipc|preload|electron|react|css|function|interface|class|import|export|git|commit|test|报错|编译|迁移|构建|单测|接口|函数|类型检查|调试|重构|修复)/i;

export function isPersonalOrEmotionalTopic(userText: string): boolean {
  const trimmed = userText.trim();
  if (!trimmed) return false;
  if (PERSONAL_OR_EMOTIONAL_RE.test(trimmed)) {
    return true;
  }
  // 含明显纯技术术语且未触及情感/共同经历信号时，严格关闭情感回忆注入
  if (TECHNICAL_SIGNAL_RE.test(trimmed)) {
    return false;
  }
  return false;
}

export function detectMoodFromText(
  userText: string,
  nowMs: number,
  ttlMs = 20 * 60_000,
): MemoryMoodProjection | null {
  const trimmed = userText.trim();
  if (!trimmed) return null;

  let label: string | null = null;
  let intensity: number | null = null;
  let note: string | null = null;

  if (/(烦躁|气死|崩溃|受不了|太慢了|垃圾|怎么又挂了|火大)/.test(trimmed)) {
    label = 'frustrated';
    intensity = 4;
    note = '用户当前可能有些烦躁，先稳住问题与结论';
  } else if (/(好累|疲惫|累了|好困|熬夜|顶不住|头疼|睡眠不足)/.test(trimmed)) {
    label = 'tired';
    intensity = 3;
    note = '用户当前精力偏疲惫，表达简洁清晰';
  } else if (/(焦虑|压力|紧张|担心|慌|来不及)/.test(trimmed)) {
    label = 'stressed';
    intensity = 3;
    note = '用户当前存在时间或任务压力';
  } else if (/(太棒了|开心|搞定了|好耶|爽|谢谢|辛苦啦|完美)/.test(trimmed)) {
    label = 'happy';
    intensity = 3;
    note = '用户当前情绪正向';
  }

  if (!label) return null;
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + Math.max(60_000, ttlMs)).toISOString();
  return {
    label,
    intensity,
    note,
    expiresAt,
    updatedAt: nowIso,
  };
}

export function scoreEntryRelevance(
  entry: MemoryEntry,
  queryLower: string,
  queryTokens: ReadonlySet<string>,
  nowMs: number,
  effectivenessMap?: ReadonlyMap<string, MemoryEffectivenessRecord>,
  conflictedEntryIds?: ReadonlySet<string>,
): number {
  const record = effectivenessMap?.get(entry.id);
  if (shouldSuppressHarmfulRecall(record)) return 0;
  let keywordScore = 0;

  for (const tag of entry.tags) {
    const t = tag.trim().toLowerCase();
    if (!t) continue;
    if (queryLower.includes(t) || queryTokens.has(t)) {
      keywordScore += 4;
    }
  }

  if (entry.triggerCondition) {
    const trigLower = entry.triggerCondition.toLowerCase();
    if (queryLower.includes(trigLower)) {
      keywordScore += 5;
    } else {
      const trigTokens = tokenizeForRecall(trigLower);
      for (const tok of trigTokens) {
        if (queryTokens.has(tok)) {
          keywordScore += 2.5;
        }
      }
    }
  }

  const contentTokens = tokenizeForRecall(
    `${entry.title} ${entry.summary} ${entry.touchedFiles.join(' ')}`,
  );
  for (const tok of contentTokens) {
    if (queryTokens.has(tok)) {
      keywordScore += 2;
    }
  }

  // 得分 0 的无关记忆绝不强塞
  if (keywordScore <= 0) {
    return 0;
  }

  const accessBoost = Math.log1p(Math.max(0, entry.hitCount)) * 0.5;
  const refTimeMs = Date.parse(entry.lastInjectedAt ?? entry.updatedAt);
  const ageDays = Number.isFinite(refTimeMs) ? Math.max(0, (nowMs - refTimeMs) / 86_400_000) : 0;
  const decayFactor = Math.min(2, Math.max(0.1, Math.exp(-ageDays / 30) * (entry.decayScore || 1)));
  const layerBoost = entry.layer === 'negative' ? 1.5 : entry.layer === 'playbook' ? 1.0 : 0.5;

  return keywordScore + accessBoost + decayFactor + layerBoost +
    computeEffectivenessAdjustment(record, { nowMs, conflicted: conflictedEntryIds?.has(entry.id) });
}

function formatHandoffBlock(handoff: SessionHandoff): string {
  const parts: string[] = [
    `[已认领会话交接单 · ${handoff.title}]`,
    `- 已完成与基点：${handoff.completedSummary}${handoff.commitBaseline ? `（基线：${handoff.commitBaseline}）` : ''}`,
  ];
  if (handoff.nextSteps.length > 0) {
    parts.push(`- 下一步建议：${handoff.nextSteps.join('；')}`);
  }
  if (handoff.verifiedPitfalls.length > 0) {
    parts.push(`- 已验证避坑：${handoff.verifiedPitfalls.join('；')}`);
  }
  if (handoff.touchedFiles.length > 0) {
    parts.push(`- 涉及文件：${handoff.touchedFiles.join('、')}`);
  }
  if (handoff.blockers.length > 0) {
    parts.push(`- 当前阻塞：${handoff.blockers.join('；')}`);
  }
  return parts.join('\n');
}

export function buildDynamicTurnContext(params: {
  session: Session;
  userText: string;
  entries: readonly MemoryEntry[];
  onInjectedLine?: (id: string, chars: number) => void;
  effectivenessMap?: ReadonlyMap<string, MemoryEffectivenessRecord>;
  conflictedEntryIds?: ReadonlySet<string>;
  excludeEntryIds?: ReadonlySet<string>;
  claimedHandoff?: SessionHandoff | null;
  isFirstTurn?: boolean;
  maxChars?: number;
  nowMs?: number;
}): DynamicTurnContextResult {
  const { session, userText, entries, claimedHandoff } = params;
  if (session.kind !== 'main') {
    return { text: null, injectedEntryIds: [], trimmedCount: 0, episodeCount: 0 };
  }

  const maxChars = Math.max(200, params.maxChars ?? 2200);
  const nowMs = params.nowMs ?? Date.now();
  const sessionProjectId = session.projectId ?? null;
  const queryLower = userText.toLowerCase();
  const queryTokens = tokenizeForRecall(userText);

  const experienceCandidates: Array<{ entry: MemoryEntry; score: number }> = [];
  const episodeCandidates: Array<{ entry: MemoryEntry; score: number }> = [];

  for (const entry of entries) {
    if (!isEntryInSessionScope(entry, sessionProjectId)) continue;
    if (params.excludeEntryIds?.has(entry.id)) continue;

    const score = scoreEntryRelevance(entry, queryLower, queryTokens, nowMs,
      params.effectivenessMap, params.conflictedEntryIds);
    if (score <= 0) continue;
    if (entry.layer === 'episode' || entry.layer === 'episodic') {
      const intensityBoost = (entry.intensity ?? 3) * 0.4;
      episodeCandidates.push({ entry, score: score + intensityBoost });
      continue;
    }

    experienceCandidates.push({ entry, score });
  }

  experienceCandidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.entry.updatedAt.localeCompare(a.entry.updatedAt);
  });

  const sections: string[] = [];
  let usedChars = 0;

  if (claimedHandoff && params.isFirstTurn !== false) {
    const handoffBlock = formatHandoffBlock(claimedHandoff);
    sections.push(handoffBlock);
    usedChars += handoffBlock.length + 2;
  }

  const injectedEntryIds: string[] = [];
  const expLines: string[] = [];
  let trimmedCount = 0;

  for (const { entry } of experienceCandidates) {
    const tagHint = entry.layer === 'negative' ? '避坑' : entry.layer === 'playbook' ? '配方' : '事实';
    const trig = entry.triggerCondition ? `（触发：${entry.triggerCondition}）` : '';
    const line = `- [${tagHint}] ${entry.title}${trig}：${entry.summary}`;
    if (usedChars + line.length + 32 > maxChars) {
      trimmedCount += 1;
      continue;
    }
    expLines.push(line);
    injectedEntryIds.push(entry.id);
    params.onInjectedLine?.(entry.id, line.length);
    usedChars += line.length + 1;
  }

  if (expLines.length > 0) {
    sections.push(['[本轮相关经验与事实记忆]', ...expLines].join('\n'));
  }

  let episodeCount = 0;
  if (isPersonalOrEmotionalTopic(userText) && episodeCandidates.length > 0) {
    episodeCandidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.entry.updatedAt.localeCompare(a.entry.updatedAt);
    });
    const epLines: string[] = [];
    for (const { entry } of episodeCandidates.slice(0, 2)) {
      const dateStr = entry.occurredOn ? `[${entry.occurredOn}] ` : '';
      const line = `- ${dateStr}${entry.title}：${entry.summary}`;
      if (usedChars + line.length + 32 > maxChars) {
        break;
      }
      epLines.push(line);
      injectedEntryIds.push(entry.id);
      params.onInjectedLine?.(entry.id, line.length);
      episodeCount += 1;
      usedChars += line.length + 1;
    }
    if (epLines.length > 0) {
      sections.push(['[相关相处记忆（仅供柔和参考）]', ...epLines].join('\n'));
    }
  }

  if (sections.length === 0) {
    return { text: null, injectedEntryIds: [], trimmedCount, episodeCount: 0 };
  }

  return {
    text: sections.join('\n\n'),
    injectedEntryIds,
    trimmedCount,
    episodeCount,
  };
}
