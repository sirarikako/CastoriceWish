import assert from 'node:assert/strict';
import test from 'node:test';
import { lookupAccountNames } from '../src/accountNames';
import type { Account } from '../src/core/types';

test('import names query unique game/UID pairs and continue after empty or failed responses', async () => {
  const account = (game: Account['game'], uid: string, records = [{}]) => ({ game, uid, records } as Account);
  const calls: string[] = [];
  const accounts = [account('genshin', '600000001'), account('genshin', '600000001'), account('starrail', '600000001'), account('genshin', '600000002'), account('starrail', '600000003'), account('genshin', '600000004', [])];
  const before = structuredClone(accounts);
  const result = await lookupAccountNames(accounts, async (game, uid) => {
    calls.push(`${game}:${uid}`);
    if (uid.endsWith('2')) throw new Error('模拟限流');
    if (uid.endsWith('3')) return '   ';
    return game === 'genshin' ? '  旅行者  ' : '开拓者';
  });
  assert.deepEqual(calls, ['genshin:600000001', 'starrail:600000001', 'genshin:600000002', 'starrail:600000003']);
  assert.deepEqual(result.names, { 'genshin:600000001': '旅行者', 'starrail:600000001': '开拓者' });
  assert.equal(result.warnings.length, 2);
  assert.deepEqual(accounts, before);
});
