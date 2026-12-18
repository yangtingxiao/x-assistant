import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';

const root = new URL('../', import.meta.url);
const script = new URL('x-assistant.user.js', root);
const metadata = new URL('x-assistant.meta.js', root);
const source = readFileSync(script, 'utf8').replaceAll('\r\n', '\n');
const header = source.match(/^\/\/ ==UserScript==\n(?:\/\/ [^\n]*\n)+?\/\/ ==\/UserScript==\n/)?.[0];
if (!header) throw new Error('缺少完整的油猴脚本头');
const field = key => {
  const values = header.split('\n').filter(line => line.split(/\s+/)[1] === '@' + key);
  if (values.length !== 1) throw new Error('请检查 @' + key);
  return values[0].trim().split(/\s+/).slice(2).join(' ');
};
const version = field('version');
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('版本号应包含三段数字');
const raw = 'https://raw.githubusercontent.com/yangtingxiao/x-assistant/main/';
if (field('updateURL') !== raw + 'x-assistant.meta.js' ||
    field('downloadURL') !== raw + 'x-assistant.user.js' ||
    field('name') !== 'X助手' || field('namespace') !== 'local.x.follow-check') {
  throw new Error('更新地址或脚本标识与已发布版本不一致');
}
const label = /(<strong>𝕏 助手<\/strong><small>v)\d+\.\d+\.\d+(<\/small>)/;
if (!label.test(source)) throw new Error('找不到关于窗口的版本号');
const next = source.replace(label, (_, start, end) => start + version + end);
new Script(next, { filename: fileURLToPath(script) });
if (process.argv.includes('--check')) {
  if (next !== source || readFileSync(metadata, 'utf8').replaceAll('\r\n', '\n') !== header) {
    throw new Error('请运行 node scripts/sync-meta.mjs 同步版本');
  }
} else {
  if (next !== source) writeFileSync(script, next);
  writeFileSync(metadata, header);
}
console.log('X助手 v' + version + ' · 脚本语法、更新地址和版本信息检查通过');
