/**
 * 上下文透视镜（M6-5 · 独创原语 ①）：记录「上一轮实际注入给模型的各层负载」并管理本会话屏蔽名单。
 *
 * 设计约束（M6-5 设计说明 §2，2026-11-24）：
 * - **只记上一轮真实注入，不预测**：组装上下文时按层记一份清单，存进 app_state 的非前缀键，
 *   不进入发给模型的任何一段文本，因而不破坏静态前缀缓存。
 * - **Token 是估算**：与自动压缩同一套估算函数，界面明确标「估算」。
 * - **系统必需层只展示不可屏蔽**（界面卡片协议、运行环境、工程规范、技能目录、常驻规则、团队身份、
 *   计划模式、压缩摘要、历史、本轮输入、工具定义）；要永久停用请去对应设置页。
 * - **屏蔽是本会话级**：只影响本会话之后的轮次，不写全局设置。屏蔽静态前缀层会让下一轮前缀缓存失效。
 * - 层类型是可扩展的字符串联合，后续候选池 E-08（零成本侦察层）、E-03（生态体检台）可直接追加层。
 */
import { createHash } from 'node:crypto';
import type {
  ContextXrayItem,
  ContextXrayLayer,
  ContextXraySettingsSection,
  ContextXraySnapshot,
} from '../shared/contracts.js';

export const CONTEXT_XRAY_KEY_PREFIX = 'session.contextXray.v1:';
export const CONTEXT_BLOCKS_KEY_PREFIX = 'session.contextBlocks.v1:';

/** 可屏蔽条目的键。只开放这几类：其余层要么系统必需，要么应在设置页永久管理。 */
// 规则 id 可能含路径与空格，只排除控制字符。
export const CONTEXT_BLOCKABLE_KEY = /^(?:memory\.static|memory\.tail|rule\.dynamic:\P{Cc}{1,240})$/u;
/** 屏蔽后会让下一轮静态前缀缓存失效的条目。 */
const PREFIX_CACHE_KEYS = new Set(['memory.static']);
const MAX_BLOCKED_KEYS = 64;
const MAX_ITEMS = 200;
const MAX_LABEL = 120;
const MAX_DETAIL = 240;

/**
 * 「配置了却没注入」的空层：由调用方给出本会话确实配置了的层（如开启了记忆、有可用技能），
 * 只在这些层本轮为空时提示，避免没配钩子、没配外部服务器的用户每轮都看到无意义的提示（复核 P2）。
 */

export interface ContextXrayPart {
  key: string;
  layer: ContextXrayLayer;
  label: string;
  detail?: string | null;
  /** 估算用的原文；只用于计数与重复检测，不落盘。 */
  text: string;
  /** 已经算好的 token（工具定义等非纯文本部分）；给了就不再按 text 估算。 */
  tokens?: number;
  blockable?: boolean;
  lockedReason?: string | null;
  settingsSection?: ContextXraySettingsSection | null;
}

export interface ContextXrayRecordInput {
  sessionId: string;
  turnId: string;
  recordedAt: string;
  prunedToolCount?: number;
  parts: readonly ContextXrayPart[];
  blockedKeys: readonly string[];
  /** 本轮被屏蔽而跳过注入的条目（显示为「已屏蔽，本轮未注入」）。 */
  skipped: readonly ContextXrayPart[];
  /** 本会话确实配置了、因而值得提示「本轮为空」的层。 */
  expectedLayers?: readonly ContextXrayLayer[];
  estimate(text: string): number;
}

interface AppStateStore {
  getAppState?(key: string): unknown;
  setAppState?(key: string, value: unknown): void;
}

function clip(value: string | null | undefined, max: number): string | null {
  if (!value) return null;
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** 读本会话屏蔽名单；损坏或越界的数据一律当作空名单，不影响发送。 */
export function readContextBlockedKeys(storage: AppStateStore, sessionId: string): string[] {
  const raw = storage.getAppState?.(`${CONTEXT_BLOCKS_KEY_PREFIX}${sessionId}`);
  if (!Array.isArray(raw)) return [];
  const keys: string[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string' && CONTEXT_BLOCKABLE_KEY.test(entry) && !keys.includes(entry)) keys.push(entry);
    if (keys.length >= MAX_BLOCKED_KEYS) break;
  }
  return keys;
}

export function writeContextBlockedKeys(storage: AppStateStore, sessionId: string, keys: readonly string[]): void {
  storage.setAppState?.(`${CONTEXT_BLOCKS_KEY_PREFIX}${sessionId}`, [...new Set(keys)].slice(0, MAX_BLOCKED_KEYS));
}

export function isPrefixCacheKey(key: string): boolean {
  return PREFIX_CACHE_KEYS.has(key);
}

/**
 * 把本轮各层整理成透视镜快照：估算 token、标注可否屏蔽、找出重复注入与空层。
 * 纯函数（除 estimate 外无副作用），便于单测直接校验。
 */
export function buildContextXraySnapshot(input: ContextXrayRecordInput): ContextXraySnapshot {
  const blocked = new Set(input.blockedKeys);
  const seen = new Map<string, string>();
  const items: ContextXrayItem[] = [];
  for (const part of input.parts.slice(0, MAX_ITEMS)) {
    const text = part.text ?? '';
    const tokens = typeof part.tokens === 'number' && Number.isFinite(part.tokens)
      ? Math.max(0, Math.round(part.tokens))
      : text ? input.estimate(text) : 0;
    // 重复注入：同一段正文（去掉首尾空白后）在本轮出现第二次。只比较 64 字以上的段落，避免短句误报。
    let duplicateOf: string | null = null;
    // 比对前去掉各段自带的 markdown 小标题（如「### 文件路径」），否则同一份正文因标题不同永远不会被判重复（复核 P2）。
    const normalized = text.split('\n').filter((line) => !/^#{1,6}\s/.test(line)).join('\n').trim();
    if (normalized.length >= 64) {
      const digest = createHash('sha256').update(normalized).digest('hex');
      duplicateOf = seen.get(digest) ?? null;
      if (!duplicateOf) seen.set(digest, part.key);
    }
    const blockable = Boolean(part.blockable) && CONTEXT_BLOCKABLE_KEY.test(part.key);
    items.push({
      key: part.key,
      layer: part.layer,
      label: clip(part.label, MAX_LABEL) ?? part.key,
      detail: clip(part.detail ?? null, MAX_DETAIL),
      tokens,
      blockable,
      blocked: blockable && blocked.has(part.key),
      injected: true,
      lockedReason: blockable ? null : clip(part.lockedReason ?? '系统必需，不能在这里屏蔽', MAX_LABEL),
      settingsSection: part.settingsSection ?? null,
      duplicateOf,
      affectsPrefixCache: PREFIX_CACHE_KEYS.has(part.key),
    });
  }
  for (const part of input.skipped.slice(0, MAX_ITEMS)) {
    items.push({
      key: part.key,
      layer: part.layer,
      label: clip(part.label, MAX_LABEL) ?? part.key,
      detail: clip(part.detail ?? null, MAX_DETAIL),
      tokens: 0,
      blockable: true,
      blocked: true,
      injected: false,
      lockedReason: null,
      settingsSection: part.settingsSection ?? null,
      duplicateOf: null,
      affectsPrefixCache: PREFIX_CACHE_KEYS.has(part.key),
    });
  }
  const present = new Set(items.filter((item) => item.injected && item.tokens > 0).map((item) => item.layer));
  return {
    sessionId: input.sessionId,
    turnId: input.turnId,
    recordedAt: input.recordedAt,
    estimated: true,
    prunedToolCount: Math.max(0, Math.floor(input.prunedToolCount ?? 0)),
    totalTokens: items.reduce((sum, item) => sum + (item.injected ? item.tokens : 0), 0),
    items,
    emptyLayers: [...new Set(input.expectedLayers ?? [])].filter((layer) => !present.has(layer)),
    blockedKeys: [...blocked].filter((key) => CONTEXT_BLOCKABLE_KEY.test(key)),
  };
}

/** 尚未发过消息（或旧版本未记录）时的空快照。 */
export function emptyContextXraySnapshot(sessionId: string, blockedKeys: readonly string[]): ContextXraySnapshot {
  return {
    sessionId,
    turnId: null,
    recordedAt: null,
    estimated: true,
    prunedToolCount: 0,
    totalTokens: 0,
    items: [],
    emptyLayers: [],
    blockedKeys: [...blockedKeys],
  };
}

/** 读回已记录的快照，并用当前屏蔽名单刷新各条目的开关状态（屏蔽改动在下一轮才影响注入）。 */
export function readContextXraySnapshot(storage: AppStateStore, sessionId: string): ContextXraySnapshot {
  const blockedKeys = readContextBlockedKeys(storage, sessionId);
  const raw = storage.getAppState?.(`${CONTEXT_XRAY_KEY_PREFIX}${sessionId}`) as ContextXraySnapshot | null | undefined;
  if (!raw || typeof raw !== 'object' || raw.sessionId !== sessionId || !Array.isArray(raw.items)) {
    return emptyContextXraySnapshot(sessionId, blockedKeys);
  }
  const blocked = new Set(blockedKeys);
  const items = raw.items.map((item) => ({ ...item, blocked: item.blockable ? blocked.has(item.key) : false }));
  // 已屏蔽但上一轮没出现的条目（如这轮没命中的规则）也列出来，否则用户无从取消屏蔽（复核 P2）。
  const present = new Set(items.map((item) => item.key));
  for (const key of blockedKeys) {
    if (present.has(key)) continue;
    items.push({
      key, layer: key.startsWith('rule.') ? 'rules' : 'memory',
      label: key.startsWith('rule.dynamic:') ? `命中规则：${key.slice('rule.dynamic:'.length)}` : key === 'memory.static' ? '用户画像与长期记忆（常驻部分）' : '本轮相关记忆（按输入召回）',
      detail: '已屏蔽；上一轮没有用到它', tokens: 0, blockable: true, blocked: true, injected: false, lockedReason: null,
      settingsSection: key.startsWith('rule.') ? 'agents-skills' : 'agents-memory', duplicateOf: null,
      affectsPrefixCache: PREFIX_CACHE_KEYS.has(key),
    });
  }
  return { ...raw, blockedKeys, items };
}

export const CONTEXT_BLOCK_LIMIT = MAX_BLOCKED_KEYS;
