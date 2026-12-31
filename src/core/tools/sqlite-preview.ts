import { t } from '../../shared/i18n/index.js';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import type { DatabaseSync as NodeDatabaseSync } from 'node:sqlite';
import type {
  WorkbenchSqlitePreviewResult,
  WorkbenchSqliteTableInfo,
} from '../../shared/contracts.js';
import { CoreError } from '../errors.js';
import { redactSensitiveText } from '../security/index.js';

const READ_ONLY_NOTICE = '只读预览 · 所有写操作已禁用（含敏感字段脱敏）';
const REDACTED_VALUE = '•••（已脱敏）';
const TRUNCATION_MARKER = '…（已截断）';
const SQL_REDACTED_SENTINEL = '__JSLL_SQL_REDACTED__';
const SQL_BLOB_PREFIX = '__JSLL_SQL_BLOB__:';
const MAX_STRING_CHARS = 500;
const MAX_CELL_BYTES = 2048;
const MAX_RAW_REDACT_BYTES = 16 * 1024;
const SENSITIVE_COLUMN_PATTERN =
  /(password|passwd|secret|token|api[_-]?key|private[_-]?key|credential|auth|cookie|session[_-]?key|access[_-]?key|refresh[_-]?token|cipher|encrypted)/i;

const sqliteRequire = createRequire(import.meta.url);

type SqliteTextEncoding = 'utf-8' | 'utf-16le' | 'utf-16be';

function readDatabaseTextEncoding(db: NodeDatabaseSync): SqliteTextEncoding {
  try {
    const row = db.prepare('PRAGMA encoding').get() as { encoding?: unknown } | undefined;
    if (row?.encoding === 'UTF-16le') return 'utf-16le';
    if (row?.encoding === 'UTF-16be') return 'utf-16be';
  } catch {
    // 忽略读取失败，默认按 UTF-8 解码
  }
  return 'utf-8';
}

function decodeSqlTextBlob(bytes: Uint8Array, encoding: SqliteTextEncoding): string {
  const slice =
    encoding === 'utf-8' || bytes.byteLength % 2 === 0
      ? bytes
      : bytes.subarray(0, bytes.byteLength - 1);
  // SQLite 文本真实编码已通过 PRAGMA encoding 获取；禁用 BOM 吞除，保留文本开头的合法 U+FEFF 字符。
  return new TextDecoder(encoding, { ignoreBOM: true }).decode(slice);
}

function loadDatabaseSyncConstructor(): typeof NodeDatabaseSync {
  try {
    const mod = sqliteRequire('node:sqlite') as { DatabaseSync?: typeof NodeDatabaseSync };
    if (typeof mod.DatabaseSync !== 'function') {
      throw new Error('DatabaseSync export missing');
    }
    return mod.DatabaseSync;
  } catch (err) {
    throw new CoreError('UNSUPPORTED', '当前版本或运行时不支持：node:sqlite 只读预览（目标运行时不支持 node:sqlite）', {
      detail: err instanceof Error ? err.message : String(err),
      displayMessage: () => t('errors.coreTools.sqliteUnavailable'),
    });
  }
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function truncateAndRedactText(rawText: string, forceTruncated = false): string {
  let wasTruncated = forceTruncated;
  let candidate = rawText;
  if (candidate.length > MAX_RAW_REDACT_BYTES) {
    candidate = candidate.slice(0, MAX_RAW_REDACT_BYTES);
    wasTruncated = true;
  }
  const redacted = redactSensitiveText(candidate).text;
  const markerBytes = Buffer.byteLength(TRUNCATION_MARKER, 'utf8');
  if (
    !wasTruncated &&
    redacted.length <= MAX_STRING_CHARS &&
    Buffer.byteLength(redacted, 'utf8') <= MAX_CELL_BYTES
  ) {
    return redacted;
  }

  const maxChars = Math.max(0, MAX_STRING_CHARS - TRUNCATION_MARKER.length);
  const maxBytes = Math.max(0, MAX_CELL_BYTES - markerBytes);
  let out = '';
  let usedBytes = 0;
  for (const ch of redacted) {
    if (out.length + ch.length > maxChars) break;
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (usedBytes + chBytes > maxBytes) break;
    out += ch;
    usedBytes += chBytes;
  }
  return `${out}${TRUNCATION_MARKER}`;
}

function formatCellValue(
  value: unknown,
  isRedacted: boolean,
  textEncoding: SqliteTextEncoding = 'utf-8',
): string | number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (isRedacted || value === SQL_REDACTED_SENTINEL) {
    return REDACTED_VALUE;
  }
  if (typeof value === 'string' && value.startsWith(SQL_BLOB_PREFIX)) {
    const len = value.slice(SQL_BLOB_PREFIX.length);
    return `<BLOB ${len} bytes>`;
  }
  if (value instanceof Uint8Array) {
    // 原生 BLOB 列已在 SQL 投影层转成 SQL_BLOB_PREFIX 字符串；此处 Uint8Array 恒为 TEXT 的字节视图。
    // 超出 MAX_RAW_REDACT_BYTES 时 SQL 层多取 1 字节作为截断哨兵，避免短文本误加截断尾缀。
    const forceTruncated = value.byteLength > MAX_RAW_REDACT_BYTES;
    const bounded = forceTruncated ? value.subarray(0, MAX_RAW_REDACT_BYTES) : value;
    const decoded = decodeSqlTextBlob(bounded, textEncoding).replace(/\0/g, ' ');
    return truncateAndRedactText(decoded, forceTruncated);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  const str = String(value).replace(/\0/g, ' ');
  return truncateAndRedactText(str);
}

export function previewSqliteDatabase(input: {
  filePath: string;
  table?: string;
  limit?: number;
  offset?: number;
}): WorkbenchSqlitePreviewResult {
  const stat = fs.statSync(input.filePath);
  if (!stat.isFile()) {
    throw new CoreError('VALIDATION_ERROR', '目标路径不是文件，无法预览 SQLite 数据库', {
      recoverable: true,
      displayMessage: () => t('errors.coreTools.sqliteNotFile'),
    });
  }

  const limit = Math.max(1, Math.min(200, Math.trunc(input.limit ?? 50)));
  const offset = Math.max(0, Math.trunc(input.offset ?? 0));

  const DatabaseSync = loadDatabaseSyncConstructor();
  const db = new DatabaseSync(input.filePath, { readOnly: true });

  try {
    const masterRows = db
      .prepare(
        "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type ASC, name ASC",
      )
      .all() as Array<{ name: unknown; type: unknown }>;

    const tables: WorkbenchSqliteTableInfo[] = masterRows
      .filter((r) => typeof r.name === 'string' && (r.type === 'table' || r.type === 'view'))
      .map((r) => ({
        name: r.name as string,
        type: r.type as 'table' | 'view',
        // 取消打开即对全库表/视图同步跑全表 COUNT(*)，避免大表或复杂视图阻塞主进程
        rowCount: null,
      }));

    const tableNames = new Set(tables.map((t) => t.name));
    let selectedTable: string | null = null;
    if (input.table !== undefined) {
      if (!tableNames.has(input.table)) {
        throw new CoreError('VALIDATION_ERROR', `目标表或视图不存在于数据库中：${input.table}`, {
          recoverable: true,
          displayMessage: () => t('errors.coreTools.sqliteMissingTable', { table: input.table! }),
        });
      }
      selectedTable = input.table;
    } else {
      selectedTable = tables[0]?.name ?? null;
    }

    if (!selectedTable) {
      return {
        path: input.filePath,
        sizeBytes: stat.size,
        readOnlyNotice: READ_ONLY_NOTICE,
        tables,
        selectedTable: null,
        columns: [],
        redactedColumns: [],
        rows: [],
        totalRows: 0,
        offset,
        limit,
        hasMore: false,
      };
    }

    const quoted = quoteIdent(selectedTable);
    const textEncoding = readDatabaseTextEncoding(db);
    const pragmaRows = db.prepare(`PRAGMA table_info(${quoted})`).all() as Array<{ name?: unknown }>;
    const columns = pragmaRows
      .map((c) => (typeof c.name === 'string' ? c.name : ''))
      .filter(Boolean);

    const redactedSet = new Set(columns.filter((col) => SENSITIVE_COLUMN_PATTERN.test(col)));
    const redactedColumns = columns.filter((col) => redactedSet.has(col));

    // S25：严禁 SELECT * 把巨型 TEXT/BLOB 或敏感列明文拉入主进程堆；用 CAST(col AS BLOB) 杜绝内嵌 NUL 绕过 length(TEXT)
    // S26：多取一行（limit + 1）精准判定 hasMore，支持视图分页翻页
    const projectionSql =
      columns.length > 0
        ? columns
            .map((col) => {
              const qCol = quoteIdent(col);
              if (redactedSet.has(col)) {
                return `CASE WHEN ${qCol} IS NULL THEN NULL ELSE '${SQL_REDACTED_SENTINEL}' END AS ${qCol}`;
              }
              return `CASE WHEN typeof(${qCol}) = 'blob' THEN '${SQL_BLOB_PREFIX}' || length(${qCol}) WHEN typeof(${qCol}) = 'text' AND length(CAST(${qCol} AS BLOB)) > ${MAX_RAW_REDACT_BYTES} THEN substr(CAST(${qCol} AS BLOB), 1, ${MAX_RAW_REDACT_BYTES + 1}) WHEN typeof(${qCol}) = 'text' THEN CAST(${qCol} AS BLOB) ELSE ${qCol} END AS ${qCol}`;
            })
            .join(', ')
        : '1 AS "_empty"';

    const rawRowsPlusOne = db
      .prepare(`SELECT ${projectionSql} FROM ${quoted} LIMIT ? OFFSET ?`)
      .all(limit + 1, offset) as Array<Record<string, unknown>>;

    const hasMore = rawRowsPlusOne.length > limit;
    const pageRawRows = hasMore ? rawRowsPlusOne.slice(0, limit) : rawRowsPlusOne;

    const rows: Array<Record<string, string | number | null>> = pageRawRows.map((rawRow) => {
      const formatted: Record<string, string | number | null> = {};
      for (const col of columns) {
        formatted[col] = formatCellValue(rawRow[col], redactedSet.has(col), textEncoding);
      }
      return formatted;
    });

    const selectedInfo = tables.find((t) => t.name === selectedTable);
    let totalRows = offset + pageRawRows.length;
    if (selectedInfo?.type === 'table') {
      try {
        const cntRow = db
          .prepare(`SELECT COUNT(*) AS cnt FROM ${quoted}`)
          .get() as { cnt?: unknown } | undefined;
        if (typeof cntRow?.cnt === 'number' && Number.isFinite(cntRow.cnt)) {
          totalRows = cntRow.cnt;
        } else if (typeof cntRow?.cnt === 'bigint') {
          totalRows = Number(cntRow.cnt);
        }
      } catch {
        totalRows = offset + pageRawRows.length;
      }
    }

    return {
      path: input.filePath,
      sizeBytes: stat.size,
      readOnlyNotice: READ_ONLY_NOTICE,
      tables,
      selectedTable,
      columns,
      redactedColumns,
      rows,
      totalRows,
      offset,
      limit,
      hasMore,
    };
  } finally {
    db.close();
  }
}
