import assert from 'node:assert/strict';
import test from 'node:test';
import { currentHomeBanners, homeItemImage, homeTime } from '../src/core/homeBanners';
import { parsePublicData } from '../src/core/bannerPublic';
import { savePublicRevision } from '../src/core/bannerEditor';
import { PUBLIC_MAPPINGS } from '../src/core/banner-public-schema.mjs';
import type { BannerLibrary, GameId, PublicBanner, PublicItem } from '../src/core/types';

const now = Date.parse('2026-10-20T12:00:00+08:00');
function banner(game: GameId, n: number, poolType = 'character_event', patch: Partial<PublicBanner> = {}): PublicBanner {
  const mapping = PUBLIC_MAPPINGS[game][poolType];
  return { id: `${game === 'genshin' ? 'gi' : 'hsr'}-${String(n).padStart(6, '0')}`, gameVersion: null, phase: ['standard', 'beginner'].includes(poolType) ? null : 1,
    category: mapping[2], poolType, names: { 'zh-CN': `合成卡池 ${n}` }, gachaTypes: { raw: null, uigf: [mapping[1]] },
    featured: { fiveStar: [{ itemId: '10000022', type: 'character', names: { 'zh-CN': `合成五星 ${n}` } }], fourStar: null },
    regions: [{ server: 'cn_official', startAt: '2026-10-01T10:00:00+08:00', endAt: '2026-10-21T18:00:00+08:00' }], sources: [{ provider: 'synthetic' }], ...patch };
}
function library(game: GameId, banners: PublicBanner[]): BannerLibrary {
  return { network: parsePublicData({ schemaVersion: 1, game, generatedAt: '2026-10-20T00:00:00+08:00', banners }, game, banners.length, 'https://example.invalid/manifest.json'), manual: [], fetchedAt: {} };
}
test('当前池只选国服活动类型，保持名称、全部五星与排期且不修改档案', () => {
  const weapon = banner('genshin', 3, 'weapon_event', { featured: { fiveStar: ['11501', '15502'].map(itemId => ({ itemId, type: 'weapon', names: { 'zh-CN': `武器 ${itemId}` } })), fourStar: null } });
  const rows = [banner('genshin', 1), banner('genshin', 2, 'character_event_2'), weapon, banner('genshin', 4, 'standard'), banner('genshin', 5, 'beginner'), banner('genshin', 6, 'character_event', { regions: [{ server: 'america', startAt: '2026-10-01T10:00:00+08:00', endAt: '2026-10-21T18:00:00+08:00' }] })];
  const lib = library('genshin', rows), before = structuredClone(lib);
  const result = currentHomeBanners(lib, 'genshin', now);
  assert.equal(result.total, 3); assert.equal(result.cards[2].type, '武器祈愿');
  assert.deepEqual(result.cards[2].featured, weapon.featured.fiveStar);
  assert.equal(result.cards[0].name, rows[0].names['zh-CN']);
  assert.equal(homeTime(result.cards[0].start), '2026-10-01 10:00:00');
  assert.equal(homeTime(result.cards[0].end!), '2026-10-21 18:00:00');
  assert.deepEqual(lib, before); assert.equal(currentHomeBanners(undefined, 'genshin', now).total, 0);
});
test('真实毫秒时刻的开始包含、结束不包含，报告下一次变化且不依赖机器时区', () => {
  const data = library('genshin', [banner('genshin', 1)]);
  const start = Date.parse('2026-10-01T02:00:00Z'), end = Date.parse('2026-10-21T10:00:00Z');
  for (const [time, count] of [[start - 1, 0], [start, 1], [end - 1, 1], [end, 0], [end + 1, 0]]) assert.equal(currentHomeBanners(data, 'genshin', time).total, count);
  assert.equal(currentHomeBanners(data, 'genshin', start - 1).nextChange, start);
  assert.equal(currentHomeBanners(data, 'genshin', start).nextChange, end);
  assert.equal(currentHomeBanners(data, 'genshin', end).nextChange, null);
});
test('最多三张，角色优先、同类新开优先、普通光锥在长期联动之前', () => {
  const older = banner('starrail', 1), newer = banner('starrail', 2, 'character_event', { regions: [{ server: 'cn_official', startAt: '2026-10-18T00:00:00+08:00', endAt: '2026-10-30T00:00:00+08:00' }] });
  const collab = banner('starrail', 4, 'collab_character', { regions: [{ server: 'cn_official', startAt: '2026-01-01T00:00:00+08:00', endAt: null }] });
  const lib = library('starrail', [collab, banner('starrail', 3, 'light_cone_event'), older, newer]);
  const result = currentHomeBanners(lib, 'starrail', now);
  assert.equal(result.total, 4); assert.deepEqual(result.cards.map(row => row.id), [newer.id, older.id, 'hsr-000003']);
  const only = currentHomeBanners(library('starrail', [collab]), 'starrail', now);
  assert.equal(only.cards[0].end, null); assert.equal(only.nextChange, null);
});
test('服务器及 gachaId 派生记录去重，多个独立光锥池保持独立', () => {
  const first = banner('starrail', 1, 'light_cone_event', { gachaIds: ['2001', '2002'], regions: ['cn_official', 'cn_channel', 'asia'].map(server => ({ server, startAt: '2026-10-01T10:00:00+08:00', endAt: '2026-10-21T18:00:00+08:00' })) });
  const second = banner('starrail', 2, 'light_cone_event', { names: first.names, featured: first.featured });
  const lib = library('starrail', [first, second]);
  assert.equal(lib.network.length, 7); assert.equal(currentHomeBanners(lib, 'starrail', now).total, 2);
  assert.deepEqual(currentHomeBanners(lib, 'starrail', now).cards.map(row => row.id), [first.id, second.id]);
});
test('人工 v1 修订的名称、UP、时间及禁用状态优先，旧历史无 v1 证据时不回退', () => {
  const original = banner('genshin', 1), initial = library('genshin', [original]);
  const edit = { ...original, names: { 'zh-CN': '本地修订' }, featured: { fiveStar: [{ itemId: null, type: 'character' as const, names: { 'zh-CN': '未确认 ID' } }], fourStar: null }, regions: [{ server: 'cn_official', startAt: '2026-10-20T00:00:00+08:00', endAt: '2026-10-22T00:00:00+08:00' }] };
  const lib = savePublicRevision(initial, 'genshin', edit, initial.network[0]);
  const result = currentHomeBanners(lib, 'genshin', now);
  assert.equal(result.total, 1); assert.equal(result.cards[0].name, '本地修订'); assert.equal(result.cards[0].featured[0].itemId, null);
  assert.equal(homeTime(result.cards[0].start), '2026-10-20 00:00:00');
  assert.equal(currentHomeBanners({ ...lib, manual: lib.manual.map(row => ({ ...row, enabled: false })) }, 'genshin', now).total, 0);
  assert.equal(currentHomeBanners({ ...initial, network: [], manual: [{ ...initial.network[0], publicData: undefined }] }, 'genshin', now).total, 0);
});
test('图片严格按 ID 复用官方物品键和 Enka 完整光锥，未知 ID 不以名称误配', () => {
  const item = (itemId: string | null, type: PublicItem['type']): PublicItem => ({ itemId, type, names: { 'zh-CN': '温迪' } });
  assert.equal(homeItemImage('genshin', item(null, 'character')), '');
  assert.equal(homeItemImage('genshin', item('bad', 'character')), '');
  assert.equal(homeItemImage('genshin', item('10000022', 'weapon')), '');
  assert.equal(homeItemImage('genshin', item('99999999', 'character')), 'cw-item:genshin:character:99999999');
  assert.equal(homeItemImage('genshin', item('11501', 'weapon')), 'cw-item:genshin:weapon:11501');
  assert.equal(homeItemImage('starrail', item('1308', 'character')), 'cw-item:starrail:character:1308');
  assert.equal(homeItemImage('starrail', item('23001', 'light_cone')), 'https://enka.network/ui/hsr/SpriteOutput/LightConeMaxFigures/23001.png');
});
