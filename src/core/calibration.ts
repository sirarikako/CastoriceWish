import { categories, classifyFiveStar } from './index';
import { effectiveBanners, matchBanner, recordKey, recordSignature } from './bannerLibrary';
import type { AppState, AutoUp, UpStatus, WishRecord } from './types';
import { completeRecordMetadata } from './recordMetadata';

export interface CalibrationRow { key: string; record: WishRecord; before: UpStatus; after: UpStatus; result?: AutoUp; reason: string; update: boolean; }
export interface CalibrationOptions { account: string; mode: 'unknown' | 'all'; }
export function autoCalibrate(state: AppState): AppState {
  const completed = completeRecordMetadata(state);
  return applyCalibration(completed, calibrationPreview(completed, { account: 'all', mode: 'all' }));
}
export function calibrationPreview(state: AppState, options: CalibrationOptions, checkedAt = new Date().toISOString()): CalibrationRow[] {
  const banners = effectiveBanners(state.bannerLibrary);
  const rows: CalibrationRow[] = [];
  for (const account of state.accounts) {
    if (options.account !== 'all' && options.account !== `${account.game}:${account.uid}`) continue;
    for (const record of account.records) {
      if (record.rank !== 5) continue;
      const category = categories(record.game).find(row => row.types.includes(record.gachaType));
      if (!category || ['standard', 'beginner'].includes(category.kind)) continue;
      const before = classifyFiveStar(record, category, account.timezone);
      const row: CalibrationRow = { key: recordKey(record), record, before, after: before, reason: '', update: false };
      if (record.isUp !== undefined) row.reason = '保留手动或导入文件的明确标记';
      else if (options.mode === 'unknown' && before !== 'unknown') row.reason = '仅补全待确认：保留已有自动判定';
      else {
        row.result = matchBanner(record, account.timezone, banners, checkedAt);
        row.after = row.result.status; row.reason = row.result.reason;
        // Repeated calibration with identical evidence is a no-op, regardless of wall-clock time.
        // Rust's JSON object order differs from JS insertion order after reload.
        const evidence = (value?: AutoUp) => value ? JSON.stringify([value.status, value.reason, value.bannerId, value.bannerName, value.sourceUrl, value.signature]) : '';
        row.update = evidence(record.autoUp) !== evidence(row.result);
      }
      rows.push(row);
    }
  }
  return rows;
}
export function applyCalibration(state: AppState, rows: CalibrationRow[]): AppState {
  const changes = new Map(rows.filter(row => row.update && row.result).map(row => [row.key, row]));
  const entries: NonNullable<AppState['calibrationBackup']>['entries'] = [];
  const accounts = state.accounts.map(account => ({ ...account, records: account.records.map(record => {
    const row = changes.get(recordKey(record));
    if (!row?.result || record.rank !== 5 || record.isUp !== undefined || row.result.signature !== recordSignature(record, account.timezone)
      || JSON.stringify(record.autoUp) !== JSON.stringify(row.record.autoUp)) return record;
    entries.push({ key: row.key, before: record.autoUp, after: row.result });
    return { ...record, autoUp: row.result };
  }) }));
  if (!entries.length) return state;
  return { ...state, accounts, calibrationBackup: { createdAt: new Date().toISOString(), entries } };
}
export function undoCalibration(state: AppState): { state: AppState; restored: number; skipped: number } {
  const entries = new Map(state.calibrationBackup?.entries.map(row => [row.key, row]) ?? []);
  let restored = 0;
  const accounts = state.accounts.map(account => ({ ...account, records: account.records.map(record => {
    const entry = entries.get(recordKey(record));
    if (!entry || record.rank !== 5 || record.isUp !== undefined || entry.after?.signature !== recordSignature(record, account.timezone)
      || JSON.stringify(record.autoUp) !== JSON.stringify(entry.after)) return record;
    restored++;
    const { autoUp: _, ...rest } = record;
    return entry.before ? { ...rest, autoUp: entry.before } : rest;
  }) }));
  return { state: { ...state, accounts, calibrationBackup: undefined }, restored, skipped: entries.size - restored };
}
