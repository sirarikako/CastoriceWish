import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { categories, classifyFiveStar, exportRecords, importRecords, mergeAccounts } from '../src/core';
import { recordSignature } from '../src/core/bannerLibrary';
import { undoCalibration } from '../src/core/calibration';
import { validateLoadedState } from '../src/storage';

test('shared Rust/TypeScript v1 fixture preserves exact IDs, original times, evidence and undo', async () => {
  const raw = JSON.parse(await readFile(new URL('./fixtures/storage-v1.json', import.meta.url), 'utf8'));
  const state = validateLoadedState(raw);
  assert.deepEqual(JSON.parse(JSON.stringify(state)), raw);
  const starrail = state.accounts.find(account => account.game === 'starrail')!;
  const genshin = state.accounts.find(account => account.game === 'genshin')!;
  const record = starrail.records[0];
  assert.equal(record.id, '9223372036854775807');
  assert.equal(record.time, '2025-04-09 12:00:00');
  assert.equal(record.autoUp?.signature, recordSignature(record, starrail.timezone));
  assert.equal(classifyFiveStar(record, categories('starrail')[0], starrail.timezone), 'up');
  assert.equal(classifyFiveStar(genshin.records[0], categories('genshin')[0], genshin.timezone), 'lost');
  // UIGF exchanges standard draw data and supplies the default count of one.
  const restored = importRecords(exportRecords(state.accounts, state.settings.appName));
  for (const original of state.accounts) {
    assert.deepEqual(restored.find(account => account.game === original.game && account.uid === original.uid), {
      ...original, records: original.records.map(({ isUp, autoUp, gachaId, ...record }) => {
        void isUp; void autoUp;
        return { ...record, count: record.count ?? '1', ...(original.game === 'starrail' ? { gachaId: gachaId ?? '' } : {}) };
      }),
    });
  }
  assert.deepEqual(mergeAccounts(state.accounts, restored), state.accounts.map(original => ({
    ...original, records: original.records.map(record => ({ ...record, count: record.count ?? '1' })),
  })));
  const reloaded = validateLoadedState(JSON.parse(JSON.stringify(state)));
  assert.deepEqual(reloaded.bannerLibrary, state.bannerLibrary);
  assert.deepEqual(reloaded.calibrationBackup, state.calibrationBackup);
  const undone = undoCalibration(reloaded);
  assert.equal(undone.restored, 1);
  assert.equal(undone.skipped, 0);
  assert.equal(undone.state.accounts[0].records[0].autoUp, undefined);
  assert.equal(undone.state.accounts[1].records[0].isUp, false);
});
