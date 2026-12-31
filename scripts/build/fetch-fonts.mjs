// 产品字体资产下载：Inter / JetBrains Mono（均为 SIL OFL 1.1）
// 中文界面使用操作系统原生字体（如 Windows Microsoft YaHei UI），不随仓库再分发专有中文字体。
// 用法：node scripts/build/fetch-fonts.mjs
import { mkdirSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const FONTS = join(ROOT, 'src', 'renderer', 'src', 'assets', 'fonts');
mkdirSync(FONTS, { recursive: true });

const LATIN = [
  ['inter-400.woff2', 'https://cdn.jsdelivr.net/fontsource/fonts/inter@latest/latin-400-normal.woff2'],
  ['inter-500.woff2', 'https://cdn.jsdelivr.net/fontsource/fonts/inter@latest/latin-500-normal.woff2'],
  ['inter-600.woff2', 'https://cdn.jsdelivr.net/fontsource/fonts/inter@latest/latin-600-normal.woff2'],
  ['inter-700.woff2', 'https://cdn.jsdelivr.net/fontsource/fonts/inter@latest/latin-700-normal.woff2'],
  ['jetbrains-mono-400.woff2', 'https://cdn.jsdelivr.net/fontsource/fonts/jetbrains-mono@latest/latin-400-normal.woff2'],
  ['jetbrains-mono-500.woff2', 'https://cdn.jsdelivr.net/fontsource/fonts/jetbrains-mono@latest/latin-500-normal.woff2'],
];

async function grab(url, dest) {
  if (existsSync(dest) && statSync(dest).size > 1000) return 'skip';
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 500) throw new Error(`too small: ${url}`);
  writeFileSync(dest, buf);
  return `${(buf.length / 1024).toFixed(0)}KB`;
}

for (const [name, url] of LATIN) {
  console.log(name, await grab(url, join(FONTS, name)));
}
