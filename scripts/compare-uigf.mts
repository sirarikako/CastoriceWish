// Local-only audit. The report contains aggregate counts, never UIDs or pulls.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { categories, calculateStats, exportRecords, importRecords, mergeAccounts } from '../src/core/index.ts';
import { validateLoadedState } from '../src/storage.ts';

const directory = path.resolve(process.argv[2] || '外部测试用');
const output = path.resolve(process.argv[3] || '.qa/external-uigf-comparison.json');
const stateFile = path.join(directory, 'CastoriceWish_Data', 'state.json');
const sourceState = await readFile(stateFile);
const state = validateLoadedState(JSON.parse(sourceState.toString('utf8')));
const schema = JSON.parse(await readFile(new URL('../tests/fixtures/uigf-v4.2.schema.json', import.meta.url), 'utf8'));
const fingerprints = new Map([[stateFile, createHash('sha256').update(sourceState).digest('hex')]]);
const reports = [];
for (const name of (await readdir(directory)).filter(name => /^UIGF.*\.json$/i.test(name)).sort()) {
  const filename = path.join(directory, name);
  const bytes = await readFile(filename);
  fingerprints.set(filename, createHash('sha256').update(bytes).digest('hex'));
  const raw = JSON.parse(bytes.toString('utf8'));
  const accounts = importRecords(bytes.toString('utf8'));
  const text = exportRecords(accounts, 'CastoriceWish');
  const exported = JSON.parse(text);
  const normalized = accounts.map(account => ({
    ...account, records: account.records.map(record => ({ ...record, count: record.count ?? '1' })),
  }));
  assert.deepEqual(mergeAccounts(accounts, importRecords(text)), normalized, '标准记录回导合并不能更改已有抽卡数据或内部证据。');
  for (const account of accounts) {
    const gameKey = account.game === 'genshin' ? 'hk4e' : 'hkrpg';
    const source = raw[gameKey].find((value: { uid: string }) => String(value.uid) === account.uid);
    const destination = exported[gameKey].find((value: { uid: string }) => value.uid === account.uid);
    const outputRows = new Map<string, Record<string, unknown>>(destination.list.map((row: Record<string, unknown>) => [row.id, row]));
    const excludedFields = new Set<string>();
    const standardFields = schema.properties[gameKey].items.properties.list.items.properties;
    for (const row of source.list) {
      const after = outputRows.get(row.id)!;
      assert.ok(after, '导出缺少来源记录。');
      for (const [field, value] of Object.entries(row)) {
        // Compare exchanged fields only; third-party and CastoriceWish extensions stay local.
        if (!Object.hasOwn(standardFields, field)) {
          excludedFields.add(field);
          assert.equal(Object.hasOwn(after, field), false, '标准导出包含非标准扩展。');
          continue;
        }
        assert.deepEqual(after[field], value, `${account.game} 的 ${field} 往返不一致。`);
      }
    }
    const existing = state.accounts.find(value => value.game === account.game && value.uid === account.uid);
    assert.ok(existing, '当前档案缺少来源账号。');
    const existingRows = new Map(existing.records.map(record => [record.id, record]));
    const fields = ['gachaType', 'gachaId', 'itemId', 'count', 'time', 'name', 'itemType', 'rank'] as const;
    const differences: Record<string, number> = {};
    let missing = 0;
    for (const record of account.records) {
      const old = existingRows.get(record.id);
      if (!old) { missing++; continue; }
      for (const field of fields) if ((old[field] ?? '') !== (record[field] ?? '')) differences[field] = (differences[field] || 0) + 1;
    }
    const incomingIds = new Set(account.records.map(record => record.id));
    const merged = mergeAccounts(state.accounts, accounts).find(value => value.game === account.game && value.uid === account.uid)!;
    const stats = categories(account.game).map(category => {
      const ordered = [...destination.list].filter(row => category.types.includes(row.gacha_type)).sort((a, b) => a.time.localeCompare(b.time) || (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0));
      const actual = calculateStats(account.records, category, account.timezone);
      const five = ordered.filter(row => row.rank_type === '5').length;
      const four = ordered.filter(row => row.rank_type === '4').length;
      const lastReset = ordered.findLastIndex(row => row.rank_type === '5' || row.rank_type === undefined);
      const currentPity = ordered.length - lastReset - 1;
      assert.deepEqual([actual.total, actual.fiveCount, actual.fourCount, actual.currentPity], [ordered.length, five, four, currentPity]);
      return { category: category.id, count: actual.total, five, four, three: actual.threeCount, currentPity };
    });
    reports.push({ game: account.game, sourceApp: raw.info.export_app, sourceAppVersion: raw.info.export_app_version, sourceVersion: raw.info.version, exportedVersion: exported.info.version, sourceRecords: source.list.length, importedRecords: account.records.length, exportedRecords: destination.list.length, exactRoundTrip: true, duplicateIds: source.list.length - incomingIds.size, excludedNonstandardFields: [...excludedFields], stateRecords: existing.records.length, missingFromState: missing, onlyInState: existing.records.filter(record => !incomingIds.has(record.id)).length, sharedFieldDifferences: differences, mergedRecords: merged.records.length, stats });
  }
}
assert.ok(reports.length, '没有找到 UIGF 文件。');
for (const [filename, fingerprint] of fingerprints) assert.equal(createHash('sha256').update(await readFile(filename)).digest('hex'), fingerprint, '来源文件被修改。');
await mkdir(path.dirname(output), { recursive: true });
await writeFile(output, JSON.stringify({ checkedAt: new Date().toISOString(), sourceFilesUnchanged: true, reports }, null, 2));
console.log(JSON.stringify({ report: output, sourceFilesUnchanged: true, reports }, null, 2));
