import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import fixture from './fixtures/banner-data-v1.json';
import { emptyState, categories, calculateStats, mergeAccounts } from '../src/core';
import { autoCalibrate, undoCalibration } from '../src/core/calibration';
import { applyPublicUpdate, cachedBannerHashes, validateManifest } from '../src/core/bannerPublic';
import { applyBannerRefresh, decodeBuiltinSnapshot, loadBuiltinBanners, prepareBannerRefresh } from '../src/core/bannerRefresh';
import { EMPTY_LIBRARY, effectiveBanners } from '../src/core/bannerLibrary';
import { validateLoadedState } from '../src/storage';
import { fetchBannerSnapshot } from '../scripts/bundle-banner-data.mjs';
import type { AppState, GameId, WishRecord } from '../src/core/types';

const url = 'http://127.0.0.1:12345/public/v1/manifest.json';
const generatedAt = '2026-10-16T18:00:00+08:00';
function bundle(at = generatedAt) {
  const gi = { ...structuredClone(fixture), generatedAt: at };
  const sr = { ...structuredClone(fixture), game: 'starrail', generatedAt: at, banners: [{ ...structuredClone(fixture.banners[0]), id: 'hsr-000042', poolType: 'character_event', gachaTypes: { raw: ['11'], uigf: ['11'] }, gachaIds: ['2001'] }] };
  const files = { genshin: JSON.stringify(gi), starrail: JSON.stringify(sr) };
  const games = Object.fromEntries(Object.entries(files).map(([game, raw]) => [game, { path: `${game}.json`, sha256: createHash('sha256').update(raw).digest('hex'), bannerCount: 1 }]));
  return { manifestUrl: url, manifest: validateManifest({ schemaVersion: 1, generatedAt: at, games }), files };
}
const record = (patch: Partial<WishRecord> = {}): WishRecord => ({ id: '1', game: 'genshin', uid: '100000001', rank: 5, itemId: '10000022', name: '合成五星', itemType: '角色', gachaType: '400', time: '2026-10-12 12:00:00', ...patch });
function state(): AppState {
  return { ...emptyState(), accounts: [{ game: 'genshin', uid: '100000001', lang: 'zh-cn', timezone: 8, records: [record()] }] };
}
async function installed(at = generatedAt) {
  const backup = await decodeBuiltinSnapshot(bundle(at));
  let library = EMPTY_LIBRARY;
  for (const update of backup.updates) library = applyPublicUpdate(library, update, backup.manifest, url, at);
  return { ...state(), bannerLibrary: library };
}
const offline = { async fetchBannerUpdates() { throw new Error('模拟离线'); } };
test('offline fallback selects missing or older local snapshots and preserves equal/newer snapshots per game', async () => {
  const fallback = await decodeBuiltinSnapshot(bundle());
  for (const [at, expected] of [[undefined, 2], ['2026-10-15T18:00:00+08:00', 2], [generatedAt, 0], ['2026-10-17T18:00:00+08:00', 0]] as const) {
    const original = at ? await installed(at) : state();
    const plan = await prepareBannerRefresh(original, offline, async () => fallback);
    const applied = applyBannerRefresh(original, plan);
    assert.equal(applied.fallbackGames.length, expected);
    assert.equal(applied.state.accounts[0].records[0].autoUp?.status, 'up');
    assert.deepEqual(validateLoadedState(applied.state), applied.state);
    assert.equal(applied.state.bannerLibrary?.publicCache?.genshin?.manifest?.generatedAt, expected ? generatedAt : at);
  }
});
test('automatic calibration refreshes UP/lost statistics and guarantees, retains manual evidence and is idempotent', async () => {
  let current = await installed();
  current.accounts[0].records.push(record({ id: '2', itemId: '10000003', time: '2026-10-13 12:00:00' }), record({ id: '3', isUp: true, itemId: '10000003', time: '2026-10-14 12:00:00' }));
  current = autoCalibrate(current);
  let stats = calculateStats(current.accounts[0].records, categories('genshin')[0], 8);
  assert.deepEqual([stats.upCount, stats.lostCount, stats.unknownCount, stats.nextGuarantee], [2, 1, 0, 'small']);
  assert.equal(current.accounts[0].records[2].autoUp, undefined);
  assert.equal(autoCalibrate(current), current);
  const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, sorted(item)])) : value;
  const reloaded = validateLoadedState(sorted(current));
  assert.equal(autoCalibrate(reloaded), reloaded, 'Rust 保存改变 JSON 键顺序后，相同证据仍不改写检查时间和撤销快照');
  const merged = autoCalibrate({ ...current, accounts: mergeAccounts(current.accounts, [{ ...current.accounts[0], records: [record({ id: '3', isUp: false }), record({ id: '4', itemId: '10000003', time: '2026-10-15 12:00:00' })] }]) });
  assert.equal(merged.accounts[0].records.find(row => row.id === '3')?.isUp, true);
  stats = calculateStats(merged.accounts[0].records, categories('genshin')[0], 8);
  assert.equal(stats.nextGuarantee, 'large');
  assert.equal(undoCalibration(merged).restored, 1);
  const incomplete = autoCalibrate({ ...current, bannerLibrary: EMPTY_LIBRARY });
  assert.equal(incomplete.accounts[0].records[0].autoUp?.status, 'unknown');
  assert.equal(incomplete.accounts[0].records[2].isUp, true);
});
test('Star Rail and parallel pools use featured membership while missing negative evidence stays unknown', async () => {
  const original = await installed();
  const sr = record({ game: 'starrail', gachaType: '11', gachaId: '2001' });
  original.accounts.push({ game: 'starrail', uid: sr.uid, lang: 'zh-cn', timezone: 8, records: [sr, { ...sr, id: '2', itemId: '1101' }] });
  let updated = autoCalibrate(original);
  assert.deepEqual(updated.accounts[1].records.map(row => row.autoUp?.status), ['up', 'lost']);
  assert.equal(calculateStats(updated.accounts[1].records, categories('starrail')[0], 8).nextGuarantee, 'large');
  updated.accounts[1].timezone = 1;
  updated = autoCalibrate(updated);
  assert.ok(updated.accounts[1].records.every(row => row.autoUp?.status === 'unknown'));
  const incomplete = structuredClone(original);
  incomplete.bannerLibrary.network = incomplete.bannerLibrary.network.map(row => ({ ...row, complete: false }));
  assert.deepEqual(autoCalibrate(incomplete).accounts.map(account => account.records.map(row => row.autoUp?.status)), [['up'], ['up', 'unknown']]);
  const conflict = structuredClone(original);
  const row = conflict.bannerLibrary.network[0];
  conflict.bannerLibrary.manual = [{ ...row, id: 'synthetic:conflict', publicData: undefined, source: 'manual' }];
  assert.equal(autoCalibrate(conflict).accounts[0].records[0].autoUp?.status, 'up');
});
test('unchanged game bytes persist the full newly fetched manifest without advancing a failed game', async () => {
  const original = await installed('2026-10-15T18:00:00+08:00');
  const manifest = structuredClone(original.bannerLibrary.publicCache!.genshin!.manifest!);
  manifest.generatedAt = generatedAt;
  manifest.games.starrail!.sha256 = 'f'.repeat(64);
  original.settings.bannerManifestUrl = url;
  const plan = await prepareBannerRefresh(original, { async fetchBannerUpdates() { return { manifest, updates: [], errors: ['星铁：模拟失败'], checkedAt: generatedAt }; } }, async () => await decodeBuiltinSnapshot(bundle('2026-10-14T18:00:00+08:00')));
  const applied = applyBannerRefresh(original, plan);
  assert.deepEqual(applied.state.bannerLibrary?.publicCache?.genshin?.manifest, manifest);
  assert.equal(applied.state.bannerLibrary?.publicCache?.starrail?.manifest?.generatedAt, '2026-10-15T18:00:00+08:00');
  assert.equal(applied.fallbackGames.length, 0);
});
test('invalid bundled hash or manifest never replaces a valid local snapshot', async () => {
  const bad = bundle(); bad.files.genshin += ' ';
  await assert.rejects(() => decodeBuiltinSnapshot(bad), /SHA-256/);
  const original = await installed();
  const plan = await prepareBannerRefresh(original, offline, () => decodeBuiltinSnapshot(bad));
  const applied = applyBannerRefresh(original, plan);
  assert.equal(applied.state.bannerLibrary, original.bannerLibrary);
  assert.equal(plan.errors.length, 2);
  const damaged = structuredClone(original);
  damaged.bannerLibrary.publicCache!.genshin!.manifest!.games.genshin!.sha256 = '0'.repeat(64);
  assert.throws(() => validateLoadedState(damaged), /manifest/);
});
test('fallback replacement retains local revisions, manually marked pulls and unrelated account metadata', async () => {
  const original = await installed('2026-10-15T18:00:00+08:00');
  const manual = { ...original.bannerLibrary.network[0], source: 'manual' as const, revisionOf: 'v1:gi-000042', enabled: false };
  original.bannerLibrary.manual = [manual]; original.accounts[0].records[0].isUp = false;
  original.accounts[0].updatedAt = '2026-10-14T00:00:00Z';
  const applied = applyBannerRefresh(original, await prepareBannerRefresh(original, offline, () => decodeBuiltinSnapshot(bundle()))).state;
  assert.deepEqual(applied.bannerLibrary?.manual, [manual]);
  assert.deepEqual(applied.accounts, original.accounts);
});
test('an empty library has no effective automatic rules', () => {
  assert.deepEqual(effectiveBanners(), []);
});
test('packaging fetches both manifest files, checks hashes, rejects corrupt/partial data, and embeds the verified actual snapshot', async () => {
  const value = bundle(); const requested: string[] = [];
  const fetcher = async (target: string | URL) => { const path = String(target).split('/').pop()!; requested.push(path); return new Response(path === 'manifest.json' ? JSON.stringify(value.manifest) : value.files[path.replace('.json', '') as GameId]); };
  const built = await fetchBannerSnapshot(url, fetcher);
  assert.deepEqual(requested, ['manifest.json', 'genshin.json', 'starrail.json']);
  assert.deepEqual(built.files, value.files);
  await assert.rejects(() => fetchBannerSnapshot(url, async () => new Response('failure', { status: 503 })), /503/);
  await assert.rejects(() => fetchBannerSnapshot(url, async target => new Response(String(target).endsWith('manifest.json') ? JSON.stringify(value.manifest) : '{}')), /SHA-256/);
  const actual = await loadBuiltinBanners();
  assert.deepEqual(actual.updates.map(row => row.game), ['genshin', 'starrail']);
});
