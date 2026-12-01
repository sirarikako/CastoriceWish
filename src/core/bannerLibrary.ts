import { validateBanner, validateLibrary, validTime } from './banner-schema.mjs';
import type { AutoUp, BannerLibrary, BannerRegion, HistoryBanner, WishRecord } from './types';

export { validateBanner, validateLibrary };
export const REGION_LABELS: Record<BannerRegion, string> = { utc8: '国服 / 亚服 / 港澳台（UTC+8）', cn: '国服', cn_official: '国服官服', cn_channel: '国服渠道服', asia: '亚服', cht: '港澳台服', america: '美服', europe: '欧服', unknown: '待确认区服' };
export const EMPTY_LIBRARY: BannerLibrary = { network: [], manual: [], fetchedAt: {} };
export const bannerGroup = (row: HistoryBanner): string => row.revisionOf ?? (row.publicData ? `v1:${row.publicData.id}` : /^v1:((?:gi|hsr)-\d+):/.exec(row.id)?.[0].slice(0, -1) ?? row.id);
export function effectiveBanners(library: BannerLibrary = EMPTY_LIBRARY): HistoryBanner[] {
  const rows = new Map<string, HistoryBanner>();
  const replaced = new Set(library.manual.map(row => row.revisionOf).filter(Boolean));
  // Network rules require complete public/v1 metadata; local revisions take priority.
  for (const row of library.network.filter(row => row.publicData).filter(row => !replaced.has(bannerGroup(row))).concat(library.manual)) {
    const previous = rows.get(row.id);
    rows.set(row.id, row.gameVersion === undefined && previous?.gameVersion !== undefined ? { ...row, gameVersion: previous.gameVersion } : row);
  }
  return [...rows.values()];
}
export function bannerDateRange(banners: HistoryBanner[]): { start?: string; end?: string } {
  const starts = banners.map(row => row.start).filter(validTime).sort();
  // public/v1 endAt=null is stored as openEnded with a 9999 placeholder.
  const ends = banners.filter(row => !row.openEnded).map(row => row.end).filter(validTime).sort();
  return { start: starts[0]?.slice(0, 10), end: ends.at(-1)?.slice(0, 10) };
}
export function mergeManualBanners(library: BannerLibrary, rows: HistoryBanner[]): BannerLibrary {
  const groups = new Set(rows.map(row => row.revisionOf).filter(Boolean));
  return validateLibrary({ ...library, manual: [...new Map([...library.manual.filter(row => !groups.has(bannerGroup(row))), ...rows].map(row => [row.id, row])).values()] });
}
export function recordSignature(record: WishRecord, timezone?: number): string {
  return JSON.stringify([record.game, record.uid, record.gachaType, record.gachaId ?? '', record.itemId, record.rank, record.time, timezone ?? null]);
}
export function recordKey(record: WishRecord): string { return `${record.game}:${record.uid}:${record.id}`; }
function regionForRecord(record: WishRecord): BannerRegion {
  if (!/^\d{9}$/.test(record.uid)) return 'unknown';
  if (record.game === 'genshin' && record.uid.startsWith('3')) return 'cn_official';
  return ({ '1': 'cn_official', '2': 'cn_official', '5': 'cn_channel', '6': 'america', '7': 'europe', '8': 'asia', '9': 'cht' } as Record<string, BannerRegion>)[record.uid[0]] ?? 'unknown';
}
function regionMatches(row: BannerRegion, region: BannerRegion) {
  return row === region || row === 'cn' && ['cn_official', 'cn_channel'].includes(region) || row === 'utc8' && ['cn', 'cn_official', 'cn_channel', 'asia', 'cht'].includes(region) || row === 'unknown';
}
export function matchBanner(record: WishRecord, timezone: number | undefined, banners: HistoryBanner[], checkedAt = new Date().toISOString()): AutoUp {
  const base: AutoUp = { status: 'unknown', reason: '', bannerId: '', bannerName: '', sourceUrl: '', checkedAt, signature: recordSignature(record, timezone) };
  const unknown = (reason: string): AutoUp => ({ ...base, reason });
  if (record.rank !== 5) return unknown('仅对五星记录校准');
  if (!['301', '400', '302', '500', '11', '12', '21', '22'].includes(record.gachaType)) return unknown('此卡池不适用 UP 判定');
  if (!/^\d+$/.test(record.itemId) || !validTime(record.time)) return unknown('记录缺少有效物品 ID 或时间');
  const region = regionForRecord(record);
  const expectedTimezone = region === 'america' ? -5 : region === 'europe' ? 1 : 8;
  if (region === 'unknown' || timezone !== expectedTimezone) return unknown('账号区服或时区无法核实');
  const candidates = banners.filter(row => row.enabled && row.game === record.game && row.gachaType === record.gachaType
    && regionMatches(row.region, region)
    && (row.timezone === timezone || row.timezone === null)
    && record.time >= row.start && record.time <= row.end);
  if (!candidates.length) return unknown('没有覆盖此时间、区服和卡池的排期');
  const exactSchedule = (row: HistoryBanner) => row.precision === 'exact' && row.region !== 'unknown' && row.timezone !== null;
  // UP means membership in any applicable featured list, including Chronicled Wish.
  // A missing or different gacha_id must not override item, time and pool-type evidence.
  const featured = candidates.find(row => exactSchedule(row) && row.up5.some(item => item.id === record.itemId));
  if (featured) return { ...base, status: 'up', reason: '依据物品 ID、抽卡时间和卡池类型命中当期五星 UP 名单',
    bannerId: featured.id, bannerName: featured.name, sourceUrl: featured.sourceUrl };
  if (candidates.some(row => !exactSchedule(row) || !row.complete)) return unknown('匹配排期待完善：需核实区服、准确时间和完整五星 UP 名单');
  // Negative evidence requires every applicable list to be complete. The stored row
  // is one source of that evidence, not a claim to identify the actual parallel pool.
  const row = candidates[0];
  return { ...base, status: 'lost', reason: '依据抽卡时间和卡池类型，匹配卡池的完整五星 UP 名单均未包含此物品',
    bannerId: row.id, bannerName: row.name, sourceUrl: row.sourceUrl };
}
export function bannerConflicts(banners: HistoryBanner[]): Set<string> {
  const result = new Set<string>();
  for (let i = 0; i < banners.length; i++) for (let j = i + 1; j < banners.length; j++) {
    const a = banners[i], b = banners[j];
    const regionOverlap = regionMatches(a.region, b.region) || regionMatches(b.region, a.region);
    if (a.enabled && b.enabled && a.game === b.game && a.gachaType === b.gachaType && regionOverlap
      && a.start <= b.end && b.start <= a.end && !(a.gachaId && b.gachaId && a.gachaId !== b.gachaId)) { result.add(a.id); result.add(b.id); }
  }
  return result;
}
