import assert from 'node:assert/strict';
import test from 'node:test';
import { categories, classifyFiveStar, emptyState, mergeAccounts, exportRecords, importRecords } from '../src/core';
import { EMPTY_LIBRARY, bannerConflicts, bannerDateRange, matchBanner, validateBanner } from '../src/core/bannerLibrary';
import { applyCalibration, calibrationPreview, undoCalibration } from '../src/core/calibration';
import { validateLoadedState } from '../src/storage';
import type { HistoryBanner, WishRecord } from '../src/core/types';
const sample: HistoryBanner = { id: 'manual:test', game: 'starrail', name: '测试黄泉池', gachaType: '11', gachaId: '', region: 'cn', timezone: 8,
  start: '2026-10-01 12:00:00', end: '2026-10-21 14:59:59', precision: 'exact', complete: true, enabled: true,
  up5: [{ id: '1308', name: '黄泉' }], source: 'manual', sourceUrl: '', updatedAt: '2026-10-12', notes: '' };
const record = (patch: Partial<WishRecord> = {}): WishRecord => ({ id: '100', game: 'starrail', uid: '100000001', gachaType: '11', itemId: '1308', name: '黄泉', itemType: '角色', rank: 5, time: '2026-10-12 12:00:00', ...patch });

test('banner overview excludes open-ended and invalid dates and takes the latest valid end', () => {
  const permanent = { ...sample, start: '2020-09-15 00:00:00', end: '9999-12-31 23:59:59', openEnded: true };
  const invalid = { ...sample, start: 'not a date', end: '2026-02-30 00:00:00' };
  const nullEnd = { ...sample, end: null } as unknown as HistoryBanner;
  const later = { ...sample, end: '2026-11-10 14:59:59' };
  const rows = [permanent, later, invalid, sample, nullEnd];
  const before = structuredClone(rows);
  assert.deepEqual(bannerDateRange(rows), { start: '2020-09-15', end: '2026-11-10' });
  assert.deepEqual(rows, before);
  assert.deepEqual(bannerDateRange([permanent]), { start: '2020-09-15', end: undefined });
  assert.deepEqual(bannerDateRange([invalid]), { start: undefined, end: undefined });
  assert.deepEqual(bannerDateRange([]), { start: undefined, end: undefined });
});

function stateWithRecords(records = [record(), record({ id: '101', itemId: '1101', name: '布洛妮娅' })]) {
  return { ...emptyState(), accounts: [{ game: 'starrail' as const, uid: '100000001', timezone: 8, lang: 'zh-cn', records }], bannerLibrary: { ...EMPTY_LIBRARY, manual: [sample] } };
}

test('exact boundaries, timezone, UID, enabled flag and only five-star matching', () => {
  assert.equal(matchBanner(record(), 8, [sample]).status, 'up');
  assert.equal(matchBanner(record({ itemId: '1101' }), 8, [sample]).status, 'lost');
  for (const time of [sample.start, sample.end]) assert.equal(matchBanner(record({ time }), 8, [sample]).status, 'up');
  for (const time of ['2026-10-01 11:59:59', '2026-10-21 15:00:00']) assert.equal(matchBanner(record({ time }), 8, [sample]).status, 'unknown');
  for (const rank of [3, 4] as const) assert.equal(matchBanner(record({ rank }), 8, [sample]).status, 'unknown');
  assert.equal(matchBanner(record(), 1, [sample]).status, 'unknown');
  assert.equal(matchBanner(record({ uid: '700000001' }), 8, [sample]).status, 'unknown');
  assert.equal(matchBanner(record({ uid: '1000000001' }), 8, [sample]).status, 'unknown');
  assert.equal(matchBanner(record(), 8, [{ ...sample, enabled: false }]).status, 'unknown');
});
test('Genshin 3-prefix official UIDs calibrate both character pools and weapons without changing other games', () => {
  for (const gachaType of ['301', '400', '302']) {
    const banner = { ...sample, game: 'genshin' as const, gachaType, region: 'cn_official' as const };
    const pull = record({ game: 'genshin', uid: '300000001', gachaType });
    assert.equal(matchBanner(pull, 8, [banner]).status, 'up');
    assert.equal(matchBanner({ ...pull, itemId: '99999' }, 8, [banner]).status, 'lost');
    assert.equal(matchBanner(pull, 1, [banner]).status, 'unknown');
    assert.equal(matchBanner({ ...pull, uid: '30000001' }, 8, [banner]).status, 'unknown');
  }
  assert.equal(matchBanner(record({ uid: '300000001' }), 8, [sample]).status, 'unknown');
  for (const [uid, region, timezone] of [['100000001', 'cn_official', 8], ['200000001', 'cn_official', 8], ['500000001', 'cn_channel', 8], ['600000001', 'america', -5], ['700000001', 'europe', 1], ['800000001', 'asia', 8], ['900000001', 'cht', 8]] as const) {
    for (const gachaType of ['11', '12', '21', '22']) {
      assert.equal(matchBanner(record({ uid, gachaType }), timezone, [{ ...sample, gachaType, region, timezone }]).status, 'up');
    }
  }
});
test('parallel banners match item, time and pool type regardless of the game pool ID', () => {
  const first = { ...sample, gachaId: '1001' };
  const second = { ...sample, id: 'manual:second', gachaId: '1002', up5: [{ id: '1310', name: '流萤' }] };
  assert.equal(matchBanner(record(), 8, [first, second]).status, 'up');
  assert.equal(matchBanner(record({ gachaId: '1001' }), 8, [first, second]).status, 'up');
  assert.equal(matchBanner(record({ gachaId: '1002' }), 8, [first, second]).status, 'up');
  assert.equal(matchBanner(record({ gachaId: '9999' }), 8, [first, second]).status, 'up');
  assert.equal(matchBanner(record({ itemId: '1101' }), 8, [first, second]).status, 'lost');
  assert.equal(bannerConflicts([sample, { ...sample, id: 'other' }]).size, 2);
});
test('known featured items can determine UP in incomplete lists, while missing evidence stays unknown', () => {
  assert.equal(matchBanner(record(), 8, [{ ...sample, complete: false }]).status, 'up');
  assert.equal(matchBanner(record({ itemId: '1101' }), 8, [{ ...sample, complete: false }]).status, 'unknown');
  assert.equal(matchBanner(record(), 8, [{ ...sample, complete: false, precision: 'date', region: 'unknown', timezone: null }]).status, 'unknown');
  assert.equal(matchBanner(record({ game: 'genshin', gachaType: '500' }), 8, []).status, 'unknown');
});
test('calibration updates only five-star event records and preserves explicit imported/manual evidence', () => {
  const state = stateWithRecords([record(), record({ id: '101', rank: 4 }), record({ id: '102', rank: 3 }), record({ id: '103', isUp: false }), record({ id: '104', gachaType: '1' })]);
  const preview = calibrationPreview(state, { account: 'all', mode: 'all' });
  assert.equal(preview.length, 2);
  const updated = applyCalibration(state, preview);
  assert.equal(updated.calibrationBackup?.entries.length, 1);
  assert.equal(classifyFiveStar(updated.accounts[0].records[0], categories('starrail')[0], 8), 'up');
  assert.deepEqual(updated.accounts[0].records.slice(1), state.accounts[0].records.slice(1));
  assert.equal(state.accounts[0].records[0].autoUp, undefined);
});
test('unknown-only mode, selected-account scope and idempotent recalibration', () => {
  const state = stateWithRecords();
  const updated = applyCalibration(state, calibrationPreview(state, { account: 'all', mode: 'all' }));
  assert.equal(calibrationPreview(updated, { account: 'all', mode: 'unknown' }).filter(row => row.update).length, 0);
  assert.equal(calibrationPreview(updated, { account: 'all', mode: 'all' }).filter(row => row.update).length, 0);
  assert.equal(calibrationPreview(state, { account: 'genshin:100000001', mode: 'all' }).length, 0);
});
test('recalibration clears obsolete evidence to unknown while manual evidence still wins', () => {
  const state = stateWithRecords();
  const updated = applyCalibration(state, calibrationPreview(state, { account: 'all', mode: 'all' }));
  updated.bannerLibrary = EMPTY_LIBRARY;
  const cleared = applyCalibration(updated, calibrationPreview(updated, { account: 'all', mode: 'all' }));
  assert.equal(classifyFiveStar(cleared.accounts[0].records[0], categories('starrail')[0], 8), 'unknown');
  assert.equal(classifyFiveStar({ ...cleared.accounts[0].records[0], isUp: true }, categories('starrail')[0], 8), 'up');
});
test('stale previews cannot overwrite edited records or newly supplied manual evidence', () => {
  const state = stateWithRecords();
  const preview = calibrationPreview(state, { account: 'all', mode: 'all' });
  const changed = structuredClone(state);
  changed.accounts[0].records[0].isUp = false;
  changed.accounts[0].records[1].time = '2026-10-25 12:00:00';
  assert.equal(applyCalibration(changed, preview), changed);
});
test('JSON persistence and reload preserve calibration evidence and durable undo', () => {
  const original = stateWithRecords();
  const calibrated = applyCalibration(original, calibrationPreview(original, { account: 'all', mode: 'all' }));
  const reloaded = validateLoadedState(JSON.parse(JSON.stringify(calibrated)));
  assert.deepEqual(reloaded.bannerLibrary, original.bannerLibrary);
  assert.equal(reloaded.accounts[0].records[0].autoUp?.status, 'up');
  const undone = undoCalibration(reloaded);
  assert.equal(undone.restored, 2);
  assert.deepEqual(undone.state.accounts, original.accounts);
});
test('undo keeps later manual edits and newly imported records', () => {
  const state = stateWithRecords();
  const updated = applyCalibration(state, calibrationPreview(state, { account: 'all', mode: 'all' }));
  updated.accounts[0].records[0].isUp = false;
  updated.accounts[0].records.push(record({ id: '105' }));
  const result = undoCalibration(updated);
  assert.equal(result.restored, 1); assert.equal(result.skipped, 1);
  assert.equal(result.state.accounts[0].records[0].isUp, false);
  assert.equal(result.state.accounts[0].records.length, 3);
});
test('sync preserves automatic evidence, changed record signatures invalidate it', () => {
  const state = stateWithRecords();
  const updated = applyCalibration(state, calibrationPreview(state, { account: 'all', mode: 'all' }));
  const merged = mergeAccounts(updated.accounts, state.accounts);
  assert.equal(merged[0].records[0].autoUp?.status, 'up');
  assert.equal(classifyFiveStar({ ...merged[0].records[0], time: '2026-11-01 12:00:00' }, categories('starrail')[0], 8), 'unknown');
});
test('internal banner validation rejects invalid fields and strips unrelated fields', () => {
  assert.throws(() => validateBanner({ ...sample, start: '2026-02-30 12:00:00' }));
  assert.throws(() => validateBanner({ ...sample, end: sample.start }));
  assert.throws(() => validateBanner({ ...sample, sourceUrl: 'https://example.com/?authkey=secret' }));
  assert.throws(() => validateBanner({ ...sample, precision: 'date' }));
  assert.throws(() => validateBanner({ ...sample, up5: [] }));
  assert.deepEqual(validateBanner({ ...sample, arbitrary: 'secret' }), sample);
});
test('standard UIGF omits automatic evidence while merging preserves local evidence and pool IDs', () => {
  const state = stateWithRecords([record({ gachaId: '1001', count: '1' })]);
  const updated = applyCalibration(state, calibrationPreview(state, { account: 'all', mode: 'all' }));
  const restored = importRecords(exportRecords(updated.accounts, 'test'));
  assert.equal(restored[0].records[0].autoUp, undefined);
  assert.deepEqual(mergeAccounts(updated.accounts, restored), updated.accounts);
  assert.equal(restored[0].records[0].isUp, undefined);
  const gi = { ...restored[0], game: 'genshin' as const, records: [record({ game: 'genshin', gachaType: '301', itemId: '10000102', gachaId: '202601', count: '1' })] };
  const imported = importRecords(exportRecords([gi], 'test'));
  assert.equal(imported[0].records[0].gachaId, undefined);
  assert.equal(gi.records[0].gachaId, '202601');
  assert.equal(mergeAccounts([gi], imported)[0].records[0].gachaId, '202601');
});
