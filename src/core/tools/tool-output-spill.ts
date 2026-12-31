import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { notFound, validationError } from '../errors.js';
import { redactSensitiveText } from '../security/redactor.js';

export const TOOL_SPILL_THRESHOLD = 24_576;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_FILES = 32;
const PREVIEW_CHARS = 4_000;
const SAFE_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const SPILL_FILE = /^[a-zA-Z0-9_-]{1,128}\.txt$/;

export const readToolOutputInput = z.object({
  spillId: z.string().regex(SAFE_ID),
  startLine: z.number().int().min(1).max(4_194_305).default(1),
  lineCount: z.number().int().min(1).max(200).default(50),
  query: z.string().min(1).max(500).optional(),
  caseSensitive: z.boolean().default(false),
}).strict();

function checkedDirectory(directory: string, create: boolean): boolean {
  if (create) {
    try { fs.mkdirSync(directory); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw validationError('工具输出目录不安全');
  return true;
}

function sessionDirectory(storageDir: string, sessionId: string, create: boolean): string | null {
  if (!SAFE_ID.test(sessionId)) throw validationError('会话标识无效');
  const storage = fs.realpathSync.native(storageDir);
  const root = path.join(storage, 'tool-outputs');
  if (!checkedDirectory(root, create)) return null;
  const directory = path.join(root, sessionId);
  return checkedDirectory(directory, create) ? directory : null;
}

function validFile(target: string): fs.Stats | null {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  return stat?.isFile() && stat.nlink === 1 && stat.size <= MAX_FILE_BYTES ? stat : null;
}

function expireFiles(directory: string, newest: string): void {
  const prior = fs.readdirSync(directory).flatMap((name) => {
    if (!SPILL_FILE.test(name) || name === newest) return [];
    const target = path.join(directory, name);
    const stat = validFile(target);
    return stat ? [{ target, mtime: stat.mtimeMs }] : [];
  });
  prior.sort((left, right) => right.mtime - left.mtime || right.target.localeCompare(left.target));
  for (const { target } of prior.slice(MAX_FILES - 1)) fs.unlinkSync(target);
}

export function spillToolOutput(storageDir: string, sessionId: string, output: string) {
  const safe = redactSensitiveText(output, { redactEnvAssignments: true }).text;
  const directory = sessionDirectory(storageDir, sessionId, true)!;
  const spillId = randomUUID();
  const name = `${spillId}.txt`;
  const encoded = Buffer.from(safe, 'utf8');
  let end = Math.min(encoded.length, MAX_FILE_BYTES);
  while (end < encoded.length && (encoded[end]! & 0xc0) === 0x80) end--;
  fs.writeFileSync(path.join(directory, name), encoded.subarray(0, end), { flag: 'wx', mode: 0o600 });
  expireFiles(directory, name);
  let totalLines = 1;
  for (const character of safe) if (character === '\n') totalLines++;
  return {
    spilled: true as const, spillId, totalChars: safe.length, totalLines,
    headPreview: safe.slice(0, PREVIEW_CHARS), tailPreview: safe.slice(-PREVIEW_CHARS),
    notice: end < encoded.length
      ? '输出超过 4 MiB，回查可读取保留的前段。请使用 read_tool_output。'
      : '完整输出已保留，可用 read_tool_output 按行或关键词回查。',
  };
}

export function readSpilledToolOutput(storageDir: string, sessionId: string, rawInput: unknown) {
  const parsed = readToolOutputInput.safeParse(rawInput);
  if (!parsed.success) throw validationError('工具输出索引或读取范围无效');
  const { spillId, startLine, lineCount, query, caseSensitive } = parsed.data;
  const directory = sessionDirectory(storageDir, sessionId, false);
  if (!directory) throw notFound('工具输出', spillId);
  const target = path.join(directory, `${spillId}.txt`);
  const before = validFile(target);
  if (!before) throw notFound('工具输出', spillId);
  // Windows 刷新 LRU 时间需要可写句柄。内容仍只通过读取接口返回。
  const fd = fs.openSync(target, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0));
  let text: string;
  try {
    const current = fs.fstatSync(fd);
    if (!current.isFile() || current.nlink !== 1 || current.ino !== before.ino || current.dev !== before.dev || current.size > MAX_FILE_BYTES ||
        fs.realpathSync.native(target) !== target) throw notFound('工具输出', spillId);
    const buffer = Buffer.alloc(current.size);
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
    text = buffer.subarray(0, bytesRead).toString('utf8');
    fs.futimesSync(fd, current.atime, new Date());
  } finally {
    fs.closeSync(fd);
  }
  const lines = text.split(/\r?\n/);
  const normalize = (value: string) => caseSensitive ? value : value.toLowerCase();
  const needle = query ? normalize(query) : null;
  const entries: Array<{ line: number; text: string; before?: string; after?: string }> = [];
  let nextLine: number | null = null;
  for (let index = startLine - 1; index < lines.length; index++) {
    const value = lines[index]!;
    if (needle !== null && !normalize(value).includes(needle)) continue;
    if (entries.length === lineCount) { nextLine = index + 1; break; }
    entries.push({ line: index + 1, text: value.slice(0, 2_000), ...(needle === null ? {} : {
      before: lines[index - 1]?.slice(0, 400) ?? '', after: lines[index + 1]?.slice(0, 400) ?? '',
    }) });
  }
  return { ok: true, spillId, lines: entries, totalLines: lines.length, nextLine };
}

export function clearSpilledToolOutputs(storageDir: string, sessionId: string): void {
  const directory = sessionDirectory(storageDir, sessionId, false);
  if (!directory) return;
  for (const name of fs.readdirSync(directory)) {
    if (SPILL_FILE.test(name)) fs.unlinkSync(path.join(directory, name));
  }
  fs.rmdirSync(directory);
}
