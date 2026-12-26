/* 单文件离线 HTML 构建：再跑一次 vite build（mode=single），把 JS/CSS 全部内联进一个 html。
   产出 dist/single/snooker.html —— three.js 已打包在内，无任何 CDN / importmap 外链，可直接 file:// 双击打开。 */
import { build } from 'vite';
import { readFile, writeFile, rm, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDir = path.join(root, 'dist-single');
const outDir = path.join(root, 'dist', 'single');
const outFile = path.join(outDir, 'snooker.html');

/** inline 进 html 前防 </script> / </style> 截断：字符串/模板/正则里 <\/ 与 </ 等价 */
const escapeScript = (s) => s.replace(/<\/script/gi, '<\\/script');
const escapeStyle = (s) => s.replace(/<\/style/gi, '<\\/style');

function inlineAsset(html, file) {
  const rel = file.replace(/^\.?\//, '');
  return readFile(path.join(tmpDir, rel), 'utf8');
}

await build({ root, mode: 'single', logLevel: 'warn' });

let html = await readFile(path.join(tmpDir, 'index.html'), 'utf8');

// 1) 内联 stylesheet
html = await replaceAsync(
  html,
  /<link\s+rel="stylesheet"[^>]*href="([^"]+)"[^>]*>\s*/g,
  async (_m, href) => `<style>\n${escapeStyle(await inlineAsset(html, href))}\n</style>\n`,
);

// 2) 内联 module script
html = await replaceAsync(
  html,
  /<script\s+type="module"[^>]*src="([^"]+)"[^>]*><\/script>\s*/g,
  async (_m, src) => `<script type="module">\n${escapeScript(await inlineAsset(html, src))}\n</script>\n`,
);

// 3) 去掉 modulepreload 等外链提示
html = html.replace(/<link\s+rel="modulepreload"[^>]*>\s*/g, '');

// 4) 断言没有任何外链资源残留
const leftovers = [
  ...html.matchAll(/<(?:script|link|img|source)[^>]*(?:src|href)="([^"]+)"[^>]*>/gi),
].map((m) => m[1]).filter((u) => !u.startsWith('data:'));
if (leftovers.length) {
  throw new Error(`单文件 HTML 仍有外链资源：${leftovers.join(', ')}`);
}
if (/type="importmap"/.test(html) || /cdn\.jsdelivr|unpkg\.com|esm\.sh/.test(html)) {
  throw new Error('单文件 HTML 仍含 importmap / CDN 引用');
}
// 内联 CSS 里也不能出现 url(http...) / @import
if (/<style[\s\S]*?<\/style>/i.test(html) && /url\(\s*['"]?https?:|@import\s+(?:url\()?['"]?https?:/i.test(html)) {
  throw new Error('单文件 HTML 的样式里仍引用外部 URL');
}
// 体积上限（spec 约定 ≤ 6MB；当前约 0.7MB，three.js 内联后远低于上限）
const MAX_BYTES = 6 * 1024 * 1024;

await mkdir(outDir, { recursive: true });
await writeFile(outFile, html, 'utf8');
await rm(tmpDir, { recursive: true, force: true });

const { size } = await stat(outFile);
if (size > MAX_BYTES) {
  await rm(outFile, { force: true });
  throw new Error(`单文件 HTML 超过上限：${(size / 1024 / 1024).toFixed(2)} MB > 6 MB`);
}
console.log(`[build:single] ${path.relative(root, outFile)} · ${size} bytes (${(size / 1024).toFixed(0)} KB) · 外链 0 · 上限 6MB`);

async function replaceAsync(str, re, fn) {
  const parts = [];
  let last = 0;
  for (const m of str.matchAll(re)) {
    parts.push(str.slice(last, m.index));
    parts.push(await fn(...m));
    last = m.index + m[0].length;
  }
  parts.push(str.slice(last));
  return parts.join('');
}
