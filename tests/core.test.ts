import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateStats, categories, classifyFiveStar, compareRecords, emptyState, exportRecords, fromApiRecords, getAvatarUrl, importRecords, mergeAccounts } from '../src/core/index';
import type { Account, GameId, WishRecord } from '../src/core/types';
import { syncCheckpoints } from '../src/core/syncCheckpoints';

function record(overrides: Partial<WishRecord> = {}): WishRecord {
  return { id: '1700000000000000001', game: 'genshin', uid: '100000001', gachaType: '301', itemId: '10000073', name: '纳西妲', itemType: '角色', rank: 5, time: '2024-01-01 12:00:00', count: '1', ...overrides };
}
function account(records: WishRecord[] = [record()], overrides: Partial<Account> = {}): Account {
  return { game: 'genshin', uid: '100000001', timezone: 8, lang: 'zh-cn', records, ...overrides };
}
function archive(game: GameId = 'genshin', rows: Record<string, unknown>[] = [], version = 'v4.2') {
  return JSON.stringify({ info: { version, export_timestamp: 1, export_app: 'test', export_app_version: '1.0' }, [game === 'genshin' ? 'hk4e' : 'hkrpg']: [{ uid: '100000001', timezone: 8, lang: 'zh-cn', list: rows }] });
}
const giRaw = { id: '1700000000000000001', gacha_type: '400', uigf_gacha_type: '301', item_id: '10000073', name: '纳西妲', item_type: '角色', rank_type: '5', time: '2024-01-01 12:00:00', count: '1' };
const srRaw = { id: '1700000000000000002', gacha_type: '11', gacha_id: '3017', item_id: '1308', name: '黄泉', item_type: '角色', rank_type: '5', time: '2024-05-01 12:00:00', count: '1' };

test('同步按游戏、UID 和原始卡池保留最大精确 ID，未知星级仍可读取', () => {
  const checkpoints = syncCheckpoints([
    account([
      record({ id: '9007199254740993124', rank: 3 }),
      record({ id: '9007199254740993123' }),
      record({ id: '9007199254740993125', rank: null }),
      record({ id: '2', gachaType: '400' }),
    ]),
    account([record({ id: '3', uid: '100000002' })], { uid: '100000002' }),
    account([record({ id: '5', game: 'starrail', gachaType: '11' })], { game: 'starrail' }),
  ], 'genshin');
  assert.deepEqual(checkpoints, {
    '100000001': { '301': '9007199254740993124', '400': '2' },
    '100000002': { '301': '3' },
  });
});

test('NekoGame v4.0 Genshin gacha_id stays internal and cannot erase a known pool ID', () => {
  const imported = importRecords(archive('genshin', [{ ...giRaw, gacha_id: '' }], 'v4.0'));
  const text = exportRecords(imported, 'test');
  assert.equal(Object.hasOwn(JSON.parse(text).hk4e[0].list[0], 'gacha_id'), false);
  assert.equal(imported[0].records[0].gachaId, '');
  assert.equal(importRecords(text)[0].records[0].gachaId, undefined);
  const known = account([record({ gachaType: '400', gachaId: '1234', isUp: true })]);
  const merged = mergeAccounts([known], imported);
  assert.equal(merged[0].records[0].gachaId, '1234');
  assert.equal(merged[0].records[0].isUp, true);
  assert.equal(merged[0].records.length, 1);
  const absent = importRecords(archive('genshin', [giRaw]));
  assert.equal(Object.hasOwn(JSON.parse(exportRecords(absent, 'test')).hk4e[0].list[0], 'gacha_id'), false);
});

test('UIGF v4.2 round-trip keeps every rarity, both games and exact ID/time without internal evidence', () => {
  const genshin = account([
    record({ gachaType: '400', isUp: true }),
    record({ id: '1700000000000000002', rank: 4, itemId: '10000031', name: '菲谢尔' }),
    record({ id: '1700000000000000003', rank: 3, itemId: '11301', name: '冷刃', itemType: '武器', count: '2' }),
  ]);
  const starrail = account([record({ game: 'starrail', uid: '600000001', gachaType: '21', gachaId: '6001', itemId: '9999', name: '测试联动角色', isUp: false })], { game: 'starrail', uid: '600000001', lang: 'en-us', timezone: -5 });
  const exported = exportRecords([genshin, starrail], '自定义名称');
  const raw = JSON.parse(exported);
  assert.equal(raw.info.version, 'v4.2');
  assert.equal(raw.info.export_app, '自定义名称');
  assert.equal(raw.hk4e[0].list[0].uigf_gacha_type, '301');
  assert.equal(raw.hkrpg[0].list[0].gacha_id, '6001');
  assert.equal(typeof raw.info.export_timestamp, 'number');
  for (const key of ['export_app', 'export_app_version', 'version']) assert.equal(typeof raw.info[key], 'string');
  for (const key of ['hk4e', 'hkrpg']) {
    for (const data of raw[key]) {
      assert.equal(typeof data.uid, 'string');
      assert.ok(Number.isInteger(data.timezone));
      for (const row of data.list) {
        for (const field of ['gacha_type', 'item_id', 'time', 'id', key === 'hk4e' ? 'uigf_gacha_type' : 'gacha_id']) assert.equal(typeof row[field], 'string');
        assert.match(row.id, /^\d{1,19}$/);
        assert.match(row.time, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      }
    }
  }
  const standard = [genshin, starrail].map(data => ({ ...data, records: data.records.map(({ isUp, ...row }) => { void isUp; return row; }) }));
  assert.deepEqual(importRecords(exported), mergeAccounts([], standard));
  assert.equal(genshin.records[0].isUp, true);
  assert.equal(starrail.records[0].isUp, false);
});

test('imports all UIGF v4 variants and independently retains collab pools 21/22', () => {
  for (const version of ['v4.0', 'v4.1', 'v4.2']) assert.equal(importRecords(archive('genshin', [giRaw], version))[0].records[0].gachaType, '400');
  const rows = [{ ...srRaw, gacha_type: '21' }, { ...srRaw, id: '1700000000000000003', gacha_type: '22' }];
  const imported = importRecords(archive('starrail', rows));
  assert.deepEqual(imported[0].records.map(row => row.gachaType), ['21', '22']);
  assert.equal(categories('starrail').find(category => category.id === 'collab-character')?.types[0], '21');
});

test('legacy UIGF v2.x/v3.0 and SRGF v1.0 infer timezone without converting time strings', () => {
  for (const version of ['v2.0', 'v2.2', 'v2.3', 'v2.4', 'v3.0']) {
    const imported = importRecords(JSON.stringify({ info: { uigf_version: version, uid: '700000001' }, list: [giRaw] }));
    assert.equal(imported[0].timezone, 1);
    assert.equal(imported[0].records[0].time, giRaw.time);
  }
  const imported = importRecords(JSON.stringify({ info: { srgf_version: 'v1.0', uid: '600000001', lang: 'en-us', region_time_zone: -4 }, list: [srRaw] }));
  assert.equal(imported[0].game, 'starrail');
  assert.equal(imported[0].timezone, -4);
  assert.equal(imported[0].records[0].gachaId, '3017');
});

test('recovers omitted standard optional metadata from bundled real item IDs', () => {
  const { name, item_type, rank_type, ...minimal } = giRaw;
  void name; void item_type; void rank_type;
  const imported = importRecords(archive('genshin', [minimal]));
  assert.equal(imported[0].records[0].name, '纳西妲');
  assert.equal(imported[0].records[0].rank, 5);
  assert.equal(imported[0].records[0].itemType, '角色');
  const old = { ...minimal, item_id: undefined, name: '纳西妲' };
  const legacy = importRecords(JSON.stringify({ info: { uigf_version: 'v2.0', uid: '100000001' }, list: [old] }));
  assert.equal(legacy[0].records[0].itemId, '10000073');
});

test('unknown legacy items remain intact locally but export requires a real item ID', () => {
  const legacy = JSON.stringify({ info: { uigf_version: 'v2.0', uid: '100000001' }, list: [{ ...giRaw, item_id: undefined, name: '原工具未识别的新物品', rank_type: '4' }] });
  const accounts = importRecords(legacy);
  const original = structuredClone(accounts);
  assert.equal(accounts[0].records.length, 1);
  assert.equal(accounts[0].records[0].name, '原工具未识别的新物品');
  assert.equal(accounts[0].records[0].rank, 4);
  assert.equal(accounts[0].records[0].itemId, '');
  assert.throws(() => exportRecords(accounts, 'test'), /UID 100000001.*缺少 item_id.*记录仍保留在本地/);
  assert.deepEqual(accounts, original);
  assert.deepEqual(mergeAccounts([], accounts), original);
});

test('invalid archives fail atomically and never silently invent rarity or accept imprecise IDs', () => {
  assert.throws(() => importRecords('{broken'), /JSON/);
  assert.throws(() => importRecords(archive('genshin', [{ ...giRaw, id: 1700000000000000001 }])), /精度/);
  assert.throws(() => importRecords(archive('genshin', [{ ...giRaw, id: 'bad' }])), /ID/);
  assert.throws(() => importRecords(archive('genshin', [{ ...giRaw, gacha_type: '999' }])), /不支持的卡池/);
  assert.throws(() => importRecords(archive('genshin', [{ ...giRaw, uigf_gacha_type: '200' }])), /不一致/);
  assert.throws(() => importRecords(archive('genshin', [{ ...giRaw, time: '2024-02-30 00:00:00' }])), /无效日期/);
  assert.throws(() => importRecords(archive('genshin', [{ ...giRaw, rank_type: 'invalid', item_id: '99999999', name: '未知新物品' }])), /星级/);
  assert.throws(() => importRecords(archive('genshin', [{ ...giRaw, uid: '200000001' }])), /UID 与/);
  assert.throws(() => importRecords(archive('starrail', [{ ...srRaw, gacha_id: undefined }])), /gacha_id/);
  assert.throws(() => importRecords(archive('genshin', [giRaw], 'v5.0')), /尚不支持/);
  assert.throws(() => importRecords(JSON.stringify({ info: { version: 'v4.2' }, hk4e: [{ uid: '100000001', list: [giRaw] }] })), /timezone/);
});

test('BigInt sorting correctly separates consecutive IDs beyond safe integer precision', () => {
  const earlier = record({ id: '1700000000000000001' });
  const later = record({ id: '1700000000000000002' });
  assert.equal(Number(earlier.id), Number(later.id));
  assert.equal(compareRecords(earlier, later), -1);
  assert.deepEqual(mergeAccounts([], [account([later, earlier])])[0].records.map(row => row.id), [earlier.id, later.id]);
  assert.equal(compareRecords(record({ id: '9' }), record({ id: '10' })), -1);
});

test('merges updates without duplicate pulls, preserves manual evidence and separates game/UID', () => {
  const original = account([record({ isUp: false })]);
  const updated = account([record({ name: '更新名称' })]);
  const otherUid = account([record({ uid: '200000001' })], { uid: '200000001' });
  const otherGame = account([record({ game: 'starrail', gachaType: '11', gachaId: '1' })], { game: 'starrail' });
  const merged = mergeAccounts([original], [updated, otherUid, otherGame]);
  assert.equal(merged.length, 3);
  assert.equal(merged[0].records.length, 1);
  assert.equal(merged[0].records[0].name, '更新名称');
  assert.equal(merged[0].records[0].isUp, false);
  assert.equal(original.records[0].name, '纳西妲');
  assert.equal(mergeAccounts(merged, [updated])[0].records.length, 1);
});

test('next guarantee follows the newest five-star across shared pools and ignores trailing lower ranks', () => {
  const category = categories('genshin')[0];
  const old = record({ id: '1700000000000000001', gachaType: '301', isUp: true });
  const latest = record({ id: '1700000000000000002', gachaType: '400', isUp: false });
  const trailing = record({ id: '1700000000000000003', rank: 3 });
  assert.equal(calculateStats([trailing, latest, old], category).nextGuarantee, 'large');
  assert.equal(calculateStats([old, { ...latest, isUp: true }, trailing], category).nextGuarantee, 'small');
  const unknown = { ...latest, isUp: undefined, itemId: '9999', time: '2026-10-14 12:00:00' };
  assert.equal(calculateStats([old, unknown, trailing], category).nextGuarantee, 'unknown');
  assert.equal(calculateStats([trailing], category).nextGuarantee, 'unknown');
  assert.equal(calculateStats([], category).nextGuarantee, 'unknown');
});

test('next guarantee remains independent by pool; standard and beginner have no UP guarantee', () => {
  for (const game of ['genshin', 'starrail'] as const) {
    for (const category of categories(game)) {
      const latest = record({ game, gachaType: category.types[0], isUp: false });
      const expected = category.kind === 'standard' || category.kind === 'beginner' ? null : category.kind === 'chronicled' ? 'unknown' : 'large';
      assert.equal(calculateStats([latest], category).nextGuarantee, expected);
      const unrelated = record({ game, id: '1700000000000000002', gachaType: game === 'genshin' ? '200' : '1', isUp: true });
      assert.equal(calculateStats([latest, unrelated], category).nextGuarantee, expected);
    }
  }
});

test('API normalization partitions all accounts and preserves all rarities', () => {
  const imported = fromApiRecords('genshin', [
    { ...giRaw, uid: '100000001' },
    { ...giRaw, id: '1700000000000000002', uid: '100000001', rank_type: '3', item_id: '11301', name: '冷刃', item_type: '武器' },
    { ...giRaw, uid: '700000002', rank_type: '4', item_id: '10000031', name: '菲谢尔' },
  ]);
  assert.equal(imported.length, 2);
  assert.deepEqual(imported[0].records.map(row => row.rank), [5, 3]);
  assert.equal(imported[1].timezone, 1);
  assert.deepEqual(fromApiRecords('genshin', []), []);
});

test('official API short language aliases normalize to valid UIGF locale codes', () => {
  const aliases = { en: 'en-us', de: 'de-de', es: 'es-es', fr: 'fr-fr', id: 'id-id', it: 'it-it', ja: 'ja-jp', ko: 'ko-kr', pt: 'pt-pt', ru: 'ru-ru', th: 'th-th', tr: 'tr-tr', vi: 'vi-vn', zh: 'zh-cn' };
  for (const [short, full] of Object.entries(aliases)) {
    const accounts = fromApiRecords('genshin', [{ ...giRaw, uid: '600000001', lang: short, name: 'Nahida' }]);
    assert.equal(accounts[0].lang, full);
    assert.equal(accounts[0].records[0].name, 'Nahida');
    const exported = exportRecords(accounts, 'global client test');
    assert.equal(JSON.parse(exported).hk4e[0].lang, full);
    assert.deepEqual(importRecords(exported), accounts);
  }
  assert.equal(fromApiRecords('genshin', [{ ...giRaw, uid: '800000001', lang: 'zh-tw' }])[0].lang, 'zh-tw');
  assert.equal(fromApiRecords('starrail', [{ ...srRaw, uid: '600000001', lang: 'en' }])[0].lang, 'en-us');
});

test('minimal records cannot erase a previously known pool ID, name or manual UP evidence', () => {
  const old = account([record({ game: 'starrail', gachaType: '11', gachaId: '3017', isUp: false })], { game: 'starrail' });
  const incoming = account([record({ game: 'starrail', gachaType: '11', gachaId: '', name: '未知物品 #10000073', itemType: '未知' })], { game: 'starrail' });
  const merged = mergeAccounts([old], [incoming])[0].records[0];
  assert.equal(merged.gachaId, '3017');
  assert.equal(merged.name, '纳西妲');
  assert.equal(merged.itemType, '角色');
  assert.equal(merged.isUp, false);
  // Legacy/API data with an unknown pool ID remains explicit and schema-compatible.
  const missing = account([record({ game: 'starrail', gachaType: '11' })], { game: 'starrail' });
  const exported = JSON.parse(exportRecords([missing], 'test'));
  assert.equal(exported.hkrpg[0].list[0].gacha_id, '');
  assert.equal(importRecords(JSON.stringify(exported))[0].records[0].gachaId, '');
});

test('301/400 share pity; oldest five-star is complete and included in interval average', () => {
  const ranks: (3 | 4 | 5)[] = [3, 4, 5, 3, 5, 3, 3];
  const records = ranks.map((rank, index) => record({ id: String(1700000000000000000n + BigInt(index)), rank, gachaType: index % 2 ? '400' : '301', isUp: index === 2 ? false : true }));
  const stats = calculateStats([...records].reverse(), categories('genshin')[0]);
  assert.equal(stats.total, 7);
  assert.equal(stats.fiveCount, 2);
  assert.equal(stats.fourCount, 1);
  assert.equal(stats.threeCount, 4);
  assert.equal(stats.currentPity, 2);
  assert.deepEqual(stats.fiveStars.map(pull => [pull.pity, pull.partial]), [[2, false], [3, false]]);
  assert.equal(stats.averagePity, 2.5);
  assert.equal(stats.lostCount, 1);
  assert.equal(stats.upCount, 1);
});

test('empty history has no average; one-five-star history includes its first interval and pools stay separate', () => {
  const category = categories('starrail')[0];
  assert.equal(calculateStats([], category).averagePity, null);
  const stats = calculateStats([record({ game: 'starrail', gachaType: '11' }), record({ game: 'starrail', id: '1700000000000000002', gachaType: '21' })], category);
  assert.equal(stats.total, 1);
  assert.equal(stats.fiveStars[0].partial, false);
  assert.equal(stats.averagePity, 1);
});

test('UP classification uses explicit or calibrated evidence only, never legacy item or date rules', () => {
  const category = categories('genshin')[0];
  assert.equal(classifyFiveStar(record({ isUp: true }), category), 'up');
  assert.equal(classifyFiveStar(record({ isUp: false }), category), 'lost');
  for (const itemId of ['10000003', '10000042', '10000102']) {
    for (const time of ['2021-02-20 12:00:00', '2024-01-01 12:00:00', '2025-08-19 18:00:00']) {
      assert.equal(classifyFiveStar(record({ itemId, time }), category, 8), 'unknown');
    }
  }
  assert.equal(classifyFiveStar(record({ game: 'starrail', gachaType: '11', itemId: '1101' }), categories('starrail')[0], 8), 'unknown');
  assert.equal(classifyFiveStar(record({ isUp: false, gachaType: '200' }), categories('genshin')[2]), 'standard');
});

test('fresh state is independent and unknown avatars fall back locally', () => {
  assert.equal(emptyState().accounts.length, 0);
  const first = emptyState(), second = emptyState();
  first.settings.gamePaths.genshin = 'changed';
  assert.equal(second.settings.gamePaths.genshin, '');
  assert.match(getAvatarUrl(record()), /^cw-item:genshin:character:/);
  assert.ok(getAvatarUrl(record({ itemId: 'unknown', name: '新角色' })).startsWith('data:image/svg+xml,'));
});
