import assert from 'node:assert/strict';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { exportBannerData, importBannerData } from '../src/core/bannerSpreadsheet';
import { matchBanner } from '../src/core/bannerLibrary';
import { parsePublicData } from '../src/core/bannerPublic';
import fixture from './fixtures/banner-data-v1.json';
import type { BannerFormat } from '../src/core/bannerSpreadsheet';

const metadata = { ...fixture.banners[0], names: { ...fixture.banners[0].names, 'zh-CN': '=中文,"测试"' } };
const sample = { ...parsePublicData({ ...fixture, banners: [metadata] }, 'genshin', 1, 'https://example.com/public/v1/manifest.json')[0], source: 'manual' as const, notes: '第一行\n第二行,带逗号' };
const buffer = (bytes: Uint8Array) => bytes.slice().buffer;
for (const format of ['xlsx', 'csv'] as const) test(`${format} banner round-trip preserves IDs, Chinese, delimiters, dates and literal formulas`, async () => {
  const data = await exportBannerData([sample], format);
  assert.deepEqual(await importBannerData(buffer(data), `卡池.${format}`), [sample]);
  if (format === 'xlsx') {
    const book = new ExcelJS.Workbook(); await book.xlsx.load(buffer(data));
    assert.equal(book.worksheets[0].getCell('C2').type, ExcelJS.ValueType.String);
  }
});
test('spreadsheet edits are validated with row numbers before any mutation', async () => {
  const data = await exportBannerData([sample], 'xlsx');
  const book = new ExcelJS.Workbook(); await book.xlsx.load(buffer(data));
  book.worksheets[0].getCell('H2').value = '2026-02-30 12:00:00';
  await assert.rejects(importBannerData(buffer(new Uint8Array(await book.xlsx.writeBuffer())), 'test.xlsx'), /第 2 行.*起止时间/);
  book.worksheets[0].getCell('H2').value = { formula: 'NOW()' };
  await assert.rejects(importBannerData(buffer(new Uint8Array(await book.xlsx.writeBuffer())), 'test.xlsx'), /第 2 行包含公式/);
  await assert.rejects(importBannerData(buffer(await exportBannerData([sample, sample], 'csv')), 'test.csv'), /编号重复/);
});
test('verified local Star Rail pool IDs survive spreadsheets without restricting featured-list matching', async () => {
  const rows = [
    { gachaId: '2005', itemId: '1006', gachaType: '11' },
    { gachaId: '2009', itemId: '1213', gachaType: '11' },
    { gachaId: '5001', itemId: '1014', gachaType: '21' },
  ].flatMap(({ gachaId, itemId, gachaType }) => parsePublicData({ ...fixture, game: 'starrail', banners: [{ ...metadata, id: `hsr-${gachaId.padStart(6, '0')}`, poolType: gachaType === '21' ? 'collab_character' : 'character_event', category: 'character',
    gachaIds: [gachaId], gachaTypes: { raw: [gachaType], uigf: [gachaType] }, featured: { fiveStar: [{ itemId, type: 'character', names: { 'zh-CN': '合成五星' } }], fourStar: [] },
    regions: [{ server: 'cn_official', startAt: '2023-01-01T00:00:00+08:00', endAt: '2027-01-01T00:00:00+08:00' }] }] }, 'starrail', 1, 'https://example.com/public/v1/manifest.json').map(row => ({ ...row, source: 'manual' as const, identityComplete: true })));
  const record = { game: 'starrail' as const, uid: '110208712', id: '1', itemId: '1006', name: '银狼', rank: 5 as const, itemType: '角色', gachaId: '2005', gachaType: '11', time: '2023-06-09 21:44:44' };
  assert.equal(matchBanner(record, 8, rows).status, 'up');
  assert.equal(matchBanner({ ...record, itemId: '1209' }, 8, rows).status, 'lost');
  assert.equal(matchBanner({ ...record, gachaId: '2009', itemId: '1213', time: '2023-08-30 10:51:11' }, 8, rows).status, 'up');
  assert.equal(matchBanner({ ...record, gachaId: '5001', itemId: '1014', gachaType: '21' }, 8, rows).status, 'up');
  assert.equal(matchBanner({ ...record, gachaId: undefined }, 8, rows).status, 'up');
  assert.equal(matchBanner(record, 8, rows.map(row => ({ ...row, enabled: false }))).status, 'unknown');
  assert.equal(matchBanner(record, 8, [...rows, { ...rows[0], id: 'duplicate' }]).status, 'up');
  for (const format of ['csv', 'xlsx'] as const) {
    const restored = await importBannerData(buffer(await exportBannerData(rows, format)), `banners.${format}`);
    assert.equal(restored[0].identityComplete, true);
    assert.equal(matchBanner(record, 8, restored).status, 'up');
  }
});
test('JSON imports accept only public/v1 game datasets and reject retired envelopes without mutation', async () => {
  const encode = (value: unknown) => buffer(new TextEncoder().encode(JSON.stringify(value)));
  const rows = await importBannerData(encode(fixture), 'genshin.json');
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.source === 'manual' && row.revisionOf === 'v1:gi-000042'));
  assert.deepEqual(rows[0].publicData, fixture.banners[0]);
  for (const value of [{ format: 'CastoriceWish-Banners', version: 1, banners: [sample] }, { version: 1, banners: [sample] }, null, [], { ...fixture, schemaVersion: 2 }]) {
    await assert.rejects(importBannerData(encode(value), 'banners.json'), /schema/i);
  }
  assert.deepEqual(rows[0].publicData, fixture.banners[0]);
  await assert.rejects(exportBannerData(rows, 'json' as BannerFormat), /public\/v1 ZIP/);
});
