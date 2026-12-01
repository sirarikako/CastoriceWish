import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyState, mergeAccounts } from '../src/core';
import type { AppState, WishRecord } from '../src/core/types';
import { validateLoadedState } from '../src/storage';

function populatedState(): AppState {
  return {
    ...emptyState(),
    accounts: [{
      game: 'genshin', uid: '700000001', lang: 'en-us', timezone: 1,
      records: [{
        id: '1700000000000000001', game: 'genshin', uid: '700000001',
        gachaType: '400', itemId: '10000073', name: 'Nahida', itemType: 'Character',
        rank: 5, time: '2024-02-29 12:30:45', count: '1', isUp: false,
      }],
    }],
    updatedAt: '2026-10-12T05:00:00.000Z',
  };
}

test('storage validates empty state without any browser window access', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    get() { throw new Error('Pure validation unexpectedly accessed window'); },
  });
  try {
    const input = emptyState();
    assert.deepEqual(validateLoadedState(input), input);
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('first appearance introduction flag persists while legacy archives remain compatible', () => {
  const state = emptyState();
  assert.equal(validateLoadedState(state).settings.appearanceIntroSeen, false);
  state.settings.appearanceIntroSeen = true;
  assert.equal(validateLoadedState(JSON.parse(JSON.stringify(state))).settings.appearanceIntroSeen, true);
  delete state.settings.appearanceIntroSeen;
  assert.equal(validateLoadedState(state).settings.appearanceIntroSeen, undefined);
  (state.settings as unknown as Record<string, unknown>).appearanceIntroSeen = 'false';
  assert.throws(() => validateLoadedState(state), /首次外观引导/);
});

test('account names round-trip by game and UID without altering records or old v1 archives', () => {
  const state = populatedState();
  const before = structuredClone(state.accounts);
  state.settings.accountNames = { 'genshin:700000001': '旅行者', 'starrail:700000001': '开拓者', 'genshin:800000002': '另一个账号' };
  const validated = validateLoadedState(JSON.parse(JSON.stringify(state)));
  assert.deepEqual(validated.settings.accountNames, state.settings.accountNames);
  assert.deepEqual(validated.accounts, before);
  delete state.settings.accountNames['genshin:700000001'];
  assert.equal(validateLoadedState(state).settings.accountNames?.['genshin:700000001'], undefined);
  assert.equal(validateLoadedState(populatedState()).settings.accountNames, undefined);
});

test('invalid account name settings stop loading instead of discarding the archive', () => {
  for (const names of [null, [], { 'other:123': '错误游戏' }, { 'genshin:abc': '错误UID' }, { 'genshin:123': 123 }, { 'starrail:123': '字'.repeat(81) }]) {
    const state = populatedState();
    (state.settings as unknown as Record<string, unknown>).accountNames = names;
    assert.throws(() => validateLoadedState(state), /账号名称/);
  }
});

test('account update times survive merges and reload independently of global time and game', () => {
  const state = populatedState();
  const first = { ...state.accounts[0], updatedAt: '2026-10-16T10:00:00.000Z' };
  const other = { ...first, uid: '700000002', records: [], updatedAt: '2026-10-15T08:00:00.000Z' };
  const starrail = { ...first, game: 'starrail' as const, records: [], updatedAt: '2026-10-14T08:00:00.000Z' };
  state.accounts = mergeAccounts([first, other, starrail], [{ ...first, updatedAt: '2026-10-16T12:00:00.000Z' }]);
  state.accounts = mergeAccounts(state.accounts, [populatedState().accounts[0]]);
  const times = validateLoadedState(JSON.parse(JSON.stringify(state))).accounts.map(a => a.updatedAt);
  assert.deepEqual(times, ['2026-10-16T12:00:00.000Z', other.updatedAt, starrail.updatedAt]);
  assert.equal(validateLoadedState(populatedState()).accounts[0].updatedAt, undefined);
  for (const invalid of [null, 123, '', 'not-a-date', '2026-10-16 12:00:00']) {
    const bad = populatedState();
    (bad.accounts[0] as unknown as Record<string, unknown>).updatedAt = invalid;
    assert.throws(() => validateLoadedState(bad), /更新时间/);
  }
});

test('storage round-trips synthetic state, custom settings and optional record fields', () => {
  const state = populatedState();
  state.updatedAt = '2026-10-12T05:00:00.000Z';
  state.settings.appName = '我的祈愿记录';
  state.settings.background = 'data:image/png;base64,aGVsbG8=';
  state.settings.backgroundOpacity = 32;
  state.settings.gamePaths = { genshin: 'D:\\Games\\原神', starrail: 'E:\\Games\\Star Rail' };
  state.settings.logPaths = { genshin: 'D:\\Games\\原神\\output_log.txt', starrail: 'E:\\Games\\Star Rail\\Player.log' };
  state.settings.avatarOverrides = { 'genshin:10000073': 'https://example.com/nahida.png' };
  const decoded = JSON.parse(JSON.stringify(state));
  assert.deepEqual(validateLoadedState(decoded), state);
  assert.deepEqual(validateLoadedState(decoded).accounts, state.accounts);
});

test('renaming the legacy default preserves records, settings and custom names', () => {
  const state = populatedState();
  state.settings.appName = '星轨抽卡档案';
  state.settings.gamePaths.genshin = 'D:\\Games\\Genshin';
  const original = structuredClone(state);
  const renamed = validateLoadedState(state);
  assert.equal(renamed.settings.appName, 'CastoriceWish');
  assert.deepEqual(renamed, { ...original, settings: { ...original.settings, appName: 'CastoriceWish' } });
  assert.deepEqual(state, original);
  assert.deepEqual(validateLoadedState(renamed), renamed);
  state.settings.appName = '我的祈愿记录';
  assert.deepEqual(validateLoadedState(state), state);
});

test('storage rejects malformed names, paths and nested settings before rendering', () => {
  const invalidSettings = [
    { ...emptyState().settings, appName: undefined },
    { ...emptyState().settings, appName: 123 },
    { ...emptyState().settings, appName: '   ' },
    { ...emptyState().settings, gamePaths: undefined },
    { ...emptyState().settings, gamePaths: { genshin: 'valid', starrail: 123 } },
    { ...emptyState().settings, logPaths: { genshin: null, starrail: '' } },
    { ...emptyState().settings, backgroundOpacity: Number.NaN },
    { ...emptyState().settings, backgroundOpacity: 101 },
    { ...emptyState().settings, avatarOverrides: [] },
    { ...emptyState().settings, avatarOverrides: { icon: 123 } },
    { ...emptyState().settings, background: 'javascript:alert(1)' },
  ];
  for (const settings of invalidSettings) assert.throws(() => validateLoadedState({ ...emptyState(), settings }));
  for (const invalid of [null, [], { ...emptyState(), version: 2 }, { ...emptyState(), accounts: {} }, { ...emptyState(), updatedAt: 42 }]) assert.throws(() => validateLoadedState(invalid));
});

test('storage rejects mismatched account identity, invalid ranks, timestamps and extension values', () => {
  const input = populatedState();
  const original = input.accounts[0].records[0];
  const invalidRecords = [
    null,
    { ...original, game: 'starrail' },
    { ...original, uid: '700000002' },
    { ...original, rank: 2 },
    { ...original, rank: '5' },
    { ...original, id: 1700000000000000001 },
    { ...original, id: 'not-an-id' },
    { ...original, time: '2024-02-29T12:30:45Z' },
    { ...original, time: null },
    { ...original, name: undefined },
    { ...original, isUp: 'false' },
    { ...original, gachaId: 123 },
    { ...original, count: '0' },
  ];
  for (const record of invalidRecords) assert.throws(() => validateLoadedState({ ...input, accounts: [{ ...input.accounts[0], records: [record] }] }));
  for (const patch of [{ game: 'unsupported' }, { uid: 'abc' }, { uid: 700000001 }, { timezone: 1.5 }, { records: {} }]) assert.throws(() => validateLoadedState({ ...input, accounts: [{ ...input.accounts[0], ...patch }] }));
});

test('storage rejects impossible calendar dates that cannot be exported as valid records', () => {
  const input = populatedState();
  const original = input.accounts[0].records[0];
  for (const time of ['2024-02-30 12:30:45', '2023-02-29 12:30:45', '2024-13-01 12:30:45', '2024-02-29 24:00:00']) {
    assert.throws(() => validateLoadedState({ ...input, accounts: [{ ...input.accounts[0], records: [{ ...original, time }] }] }));
  }
  assert.deepEqual(validateLoadedState(input), input);
});

test('storage sorts loaded records with BigInt precision and preserves separate UID/game identities', () => {
  const state = populatedState();
  const earlier = state.accounts[0].records[0];
  const later: WishRecord = { ...earlier, id: '1700000000000000002', isUp: true };
  state.accounts[0].records = [later, earlier];
  const otherUid = '800000002';
  state.accounts.push({ ...state.accounts[0], uid: otherUid, timezone: 8, records: [{ ...earlier, uid: otherUid }] });
  state.accounts.push({ game: 'starrail', uid: earlier.uid, timezone: 1, lang: 'en-us', records: [{ ...earlier, game: 'starrail', gachaType: '11', gachaId: '3017' }] });
  const validated = validateLoadedState(state);
  assert.equal(Number(earlier.id), Number(later.id));
  assert.deepEqual(validated.accounts[0].records.map(record => record.id), [earlier.id, later.id]);
  assert.deepEqual(state.accounts[0].records.map(record => record.id), [later.id, earlier.id]);
  assert.equal(validated.accounts.length, 3);
  assert.deepEqual(validated.accounts.map(account => `${account.game}:${account.uid}`), ['genshin:700000001', 'genshin:800000002', 'starrail:700000001']);
  assert.equal(validated.accounts[0].records[0].isUp, false);
  assert.equal(validated.accounts[2].records[0].gachaId, '3017');
});

test('storage merges duplicate loaded accounts without double counting existing record IDs', () => {
  const state = populatedState();
  const first = state.accounts[0];
  state.accounts.push({ ...first, records: [{ ...first.records[0], name: 'Updated name' }] });
  const validated = validateLoadedState(state);
  assert.equal(validated.accounts.length, 1);
  assert.equal(validated.accounts[0].records.length, 1);
  assert.equal(validated.accounts[0].records[0].name, 'Updated name');
  assert.equal(validated.accounts[0].records[0].id, '1700000000000000001');
});
