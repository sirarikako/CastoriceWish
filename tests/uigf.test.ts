import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import Ajv2020 from 'ajv/dist/2020.js';
import { compareRecords, emptyState, exportRecords, importRecords, mergeAccounts } from '../src/core';
import { recordSignature } from '../src/core/bannerLibrary';
import type { Account, AutoUp, GameId, WishRecord } from '../src/core/types';
import { validateLoadedState } from '../src/storage';
import { APP_VERSION } from '../src/version';

// Unmodified official schema, pinned upstream commit/license/hash in fixtures/README.md.
const schemaBytes = readFileSync(new URL('./fixtures/uigf-v4.2.schema.json', import.meta.url));
const schema = JSON.parse(schemaBytes.toString('utf8'));
// The upstream hk4e_ugc array uses object keywords; retain the original schema verbatim.
const ajv = new Ajv2020({ strict: false, allErrors: true });
const validate = ajv.compile(schema);

function valid(value: unknown) {
  assert.equal(validate(value), true, ajv.errorsText(validate.errors, { separator: '\n' }));
}

function standardOnly(value: unknown, definition = schema) {
  if (Array.isArray(value)) {
    for (const item of value) standardOnly(item, definition.items);
  } else if (value && typeof value === 'object') {
    for (const [key, field] of Object.entries(value)) {
      assert.ok(Object.hasOwn(definition.properties, key), `非标准导出字段：${key}`);
      standardOnly(field, definition.properties[key]);
    }
  }
}

function record(game: GameId, patch: Partial<WishRecord> = {}): WishRecord {
  return {
    game, uid: '100000001', id: '1700000000000000001', time: '2024-02-29 12:34:56',
    gachaType: game === 'genshin' ? '400' : '11', itemId: game === 'genshin' ? '10000073' : '1308',
    name: game === 'genshin' ? '纳西妲' : '黄泉', itemType: '角色', rank: 5, count: '1', gachaId: '3017', ...patch,
  };
}

function account(game: GameId, records = [record(game)], patch: Partial<Account> = {}): Account {
  return { game, uid: '100000001', timezone: 8, lang: 'zh-cn', records, ...patch };
}

function evidence(row: WishRecord, timezone = 8, status: AutoUp['status'] = 'up'): AutoUp {
  return {
    status, reason: '合成校准证据', bannerId: 'test:banner', bannerName: '测试卡池',
    sourceUrl: 'https://example.com/banner', checkedAt: '2026-10-31T00:00:00Z', signature: recordSignature(row, timezone),
  };
}

function exported(accounts: Account[]) {
  const value = JSON.parse(exportRecords(accounts, 'CastoriceWish'));
  valid(value);
  standardOnly(value);
  return value;
}

// Compare only exchanged draw data, independently of the production export mapping.
function exchanged(accounts: Account[]) {
  return accounts.map(data => ({
    game: data.game, uid: data.uid, timezone: data.timezone, lang: data.lang,
    records: [...data.records].sort(compareRecords).map(row => ({
      id: row.id, time: row.time, itemId: row.itemId, name: row.name, itemType: row.itemType,
      rank: row.rank, count: row.count || '1', gachaType: row.gachaType,
      ...(data.game === 'starrail' ? { gachaId: row.gachaId || '' } : {}),
    })),
  }));
}

function freeze(value: object) {
  for (const field of Object.values(value)) if (field && typeof field === 'object') freeze(field);
  Object.freeze(value);
}

test('UIGF 官方 v4.2 Schema 原文指纹固定，采用 draft 2020-12 验证', () => {
  assert.equal(createHash('sha256').update(schemaBytes).digest('hex'), '94910b6f8442e22fadf608f1963e42de390c9d1bfdf182d978b4448fbf1f26c1');
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
});

for (const [game, key, other] of [['genshin', 'hk4e', 'hkrpg'], ['starrail', 'hkrpg', 'hk4e']] as const) {
  test(`UIGF ${game} 单游戏导出仅包含 info 和 ${key}，完整保留标准记录`, () => {
    const rows = [record(game, { isUp: false })];
    rows[0].autoUp = evidence(rows[0]);
    Object.assign(rows[0], { secret: '内部业务数据', calibrationSource: 'local', uigf_gacha_type: '200' });
    const data = account(game, rows);
    Object.assign(data, { accountNote: '内部备注' });
    const before = structuredClone(data);
    freeze(data);
    const output = exported([data]);
    assert.deepEqual(Object.keys(output).sort(), [key, 'info'].sort());
    assert.equal(Object.hasOwn(output, other), false);
    assert.equal(output.info.export_app, 'CastoriceWish');
    assert.equal(output.info.export_app_version, APP_VERSION);
    assert.equal(output.info.version, 'v4.2');
    assert.ok(Math.abs(output.info.export_timestamp - Date.now() / 1000) < 5);
    const row = output[key][0].list[0];
    assert.equal(Object.hasOwn(row, 'gacha_id'), game === 'starrail');
    if (game === 'starrail') assert.equal(row.gacha_id, '3017');
    else assert.equal(row.uigf_gacha_type, '301');
    for (const field of ['castorice_auto_up', 'is_up', 'isUp', 'autoUp', 'secret', 'calibrationSource']) assert.equal(Object.hasOwn(row, field), false);
    assert.deepEqual(exchanged(importRecords(JSON.stringify(output))), exchanged([data]));
    assert.deepEqual(data, before);
  });
}

test('UIGF 多游戏/无账号导出省略空顶层数组，保留 list 为空的合法账号', () => {
  const both = exported([account('genshin'), account('starrail')]);
  assert.deepEqual(Object.keys(both).sort(), ['hk4e', 'hkrpg', 'info']);
  const empty = exported([]);
  assert.deepEqual(Object.keys(empty), ['info']);
  assert.deepEqual(importRecords(JSON.stringify(empty)), []);
  for (const game of ['genshin', 'starrail'] as const) {
    const accounts = [account(game, [])];
    const result = exported(accounts);
    assert.deepEqual(importRecords(JSON.stringify(result)), accounts);
    assert.equal(result[game === 'genshin' ? 'hk4e' : 'hkrpg'].length, 1);
  }
  const withEmptyAccount = [account('genshin'), account('starrail', [])];
  assert.deepEqual(exchanged(importRecords(JSON.stringify(exported(withEmptyAccount)))), exchanged(withEmptyAccount));
});

test('UIGF 官方枚举覆盖所有现有卡池和全部星级，301/400 映射保持正确', () => {
  const accounts = (['genshin', 'starrail'] as const).map(game => account(game,
    (game === 'genshin' ? ['100', '200', '301', '302', '400', '500'] : ['1', '2', '11', '12', '21', '22']).flatMap((gachaType, pool) =>
      ([3, 4, 5] as const).map((rank, index) => record(game, { gachaType, rank, id: String(1700000000000000000n + BigInt(pool * 3 + index)), count: rank === 3 ? '2' : '1' }))),
  ));
  const output = exported(accounts);
  for (const row of output.hk4e[0].list) assert.equal(row.uigf_gacha_type, row.gacha_type === '400' ? '301' : row.gacha_type);
  const restored = importRecords(JSON.stringify(output));
  assert.equal(restored.reduce((n, data) => n + data.records.length, 0), 36);
  assert.deepEqual(exchanged(restored), exchanged(accounts));
  assert.deepEqual(exchanged(mergeAccounts(restored, restored)), exchanged(accounts));
});

test('UIGF 官方 Schema 检出顶层、必填、类型、枚举、时间与 ID 错误，不把扩展白名单当作官方规则', () => {
  const original = exported([account('genshin'), account('starrail')]);
  const mutations: [string, (value: typeof original) => void][] = [
    ['info 必填', value => { delete value.info; }],
    ['顶层对象', () => {}],
    ['时间戳类型', value => { value.info.export_timestamp = false; }],
    ['应用名必填', value => { delete value.info.export_app; }],
    ['应用版本必填', value => { delete value.info.export_app_version; }],
    ['标准版本格式', value => { value.info.version = '4.2'; }],
    ['游戏数组', value => { value.hk4e = {}; }],
  ];
  for (const key of ['hk4e', 'hkrpg']) {
    mutations.push(
      [`${key} UID 类型`, value => { value[key][0].uid = false; }],
      [`${key} 时区必填`, value => { delete value[key][0].timezone; }],
      [`${key} 时区整数`, value => { value[key][0].timezone = 8.5; }],
      [`${key} 语言枚举`, value => { value[key][0].lang = 'invalid'; }],
      [`${key} 列表必填`, value => { delete value[key][0].list; }],
      [`${key} 时间格式`, value => { value[key][0].list[0].time = '2024-02-29T12:34:56Z'; }],
      [`${key} ID 字符串`, value => { value[key][0].list[0].id = 123; }],
      [`${key} ID 数字格式`, value => { value[key][0].list[0].id = 'abc'; }],
      [`${key} ID 最大长度`, value => { value[key][0].list[0].id = '1'.repeat(20); }],
      [`${key} ID 非空`, value => { value[key][0].list[0].id = ''; }],
      [`${key} 物品必填`, value => { delete value[key][0].list[0].item_id; }],
      [`${key} 星级字符串`, value => { value[key][0].list[0].rank_type = 5; }],
      [`${key} 卡池枚举`, value => { value[key][0].list[0].gacha_type = '999'; }],
    );
  }
  mutations.push(
    ['原神保底类型必填', value => { delete value.hk4e[0].list[0].uigf_gacha_type; }],
    ['原神保底类型不含 400', value => { value.hk4e[0].list[0].uigf_gacha_type = '400'; }],
    ['星铁卡池 ID 必填', value => { delete value.hkrpg[0].list[0].gacha_id; }],
    ['星铁卡池 ID 字符串', value => { value.hkrpg[0].list[0].gacha_id = 3017; }],
  );
  for (const [label, mutate] of mutations) {
    const value = structuredClone(original);
    mutate(value);
    assert.equal(validate(label === '顶层对象' ? [] : value), false, label);
  }
  const extended = structuredClone(original);
  extended.hk4e[0].list[0].extra = { arbitrary: true };
  valid(extended); // Official schema allows additional properties; export purity is checked separately.
  assert.throws(() => standardOnly(extended), /非标准导出字段/);
});

test('UIGF 标准导入支持数字 UID、可选物品元数据省略、多 UID 和跨游戏隔离', () => {
  const document = exported([account('genshin'), account('starrail')]);
  document.hk4e[0].uid = 100000001;
  const second = structuredClone(document.hk4e[0]);
  second.uid = '700000001'; second.timezone = 1;
  document.hk4e.push(second);
  for (const key of ['hk4e', 'hkrpg']) {
    for (const data of document[key]) {
      delete data.lang;
      for (const field of ['name', 'item_type', 'rank_type', 'count']) delete data.list[0][field];
    }
  }
  valid(document);
  const imported = importRecords(JSON.stringify(document));
  assert.deepEqual(imported.map(data => [data.game, data.uid]), [['genshin', '100000001'], ['genshin', '700000001'], ['starrail', '100000001']]);
  for (const data of imported) {
    assert.equal(data.records[0].rank, 5);
    assert.equal(data.records[0].time, '2024-02-29 12:34:56');
    assert.equal(data.records[0].id, '1700000000000000001');
  }
  assert.deepEqual(mergeAccounts(imported, importRecords(JSON.stringify(document))), imported);
});

const minimal = JSON.parse(readFileSync(new URL('./fixtures/uigf-v4.2-minimal.json', import.meta.url), 'utf8'));

test('UIGF 最小字段验收文件可完整导入并保留各游戏时区和相同 ID', () => {
  valid(minimal);
  const accounts = importRecords(JSON.stringify(minimal));
  assert.deepEqual(accounts.map(({ game, uid, timezone }) => [game, uid, timezone]), [
    ['genshin', '1', 8], ['starrail', '1', -5],
  ]);
  assert.deepEqual(mergeAccounts(accounts, accounts), accounts);
});

for (const [game, key] of [['genshin', 'hk4e'], ['starrail', 'hkrpg']] as const) {
  test(`UIGF ${game} 仅必填未知物品可保存、重读、去重和导出`, () => {
    const document = { info: minimal.info, [key]: structuredClone(minimal[key]) };
    const row = document[key][0].list[0];
    valid(document);
    const imported = importRecords(JSON.stringify(document));
    const restored = validateLoadedState(JSON.parse(JSON.stringify({ ...emptyState(), accounts: imported })));
    assert.equal(restored.accounts[0].records[0].rank, null);
    const output = exported(mergeAccounts(restored.accounts, imported))[key][0].list;
    assert.deepEqual(output, [{ ...row, count: '1' }]);
    // A translated or coincidentally identical name cannot identify a different item ID.
    row.name = record(game).name;
    assert.equal(importRecords(JSON.stringify(document))[0].records[0].rank, null);
    row.rank_type = '4';
    const richer = importRecords(JSON.stringify(document));
    assert.equal(mergeAccounts(richer, imported)[0].records[0].rank, 4);
  });
}

test('同一账号在不同时区的文件合并保留同一时刻和跨年记录', () => {
  const a = account('genshin', [record('genshin')], { timezone: -5 });
  const b = account('genshin', [record('genshin', { id: '9999999999999999999', time: '2025-01-01 00:30:00' })]);
  const merged = mergeAccounts([a], [b]);
  const data = exported(merged).hk4e[0];
  assert.equal(data.timezone, -5);
  assert.deepEqual(data.list.map((r: { time: string }) => r.time), [a.records[0].time, '2024-12-31 11:30:00']);
  assert.deepEqual(mergeAccounts(merged, [b]), merged);
});

test('UIGF 未知扩展不映射业务字段，畸形可选扩展不阻断标准记录', () => {
  const document = exported([account('genshin'), account('starrail')]);
  document.custom = { source: 'third-party' };
  document.nap = []; document.hk4e_ugc = [];
  for (const key of ['hk4e', 'hkrpg']) Object.assign(document[key][0].list[0], {
    autoUp: { status: 'lost' }, calibrationSource: 'other-app', is_up: 'UP', isUp: 1,
    castorice_auto_up: { status: 'invalid' }, game: 'other-game', uidHint: '999999999',
    nested: { arbitrary: ['data'] },
  });
  document.hk4e[0].list[0].gacha_id = { thirdParty: true };
  valid(document);
  const imported = importRecords(JSON.stringify(document));
  for (const data of imported) {
    assert.equal(data.records.length, 1);
    assert.equal(data.records[0].isUp, undefined);
    assert.equal(data.records[0].autoUp, undefined);
    assert.equal(Object.hasOwn(data.records[0], 'calibrationSource'), false);
    assert.equal(data.records[0].game, data.game);
  }
  assert.equal(imported[0].records[0].gachaId, undefined);
  assert.equal(imported[1].records[0].gachaId, '3017');
  document.hkrpg[0].list[0].gacha_id = {};
  assert.throws(() => importRecords(JSON.stringify(document)), /gacha_id/);
  document.hkrpg[0].list[0].gacha_id = '3017';
  document.hk4e[0].list[0].uid = '200000001';
  assert.throws(() => importRecords(JSON.stringify(document)), /UID 与/);
});

test('UIGF 已有 CastoriceWish 扩展兼容导入，但标准导出不携带内部证据', () => {
  const document = exported([account('genshin'), account('starrail')]);
  for (const [game, key] of [['genshin', 'hk4e'], ['starrail', 'hkrpg']] as const) {
    const row = document[key][0].list[0];
    row.gacha_id = '3017'; row.castorice_auto_up = evidence(record(game));
    row[game === 'genshin' ? 'is_up' : 'isUp'] = false;
  }
  valid(document);
  const accounts = importRecords(JSON.stringify(document));
  for (const data of accounts) {
    assert.deepEqual(data.records[0].autoUp, evidence(record(data.game)));
    assert.equal(data.records[0].isUp, false);
    assert.equal(data.records[0].gachaId, '3017');
  }
  exported(accounts);
});

test('UIGF 2.0–4.2 与 SRGF 1.0 现有旧格式兼容且重复导入不增记录', () => {
  for (const game of ['genshin', 'starrail'] as const) {
    const document = exported([account(game)]);
    const key = game === 'genshin' ? 'hk4e' : 'hkrpg';
    for (const version of ['v4.0', 'v4.1', 'v4.2']) {
      document.info.version = version;
      const accounts = importRecords(JSON.stringify(document));
      assert.deepEqual(exchanged(accounts), exchanged([account(game)]));
      assert.deepEqual(mergeAccounts(accounts, accounts), accounts);
    }
    for (const version of game === 'genshin' ? ['v2.0', 'v2.1', 'v2.2', 'v2.3', 'v2.4', 'v3.0'] : ['v1.0']) {
      const legacy = { info: { [game === 'genshin' ? 'uigf_version' : 'srgf_version']: version, uid: '100000001' }, list: document[key][0].list };
      const accounts = importRecords(JSON.stringify(legacy));
      assert.deepEqual(exchanged(accounts), exchanged([account(game)]));
      assert.deepEqual(mergeAccounts(accounts, accounts), accounts);
    }
  }
});

test('UIGF 导出只读，标准往返合并及存储重读完整保留手动/自动 UP、来源、校准时间、原始池 ID 和撤销快照', () => {
  const state = emptyState();
  state.accounts = (['genshin', 'starrail'] as const).map(game => {
    const rows = [record(game, { isUp: false }), record(game, { id: '1700000000000000002' }), record(game, { id: '1700000000000000003' })];
    rows.forEach((row, index) => { row.autoUp = evidence(row, 8, index === 2 ? 'unknown' : 'up'); });
    return account(game, rows);
  });
  state.calibrationBackup = {
    createdAt: '2026-10-31T00:00:00Z', entries: state.accounts.map(data => ({
      key: `${data.game}:${data.uid}:${data.records[0].id}`, before: evidence(data.records[0], 8, 'lost'), after: data.records[0].autoUp,
    })),
  };
  const before = structuredClone(state);
  freeze(state);
  const output = exported(state.accounts);
  const incoming = importRecords(JSON.stringify(output));
  assert.deepEqual(exchanged(incoming), exchanged(state.accounts));
  assert.equal(incoming.reduce((total, data) => total + data.records.length, 0), 6);
  assert.deepEqual(state, before);
  const merged = mergeAccounts(state.accounts, incoming);
  assert.deepEqual(merged, state.accounts);
  assert.deepEqual(mergeAccounts(merged, incoming), state.accounts);
  const reloaded = validateLoadedState(JSON.parse(JSON.stringify({ ...state, accounts: merged })));
  assert.deepEqual(reloaded, before);
});

test('现有 UIGF 比对脚本仅比较标准字段，使用隔离合成档案验证且不更改来源', async () => {
  const qa = fileURLToPath(new URL('../.qa/', import.meta.url));
  await mkdir(qa, { recursive: true });
  const directory = await mkdtemp(path.join(qa, 'uigf-audit-'));
  try {
    const state = emptyState();
    state.accounts = [account('genshin'), account('starrail')];
    const document = exported(state.accounts);
    document.info.version = 'v4.0';
    Object.assign(document.hk4e[0].list[0], { gacha_id: '3017', is_up: true, castorice_auto_up: evidence(record('genshin')), third_party: { custom: true } });
    document.hkrpg[0].list[0].uigf_gacha_type = '11';
    await mkdir(path.join(directory, 'CastoriceWish_Data'));
    const stateFile = path.join(directory, 'CastoriceWish_Data/state.json');
    const dataFile = path.join(directory, 'UIGF_test.json');
    const stateText = JSON.stringify(state), dataText = JSON.stringify(document);
    await writeFile(stateFile, stateText);
    await writeFile(dataFile, dataText);
    const reportFile = path.join(directory, 'report.json');
    await promisify(execFile)(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../scripts/compare-uigf.mts', import.meta.url)), directory, reportFile]);
    const report = JSON.parse(await readFile(reportFile, 'utf8'));
    assert.equal(report.sourceFilesUnchanged, true);
    assert.equal(report.reports.length, 2);
    assert.deepEqual(report.reports[0].excludedNonstandardFields.sort(), ['castorice_auto_up', 'gacha_id', 'is_up', 'third_party']);
    assert.deepEqual(report.reports[1].excludedNonstandardFields, ['uigf_gacha_type']);
    for (const result of report.reports) assert.equal(result.exactRoundTrip, true);
    assert.equal(await readFile(stateFile, 'utf8'), stateText);
    assert.equal(await readFile(dataFile, 'utf8'), dataText);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('超过 JS 安全整数的数字 UID 保留原始十进制数字', () => {
  const text = JSON.stringify(exported([account('genshin')])).replace('"uid":"100000001"', '"uid":9999999999999999999');
  assert.equal(exported(importRecords(text)).hk4e[0].uid, '9999999999999999999');
});
