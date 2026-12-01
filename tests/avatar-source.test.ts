import assert from 'node:assert/strict';
import test from 'node:test';
import { access, readFile, readdir } from 'node:fs/promises';
import { getCatalogItems, getCatalogItem, getCatalogAvatar } from '../src/core/avatarCatalog';
import { getAvatarUrl } from '../src/core';
import type { WishRecord } from '../src/core/types';
import { createHash } from 'node:crypto';

test('catalog retains metadata, official image keys follow item IDs and light cones retain Enka full art', () => {
  for (const game of ['genshin', 'starrail'] as const) {
    for (const item of getCatalogItems(game)) {
      if (game === 'starrail' && item.itemType === '光锥') assert.equal(item.icon, `https://enka.network/ui/hsr/SpriteOutput/LightConeMaxFigures/${item.id}.png`);
      else assert.equal(item.icon, `cw-item:${game}:${item.itemType === '角色' ? 'character' : 'weapon'}:${item.id}`);
    }
  }
  const characters = getCatalogItems('starrail').filter(item => item.itemType === '角色');
  const cones = getCatalogItems('starrail').filter(item => item.itemType === '光锥');
  assert.equal(characters.length, 98);
  assert.equal(cones.length, 170);
  assert.equal(getCatalogItem('starrail', '1308')?.name, '黄泉');
  assert.equal(getCatalogItem('starrail', '1308')?.rank, 5);
  assert.equal(getCatalogItem('starrail', '23024')?.name, '行于流逝的岸');
});

test('future Star Rail items resolve their own ID, never another character', () => {
  const record = { game: 'starrail', itemId: '1999', name: '未来角色', itemType: '角色' } as WishRecord;
  assert.equal(getAvatarUrl(record), 'cw-item:starrail:character:1999');
  assert.match(getAvatarUrl({ ...record, itemId: '23999', itemType: '光锥' }), /LightConeMaxFigures\/23999\.png$/);
});

test('all 38 historical bundled avatars now use source URLs and are absent from public assets', async () => {
  const provenance = JSON.parse(await readFile(new URL('../public/avatars/provenance.json', import.meta.url), 'utf8'));
  assert.equal(provenance.length, 38);
  for (const entry of provenance) {
    const game = entry.file.includes('starrail-') ? 'starrail' : 'genshin';
    assert.equal(getCatalogAvatar(game, entry.id), getCatalogItem(game, entry.id)?.icon);
    if (entry.url.includes('LightConeMaxFigures')) assert.equal(getCatalogAvatar(game, entry.id), entry.url);
    assert.match(entry.sha256, /^[a-f0-9]{64}$/);
    await assert.rejects(access(new URL(`../public/${entry.file}`, import.meta.url)), { code: 'ENOENT' });
  }
  const files = await readdir(new URL('../public/avatars/', import.meta.url));
  assert.equal(files.some(file => /\.(png|jpe?g|webp|gif)$/i.test(file)), false);
  assert.ok(files.some(file => file.startsWith('LICENSE')));
});

test('official keys cover future Genshin items and preserve traveler ID identity', () => {
  for (const [itemId, itemType, category] of [['99999999', '角色', 'character'], ['99999', '武器', 'weapon']]) {
    assert.equal(getAvatarUrl({ game: 'genshin', itemId, itemType, name: '新物品' } as WishRecord), `cw-item:genshin:${category}:${itemId}`);
  }
  assert.equal(getCatalogAvatar('genshin', '10000005'), 'cw-item:genshin:character:10000005');
  assert.equal(getCatalogAvatar('genshin', '10000007'), 'cw-item:genshin:character:10000007');
  assert.equal(getCatalogAvatar('genshin', '', '旅行者'), undefined);
  assert.equal(getCatalogAvatar('genshin', '99999999', '琴'), undefined);
});

test('legacy cache aliases preserve historical images without keeping retired download URLs', async () => {
  const aliases = JSON.parse(await readFile(new URL('../src-tauri/src/legacy_image_keys.json', import.meta.url), 'utf8'));
  const provenance = JSON.parse(await readFile(new URL('../public/avatars/provenance.json', import.meta.url), 'utf8'));
  for (const entry of provenance) {
    if (entry.url.includes('LightConeMaxFigures')) continue;
    const game = entry.file.includes('starrail-') ? 'starrail' : 'genshin';
    assert.equal(aliases[getCatalogAvatar(game, entry.id)!], createHash('sha256').update(entry.url).digest('hex'));
  }
  for (const [source, hash] of Object.entries(aliases)) {
    assert.match(source, /^cw-item:(genshin|starrail):(character|weapon):\d+$/);
    assert.match(hash as string, /^[a-f0-9]{64}$/);
  }
});

test('runtime and preparation scripts have no retired image-source references; portrait fit is scoped', async () => {
  for (const file of ['src/core/index.ts', 'src/core/avatarCatalog.ts', 'src-tauri/src/images.rs', 'scripts/update-starrail-catalog.mjs', 'scripts/prepare-avatar-performance.mts']) {
    assert.doesNotMatch(await readFile(new URL(`../${file}`, import.meta.url), 'utf8'), /StarRailRes/);
  }
  const css = await readFile(new URL('../src/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.avatar\.official-portrait img\{object-fit:contain;object-position:center bottom\}/);
  assert.match(css, /\.avatar\.light-cone img\{object-fit:contain\}/);
});
