import assert from 'node:assert/strict';
import test from 'node:test';
import fixture from './fixtures/banner-data-v1.json';
import { calculateStats, categories, emptyState, fromApiRecords, getAvatarUrl, mergeAccounts } from '../src/core';
import { autoCalibrate, undoCalibration } from '../src/core/calibration';
import { parsePublicData } from '../src/core/bannerPublic';
import { completeRecordMetadata } from '../src/core/recordMetadata';
import { validateLoadedState } from '../src/storage';
import type { AppState, GameId, WishRecord } from '../src/core/types';

const specs = [
  ['genshin', '301', 'character_event', 'character', '10000136', '米提亚', '角色'],
  ['genshin', '302', 'weapon_event', 'weapon', '14525', '秘星典谕', '武器'],
  ['starrail', '11', 'character_event', 'character', '1999', '合成新角色', '角色'],
  ['starrail', '12', 'light_cone_event', 'light_cone', '23999', '合成新光锥', '光锥'],
] as const;

function stateWithMissingMetadata(): AppState {
  const state = emptyState();
  state.bannerLibrary = { network: [], manual: [], fetchedAt: {} };
  for (const [game, gachaType, poolType, type, itemId, name, itemType] of specs) {
    const data = { ...structuredClone(fixture), game, banners: [{ ...structuredClone(fixture.banners[0]),
      id: `${game === 'genshin' ? 'gi' : 'hsr'}-00000${gachaType === '301' || gachaType === '11' ? 1 : 2}`, category: type, poolType,
      gachaTypes: { raw: [gachaType], uigf: [gachaType] }, featured: { fiveStar: [{ itemId, type, names: { 'zh-CN': name, 'en-US': `${game}-${itemId}` } }], fourStar: [] },
    }] };
    state.bannerLibrary.network.push(...parsePublicData(data, game, 1, 'https://example.com/public/v1/manifest.json'));
    const uid = game === 'genshin' ? '300000001' : '100000001';
    const incoming = fromApiRecords(game, [{ uid, id: gachaType, item_id: '', name, item_type: itemType, rank_type: '5', gacha_type: gachaType, time: '2026-10-12 12:00:00' }]);
    state.accounts = mergeAccounts(state.accounts, incoming);
  }
  return state;
}

test('new items with empty API IDs recover from v1 before UP matching, images and pity statistics', () => {
  const original = stateWithMissingMetadata();
  const before = structuredClone(original);
  const updated = autoCalibrate(original);
  assert.deepEqual(original, before);
  assert.ok(original.accounts.every(a => a.records.every(r => getAvatarUrl(r).startsWith('data:image/svg+xml,'))));
  for (const [game, gachaType, , , id, name, itemType] of specs) {
    const account = updated.accounts.find(a => a.game === game)!;
    const record = account.records.find(r => r.gachaType === gachaType)!;
    assert.equal(record.itemId, id);
    assert.equal(record.name, name);
    assert.equal(record.itemType, itemType);
    assert.equal(record.autoUp?.status, 'up');
    assert.equal(record.time, '2026-10-12 12:00:00');
    assert.equal(getAvatarUrl(record), game === 'starrail' && itemType === '光锥' ? `https://enka.network/ui/hsr/SpriteOutput/LightConeMaxFigures/${id}.png` : `cw-item:${game}:${itemType === '角色' ? 'character' : 'weapon'}:${id}`);
    const category = categories(game).find(c => c.types.includes(gachaType))!;
    assert.equal(calculateStats(account.records, category, account.timezone).nextGuarantee, 'small');
  }
  const reloaded = validateLoadedState(JSON.parse(JSON.stringify(updated)));
  assert.deepEqual(reloaded, updated);
  assert.equal(autoCalibrate(reloaded), reloaded);
  const undone = undoCalibration(reloaded);
  assert.equal(undone.restored, 4);
  assert.ok(undone.state.accounts.every(a => a.records.every(r => r.itemId && !r.autoUp)));
});

test('metadata completion preserves explicit marks, existing IDs, custom names and record fields', () => {
  const state = stateWithMissingMetadata();
  const record = state.accounts[0].records[0];
  record.isUp = false;
  record.count = '1';
  state.accounts[0].records.push({ ...record, id: '900', itemId: '99999999' }, { ...record, id: '901', itemId: '10000136', name: '自定义名称' });
  const updated = autoCalibrate(state);
  const completed = updated.accounts[0].records.find(r => r.id === record.id)!;
  const differentId = updated.accounts[0].records.find(r => r.id === '900')!;
  const custom = updated.accounts[0].records.find(r => r.id === '901')!;
  assert.deepEqual(completed, { ...record, itemId: '10000136' });
  assert.equal(differentId.itemId, '99999999');
  assert.equal(custom.name, '自定义名称');
  assert.ok(updated.accounts[0].records.filter(r => r.gachaType === record.gachaType).every(r => r.isUp === false));
});

test('missing type/name can resolve by ID, exact aliases by name, and static catalog works offline', () => {
  const state = stateWithMissingMetadata();
  const record = state.accounts[0].records[0];
  Object.assign(record, { itemId: '10000136', itemType: '未知', name: '未知物品 #10000136' });
  state.accounts[1].records[0].name = 'starrail-1999';
  const completed = completeRecordMetadata(state);
  assert.equal(completed.accounts[0].records[0].name, '米提亚');
  assert.equal(completed.accounts[0].records[0].itemType, '角色');
  assert.equal(completed.accounts[1].records[0].itemId, '1999');
  state.bannerLibrary!.network[0].publicData!.featured.fourStar = [{ itemId: '10000998', type: 'character', names: { 'zh-CN': '合成未来四星' } }];
  state.accounts[0].records.push({ ...record, id: '888', rank: 4, itemId: '', itemType: '角色', name: '合成未来四星' });
  const fourStar = autoCalibrate(state).accounts[0].records.find(row => row.id === '888')!;
  assert.equal(fourStar.itemId, '10000998');
  assert.equal(getAvatarUrl(fourStar), 'cw-item:genshin:character:10000998');
  assert.equal(fourStar.autoUp, undefined);
  const offline = emptyState();
  offline.accounts = [{ game: 'genshin', uid: '100000001', timezone: 8, lang: 'zh-cn', records: [{ ...record, uid: '100000001', itemId: '', itemType: '角色', name: '琴' }] }];
  assert.equal(completeRecordMetadata(offline).accounts[0].records[0].itemId, '10000003');
});

test('ambiguous names, wrong game/rank/type, unresolved v1 IDs and disabled revisions remain untouched', () => {
  for (const kind of ['conflict', 'game', 'rank', 'type', 'null', 'disabled', 'absent'] as const) {
    const state = stateWithMissingMetadata();
    const record = state.accounts[0].records[0];
    const banner = state.bannerLibrary!.network.find(b => b.game === 'genshin' && b.gachaType === '301')!;
    if (kind === 'conflict') {
      const duplicate = structuredClone(banner);
      duplicate.id += ':conflict';
      duplicate.publicData!.featured.fiveStar![0].itemId = '10000999';
      state.bannerLibrary!.network.push(duplicate);
    }
    if (kind === 'game') record.game = 'starrail' as GameId;
    if (kind === 'rank') record.rank = 4;
    if (kind === 'type') record.itemType = '武器';
    for (const row of state.bannerLibrary!.network.filter(b => b.game === banner.game && b.gachaType === banner.gachaType)) {
      if (kind === 'null') row.publicData!.featured.fiveStar![0].itemId = null;
      if (kind === 'disabled') row.enabled = false;
    }
    if (kind === 'absent') record.name = '无资料的新物品';
    const before: WishRecord = structuredClone(record);
    assert.deepEqual(completeRecordMetadata(state).accounts[0].records[0], before, kind);
  }
});

test('recovering an ID retains name-keyed custom avatars and respects an existing ID override', () => {
  const state = stateWithMissingMetadata();
  state.settings.avatarOverrides = { 'genshin:米提亚': 'custom-character', 'genshin:秘星典谕': 'old-weapon', 'genshin:14525': 'current-weapon' };
  const updated = completeRecordMetadata(state);
  assert.deepEqual(updated.settings.avatarOverrides, { ...state.settings.avatarOverrides, 'genshin:10000136': 'custom-character' });
  assert.equal(state.settings.avatarOverrides['genshin:10000136'], undefined);
  assert.equal(completeRecordMetadata(updated), updated);
});

test('未知星级按游戏和确切 ID 在更新后恢复；冲突证据保留未知', () => {
  const state = stateWithMissingMetadata();
  const record = state.accounts[1].records.find(row => row.gachaType === '11')!;
  Object.assign(record, { itemId: '1999', rank: null, itemType: '未知', name: '未知物品 #1999' });
  const updated = autoCalibrate(validateLoadedState(JSON.parse(JSON.stringify(state))));
  const recovered = updated.accounts[1].records.find(row => row.id === record.id)!;
  assert.deepEqual([recovered.rank, recovered.name, recovered.itemType], [5, '合成新角色', '角色']);
  assert.equal(calculateStats([recovered], categories('starrail')[0]).fiveCount, 1);
  const banner = state.bannerLibrary!.network.find(row => row.game === 'starrail' && row.gachaType === '11')!;
  banner.publicData!.featured.fourStar = banner.publicData!.featured.fiveStar;
  assert.equal(completeRecordMetadata(state).accounts[1].records.find(row => row.id === record.id)!.rank, null);
});
