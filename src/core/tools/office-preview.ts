import { t } from '../../shared/i18n/index.js';
import fs from 'node:fs';
import path from 'node:path';
import type {
  WorkbenchOfficeDocxBlock,
  WorkbenchOfficePptxSlide,
  WorkbenchOfficePreviewResult,
  WorkbenchOfficeXlsxSheet,
} from '../../shared/contracts.js';
import { CoreError } from '../errors.js';
import { parseZip, type ZipParsedEntry } from '../zip-codec.js';

const READ_ONLY_NOTICE = '只读预览';
const LEGACY_READ_ONLY_NOTICE = '请用系统默认程序打开此旧版 Office 文件。';

const MAX_OFFICE_FILE_BYTES = 64 * 1024 * 1024;
const MAX_DOCX_BLOCKS = 2000;
const MAX_XLSX_SHEETS = 12;
const MAX_XLSX_ROWS = 300;
const MAX_XLSX_COLS = 50;
const MAX_PPTX_SLIDES = 100;

function assertSafeXml(xml: string): string {
  // 禁止 XXE / DTD 外部实体展开
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
    throw new CoreError('VALIDATION_ERROR', 'Office XML 包含不允许的 DTD/实体声明，已拒绝解析', {
      recoverable: true,
      displayMessage: () => t('errors.coreTools.officeUnsafeXml'),
    });
  }
  return xml;
}

function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|quot|apos);/g, (full, entity: string) => {
    switch (entity) {
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'amp':
        return '&';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
          const code = Number.parseInt(entity.slice(2), 16);
          return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
        }
        if (entity.startsWith('#')) {
          const code = Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
        }
        return full;
      }
    }
  });
}

function getAttr(attrs: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\b${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = re.exec(attrs);
  if (!m) return undefined;
  return decodeXmlEntities(m[1] ?? m[2] ?? '');
}

function extractTextByTag(xml: string, tagName: string): string {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)</${escaped}>`, 'g');
  const parts: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml)) !== null) {
    parts.push(decodeXmlEntities(match[1] ?? ''));
  }
  return parts.join('');
}

function parseDocxParagraph(pXml: string): WorkbenchOfficeDocxBlock | null {
  const styleMatch = /<w:pStyle\b([^>]*)\/?>/i.exec(pXml);
  const styleVal = styleMatch ? getAttr(styleMatch[1] ?? '', 'w:val') ?? '' : '';
  const text = extractTextByTag(pXml, 'w:t').trim();
  if (!text) return null;

  const headingMatch = /(?:heading|标题)\s*([1-6])/i.exec(styleVal);
  if (headingMatch || /heading|标题/i.test(styleVal)) {
    const level = headingMatch ? Number.parseInt(headingMatch[1]!, 10) : 1;
    return {
      kind: 'heading',
      level: Math.max(1, Math.min(6, level)),
      text,
    };
  }
  return { kind: 'paragraph', text };
}

function parseDocxTable(tblXml: string): WorkbenchOfficeDocxBlock | null {
  const rows: string[][] = [];
  const rowRe = /<w:tr(?:\s[^>]*)?>([\s\S]*?)<\/w:tr>/g;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRe.exec(tblXml)) !== null) {
    const rowXml = rowMatch[1] ?? '';
    const cells: string[] = [];
    const cellRe = /<w:tc(?:\s[^>]*)?>([\s\S]*?)<\/w:tc>/g;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRe.exec(rowXml)) !== null) {
      const cellXml = cellMatch[1] ?? '';
      const pRe = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g;
      const pTexts: string[] = [];
      let pMatch: RegExpExecArray | null;
      while ((pMatch = pRe.exec(cellXml)) !== null) {
        const t = extractTextByTag(pMatch[1] ?? '', 'w:t').trim();
        if (t) pTexts.push(t);
      }
      cells.push(pTexts.join('\n'));
    }
    if (cells.length > 0) {
      rows.push(cells);
    }
  }
  if (rows.length === 0) return null;
  return { kind: 'table', rows };
}

function parseDocx(entriesByName: Map<string, ZipParsedEntry>): {
  blocks: WorkbenchOfficeDocxBlock[];
  truncated: boolean;
} {
  const docEntry = entriesByName.get('word/document.xml');
  if (!docEntry) {
    throw new CoreError('VALIDATION_ERROR', '无效的 .docx 文件：缺少 word/document.xml', {
      recoverable: true,
      displayMessage: () => t('errors.coreTools.officeMissingDocument'),
    });
  }
  const xml = assertSafeXml(docEntry.extractBytes().toString('utf8'));
  const bodyMatch = /<w:body(?:\s[^>]*)?>([\s\S]*?)<\/w:body>/i.exec(xml);
  const bodyXml = bodyMatch?.[1] ?? xml;

  const blocks: WorkbenchOfficeDocxBlock[] = [];
  let truncated = false;

  // 顺序扫描顶层 <w:p> 与 <w:tbl>，避免把表格内部段落重复抽成普通段落
  let pos = 0;
  const openTagRe = /<w:(p|tbl)(?=[\s>])/g;
  while (pos < bodyXml.length) {
    openTagRe.lastIndex = pos;
    const m = openTagRe.exec(bodyXml);
    if (!m) break;
    const tag = m[1]!;
    const startIdx = m.index;
    const closeTag = `</w:${tag}>`;

    // 查找匹配闭合标签（处理同标签嵌套，如嵌套表格）
    let depth = 1;
    const scan = startIdx + m[0].length;
    const tagTokenRe = new RegExp(`<(\\/)?w:${tag}(?=[\\s>/])([^>]*)>`, 'g');
    tagTokenRe.lastIndex = scan;
    let endIdx = -1;
    let tm: RegExpExecArray | null;
    while ((tm = tagTokenRe.exec(bodyXml)) !== null) {
      const isClosing = Boolean(tm[1]);
      const selfClosing = tm[2]?.trimEnd().endsWith('/') ?? false;
      if (isClosing) {
        depth -= 1;
        if (depth === 0) {
          endIdx = tm.index + tm[0].length;
          break;
        }
      } else if (!selfClosing) {
        depth += 1;
      }
    }

    if (endIdx < 0) {
      const fallback = bodyXml.indexOf(closeTag, startIdx);
      if (fallback < 0) break;
      endIdx = fallback + closeTag.length;
    }

    const fragment = bodyXml.slice(startIdx, endIdx);
    const block = tag === 'tbl' ? parseDocxTable(fragment) : parseDocxParagraph(fragment);
    if (block) {
      if (blocks.length >= MAX_DOCX_BLOCKS) {
        truncated = true;
        break;
      }
      blocks.push(block);
    }
    pos = endIdx;
  }

  return { blocks, truncated };
}

function colLettersToIndex(letters: string): number {
  let idx = 0;
  const upper = letters.toUpperCase();
  for (let i = 0; i < upper.length; i += 1) {
    const code = upper.charCodeAt(i);
    if (code < 65 || code > 90) continue;
    idx = idx * 26 + (code - 64);
  }
  return Math.max(0, idx - 1);
}

function parseSharedStrings(entry: ZipParsedEntry | undefined): string[] {
  if (!entry) return [];
  const xml = assertSafeXml(entry.extractBytes().toString('utf8'));
  const result: string[] = [];
  const siRe = /<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g;
  let m: RegExpExecArray | null;
  while ((m = siRe.exec(xml)) !== null) {
    result.push(extractTextByTag(m[1] ?? '', 't'));
  }
  return result;
}

function normalizeZipRelPath(baseDir: string, target: string): string {
  const clean = target.replace(/\\/g, '/').replace(/^\/+/, '');
  if (clean.startsWith('xl/')) return clean;
  return path.posix.normalize(path.posix.join(baseDir, clean));
}

function parseXlsx(entriesByName: Map<string, ZipParsedEntry>): {
  sheets: WorkbenchOfficeXlsxSheet[];
  truncated: boolean;
} {
  const workbookEntry = entriesByName.get('xl/workbook.xml');
  if (!workbookEntry) {
    throw new CoreError('VALIDATION_ERROR', '无效的 .xlsx 文件：缺少 xl/workbook.xml', {
      recoverable: true,
      displayMessage: () => t('errors.coreTools.officeMissingWorkbook'),
    });
  }
  const workbookXml = assertSafeXml(workbookEntry.extractBytes().toString('utf8'));
  const relsEntry = entriesByName.get('xl/_rels/workbook.xml.rels');
  const relsMap = new Map<string, string>();
  if (relsEntry) {
    const relsXml = assertSafeXml(relsEntry.extractBytes().toString('utf8'));
    const relRe = /<Relationship\b([^>]*)\/?>/g;
    let rm: RegExpExecArray | null;
    while ((rm = relRe.exec(relsXml)) !== null) {
      const attrs = rm[1] ?? '';
      const id = getAttr(attrs, 'Id');
      const target = getAttr(attrs, 'Target');
      if (id && target) {
        relsMap.set(id, normalizeZipRelPath('xl', target));
      }
    }
  }

  const sharedStrings = parseSharedStrings(entriesByName.get('xl/sharedStrings.xml'));
  const sheetDefs: Array<{ name: string; path: string }> = [];
  const sheetTagRe = /<sheet\b([^>]*)\/?>/g;
  let sm: RegExpExecArray | null;
  let seq = 1;
  while ((sm = sheetTagRe.exec(workbookXml)) !== null) {
    const attrs = sm[1] ?? '';
    const name = getAttr(attrs, 'name') ?? `Sheet${seq}`;
    const rId = getAttr(attrs, 'r:id') ?? getAttr(attrs, 'id');
    const resolvedPath = (rId ? relsMap.get(rId) : undefined) ?? `xl/worksheets/sheet${seq}.xml`;
    sheetDefs.push({ name, path: resolvedPath });
    seq += 1;
  }

  let globalTruncated = sheetDefs.length > MAX_XLSX_SHEETS;
  const sheets: WorkbenchOfficeXlsxSheet[] = [];

  for (const def of sheetDefs.slice(0, MAX_XLSX_SHEETS)) {
    const sheetEntry = entriesByName.get(def.path);
    if (!sheetEntry) continue;
    const sheetXml = assertSafeXml(sheetEntry.extractBytes().toString('utf8'));

    const rows: string[][] = [];
    let totalRows = 0;
    let sheetTruncated = false;

    const rowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>/g;
    let rowMatch: RegExpExecArray | null;
    while ((rowMatch = rowRe.exec(sheetXml)) !== null) {
      totalRows += 1;
      if (rows.length >= MAX_XLSX_ROWS) {
        sheetTruncated = true;
        continue;
      }
      const rowBody = rowMatch[2] ?? '';
      const cells: string[] = [];
      let fallbackCol = 0;

      const cellRe = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g;
      let cellMatch: RegExpExecArray | null;
      while ((cellMatch = cellRe.exec(rowBody)) !== null) {
        const attrs = cellMatch[1] ?? '';
        const body = cellMatch[2] ?? '';
        const ref = getAttr(attrs, 'r');
        const colLetters = ref ? /^([A-Za-z]+)/.exec(ref)?.[1] : undefined;
        const colIdx = colLetters ? colLettersToIndex(colLetters) : fallbackCol;
        fallbackCol = colIdx + 1;

        if (colIdx >= MAX_XLSX_COLS) {
          sheetTruncated = true;
          continue;
        }
        while (cells.length <= colIdx) cells.push('');

        const cellType = getAttr(attrs, 't') ?? 'n';
        let value: string;
        if (cellType === 'inlineStr') {
          value = extractTextByTag(body, 't');
        } else {
          const vMatch = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/i.exec(body);
          const rawV = vMatch ? decodeXmlEntities(vMatch[1] ?? '') : '';
          if (cellType === 's') {
            const idx = Number.parseInt(rawV, 10);
            value = Number.isFinite(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx]! : rawV;
          } else if (cellType === 'b') {
            value = rawV === '1' ? 'TRUE' : rawV === '0' ? 'FALSE' : rawV;
          } else {
            value = rawV;
          }
        }
        cells[colIdx] = value;
      }
      rows.push(cells);
    }

    if (sheetTruncated) globalTruncated = true;
    sheets.push({
      name: def.name,
      rows,
      totalRows,
      truncated: sheetTruncated,
    });
  }

  return { sheets, truncated: globalTruncated };
}

function parsePptx(entriesByName: Map<string, ZipParsedEntry>): {
  slides: WorkbenchOfficePptxSlide[];
  truncated: boolean;
} {
  const slideEntries = Array.from(entriesByName.entries())
    .map(([name, entry]) => {
      const m = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(name);
      return m ? { index: Number.parseInt(m[1]!, 10), entry } : null;
    })
    .filter((item): item is { index: number; entry: ZipParsedEntry } => item !== null)
    .sort((a, b) => a.index - b.index);

  if (slideEntries.length === 0) {
    throw new CoreError('VALIDATION_ERROR', '无效的 .pptx 文件：未找到任何幻灯片', {
      recoverable: true,
      displayMessage: () => t('errors.coreTools.officeMissingSlides'),
    });
  }

  const truncated = slideEntries.length > MAX_PPTX_SLIDES;
  const slides: WorkbenchOfficePptxSlide[] = [];

  for (const item of slideEntries.slice(0, MAX_PPTX_SLIDES)) {
    const xml = assertSafeXml(item.entry.extractBytes().toString('utf8'));
    let title = '';
    const paragraphs: string[] = [];

    const spRe = /<p:sp(?:\s[^>]*)?>([\s\S]*?)<\/p:sp>/g;
    let spMatch: RegExpExecArray | null;
    while ((spMatch = spRe.exec(xml)) !== null) {
      const spXml = spMatch[1] ?? '';
      const phMatch = /<p:ph\b([^>]*)\/?>/i.exec(spXml);
      const phType = phMatch ? getAttr(phMatch[1] ?? '', 'type') ?? '' : '';
      const isTitleShape = phType === 'title' || phType === 'ctrTitle';

      const pRe = /<a:p(?:\s[^>]*)?>([\s\S]*?)<\/a:p>/g;
      let pMatch: RegExpExecArray | null;
      while ((pMatch = pRe.exec(spXml)) !== null) {
        const text = extractTextByTag(pMatch[1] ?? '', 'a:t').trim();
        if (!text) continue;
        if (isTitleShape && !title) {
          title = text;
        } else {
          paragraphs.push(text);
        }
      }
    }

    if (!title && paragraphs.length > 0) {
      title = paragraphs.shift() ?? '';
    }

    slides.push({
      index: item.index,
      title,
      paragraphs,
    });
  }

  return { slides, truncated };
}

export function previewOfficeDocument(filePath: string): WorkbenchOfficePreviewResult {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    throw new CoreError('VALIDATION_ERROR', '目标路径不是文件，无法预览 Office 文档', {
      recoverable: true,
      displayMessage: () => t('errors.coreTools.officeNotFile'),
    });
  }
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.doc' || ext === '.xls' || ext === '.ppt') {
    return {
      path: filePath,
      format: 'legacy',
      readOnlyNotice: LEGACY_READ_ONLY_NOTICE,
      sizeBytes: stat.size,
      truncated: false,
    };
  }
  if (ext !== '.docx' && ext !== '.xlsx' && ext !== '.pptx') {
    throw new CoreError('VALIDATION_ERROR', `不支持的 Office 文档格式：${ext || '(无扩展名)'}`, {
      recoverable: true,
      displayMessage: () => t('errors.coreTools.officeUnsupportedFormat', { extension: ext || t('errors.coreTools.officeNoExtension') }),
    });
  }
  if (stat.size > MAX_OFFICE_FILE_BYTES) {
    throw new CoreError('VALIDATION_ERROR', `Office 文档过大（>${MAX_OFFICE_FILE_BYTES} 字节），拒绝预览`, {
      recoverable: true,
      displayMessage: () => t('errors.coreTools.officeTooLarge', { limit: MAX_OFFICE_FILE_BYTES }),
    });
  }

  const buf = fs.readFileSync(filePath);
  const entries = parseZip(buf);
  const entriesByName = new Map(entries.map((e) => [e.name, e]));

  if (ext === '.docx') {
    const { blocks, truncated } = parseDocx(entriesByName);
    return {
      path: filePath,
      format: 'docx',
      readOnlyNotice: READ_ONLY_NOTICE,
      sizeBytes: stat.size,
      truncated,
      docx: { blocks },
    };
  }

  if (ext === '.xlsx') {
    const { sheets, truncated } = parseXlsx(entriesByName);
    return {
      path: filePath,
      format: 'xlsx',
      readOnlyNotice: READ_ONLY_NOTICE,
      sizeBytes: stat.size,
      truncated,
      xlsx: { sheets },
    };
  }

  const { slides, truncated } = parsePptx(entriesByName);
  return {
    path: filePath,
    format: 'pptx',
    readOnlyNotice: READ_ONLY_NOTICE,
    sizeBytes: stat.size,
    truncated,
    pptx: { slides },
  };
}
