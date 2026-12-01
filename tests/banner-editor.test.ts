import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import JSZip from 'jszip';
import fixture from './fixtures/banner-data-v1.json';
import history from './fixtures/public-banner-history.json';
import { emptyState } from '../src/core';
import { EMPTY_LIBRARY, effectiveBanners, matchBanner, mergeManualBanners } from '../src/core/bannerLibrary';
import { applyPublicUpdate, cachedBannerHashes, parsePublicData, validateManifest } from '../src/core/bannerPublic';
import { exportPublicBundle, newPublicBanner, publicBundleFiles, publicDatasets, savePublicRevision } from '../src/core/bannerEditor';
import { validatePublicDataset } from '../src/core/banner-public-schema.mjs';
import { exportBannerData, importBannerData } from '../src/core/bannerSpreadsheet';
import { validateLoadedState } from '../src/storage';
import type { BannerLibrary, HistoryBanner, PublicBanner } from '../src/core/types';

const url = 'https://example.com/public/v1/manifest.json';
const original = fixture.banners[0] as PublicBanner;
const network = () => parsePublicData(fixture, 'genshin', 1, url);
const library = (): BannerLibrary => ({ ...EMPTY_LIBRARY, network: network(), publicCache: { genshin: { manifestUrl: url, sha256: 'a'.repeat(64) } } });
const buffer = (bytes: Uint8Array) => bytes.slice().buffer;

test('public metadata survives network projection, archive reload and both spreadsheet formats without losing optional fields', async () => {
  const rows = network();
  assert.equal(rows[1].start, '2026-10-01 10:00:00');
  assert.equal(rows[1].end, '2026-10-21 17:59:59');
  for (const row of rows) assert.deepEqual(row.publicData, original);
  const state = emptyState(); state.bannerLibrary = library();
  assert.deepEqual(validateLoadedState(JSON.parse(JSON.stringify(state))).bannerLibrary, state.bannerLibrary);
  for (const format of ['csv', 'xlsx'] as const) {
    const imported = await importBannerData(buffer(await exportBannerData(rows, format)), `backup.${format}`);
    assert.deepEqual(imported, rows.map(row => ({ ...row, source: 'manual' })));
  }
});
test('new banners require an assigned internal ID and never generate official IDs', () => {
  for (const game of ['genshin', 'starrail'] as const) {
    const fresh = newPublicBanner(game);
    assert.equal(fresh.id, ''); assert.equal(fresh.gachaIds, undefined); assert.equal(fresh.gachaTypes.raw, null);
    assert.throws(() => savePublicRevision(library(), game, fresh), /Schema/);
  }
});

test('latest Schema permits open-ended Star Rail collaborations while other event pools require an end', () => {
  for (const poolType of ['collab_character', 'collab_light_cone', 'character_event', 'light_cone_event']) {
    const lightCone = poolType.includes('light_cone');
    const raw = ({ collab_character: '21', collab_light_cone: '22', character_event: '11', light_cone_event: '12' } as Record<string, string>)[poolType];
    const banner: PublicBanner = { ...original, id: 'hsr-100003', category: lightCone ? 'light_cone' : 'character', poolType,
      gachaTypes: { raw: [raw], uigf: [raw] }, featured: { fiveStar: null, fourStar: null }, regions: [{ server: 'cn_official', startAt: '2026-10-01T10:00:00+08:00', endAt: null }] };
    const data = { schemaVersion: 1, game: 'starrail', generatedAt: fixture.generatedAt, banners: [banner] };
    if (poolType.startsWith('collab_')) {
      validatePublicDataset(data);
      const rows = parsePublicData(data, 'starrail', 1, url);
      assert.equal(rows[0].openEnded, true);
      const state = emptyState(); state.bannerLibrary = { ...EMPTY_LIBRARY, network: rows };
      assert.equal(validateLoadedState(state).bannerLibrary?.network[0].publicData?.regions[0].endAt, null);
      assert.equal(publicDatasets(state.bannerLibrary)[0].banners[0].regions[0].endAt, null);
    } else assert.throws(() => validatePublicDataset(data), /Schema/);
    banner.regions[0].endAt = banner.regions[0].startAt;
    assert.throws(() => validatePublicDataset(data), /结束时刻/);
    banner.regions[0].endAt = '2026-10-02T10:00:00+08:00';
    validatePublicDataset(data);
  }
});
test('whole-banner revisions remove deleted servers, retain stable IDs and survive later upstream updates', () => {
  const initial = library();
  const edited = { ...original, names: { ...original.names, 'zh-CN': '修订情报' }, regions: original.regions.slice(0, 1), featured: { ...original.featured, fourStar: [] } };
  const saved = savePublicRevision(initial, 'genshin', edited, initial.network[1]);
  assert.equal(initial.manual.length, 0);
  assert.equal(effectiveBanners(saved).length, 1);
  assert.equal(effectiveBanners(saved)[0].name, '修订情报');
  assert.deepEqual(publicDatasets(saved)[0].banners, [edited]);
  const manifest = validateManifest({ schemaVersion: 1, generatedAt: fixture.generatedAt, games: { genshin: { path: 'genshin.json', sha256: 'b'.repeat(64), bannerCount: 1 } } });
  const updated = applyPublicUpdate(saved, { game: 'genshin', data: fixture, sha256: 'b'.repeat(64) }, manifest, url, fixture.generatedAt);
  assert.deepEqual(publicDatasets(updated)[0].banners, [edited]);
  assert.equal(effectiveBanners(updated).length, 1);
  assert.equal(effectiveBanners({ ...updated, manual: [] }).length, 2);
});
test('existing IDs are immutable; collisions reject atomically and repeat saves do not accumulate rows', () => {
  const initial = library();
  const changed = { ...original, id: 'gi-000043' };
  assert.throws(() => savePublicRevision(initial, 'genshin', changed, initial.network[0]), /内部 ID 不可修改/);
  const first = savePublicRevision(initial, 'genshin', original, initial.network[0]);
  const again = savePublicRevision(first, 'genshin', { ...original, phase: 3 }, first.manual[0]);
  assert.equal(again.manual.length, 2); assert.equal(effectiveBanners(again).length, 2);
  assert.equal(again.manual[0].revisionOf, 'v1:gi-000042');
  assert.throws(() => savePublicRevision(again, 'genshin', { ...original }), /ID 已存在/);
  assert.deepEqual(initial, library());
});
test('Schema JSON imports replace an entire group including removed servers and reject invalid files before applying', async () => {
  const initial = savePublicRevision(library(), 'genshin', original, network()[0]);
  const imported = await importBannerData(buffer(new TextEncoder().encode(JSON.stringify({ ...fixture, banners: [{ ...original, regions: original.regions.slice(0, 1) }] }))), 'genshin.json');
  const saved = mergeManualBanners(initial, imported);
  assert.equal(saved.manual.length, 1); assert.equal(effectiveBanners(saved).length, 1);
  await assert.rejects(importBannerData(buffer(new TextEncoder().encode(JSON.stringify({ ...fixture, banners: [{ ...original, phase: 10 }] }))), 'genshin.json'), /Schema/);
  assert.equal(initial.manual.length, 2);
});
test('public/v1 ZIP has real byte hashes, counts and exact lossless game files consumable by the update pipeline', async () => {
  const files = await publicBundleFiles(library());
  const manifest = validateManifest(JSON.parse(files['manifest.json']));
  assert.equal(manifest.games.genshin!.sha256, createHash('sha256').update(files['genshin.json']).digest('hex'));
  assert.equal(manifest.games.genshin!.bannerCount, 1);
  assert.deepEqual(JSON.parse(files['genshin.json']).banners, [original]);
  const zip = await JSZip.loadAsync(await exportPublicBundle(library()));
  const archiveFiles = await Promise.all(Object.keys(zip.files).map(name => zip.file(name)!.async('string')));
  assert.equal(archiveFiles.length, 2);
  const zippedManifest = validateManifest(JSON.parse(await zip.file('manifest.json')!.async('string')));
  const text = await zip.file('genshin.json')!.async('string');
  assert.equal(createHash('sha256').update(text).digest('hex'), zippedManifest.games.genshin!.sha256);
  const updated = applyPublicUpdate(EMPTY_LIBRARY, { game: 'genshin', sha256: zippedManifest.games.genshin!.sha256, data: JSON.parse(text) }, zippedManifest, url, fixture.generatedAt);
  assert.deepEqual(updated.network.map(row => row.publicData), [original, original]);
});
test('both games export valid v1 JSON in ZIP and reimport every server and official ID as local revisions', async () => {
  const initial = { ...EMPTY_LIBRARY, network: history as HistoryBanner[] };
  const zip = await JSZip.loadAsync(await exportPublicBundle(initial));
  assert.deepEqual(Object.keys(zip.files).sort(), ['genshin.json', 'manifest.json', 'starrail.json']);
  const manifest = validateManifest(JSON.parse(await zip.file('manifest.json')!.async('string')));
  let restored = EMPTY_LIBRARY;
  for (const game of ['genshin', 'starrail'] as const) {
    const bytes = await zip.file(`${game}.json`)!.async('uint8array');
    assert.equal(createHash('sha256').update(bytes).digest('hex'), manifest.games[game]!.sha256);
    const data = validatePublicDataset(JSON.parse(new TextDecoder().decode(bytes)));
    assert.equal(data.game, game);
    assert.equal(data.banners.length, manifest.games[game]!.bannerCount);
    restored = mergeManualBanners(restored, await importBannerData(buffer(bytes), `${game}.json`));
  }
  assert.equal(restored.manual.length, history.length);
  assert.deepEqual(restored.manual.map(row => [row.id, row.publicData]), history.map(row => [row.id, row.publicData]));
  assert.ok(restored.manual.every(row => row.revisionOf === `v1:${row.publicData!.id}`));
});
test('null, empty and populated lists plus chronicled variant and fate limit keep their distinct meanings', () => {
  for (const fiveStar of [null, [], original.featured.fiveStar]) {
    const banner = { ...original, category: 'chronicled', poolType: 'chronicled', variant: 'special_recollection', fatePointLimit: 1, gachaTypes: { raw: null, uigf: ['500'] }, featured: { fiveStar, fourStar: null } };
    const saved = savePublicRevision(library(), 'genshin', banner, network()[0]);
    assert.deepEqual(publicDatasets(saved)[0].banners[0], banner);
    assert.equal(matchBanner({ id: '1', game: 'genshin', uid: '100000001', itemId: '10000022', name: '合成', itemType: '角色', rank: 5, time: '2026-10-05 12:00:00', gachaType: '500' }, 8, effectiveBanners(saved)).status, fiveStar?.length ? 'up' : 'unknown');
  }
});
test('Star Rail metadata preserves multiple official IDs and rejects invented cross-game fields', () => {
  const starrail = { ...original, id: 'hsr-000001', category: 'light_cone', poolType: 'collab_light_cone', gachaTypes: { raw: ['22'], uigf: ['22'] }, gachaIds: ['5001', '5002'], featured: { fiveStar: [{ itemId: '23001', type: 'light_cone' as const, names: { 'zh-CN': '合成光锥' } }], fourStar: null } };
  const saved = savePublicRevision(EMPTY_LIBRARY, 'starrail', starrail);
  assert.equal(saved.manual.length, 4);
  assert.deepEqual(publicDatasets(saved)[0].banners[0], starrail);
  for (const patch of [{ variant: 'chronicled' }, { fatePointLimit: null }, { gachaIds: ['fake'] }, { featured: { ...starrail.featured, fiveStar: [{ ...starrail.featured.fiveStar[0], type: 'weapon' }] } }]) assert.throws(() => validatePublicDataset({ ...fixture, game: 'starrail', banners: [{ ...starrail, ...patch }] }));
});
test('old caches refresh once to recover full metadata; full caches remain bound to their source', () => {
  const state = emptyState(); state.bannerLibrary = library();
  assert.deepEqual(cachedBannerHashes(state, url), { genshin: 'a'.repeat(64) });
  delete state.bannerLibrary.network[1].publicData;
  assert.deepEqual(cachedBannerHashes(state, url), {});
});
test('v1 group saves retain multiple Star Rail gacha IDs, local notes and each server enabled flag', () => {
  const data = { ...fixture, game: 'starrail', banners: [{ ...original, id: 'hsr-000042', poolType: 'character_event', gachaTypes: { raw: null, uigf: ['11'] }, gachaIds: ['2001', '2002'] }] };
  const rows = parsePublicData(data, 'starrail', 1, url);
  const initial = { ...EMPTY_LIBRARY, network: rows, manual: rows.map((row, index) => ({ ...row, source: 'manual' as const, revisionOf: 'v1:hsr-000042', notes: index === 0 ? '需要保留的人工备注' : row.notes, enabled: index !== 0 })) };
  const edited = { ...data.banners[0], names: { ...original.names, 'zh-CN': '完整 v1 修订' } };
  const saved = savePublicRevision(initial, 'starrail', edited, initial.manual[0]);
  assert.equal(saved.manual.length, 4);
  assert.equal(saved.manual.find(row => row.id === rows[0].id)!.enabled, false);
  assert.ok(saved.manual.filter(row => row.id !== rows[0].id).every(row => row.enabled));
  assert.equal(saved.manual[0].notes, initial.manual[0].notes);
  assert.deepEqual(publicDatasets(saved)[0].banners, [edited]);
});
test('spreadsheets cannot silently diverge simplified fields from publishable Schema metadata', async () => {
  const csv = new TextDecoder().decode(await exportBannerData(network(), 'csv')).replace('"合成完整卡池"', '"仅修改简化名称"');
  await assert.rejects(importBannerData(buffer(new TextEncoder().encode(csv)), 'edited.csv'), /完整情报 JSON 不一致/);
});
