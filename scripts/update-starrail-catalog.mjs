/** Update Enka metadata, official character keys and unchanged full-art light cones. */
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const commit = process.argv[2] || '88fc20697fda924430943434c11e0c45eb39509f';
if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('请传入明确的 Enka 官方提交 SHA。');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
async function download(url) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000), headers: { 'User-Agent': 'CastoriceWish source validation' } });
  if (!response.ok) throw new Error(`公开资源下载失败：${response.status} ${url}`);
  return Buffer.from(await response.arrayBuffer());
}
const files = await Promise.all(['avatars.json', 'weapons.json', 'hsr.json'].map(async name => {
  const url = `https://raw.githubusercontent.com/EnkaNetwork/API-docs/${commit}/store/hsr/${name}`;
  const bytes = await download(url);
  return { name, url, bytes, data: JSON.parse(bytes) };
}));
const [avatars, weapons, locales] = files.map(file => file.data);
const chinese = locales['zh-cn'];
const rows = [];
for (const [type, items] of [['角色', avatars], ['光锥', weapons]]) for (const [id, item] of Object.entries(items)) {
  const name = chinese[(type === '角色' ? item.AvatarName : item.EquipmentName).Hash];
  const image = type === '角色' ? item.AvatarSideIconPath : item.ImagePath;
  if (!/^\d+$/.test(id) || !name?.trim() || ![3, 4, 5].includes(item.Rarity) || !image?.startsWith('/ui/hsr/')) throw new Error(`不完整的 Enka 条目：${id}`);
  rows.push([id, name, item.Rarity, type, type === '角色' ? `cw-item:starrail:character:${id}` : `https://enka.network${image}`]);
}
rows.sort((a, b) => Number(a[0]) - Number(b[0]));
const filename = path.join(root, 'src/core/avatarCatalog.ts');
const original = await readFile(filename, 'utf8');
const catalogPattern = /  starrail: \[\r?\n[\s\S]*?\r?\n  \],/;
if (!catalogPattern.test(original)) throw new Error('未定位到星铁目录，停止写入。');
const next = original.replace(catalogPattern, `  starrail: [\n${rows.map(row => '    ' + JSON.stringify(row)).join(',\n')}\n  ],`);
const checkedAt = new Date().toISOString();
await writeFile(filename, next.replace(/Star Rail \d{4}-\d{2}-\d{2}/, `Star Rail ${checkedAt.slice(0, 10)}`));
const summary = { provider: 'EnkaNetwork/API-docs', commit, checkedAt, characters: Object.keys(avatars).length, lightCones: Object.keys(weapons).length,
  files: files.map(({name, url, bytes}) => ({name, url, sha256: hash(bytes)})), bundledIcons: 0 };
await writeFile(path.join(root, 'public/avatars/starrail-source.json'), JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify(summary, null, 2));
