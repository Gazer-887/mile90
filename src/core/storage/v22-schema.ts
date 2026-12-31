/**
 * v22 新增三张表的 DDL 与全文检索切词（V22-1）。
 *
 * 为什么抽子模块：`sqlite-storage.ts` 已 7,160 行，再塞三张表的 DDL 与切词逻辑
 * 会让迁移入口更难读；DDL 与切词都是**纯常量与纯函数**，不依赖存储实例，
 * 独立成文件后单测可以直接跑，不需要起真库。
 */

/**
 * 主会话定时器（B3-4 的落表，本包只建表不实现调度）。
 *
 * `cron_expr` / `max_iterations` / `exact_timing` 是**预留列**：`schedule_wakeup`
 * 只做一次性唤醒，故意不暴露 cron 参数——列先留着，避免将来加 cron 时再改表。
 *
 * **取消条件存在 `cancel_token` 列里**（`never` / `any` / 唤醒来源 id 三种取值）。
 * 为什么不是单独一列：v22 已在包 3 提交，而包 4–8 不得再升版本号；
 * 条件与来源 id 本来就是同一个值（「谁吵醒我」），分开存反而会漂移成
 * 「条件指向 A、取消按 B」，结果是永远取消不掉。
 */
export const MIGRATION_V22_SESSION_TIMERS_SQL = `
CREATE TABLE IF NOT EXISTS session_timers (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('once','cron')),
  status TEXT NOT NULL CHECK (status IN ('pending','fired','cancelled','expired')),
  prompt TEXT NOT NULL,
  reason TEXT,
  fire_at TEXT NOT NULL,
  cron_expr TEXT,
  max_iterations INTEGER,
  exact_timing INTEGER NOT NULL DEFAULT 0 CHECK (exact_timing IN (0,1)),
  cancel_token TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_timers_session ON session_timers(session_id, status);
CREATE INDEX IF NOT EXISTS idx_session_timers_fire ON session_timers(status, fire_at);
`;

/** 便签纸条墙（B3-5 的落表）。颜色与排序都带默认值，旧库升级后无需回填。 */
export const MIGRATION_V22_SCRATCHPAD_NOTES_SQL = `
CREATE TABLE IF NOT EXISTS scratchpad_notes (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT 'butter',
  sort_order INTEGER NOT NULL DEFAULT 0,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scratchpad_notes_order ON scratchpad_notes(archived_at, sort_order, created_at);
`;

/**
 * 跨会话全文检索索引（B3-6 的落表）。
 *
 * **独立内容表**：刻意不用 `content='messages'` 的外部内容模式——那种模式下
 * `messages` 的每次 UPDATE 都要靠触发器同步，一次流式重写就是一次写放大；
 * 这里改为「消息写完才插一行」，索引行与源行解耦，删改都不需要触发器。
 *
 * `unicode61` 负责拉丁词与标点切分；中文靠 `tokenizeForFts` 预先逐字加空格，
 * 两者配合才能让「1 字 / 2 字 / 多字中文」与中英混排都命中。
 */
export const MIGRATION_V22_MESSAGES_FTS_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  message_id UNINDEXED,
  session_id UNINDEXED,
  role UNINDEXED,
  tokenized_content,
  tokenize='unicode61'
);
`;

/** v22 全部 DDL，按依赖顺序排列（均幂等，可重复执行）。 */
export const MIGRATION_V22_TABLES_SQL = [
  MIGRATION_V22_SESSION_TIMERS_SQL,
  MIGRATION_V22_SCRATCHPAD_NOTES_SQL,
  MIGRATION_V22_MESSAGES_FTS_SQL,
].join('\n');

const LATIN_WORD = /[A-Za-z0-9_]/;
/** CJK 统一表意文字（含扩展 A 与兼容区）：逐字切，不做词典分词。 */
const CJK_CHAR = /[\u3400-\u9FFF\uF900-\uFAFF]/;

/**
 * 把正文切成 FTS5 能索引的空格分隔词串。
 *
 * - 连续拉丁/数字/下划线保成一个整词并转小写（`v22`、`Hello_World` 各是一个词）；
 * - CJK 逐字成词（中文没有空格，逐字才能让 1 字与多字查询都命中）；
 * - 其余字符（标点、空白、emoji）一律当分隔符丢弃。
 *
 * 纯函数、不抛错：任何输入都返回字符串，调用方无需兜底。
 */
export function tokenizeForFts(text: string): string {
  const tokens: string[] = [];
  let latin = '';
  for (const char of text) {
    if (LATIN_WORD.test(char)) {
      latin += char;
      continue;
    }
    if (latin) {
      tokens.push(latin.toLowerCase());
      latin = '';
    }
    if (CJK_CHAR.test(char)) tokens.push(char);
  }
  if (latin) tokens.push(latin.toLowerCase());
  return tokens.join(' ');
}

/**
 * 把用户输入转成 FTS5 `MATCH` 表达式。
 *
 * 整串包成一个**短语查询**（`"中 文 分 词"`），而不是 `AND` 拼词：
 * 短语要求词序连续，搜「中文分词」不会把「分词…中文」这种倒序内容也算进来。
 *
 * 返回 `null` 表示「没有可搜的词」（空串、纯标点、纯空白）——调用方必须据此
 * 直接返回空结果，**不要**把空串交给 FTS5（那是语法错误，不是「无结果」）。
 */
export function buildFtsMatchQuery(raw: string): string | null {
  const tokenized = tokenizeForFts(raw).replace(/"/g, '');
  return tokenized.length > 0 ? `"${tokenized}"` : null;
}

/** 命中行：只带检索需要的最小字段，脱敏与高亮由上层做。 */
export interface MessageSearchHit {
  messageId: string;
  sessionId: string;
  /** 命中所在会话的标题：侧栏要显示「哪条会话里的哪句话」。 */
  sessionTitle: string;
  role: string;
  /** 命中片段的原文（未切词），供界面高亮。 */
  snippet: string;
  createdAt: string;
}

/** 按标题命中的会话（与消息正文命中并列展示）。 */
export interface SessionTitleHit {
  sessionId: string;
  title: string;
  projectId: string | null;
  updatedAt: string;
}

export interface MessageSearchOptions {
  /** 限定项目下的会话；null = 不限。 */
  projectId?: string | null;
  /** 起始时间（含），ISO 字符串；null = 不限。 */
  since?: string | null;
  /** 结束时间（含），ISO 字符串；null = 不限。 */
  until?: string | null;
  limit?: number;
}
