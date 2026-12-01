import assert from 'node:assert/strict';
import test from 'node:test';
import { exportRecordsFileName } from '../src/core';
import type { Account, GameId } from '../src/core';

const account = (game: GameId, uid: string): Account => ({ game, uid, timezone: 8, lang: 'zh-cn', records: [] });

test('导出文件名按英文游戏名分组 UID，去重且不依赖账号顺序，使用本地日期', () => {
  const date = new Date(2026, 9, 17, 0, 1);
  const gi = account('genshin', '100000001');
  const sr = account('starrail', '100000001');
  assert.equal(exportRecordsFileName([gi], date), 'UIGF_v4.2_GenshinImpact_100000001_2026-10-17_CastoriceWish.json');
  assert.equal(exportRecordsFileName([sr], date), 'UIGF_v4.2_HonkaiStarRail_100000001_2026-10-17_CastoriceWish.json');
  const accounts = [sr, account('genshin', '600000001'), gi, gi];
  const expected = 'UIGF_v4.2_GenshinImpact_100000001+600000001+HonkaiStarRail_100000001_2026-10-17_CastoriceWish.json';
  assert.equal(exportRecordsFileName(accounts, date), expected);
  assert.equal(exportRecordsFileName(accounts.reverse(), date), expected);
});

test('设置页全量导出固定使用 ALL，不受游戏或账号数量影响，抽卡页仍使用游戏和 UID', () => {
  const accounts = Array.from({ length: 100 }, (_, index) => account(index % 2 ? 'starrail' : 'genshin', String(100000001 + index)));
  const date = new Date(2026, 9, 17);
  for (const data of [accounts, accounts.slice(0, 1), accounts.slice(1, 2), []]) {
    assert.equal(exportRecordsFileName(data, date, 'all'), 'UIGF_v4.2_ALL_2026-10-17_CastoriceWish.json');
  }
  assert.equal(exportRecordsFileName([accounts[0]], date, 'current'), 'UIGF_v4.2_GenshinImpact_100000001_2026-10-17_CastoriceWish.json');
  assert.equal(exportRecordsFileName([accounts[1]], date, 'current'), 'UIGF_v4.2_HonkaiStarRail_100000002_2026-10-17_CastoriceWish.json');
});

test('多账号长文件名缩写后保留 CastoriceWish 后缀并符合原生对话框长度限制', () => {
  const accounts = Array.from({ length: 100 }, (_, index) => account(index % 2 ? 'starrail' : 'genshin', String(100000001 + index)));
  const name = exportRecordsFileName(accounts, new Date(2026, 9, 17));
  assert.ok(name.length <= 200);
  assert.match(name, /\+49more/);
  assert.ok(name.endsWith('_2026-10-17_CastoriceWish.json'));
});
