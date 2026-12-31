import React from 'react';

export type FileIconCategory =
  | 'folder'
  | 'typescript'
  | 'react'
  | 'javascript'
  | 'python'
  | 'rust'
  | 'go'
  | 'java'
  | 'cpp'
  | 'csharp'
  | 'html'
  | 'style'
  | 'json'
  | 'config'
  | 'markdown'
  | 'sql'
  | 'shell'
  | 'pdf'
  | 'image'
  | 'media'
  | 'archive'
  | 'office-word'
  | 'office-sheet'
  | 'office-slide'
  | 'generic';

export interface FileIconSpec {
  category: FileIconCategory;
  label: string;
  color: string;
  badgeText?: string;
  ext: string;
}

export interface ResolveFileIconOptions {
  isDir?: boolean;
  isOpen?: boolean;
}

function extractBaseName(fileName: string): string {
  const normalized = fileName.trim().replace(/[\\/]+$/u, '');
  const idx = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function extractExt(baseName: string): string {
  const lower = baseName.toLowerCase();
  if (lower === '.env' || lower.startsWith('.env.')) return 'env';
  const dot = lower.lastIndexOf('.');
  if (dot <= 0 || dot === lower.length - 1) return '';
  return lower.slice(dot + 1);
}

const EXT_SPEC_MAP: Record<string, Omit<FileIconSpec, 'ext'>> = {
  ts: { category: 'typescript', label: 'TypeScript', color: '#3178c6', badgeText: 'TS' },
  mts: { category: 'typescript', label: 'TypeScript', color: '#3178c6', badgeText: 'TS' },
  cts: { category: 'typescript', label: 'TypeScript', color: '#3178c6', badgeText: 'TS' },

  tsx: { category: 'react', label: 'TSX', color: '#0284c7', badgeText: 'TSX' },
  jsx: { category: 'react', label: 'JSX', color: '#0284c7', badgeText: 'JSX' },

  js: { category: 'javascript', label: 'JavaScript', color: '#d97706', badgeText: 'JS' },
  mjs: { category: 'javascript', label: 'JavaScript', color: '#d97706', badgeText: 'JS' },
  cjs: { category: 'javascript', label: 'JavaScript', color: '#d97706', badgeText: 'JS' },

  py: { category: 'python', label: 'Python', color: '#2563eb', badgeText: 'PY' },
  pyw: { category: 'python', label: 'Python', color: '#2563eb', badgeText: 'PY' },

  rs: { category: 'rust', label: 'Rust', color: '#b45309', badgeText: 'RS' },
  go: { category: 'go', label: 'Go', color: '#0891b2', badgeText: 'GO' },
  java: { category: 'java', label: 'Java', color: '#dc2626', badgeText: 'JV' },

  c: { category: 'cpp', label: 'C', color: '#4f46e5', badgeText: 'C' },
  h: { category: 'cpp', label: 'C/C++ Header', color: '#4f46e5', badgeText: 'H' },
  cpp: { category: 'cpp', label: 'C++', color: '#4f46e5', badgeText: 'C+' },
  cc: { category: 'cpp', label: 'C++', color: '#4f46e5', badgeText: 'C+' },
  cxx: { category: 'cpp', label: 'C++', color: '#4f46e5', badgeText: 'C+' },
  hpp: { category: 'cpp', label: 'C++ Header', color: '#4f46e5', badgeText: 'H+' },

  cs: { category: 'csharp', label: 'C#', color: '#7c3aed', badgeText: 'C#' },

  html: { category: 'html', label: 'HTML', color: '#ea580c', badgeText: 'HT' },
  htm: { category: 'html', label: 'HTML', color: '#ea580c', badgeText: 'HT' },

  css: { category: 'style', label: 'CSS', color: '#2563eb', badgeText: 'CS' },
  scss: { category: 'style', label: 'SCSS', color: '#2563eb', badgeText: 'SC' },
  less: { category: 'style', label: 'Less', color: '#2563eb', badgeText: 'LS' },

  json: { category: 'json', label: 'JSON', color: '#ca8a04', badgeText: '{}' },
  jsonc: { category: 'json', label: 'JSONC', color: '#ca8a04', badgeText: '{}' },

  yml: { category: 'config', label: 'YAML', color: '#059669', badgeText: 'YM' },
  yaml: { category: 'config', label: 'YAML', color: '#059669', badgeText: 'YM' },
  toml: { category: 'config', label: 'TOML', color: '#059669', badgeText: 'TM' },
  env: { category: 'config', label: 'Env', color: '#059669', badgeText: 'EN' },

  md: { category: 'markdown', label: 'Markdown', color: '#334155', badgeText: 'MD' },
  mdx: { category: 'markdown', label: 'MDX', color: '#334155', badgeText: 'MD' },
  markdown: { category: 'markdown', label: 'Markdown', color: '#334155', badgeText: 'MD' },

  sql: { category: 'sql', label: 'SQL', color: '#0d9488', badgeText: 'DB' },
  sqlite: { category: 'sql', label: 'SQLite', color: '#0d9488', badgeText: 'DB' },
  sqlite3: { category: 'sql', label: 'SQLite', color: '#0d9488', badgeText: 'DB' },
  db: { category: 'sql', label: 'Database', color: '#0d9488', badgeText: 'DB' },

  sh: { category: 'shell', label: 'Shell', color: '#16a34a', badgeText: 'SH' },
  bash: { category: 'shell', label: 'Bash', color: '#16a34a', badgeText: 'SH' },
  zsh: { category: 'shell', label: 'Zsh', color: '#16a34a', badgeText: 'SH' },
  ps1: { category: 'shell', label: 'PowerShell', color: '#16a34a', badgeText: 'PS' },
  bat: { category: 'shell', label: 'Batch', color: '#16a34a', badgeText: 'BT' },
  cmd: { category: 'shell', label: 'Command', color: '#16a34a', badgeText: 'CM' },

  pdf: { category: 'pdf', label: 'PDF', color: '#dc2626', badgeText: 'PDF' },

  png: { category: 'image', label: 'Image', color: '#9333ea' },
  jpg: { category: 'image', label: 'Image', color: '#9333ea' },
  jpeg: { category: 'image', label: 'Image', color: '#9333ea' },
  webp: { category: 'image', label: 'Image', color: '#9333ea' },
  gif: { category: 'image', label: 'Image', color: '#9333ea' },
  svg: { category: 'image', label: 'SVG', color: '#9333ea' },
  bmp: { category: 'image', label: 'Image', color: '#9333ea' },
  ico: { category: 'image', label: 'Icon', color: '#9333ea' },

  mp3: { category: 'media', label: 'Audio', color: '#7c3aed' },
  wav: { category: 'media', label: 'Audio', color: '#7c3aed' },
  ogg: { category: 'media', label: 'Audio', color: '#7c3aed' },
  flac: { category: 'media', label: 'Audio', color: '#7c3aed' },
  m4a: { category: 'media', label: 'Audio', color: '#7c3aed' },
  aac: { category: 'media', label: 'Audio', color: '#7c3aed' },
  opus: { category: 'media', label: 'Audio', color: '#7c3aed' },
  mp4: { category: 'media', label: 'Video', color: '#7c3aed' },
  webm: { category: 'media', label: 'Video', color: '#7c3aed' },
  ogv: { category: 'media', label: 'Video', color: '#7c3aed' },
  mov: { category: 'media', label: 'Video', color: '#7c3aed' },
  m4v: { category: 'media', label: 'Video', color: '#7c3aed' },

  zip: { category: 'archive', label: 'Archive', color: '#b45309' },
  tar: { category: 'archive', label: 'Archive', color: '#b45309' },
  gz: { category: 'archive', label: 'Archive', color: '#b45309' },
  '7z': { category: 'archive', label: 'Archive', color: '#b45309' },
  rar: { category: 'archive', label: 'Archive', color: '#b45309' },

  docx: { category: 'office-word', label: 'Word', color: '#1d4ed8', badgeText: 'W' },
  doc: { category: 'office-word', label: 'Word', color: '#1d4ed8', badgeText: 'W' },
  xlsx: { category: 'office-sheet', label: 'Excel', color: '#15803d', badgeText: 'X' },
  xls: { category: 'office-sheet', label: 'Excel', color: '#15803d', badgeText: 'X' },
  csv: { category: 'office-sheet', label: 'CSV', color: '#15803d', badgeText: 'CS' },
  tsv: { category: 'office-sheet', label: 'TSV', color: '#15803d', badgeText: 'TS' },
  pptx: { category: 'office-slide', label: 'PowerPoint', color: '#c2410c', badgeText: 'P' },
  ppt: { category: 'office-slide', label: 'PowerPoint', color: '#c2410c', badgeText: 'P' },
};

export function resolveFileIconSpec(
  fileName: string,
  options?: ResolveFileIconOptions,
): FileIconSpec {
  if (options?.isDir) {
    return {
      category: 'folder',
      label: options.isOpen ? 'Open Folder' : 'Folder',
      color: '#c28638',
      ext: '',
    };
  }
  const baseName = extractBaseName(fileName);
  const ext = extractExt(baseName);
  const mapped = ext ? EXT_SPEC_MAP[ext] : undefined;
  if (mapped) {
    return { ...mapped, ext };
  }
  return {
    category: 'generic',
    label: 'File',
    color: '#64748b',
    ext,
  };
}

export interface FileTypeIconProps {
  fileName: string;
  isDir?: boolean;
  isOpen?: boolean;
  size?: number;
  className?: string;
}

export const FileTypeIcon: React.FC<FileTypeIconProps> = ({
  fileName,
  isDir = false,
  isOpen = false,
  size = 14,
  className,
}) => {
  const spec = resolveFileIconSpec(fileName, { isDir, isOpen });
  const classes = `shrink-0 ${className ?? ''}`.trim();

  if (spec.category === 'folder') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        data-icon-category={spec.category}
        className={classes}
      >
        {isOpen ? (
          <>
            <path
              d="M1.75 4.25C1.75 3.56 2.31 3 3 3H6.1L7.35 4.4H13C13.69 4.4 14.25 4.96 14.25 5.65V6.6H3.3L1.75 11.75V4.25Z"
              fill={spec.color}
              fillOpacity="0.16"
              stroke={spec.color}
              strokeWidth="1.2"
              strokeLinejoin="round"
            />
            <path
              d="M3.15 6.6H14.25L12.85 12.2C12.71 12.67 12.28 13 11.78 13H2.45C1.96 13 1.62 12.52 1.76 12.05L3.15 6.6Z"
              fill={spec.color}
              fillOpacity="0.12"
              stroke={spec.color}
              strokeWidth="1.2"
              strokeLinejoin="round"
            />
          </>
        ) : (
          <path
            d="M1.75 4.25C1.75 3.56 2.31 3 3 3H6.1L7.45 4.5H13C13.69 4.5 14.25 5.06 14.25 5.75V11.75C14.25 12.44 13.69 13 13 13H3C2.31 13 1.75 12.44 1.75 11.75V4.25Z"
            fill={spec.color}
            fillOpacity="0.15"
            stroke={spec.color}
            strokeWidth="1.2"
            strokeLinejoin="round"
          />
        )}
      </svg>
    );
  }

  if (spec.category === 'image') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        data-icon-category={spec.category}
        className={classes}
      >
        <rect
          x="2"
          y="2.5"
          width="12"
          height="11"
          rx="2"
          fill={spec.color}
          fillOpacity="0.1"
          stroke={spec.color}
          strokeWidth="1.2"
        />
        <circle cx="5.6" cy="6" r="1.1" fill={spec.color} />
        <path
          d="M3.5 11.5L6.5 8.5L8.7 10.6L10.4 8.9L12.5 11.5"
          stroke={spec.color}
          strokeWidth="1.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  if (spec.category === 'media') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        data-icon-category={spec.category}
        className={classes}
      >
        <rect
          x="2"
          y="2.5"
          width="12"
          height="11"
          rx="2"
          fill={spec.color}
          fillOpacity="0.1"
          stroke={spec.color}
          strokeWidth="1.2"
        />
        <path
          d="M6.6 5.6L10.8 8L6.6 10.4V5.6Z"
          fill={spec.color}
          fillOpacity="0.85"
          stroke={spec.color}
          strokeWidth="0.9"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  if (spec.category === 'archive') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        data-icon-category={spec.category}
        className={classes}
      >
        <rect
          x="2.5"
          y="2.25"
          width="11"
          height="11.5"
          rx="2"
          fill={spec.color}
          fillOpacity="0.1"
          stroke={spec.color}
          strokeWidth="1.2"
        />
        <path
          d="M8 2.75V13.25M6.5 5H8M8 7H9.5M6.5 9H8"
          stroke={spec.color}
          strokeWidth="1.2"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (spec.badgeText) {
    const fontSize = spec.badgeText.length >= 3 ? 5.1 : 6.1;
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        data-icon-category={spec.category}
        className={classes}
      >
        <rect
          x="1.75"
          y="2"
          width="12.5"
          height="12"
          rx="2.5"
          fill={spec.color}
          fillOpacity="0.11"
          stroke={spec.color}
          strokeOpacity="0.72"
          strokeWidth="1.15"
        />
        <text
          x="8"
          y="10.2"
          textAnchor="middle"
          fill={spec.color}
          fontSize={fontSize}
          fontWeight="700"
          fontFamily="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
          letterSpacing="-0.2"
        >
          {spec.badgeText}
        </text>
      </svg>
    );
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      data-icon-category={spec.category}
      className={classes}
    >
      <path
        d="M3.5 2.25H9.6L12.5 5.15V13.25C12.5 13.66 12.16 14 11.75 14H3.5C3.09 14 2.75 13.66 2.75 13.25V3C2.75 2.59 3.09 2.25 3.5 2.25Z"
        fill={spec.color}
        fillOpacity="0.08"
        stroke={spec.color}
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      <path
        d="M9.5 2.5V5.25H12.25"
        stroke={spec.color}
        strokeWidth="1.15"
        strokeLinejoin="round"
      />
      <path
        d="M5 8.2H10.25M5 10.6H8.6"
        stroke={spec.color}
        strokeOpacity="0.75"
        strokeWidth="1.15"
        strokeLinecap="round"
      />
    </svg>
  );
};
