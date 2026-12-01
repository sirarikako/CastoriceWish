import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateStats, categories, emptyState, exportRecords, importRecords } from '../src/core';
import { effectiveBanners, matchBanner } from '../src/core/bannerLibrary';
import { parsePublicData } from '../src/core/bannerPublic';
import { autoCalibrate, undoCalibration } from '../src/core/calibration';
import { validateLoadedState } from '../src/storage';
import type { GameId, PublicBanner, PublicDataset, WishRecord } from '../src/core/types';

const source = 'https://example.invalid/public/v1/manifest.json';
function banner(game: GameId, n: number, gachaType: string, itemId: string): PublicBanner {
  const poolType = ({ '301': 'character_event', '400': 'character_event_2', '302': 'weapon_event', '500': 'chronicled', '11': 'character_event', '12': 'light_cone_event', '21': 'collab_character', '22': 'collab_light_cone' } as Record<string, string>)[gachaType];
  const type = gachaType === '302' ? 'weapon' : ['12', '22'].includes(gachaType) ? 'light_cone' : 'character';
  return {
    id: `${game === 'genshin' ? 'gi' : 'hsr'}-${String(n).padStart(6, '0')}`, gameVersion: null, phase: 1,
    category: gachaType === '500' ? 'chronicled' : type, poolType, names: { 'zh-CN': `合成卡池 ${n}` },
    gachaTypes: { raw: [gachaType], uigf: [gachaType === '400' ? '301' : gachaType] },
    ...(gachaType === '500' ? { variant: 'chronicled', fatePointLimit: 1 } : {}),
    featured: { fiveStar: [{ itemId, type, names: { 'zh-CN': `合成物品 ${itemId}` } }], fourStar: null },
    regions: [{ server: 'cn_official', startAt: '2026-11-11T06:00:00+08:00', endAt: '2026-12-02T12:00:00+08:00' }],
    sources: [{ provider: 'synthetic', url: 'https://example.invalid/evidence' }],
  };
}
function rows(game: GameId, banners: PublicBanner[]) {
  const data: PublicDataset = { schemaVersion: 1, game, generatedAt: '2026-11-11T08:00:00+08:00', banners };
  return parsePublicData(data, game, banners.length, source);
}
function record(game: GameId, gachaType: string, itemId: string, id = '1'): WishRecord {
  return { game, uid: '100000001', gachaType, itemId, id, rank: 5, name: '合成记录', itemType: '角色', time: '2026-11-11 10:20:15' };
}

test('both games and every supported event type use item membership across parallel v1 pools', () => {
  for (const [game, types] of [['genshin', ['301', '400', '302', '500']], ['starrail', ['11', '12', '21', '22']]] as const) {
    for (const type of types) {
      const first = banner(game, 1, type, '90001'), second = banner(game, 2, type, '90002');
      if (game === 'starrail') { first.gachaIds = ['1001']; second.gachaIds = ['1002']; }
      const library = rows(game, [first, second]);
      for (const gachaId of [undefined, '1001', '1002', '9999']) {
        const up = matchBanner({ ...record(game, type, '90002'), gachaId }, 8, library);
        assert.equal(up.status, 'up', `${game}:${type}:${gachaId}`);
        assert.equal(up.bannerId, library[1].id);
        assert.equal(matchBanner({ ...record(game, type, '90003'), gachaId }, 8, library).status, 'lost');
      }
    }
  }
});

test('gacha IDs and verified identity cannot bypass time, region or timezone checks', () => {
  const library = rows('starrail', [{ ...banner('starrail', 1, '11', '90001'), gachaIds: ['2142'] }])
    .map(row => ({ ...row, identityComplete: true }));
  const pull = { ...record('starrail', '11', '90001'), gachaId: '2142' };
  assert.equal(matchBanner(pull, 8, library).status, 'up');
  for (const time of ['2026-11-11 05:59:59', '2026-12-02 12:00:00']) assert.equal(matchBanner({ ...pull, time }, 8, library).status, 'unknown');
  assert.equal(matchBanner(pull, 1, library).status, 'unknown');
  assert.equal(matchBanner({ ...pull, uid: '000000001' }, 8, library).status, 'unknown');
  assert.equal(matchBanner({ ...pull, uid: '800000001' }, 8, library).status, 'unknown');
});

test('item ID, exact pool type and game stay separate even when names or dates coincide', () => {
  const pull = record('genshin', '500', '90001');
  for (const type of ['301', '400', '302']) assert.equal(matchBanner(pull, 8, rows('genshin', [banner('genshin', 1, type, '90001')])).status, 'unknown');
  assert.equal(matchBanner(pull, 8, rows('starrail', [banner('starrail', 1, '11', '90001')])).status, 'unknown');
  const library = rows('genshin', [banner('genshin', 1, '500', '90001')]);
  assert.equal(matchBanner({ ...pull, name: '完全不同的名称' }, 8, library).status, 'up');
  assert.equal(matchBanner({ ...pull, name: '合成物品 90001', itemId: '90002' }, 8, library).status, 'lost');
  assert.equal(matchBanner({ ...pull, itemId: '' }, 8, library).status, 'unknown');
  for (const type of ['1', '2', '100', '200']) assert.equal(matchBanner({ ...pull, gachaType: type }, 8, library).status, 'unknown');
});

test('known item evidence wins, while negative evidence requires all candidate lists to be complete', () => {
  const known = banner('starrail', 1, '11', '90001');
  const incomplete = banner('starrail', 2, '11', '90002');
  incomplete.featured.fiveStar!.push({ itemId: null, type: 'character', names: { 'zh-CN': 'ID 未知的合成物品' } });
  const library = rows('starrail', [known, incomplete]);
  assert.equal(matchBanner(record('starrail', '11', '90001'), 8, library).status, 'up');
  assert.equal(matchBanner(record('starrail', '11', '90002'), 8, library).status, 'up');
  assert.equal(matchBanner(record('starrail', '11', '90003'), 8, library).status, 'unknown');
  assert.equal(matchBanner(record('starrail', '11', '90002'), 8, library.map(row => ({ ...row, precision: 'date' }))).status, 'unknown');
  assert.equal(matchBanner(record('starrail', '11', '90002'), 8, library.map(row => ({ ...row, enabled: false }))).status, 'unknown');
});

test('startup/import calibration repairs old pending and ID-based results, preserves manual marks and durable undo', () => {
  const initial = emptyState();
  initial.bannerLibrary = { network: rows('starrail', [banner('starrail', 1, '11', '90001'), banner('starrail', 2, '11', '90002')]), manual: [], fetchedAt: {} };
  const imported = importRecords(exportRecords([{ game: 'starrail', uid: '100000001', timezone: 8, lang: 'zh-cn', records: [
    { ...record('starrail', '11', '90002'), gachaId: '2142' },
    { ...record('starrail', '11', '90003', '2'), gachaId: '2142' },
    { ...record('starrail', '11', '90001', '3'), gachaId: '2142' },
  ] }], 'test'));
  initial.accounts = imported;
  initial.accounts[0].records[0].autoUp = { signature: JSON.stringify(['starrail', '100000001', '11', '2142', '90002', 5, '2026-11-11 10:20:15', 8]), status: 'unknown', reason: '匹配到多个卡池', bannerId: '', bannerName: '', sourceUrl: '', checkedAt: '2026-11-11T08:00:00Z' };
  initial.accounts[0].records[1].autoUp = { ...initial.accounts[0].records[0].autoUp, signature: JSON.stringify(['starrail', '100000001', '11', '2142', '90003', 5, '2026-11-11 10:20:15', 8]), status: 'up' };
  initial.accounts[0].records[2].isUp = false;
  const calibrated = autoCalibrate(initial);
  assert.deepEqual(calibrated.accounts[0].records.map(row => row.autoUp?.status), ['up', 'lost', undefined]);
  assert.equal(calibrated.accounts[0].records[2], initial.accounts[0].records[2]);
  const stats = calculateStats(calibrated.accounts[0].records, categories('starrail')[0], 8);
  assert.deepEqual([stats.upCount, stats.lostCount, stats.unknownCount, stats.nextGuarantee], [1, 2, 0, 'large']);
  const reloaded = validateLoadedState(JSON.parse(JSON.stringify(calibrated)));
  assert.equal(autoCalibrate(reloaded), reloaded);
  assert.deepEqual(undoCalibration(reloaded).state.accounts, initial.accounts);
  const revision = { ...initial.bannerLibrary.network[1], source: 'manual' as const, revisionOf: 'v1:hsr-000002', enabled: false };
  assert.equal(matchBanner(record('starrail', '11', '90002'), 8, effectiveBanners({ ...initial.bannerLibrary, manual: [revision] })).status, 'lost');
});

test('Chronicled counts featured-list UP while keeping personal fate/guarantee state unknown', () => {
  const state = emptyState();
  state.bannerLibrary = { network: rows('genshin', [banner('genshin', 1, '500', '90001')]), manual: [], fetchedAt: {} };
  state.accounts = [{ game: 'genshin', uid: '100000001', timezone: 8, lang: 'zh-cn', records: [record('genshin', '500', '90001'), record('genshin', '500', '90002', '2')] }];
  const calibrated = autoCalibrate(state);
  const stats = calculateStats(calibrated.accounts[0].records, categories('genshin').find(row => row.kind === 'chronicled')!, 8);
  assert.deepEqual([stats.upCount, stats.lostCount, stats.unknownCount, stats.nextGuarantee], [1, 1, 0, 'unknown']);
});
