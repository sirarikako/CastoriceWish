import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyState } from '../src/core';
import { EMPTY_LIBRARY, bannerDateRange, effectiveBanners, matchBanner } from '../src/core/bannerLibrary';
import { applyPublicUpdate, cachedBannerHashes, checkPublicBanners, parsePublicData, validateManifest } from '../src/core/bannerPublic';
import { DEFAULT_BANNER_MANIFEST_URL, normalizeManifestUrl, resolveManifestUrl } from '../src/core/banner-source.mjs';
import { validateLoadedState } from '../src/storage';
import { exportBannerData, importBannerData } from '../src/core/bannerSpreadsheet';
import type { WishRecord } from '../src/core/types';

const url = 'https://example.com/public/v1/manifest.json';
const hash = 'a'.repeat(64);
const item = { itemId: '10000022', type: 'character', names: { 'zh-CN': '合成角色' } };
const banner = { id: 'gi-000001', gameVersion: '1.0', phase: 1, category: 'character', poolType: 'character_event', names: { 'zh-CN': '合成卡池' }, gachaTypes: { raw: null, uigf: ['301'] }, featured: { fiveStar: [item], fourStar: [] }, regions: [{ server: 'cn_official', startAt: '2026-10-01T10:00:00+08:00', endAt: '2026-10-21T18:00:00+08:00' }], sources: [{ provider: 'synthetic', url: 'https://example.com/evidence' }] };
const data = { schemaVersion: 1, game: 'genshin', generatedAt: '2026-10-15T20:00:00+08:00', banners: [banner] };
const manifest = { schemaVersion: 1, generatedAt: data.generatedAt, games: { genshin: { path: 'genshin.json', sha256: hash, bannerCount: 1 } } };
const record: WishRecord = { id: '1', game: 'genshin', uid: '100000001', gachaType: '301', itemId: item.itemId, name: '合成角色', itemType: '角色', rank: 5, time: '2026-10-12 12:00:00' };
test('only schemaVersion 1 is accepted in both manifest and game data', () => {
  for (const version of [undefined, null, 0, 2, '1']) {
    assert.throws(() => validateManifest({ ...manifest, schemaVersion: version }), /schemaVersion/);
    assert.throws(() => parsePublicData({ ...data, schemaVersion: version }, 'genshin', 1, url), /schemaVersion/);
  }
  assert.throws(() => validateManifest({ ...manifest, games: {} }));
  assert.throws(() => validateManifest({ ...manifest, games: { genshin: { ...manifest.games.genshin, path: '../private.json' } } }));
});
test('six independent servers convert real instants and exclude the end boundary', () => {
  const regions = ['cn_official', 'cn_channel', 'asia', 'europe', 'america', 'tw_hk_mo'].map((server, i) => ({ server, startAt: `2026-10-01T${String(10+i).padStart(2,'0')}:00:00+08:00`, endAt: banner.regions[0].endAt }));
  const rows = parsePublicData({ ...data, banners: [{ ...banner, regions }] }, 'genshin', 1, url);
  assert.equal(rows.length, 6); assert.equal(rows.find(row => row.region === 'america')?.start, '2026-10-01 01:00:00');
  assert.equal(matchBanner({ ...record, time: '2026-10-21 17:59:59' }, 8, rows).status, 'up');
  assert.equal(matchBanner({ ...record, time: '2026-10-21 18:00:00' }, 8, rows).status, 'unknown');
  assert.equal(matchBanner({ ...record, uid: '500000001', time: '2026-10-01 10:30:00' }, 8, rows).status, 'unknown');
  assert.equal(matchBanner({ ...record, uid: '800000001' }, 8, [rows[0]]).status, 'unknown');
});
test('v1 schemas and cross-field rules reject the entire game update', () => {
  for (const patch of [{ phase: '1' }, { phase: 10 }, { category: 'weapon' }, { gachaTypes: { raw: ['400'], uigf: ['301'] } }, { regions: [banner.regions[0], banner.regions[0]] }, { regions: [{ ...banner.regions[0], endAt: null }] }, { variant: 'chronicled' }, { gachaIds: ['123'] }, { arbitrary: true }, { featured: { fiveStar: [item, item], fourStar: [] } }]) {
    assert.throws(() => parsePublicData({ ...data, banners: [{ ...banner, ...patch }] }, 'genshin', 1, url));
  }
  assert.throws(() => parsePublicData(data, 'starrail', 1, url));
  assert.throws(() => parsePublicData(data, 'genshin', 2, url));
  assert.throws(() => parsePublicData({ ...data, banners: [] }, 'genshin', 0, url));
});
test('unknown item IDs remain incomplete and chronicled items use the same featured-list rule', () => {
  const rows = parsePublicData({ ...data, banners: [{ ...banner, featured: { fiveStar: [{ ...item, itemId: null }], fourStar: null } }] }, 'genshin', 1, url);
  assert.equal(rows[0].complete, false); assert.equal(matchBanner(record, 8, rows).status, 'unknown');
  const chronicled = parsePublicData({ ...data, banners: [{ ...banner, category: 'chronicled', poolType: 'chronicled', variant: 'special_recollection', fatePointLimit: 1, gachaTypes: { raw: null, uigf: ['500'] } }] }, 'genshin', 1, url);
  assert.equal(matchBanner({ ...record, gachaType: '500' }, 8, chronicled).status, 'up');
  assert.equal(matchBanner({ ...record, gachaType: '500', itemId: '99999999' }, 8, chronicled).status, 'lost');
});
test('successful cache replacement preserves other games, local overrides, evidence and source-bound hashes', () => {
  const parsed = parsePublicData(data, 'genshin', 1, url);
  const manual = { ...parsed[0], source: 'manual' as const, name: '本地修订', publicData: { ...parsed[0].publicData!, names: { 'zh-CN': '本地修订' } } };
  const state = emptyState(); state.bannerLibrary = { ...EMPTY_LIBRARY, manual: [manual] };
  state.bannerLibrary = applyPublicUpdate(state.bannerLibrary, { game: 'genshin', data, sha256: hash }, validateManifest(manifest), url, data.generatedAt);
  assert.equal(effectiveBanners(state.bannerLibrary).length, 1);
  assert.equal(effectiveBanners(state.bannerLibrary)[0].name, '本地修订');
  assert.deepEqual(cachedBannerHashes(state, url), { genshin: hash });
  assert.deepEqual(cachedBannerHashes(state, 'https://new.example/public/v1/manifest.json'), {});
  assert.deepEqual(validateLoadedState(JSON.parse(JSON.stringify(state))).bannerLibrary, state.bannerLibrary);
  const replacement = applyPublicUpdate(state.bannerLibrary, { game: 'genshin', data: { ...data, banners: [{ ...banner, id: 'gi-000002' }] }, sha256: hash }, validateManifest(manifest), url, data.generatedAt);
  assert.equal(replacement.network.length, 1); assert.match(replacement.network[0].id, /gi-000002/); assert.deepEqual(replacement.manual, [manual]);
});
test('invalid game updates do not advance cached hashes while the other game can update independently', async () => {
  const state = emptyState();
  const result = await checkPublicBanners(state, { async fetchBannerUpdates(source, hashes) {
    assert.equal(source, normalizeManifestUrl()); assert.deepEqual(hashes, {});
    return { manifest, updates: [{ game: 'genshin', sha256: hash, data: { ...data, schemaVersion: 2 } }], errors: ['星铁：模拟失败'], checkedAt: data.generatedAt };
  } });
  assert.equal(result.updates.length, 0); assert.equal(result.errors.length, 2); assert.equal(state.bannerLibrary, undefined);
});
test('a valid Star Rail update remains usable when the same manifest has invalid Genshin data', async () => {
  const starrail = { ...data, game: 'starrail', banners: [{ ...banner, id: 'hsr-000001', gachaTypes: { raw: ['11'], uigf: ['11'] }, gachaIds: ['2001', '2002'] }] };
  const both = { ...manifest, games: { ...manifest.games, starrail: { path: 'starrail.json', sha256: hash, bannerCount: 1 } } };
  const result = await checkPublicBanners(emptyState(), { async fetchBannerUpdates() { return { manifest: both, updates: [{ game: 'genshin', sha256: hash, data: { ...data, schemaVersion: 2 } }, { game: 'starrail', sha256: hash, data: starrail }], errors: [], checkedAt: data.generatedAt }; } });
  assert.equal(result.errors.length, 1); assert.deepEqual(result.updates.map(row => row.game), ['starrail']);
  const library = applyPublicUpdate(EMPTY_LIBRARY, result.updates[0], result.manifest, result.manifestUrl, result.checkedAt);
  assert.deepEqual(library.network.map(row => row.gachaId), ['2001', '2002']);
  assert.equal(library.publicCache?.genshin, undefined); assert.equal(library.publicCache?.starrail?.sha256, hash);
});
test('settings accept manifest, public directory and GitHub blob links without runtime schema URLs', () => {
  assert.equal(normalizeManifestUrl('https://github.com/owner/repo/blob/main/public/v1/manifest.json'), 'https://raw.githubusercontent.com/owner/repo/main/public/v1/manifest.json');
  assert.equal(normalizeManifestUrl('https://example.com/public/v1/'), url);
  for (const source of ['file:///private', 'https://user:pass@example.com/public/v1', 'http://example.com/public/v1', 'https://example.com/public/v1?authkey=secret']) assert.throws(() => normalizeManifestUrl(source));
  const state = emptyState(); state.settings.bannerManifestUrl = url;
  assert.equal(validateLoadedState(state).settings.bannerManifestUrl, url);
});
test('renamed default migrates saved settings but preserves cache provenance and custom mirrors', () => {
  const old = 'https://raw.githubusercontent.com/sirarikako/CastoriceWishBannerData/main/public/v1/manifest.json';
  assert.match(DEFAULT_BANNER_MANIFEST_URL, /sirarikako\/PolyxiaBannerData\/main\/public\/v1\/manifest.json$/);
  assert.equal(resolveManifestUrl('https://github.com/sirarikako/PolyciaBannerData/blob/main/public/v1/'), DEFAULT_BANNER_MANIFEST_URL);
  assert.equal(resolveManifestUrl('https://raw.githubusercontent.com/sirarikako/PolyciaBannerData/custom/public/v1/manifest.json'), 'https://raw.githubusercontent.com/sirarikako/PolyciaBannerData/custom/public/v1/manifest.json');
  assert.equal(resolveManifestUrl(old), DEFAULT_BANNER_MANIFEST_URL);
  assert.equal(resolveManifestUrl('https://github.com/sirarikako/CastoriceWishBannerData/blob/main/public/v1/'), DEFAULT_BANNER_MANIFEST_URL);
  assert.equal(resolveManifestUrl(url), url);
  const state = emptyState(); state.settings.bannerManifestUrl = old;
  state.bannerLibrary = applyPublicUpdate(EMPTY_LIBRARY, { game: 'genshin', data, sha256: hash }, validateManifest(manifest), old, data.generatedAt);
  const loaded = validateLoadedState(state);
  assert.equal(loaded.settings.bannerManifestUrl, DEFAULT_BANNER_MANIFEST_URL);
  assert.equal(loaded.bannerLibrary?.publicCache?.genshin?.manifestUrl, old);
  assert.deepEqual(cachedBannerHashes(loaded, DEFAULT_BANNER_MANIFEST_URL), {});
});
test('version metadata keeps named versions, null and legacy overrides; old caches refresh once', () => {
  const state = emptyState();
  state.bannerLibrary = applyPublicUpdate(EMPTY_LIBRARY, { game: 'genshin', data: { ...data, banners: [{ ...banner, gameVersion: '月之一' }] }, sha256: hash }, validateManifest(manifest), url, data.generatedAt);
  assert.equal(state.bannerLibrary.network[0].gameVersion, '月之一');
  const manual = { ...state.bannerLibrary.network[0], source: 'manual' as const, name: '本地名称' }; delete manual.gameVersion;
  state.bannerLibrary.manual = [manual];
  const effective = effectiveBanners(state.bannerLibrary);
  assert.equal(effective[0].gameVersion, '月之一'); assert.equal(effective[0].name, '本地名称');
  assert.equal(state.bannerLibrary.manual[0].gameVersion, undefined);
  state.bannerLibrary.manual[0].gameVersion = null;
  assert.equal(effectiveBanners(state.bannerLibrary)[0].gameVersion, null);
  assert.deepEqual(cachedBannerHashes(state, url), { genshin: hash });
  delete state.bannerLibrary.network[0].gameVersion;
  assert.deepEqual(cachedBannerHashes(state, url), {});
});
test('game versions survive state and spreadsheet round-trips while old sheets remain valid', async () => {
  for (const gameVersion of ['6.0', '月之一', null] as const) {
    const rows = parsePublicData({ ...data, banners: [{ ...banner, gameVersion }] }, 'genshin', 1, url);
    const state = emptyState(); state.bannerLibrary = { ...EMPTY_LIBRARY, network: rows };
    assert.equal(validateLoadedState(state).bannerLibrary?.network[0].gameVersion, gameVersion);
    for (const format of ['xlsx', 'csv'] as const) {
      const bytes = await exportBannerData(rows, format);
      assert.equal((await importBannerData(bytes.slice().buffer, `banners.${format}`))[0].gameVersion, gameVersion);
    }
  }
  const rows = parsePublicData(data, 'genshin', 1, url);
  const text = new TextDecoder().decode(await exportBannerData(rows, 'csv'));
  const legacyCsv = text.split('\r\n').map(line => line.slice(0, line.lastIndexOf(','))).join('\r\n');
  const legacy = await importBannerData(new TextEncoder().encode(legacyCsv).buffer, 'legacy.csv');
  assert.equal(legacy[0].gameVersion, undefined);
  for (const gameVersion of [1, '', ' '.repeat(5), 'v'.repeat(81)]) {
    assert.throws(() => validateLoadedState({ ...emptyState(), bannerLibrary: { ...EMPTY_LIBRARY, network: [{ ...rows[0], gameVersion }] } }));
  }
});
test('unknown names and open-ended permanent pools survive spreadsheets', async () => {
  const rows = parsePublicData({ ...data, banners: [{ ...banner, phase: null, gameVersion: null, poolType: 'standard', category: 'standard', gachaTypes: { raw: ['200'], uigf: ['200'] }, featured: { fiveStar: [{ ...item, itemId: null }], fourStar: null }, regions: [{ ...banner.regions[0], endAt: null }] }] }, 'genshin', 1, url);
  assert.deepEqual(rows[0].unresolvedUp5, ['合成角色']); assert.equal(rows[0].openEnded, true);
  assert.deepEqual(bannerDateRange([...rows, ...parsePublicData(data, 'genshin', 1, url)]), { start: '2026-10-01', end: '2026-10-21' });
  assert.deepEqual(bannerDateRange(rows), { start: '2026-10-01', end: undefined });
  for (const format of ['xlsx', 'csv'] as const) {
    const bytes = await exportBannerData(rows, format);
    const restored = await importBannerData(bytes.slice().buffer, `banners.${format}`);
    assert.deepEqual(restored, rows.map(row => ({ ...row, source: 'manual' })));
  }
});
