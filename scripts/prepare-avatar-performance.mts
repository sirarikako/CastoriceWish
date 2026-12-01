/** Official image audit/performance corpus. Downloads stay in ignored .qa, never user archives. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { getCatalogItems } from '../src/core/avatarCatalog';

const root = '.qa/image-study';
await mkdir(`${root}/corpus`, { recursive: true });
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
async function request(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(20000), redirect: 'error' });
  if (!response.ok) throw Error(`${response.status} ${url}`);
  return Buffer.from(await response.arrayBuffer());
}
async function download(url: string, file: string) {
  let b: Buffer;
  try { b = await readFile(file); }
  catch { b = await request(url); await writeFile(file, b); }
  if (b.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw Error(`Invalid PNG: ${url}`);
  return { file, url, bytes: b.length, width: b.readUInt32BE(16), height: b.readUInt32BE(20), sha256: sha(b) };
}
const directories = new Map<string, string>();
for (const [game, endpoint, groups] of [
  ['genshin', 'https://api-takumi.mihoyo.com/event/platsimulator/config?gids=2&game=hk4e', [['all_avatar', 'character'], ['all_weapon', 'weapon']]],
  ['starrail', 'https://api-takumi.mihoyo.com/event/rpgsimulator/config?game=hkrpg', [['avatar', 'character']]],
] as const) {
  const raw = await request(endpoint); const response = JSON.parse(raw.toString());
  if (response.retcode !== 0) throw Error(`Invalid official response: ${game}`);
  await writeFile(`${root}/${game}-official.json`, raw);
  for (const [field, category] of groups) {
    if (!Array.isArray(response.data?.[field])) throw Error(`Invalid official directory: ${field}`);
    for (const item of response.data[field]) {
      const source = `cw-item:${game}:${category}:${item.id ?? item.item_id}`;
      if (!directories.has(source)) directories.set(source, game === 'genshin' ? item.icon : item.icon_url || item.item_url);
    }
  }
}
const audit: { source: string; error?: string; file?: string }[] = [];
const entries = [...directories]; let cursor = 0;
await Promise.all(Array.from({ length: 6 }, async () => {
  while (cursor < entries.length) {
    const [source, url] = entries[cursor++];
    try { audit.push({ source, ...await download(url, `${root}/corpus/${source.replaceAll(':', '-')}.png`) }); }
    catch (error) { audit.push({ source, error: String(error) }); }
  }
}));
await writeFile(`${root}/official-audit.json`, JSON.stringify({ checkedAt: new Date().toISOString(), audit }, null, 2));
const corpus = [];
for (const game of ['genshin', 'starrail'] as const) {
  const catalog = getCatalogItems(game);
  const groups = [catalog.filter(x => x.rank === 5 && x.itemType === '角色').slice(0, 16), catalog.filter(x => x.rank === 5 && x.itemType !== '角色').slice(0, 16)];
  for (const [category, items] of groups.entries()) for (const item of items) {
    const url = directories.get(item.icon) ?? item.icon;
    const asset = await download(url, `${root}/corpus/perf-${game}-${item.id}.png`);
    corpus.push({ game, category, id: item.id, name: item.name, itemType: item.itemType, before: { ...asset, source: item.icon }, after: { ...asset, source: item.icon } });
  }
}
await writeFile(`${root}/perf-corpus.json`, JSON.stringify(corpus, null, 2));
console.log(JSON.stringify({ audited: audit.length, missing: audit.filter(x => x.error), performanceImages: corpus.length }));
