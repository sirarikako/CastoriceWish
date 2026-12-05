import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateStats, categories, emptyState, mergeAccounts } from '../src/core';
import { autoCalibrate, undoCalibration } from '../src/core/calibration';
import { recordSignature } from '../src/core/bannerLibrary';
import { StatsCache } from '../src/core/statsCache';
import type { Account, GameId, WishRecord } from '../src/core/types';
import { syntheticRecords } from './helpers/performance-records';

test('every category matches previous calculation, record order, rank counts and guarantee for both games', () => {
  for (const game of ['genshin', 'starrail'] as const) {
    const records = syntheticRecords(game).reverse(); // intentionally unsorted archive
    const before = structuredClone(records);
    const cache = new StatsCache();
    const result = cache.get(game, '100000001', records, 8);
    assert.equal(result.totalFive, records.filter(r => r.rank === 5).length);
    for (const category of categories(game)) {
      const view = result.categories.get(category.id)!;
      assert.deepEqual(view.stats, calculateStats(records, category, 8));
      assert.deepEqual(view.newestRecords, records.filter(r => category.types.includes(r.gachaType)).reverse());
      for (const rank of ['3', '4', '5'] as const) assert.deepEqual(view.byRank[rank], view.newestRecords.filter(r => String(r.rank) === rank));
      assert.equal(view.fiveStarsById.size, view.stats.fiveCount);
      assert.equal([...view.occurrences.values()].reduce((sum, count) => sum + count, 0), view.stats.fiveCount);
    }
    for (let i = 0; i < 100; i++) assert.equal(cache.get(game, '100000001', records, 8), result);
    assert.equal(cache.metrics.calculations, categories(game).length);
    assert.deepEqual(records, before);
  }
});

test('pity, all rarities, average, five star intervals, UP/lost/unknown and guarantee keep exact values', () => {
  const rows = syntheticRecords('starrail', 7).map((r, i) => ({ ...r, gachaType: '11', rank: ([3, 4, 5, 3, 5, 5, 4] as const)[i], isUp: i === 2 ? true : i === 4 ? false : undefined }));
  const stats = new StatsCache().get('starrail', rows[0].uid, rows, 8).categories.get('character')!.stats;
  assert.deepEqual({ ...stats, fiveStars: stats.fiveStars.map(pull => [pull.pity, pull.status]) }, {
    total: 7, fiveCount: 3, fourCount: 2, threeCount: 2, currentPity: 1, fiveStars: [[1, 'unknown'], [2, 'lost'], [3, 'up']], averagePity: 2, upCount: 1, lostCount: 1, unknownCount: 1, nextGuarantee: 'unknown',
  });
});

test('imports, deletions, manual UP edits, calibration and undo invalidate by immutable record reference', () => {
  const cache = new StatsCache();
  let account: Account = { game: 'starrail', uid: '100000001', timezone: 8, lang: 'zh-cn', records: syntheticRecords('starrail', 60) };
  let previous = cache.get(account.game, account.uid, account.records, account.timezone);
  const verify = (next: Account) => {
    const view = cache.get(next.game, next.uid, next.records, next.timezone);
    assert.notEqual(view, previous);
    for (const category of categories(next.game)) assert.deepEqual(view.categories.get(category.id)!.stats, calculateStats(next.records, category, next.timezone));
    previous = view; account = next;
  };
  verify(mergeAccounts([account], [{ ...account, records: syntheticRecords('starrail', 70) }])[0]);
  verify({ ...account, records: account.records.filter((_, i) => i !== 1) });
  verify({ ...account, records: account.records.map((r, i) => i === 0 ? { ...r, isUp: false } : r) });
  const state = autoCalibrate({ ...emptyState(), accounts: [account] });
  verify(state.accounts[0]);
  verify(undoCalibration(state).state.accounts[0]);
});

test('game, UID and timezone are isolated, settings edits hit, and stale automatic evidence is never reused', () => {
  const rows = syntheticRecords('starrail', 1).map(r => ({ ...r, isUp: undefined, gachaType: '11' }));
  rows[0].autoUp = { signature: recordSignature(rows[0], 8), status: 'lost', reason: '合成', bannerId: 'test', bannerName: '测试', sourceUrl: 'https://example.invalid', checkedAt: '' };
  const cache = new StatsCache();
  const a = cache.get('starrail', 'A', rows, 8);
  assert.equal(a.categories.get('character')!.stats.nextGuarantee, 'large');
  assert.equal(cache.get('starrail', 'A', rows, 8), a);
  assert.notEqual(cache.get('starrail', 'B', rows, 8), a);
  assert.notEqual(cache.get('genshin', 'A', rows, 8), a);
  assert.equal(cache.get('starrail', 'A', rows, -5).categories.get('character')!.stats.nextGuarantee, 'unknown');
  assert.equal(cache.get('starrail', 'A', rows, 8), a);
});

test('未知星级保留在全部记录中，打断保底区间且不进入平均值', () => {
  const rows = syntheticRecords('starrail', 5).map((row, i) => ({
    ...row, gachaType: '11', rank: ([3, null, 4, 5, null] as const)[i], isUp: true,
  }));
  const view = new StatsCache().get('starrail', rows[0].uid, rows).categories.get('character')!;
  assert.equal(view.byRank.all.length, 5);
  assert.deepEqual([view.stats.threeCount, view.stats.fourCount, view.stats.fiveCount], [1, 1, 1]);
  assert.equal(view.stats.averagePity, null);
  assert.ok(view.stats.fiveStars[0].partial);
  assert.equal(view.stats.fiveStars[0].pity, 2);
  assert.equal(view.stats.currentPity, 0);
  assert.equal(view.stats.currentPityPartial, true);
  assert.equal(view.stats.nextGuarantee, 'unknown');
});
