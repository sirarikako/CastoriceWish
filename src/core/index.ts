import config from '../../app.config.json';
import { APP_VERSION } from '../version';
import appearanceDefaults from '../../appearance.defaults.json';
import type { AppearanceSettings } from './types';
import { getCatalogAvatar, lookupItem } from './avatarCatalog';
import { recordSignature } from './bannerLibrary';
import { validateAutoUp } from './banner-schema.mjs';
import type { Account, AppSettings, AppState, BannerCategory, BannerStats, GameId, UpStatus, WishRecord } from './types';

export type { Account, AppSettings, AppState, BannerCategory, BannerStats, FiveStarPull, GameId, UpStatus, WishRecord } from './types';

export const DEFAULT_SETTINGS: AppSettings = {
  appName: config.productName,
  background: '',
  backgroundOpacity: 100,
  appearance: appearanceDefaults as AppearanceSettings,
  appearanceIntroSeen: false,
  gamePaths: { genshin: '', starrail: '' },
  logPaths: { genshin: '', starrail: '' },
  avatarOverrides: {},
};

export function emptyState(): AppState {
  return { version: 1, accounts: [], settings: structuredClone(DEFAULT_SETTINGS), updatedAt: null };
}

const BANNERS: Record<GameId, BannerCategory[]> = {
  genshin: [
    { id: 'character', label: '角色活动祈愿', shortLabel: '角色 UP', types: ['301', '400'], pity: 90, kind: 'character' },
    { id: 'weapon', label: '武器活动祈愿', shortLabel: '武器 UP', types: ['302'], pity: 80, kind: 'weapon' },
    { id: 'standard', label: '常驻祈愿', shortLabel: '常驻', types: ['200'], pity: 90, kind: 'standard' },
    { id: 'chronicled', label: '集录祈愿', shortLabel: '集录', types: ['500'], pity: 90, kind: 'chronicled' },
    { id: 'beginner', label: '新手祈愿', shortLabel: '新手', types: ['100'], pity: 20, kind: 'beginner' },
  ],
  starrail: [
    { id: 'character', label: '角色活动跃迁', shortLabel: '角色 UP', types: ['11'], pity: 90, kind: 'character' },
    { id: 'weapon', label: '光锥活动跃迁', shortLabel: '光锥 UP', types: ['12'], pity: 80, kind: 'weapon' },
    { id: 'standard', label: '群星跃迁', shortLabel: '常驻', types: ['1'], pity: 90, kind: 'standard' },
    { id: 'beginner', label: '始发跃迁', shortLabel: '新手', types: ['2'], pity: 50, kind: 'beginner' },
    { id: 'collab-character', label: '联动角色跃迁', shortLabel: '联动角色', types: ['21'], pity: 90, kind: 'character' },
    { id: 'collab-weapon', label: '联动光锥跃迁', shortLabel: '联动光锥', types: ['22'], pity: 80, kind: 'weapon' },
  ],
};

export function categories(game: GameId): BannerCategory[] {
  return BANNERS[game].map(category => ({ ...category, types: [...category.types] }));
}

type JsonObject = Record<string, unknown>;
const LANGUAGES = new Set(['de-de', 'en-us', 'es-es', 'fr-fr', 'id-id', 'it-it', 'ja-jp', 'ko-kr', 'pt-pt', 'ru-ru', 'th-th', 'tr-tr', 'vi-vn', 'zh-cn', 'zh-tw']);
const API_LANGUAGE_ALIASES = new Map([
  ['en', 'en-us'], ['de', 'de-de'], ['es', 'es-es'], ['fr', 'fr-fr'],
  ['id', 'id-id'], ['it', 'it-it'], ['ja', 'ja-jp'], ['ko', 'ko-kr'],
  ['pt', 'pt-pt'], ['ru', 'ru-ru'], ['th', 'th-th'], ['tr', 'tr-tr'],
  ['vi', 'vi-vn'], ['zh', 'zh-cn'],
]);
const GAME_KEYS: Record<GameId, 'hk4e' | 'hkrpg'> = { genshin: 'hk4e', starrail: 'hkrpg' };
export const UIGF_VERSION = 'v4.2';

export function exportRecordsFileName(accounts: Account[], date = new Date(), scope: 'current' | 'all' = 'current'): string {
  const day = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
  if (scope === 'all') return `UIGF_${UIGF_VERSION}_ALL_${day}_CastoriceWish.json`;
  const games = (['genshin', 'starrail'] as const).filter(game => accounts.some(account => account.game === game));
  const names = { genshin: 'GenshinImpact', starrail: 'HonkaiStarRail' };
  const groups = games.map(game => ({ name: names[game], uids: [...new Set(accounts.filter(account => account.game === game).map(account => account.uid))].sort() }));
  const filename = (labels: string[]) => `UIGF_${UIGF_VERSION}_${labels.join('+')}_${day}_CastoriceWish.json`;
  const full = filename(groups.map(group => `${group.name}_${group.uids.join('+')}`));
  // Keep large multi-account archives within the native dialog's filename limit.
  return full.length <= 200 ? full : filename(groups.map(group => `${group.name}_${group.uids[0]}${group.uids.length > 1 ? `+${group.uids.length - 1}more` : ''}`));
}

function object(value: unknown, label: string): JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} 必须是对象。`);
  return value as JsonObject;
}

function string(value: unknown, label: string, required = true): string {
  if (value === undefined || value === null) {
    if (!required) return '';
    throw new Error(`${label} 缺失。`);
  }
  if (typeof value === 'string') {
    if (required && !value.trim()) throw new Error(`${label} 不能为空。`);
    return value;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  throw new Error(`${label} 必须是字符串或安全整数；长记录 ID 请使用字符串，避免精度丢失。`);
}

function uidString(value: unknown, label = 'UID'): string {
  const uid = string(value, label);
  if (!/^\d+$/.test(uid)) throw new Error(`${label} 必须仅包含数字。`);
  return uid;
}

function timezoneForUid(uid: string): number {
  // UIGF's server-local time is never transformed into the computer's timezone.
  return uid.startsWith('6') ? -5 : uid.startsWith('7') ? 1 : 8;
}

function timezone(value: unknown, uid: string, required = false): number {
  if (value === undefined) {
    if (required) throw new Error(`UID ${uid} 缺少 timezone。`);
    return timezoneForUid(uid);
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < -12 || value > 14) throw new Error(`UID ${uid} 的时区必须是 -12 至 14 的整数。`);
  return value;
}

function language(value: unknown): string {
  if (value === undefined || value === '') return 'zh-cn';
  if (typeof value !== 'string' || !LANGUAGES.has(value.toLowerCase())) throw new Error('不支持的语言代码。请使用 zh-cn、en-us 等 UIGF 语言代码。');
  return value.toLowerCase();
}

function validTime(value: unknown, label: string): string {
  const result = string(value, label);
  const parts = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(result);
  if (!parts) throw new Error(`${label} 格式必须为 YYYY-MM-DD HH:mm:ss。`);
  const [, ys, ms, ds, hs, mins, ss] = parts;
  const [y, m, d, h, min, s] = [ys, ms, ds, hs, mins, ss].map(Number);
  const calendar = new Date(0);
  calendar.setUTCFullYear(y, m - 1, d);
  calendar.setUTCHours(h, min, s, 0);
  if (calendar.getUTCFullYear() !== y || calendar.getUTCMonth() !== m - 1 || calendar.getUTCDate() !== d || calendar.getUTCHours() !== h || calendar.getUTCMinutes() !== min || calendar.getUTCSeconds() !== s) throw new Error(`${label} 包含无效日期。`);
  return result;
}

function readRecord(game: GameId, accountUid: string, value: unknown, index: number, strict: boolean): WishRecord {
  const row = object(value, `第 ${index + 1} 条记录`);
  const label = `UID ${accountUid} 第 ${index + 1} 条记录`;
  const id = string(row.id, `${label} ID`);
  if (!/^\d{1,19}$/.test(id)) throw new Error(`${label} ID 必须是 1 至 19 位数字字符串。`);
  if (row.uid !== undefined && uidString(row.uid) !== accountUid) throw new Error(`${label} UID 与所属账号不一致，已停止导入。`);
  const gachaType = string(row.gacha_type ?? row.uigf_gacha_type, `${label} 卡池类型`);
  if (!BANNERS[game].some(banner => banner.types.includes(gachaType))) throw new Error(`${label} 包含不支持的卡池类型 ${gachaType}。请更新程序后重试。`);
  if (game === 'genshin' && row.uigf_gacha_type !== undefined) {
    const expected = gachaType === '400' ? '301' : gachaType;
    if (string(row.uigf_gacha_type, `${label} UIGF 卡池类型`) !== expected) throw new Error(`${label} 的 gacha_type 与 uigf_gacha_type 不一致。`);
  }
  let itemId = string(row.item_id, `${label} 物品 ID`, false);
  const suppliedName = string(row.name, `${label} 名称`, false);
  const catalog = lookupItem(game, itemId, suppliedName);
  if (!itemId) itemId = catalog && 'id' in catalog ? String(catalog.id) : '';
  if (!itemId && strict) throw new Error(`${label} 缺少 item_id。`);
  const rankValue = row.rank_type ?? catalog?.rank;
  const rank = rankValue === undefined ? null : Number(rankValue);
  if (rank !== null && rank !== 3 && rank !== 4 && rank !== 5) throw new Error(`${label} 星级无效。`);
  const count = row.count === undefined ? undefined : string(row.count, `${label} count`);
  if (count !== undefined && !/^[1-9]\d*$/.test(count)) throw new Error(`${label} count 必须是正整数字符串。`);
  if (game === 'starrail' && strict && row.gacha_id === undefined) throw new Error(`${label} 缺少 gacha_id。`);
  // Genshin gacha_id and UP evidence are optional legacy extensions, not UIGF fields.
  const gachaId = game === 'starrail' ? string(row.gacha_id, `${label} gacha_id`, false)
    : typeof row.gacha_id === 'string' || Number.isSafeInteger(row.gacha_id) ? String(row.gacha_id) : undefined;
  const isUp = typeof row.is_up === 'boolean' ? row.is_up : typeof row.isUp === 'boolean' ? row.isUp : undefined;
  let autoUp: WishRecord['autoUp'];
  if (rank === 5) {
    try { autoUp = validateAutoUp(row.castorice_auto_up); }
    catch { /* An invalid optional extension must not reject a valid standard record. */ }
  }
  return {
    id, game, uid: accountUid, gachaType, itemId,
    name: suppliedName || catalog?.name || `未知物品 #${itemId}`,
    itemType: string(row.item_type, `${label} 物品类型`, false) || catalog?.itemType || '未知',
    rank, time: validTime(row.time, `${label} 时间`), ...(count === undefined ? {} : { count }),
    ...(gachaId === undefined ? {} : { gachaId }),
    ...(isUp === undefined ? {} : { isUp }),
    ...(autoUp === undefined ? {} : { autoUp }),
  };
}

function parseAccount(game: GameId, value: unknown, strict: boolean): Account {
  const raw = object(value, '账号');
  const uid = uidString(raw.uid);
  if (!Array.isArray(raw.list)) throw new Error(`UID ${uid} 的 list 必须是数组。`);
  const account: Account = {
    game, uid, timezone: timezone(raw.timezone, uid, strict), lang: language(raw.lang),
    records: raw.list.map((row, i) => readRecord(game, uid, row, i, strict)),
  };
  return mergeAccounts([], [account])[0];
}

/** Parses every supported record, or rejects the entire file with a useful error. */
export function importRecords(text: string): Account[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''), (key, value, context?: { source?: string }) => {
      // Modern WebView2 exposes the original number token before IEEE-754 rounding.
      if (key === 'uid' && typeof value === 'number' && !Number.isSafeInteger(value) && context?.source && /^\d+$/.test(context.source)) return context.source;
      return value;
    });
  } catch { throw new Error('文件不是有效的 JSON。请选择 UIGF / SRGF 抽卡记录文件。'); }
  const root = object(parsed, '文件根节点');
  const info = object(root.info, 'info');
  if (typeof info.version === 'string') {
    if (!['v4.0', 'v4.1', 'v4.2'].includes(info.version)) throw new Error(`尚不支持 UIGF ${info.version}。支持 v4.0、v4.1、v4.2。`);
    const accounts: Account[] = [];
    for (const game of ['genshin', 'starrail'] as const) {
      const key = GAME_KEYS[game];
      if (root[key] !== undefined) {
        if (!Array.isArray(root[key])) throw new Error(`${key} 必须是账号数组。`);
        accounts.push(...(root[key] as unknown[]).map(account => parseAccount(game, account, true)));
      }
    }
    // The official schema also permits info-only archives and games we do not handle.
    return mergeAccounts([], accounts);
  }
  const srgf = info.srgf_version;
  const uigf = info.uigf_version;
  const game: GameId = typeof srgf === 'string' ? 'starrail' : 'genshin';
  if (game === 'starrail' ? srgf !== 'v1.0' : typeof uigf !== 'string' || !/^v(?:2\.[0-4]|3\.0)$/.test(uigf)) throw new Error('无法识别标准版本。支持 UIGF v2.0–v4.2 与 SRGF v1.0。');
  return [parseAccount(game, { ...info, list: root.list, timezone: info.region_time_zone }, false)];
}

/** Keeps API IDs as strings: they exceed Number.MAX_SAFE_INTEGER. */
export function compareRecords(a: WishRecord, b: WishRecord): number {
  // Server-local timestamps sort lexically and preserve historical synthetic IDs.
  if (a.time !== b.time) return a.time < b.time ? -1 : 1;
  if (/^\d+$/.test(a.id) && /^\d+$/.test(b.id)) {
    const left = BigInt(a.id), right = BigInt(b.id);
    if (left !== right) return left < right ? -1 : 1;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function mergeAccounts(existing: Account[], incoming: Account[]): Account[] {
  const accounts = new Map<string, Account>();
  for (const account of [...existing, ...incoming]) {
    const key = `${account.game}:${account.uid}`;
    const previous = accounts.get(key);
    const records = new Map<string, WishRecord>((previous?.records || []).map(record => [record.id, { ...record }]));
    const offset = previous?.timezone ?? account.timezone;
    for (const input of account.records) {
      let record = input;
      if (offset !== account.timezone) {
        // Convert only when combining two representations of the same account.
        const instant = Date.parse(input.time.replace(' ', 'T') + 'Z');
        const time = new Date(instant + (offset - account.timezone) * 3600000).toISOString().slice(0, 19).replace('T', ' ');
        record = { ...input, time: validTime(time, '合并后的抽取时间') };
      }
      if (record.game !== account.game || record.uid !== account.uid) throw new Error(`记录 ${record.id} 与所属账号不一致。`);
      const old = records.get(record.id);
      records.set(record.id, {
        ...old, ...record, rank: record.rank ?? old?.rank ?? null,
        ...(old?.gachaId && !record.gachaId ? { gachaId: old.gachaId } : {}),
        ...(old?.itemId && !record.itemId ? { itemId: old.itemId } : {}),
        ...(old?.name && record.name.startsWith('未知物品 #') ? { name: old.name } : {}),
        ...(old?.itemType && record.itemType === '未知' ? { itemType: old.itemType } : {}),
        ...(old?.isUp !== undefined ? { isUp: old.isUp } : {}),
        ...(record.autoUp === undefined && old?.autoUp ? { autoUp: old.autoUp } : {}),
      });
    }
    accounts.set(key, { ...previous, ...account, timezone: offset, records: [...records.values()].sort(compareRecords) });
  }
  return [...accounts.values()];
}

export function fromApiRecords(game: GameId, raw: Record<string, unknown>[]): Account[] {
  const grouped = new Map<string, JsonObject[]>();
  for (const value of raw) {
    const row = object(value, 'API 记录');
    const uid = uidString(row.uid, 'API UID');
    const group = grouped.get(uid) || [];
    group.push(row);
    grouped.set(uid, group);
  }
  return [...grouped.entries()].map(([uid, list]) => parseAccount(game, {
    uid, list,
    lang: typeof list[0]?.lang === 'string' ? API_LANGUAGE_ALIASES.get(list[0].lang.toLowerCase()) ?? list[0].lang : list[0]?.lang ?? 'zh-cn',
    timezone: list[0]?.timezone ?? list[0]?.region_time_zone ?? timezoneForUid(uid),
  }, false));
}

export function exportRecords(accounts: Account[], appName: string): string {
  const result: JsonObject = {
    info: { export_timestamp: Math.floor(Date.now() / 1000), export_app: appName, export_app_version: APP_VERSION, version: UIGF_VERSION },
  };
  for (const account of mergeAccounts([], accounts)) {
    uidString(account.uid);
    const list = account.records.map(record => {
      if (!record.itemId) throw new Error(`UID ${account.uid} 的“${record.name || '未知物品'}”缺少 item_id，无法导出为 UIGF 4.2。记录仍保留在本地；请从原工具导出包含完整 item_id 的文件后重新导入。`);
      // Explicit standard-field whitelist. Never serialize internal records or UP evidence.
      const common = {
        gacha_type: record.gachaType, item_id: record.itemId, count: record.count ?? '1',
        time: record.time, id: record.id,
        ...(record.name && record.name !== `未知物品 #${record.itemId}` ? { name: record.name } : {}),
        ...(record.itemType && record.itemType !== '未知' ? { item_type: record.itemType } : {}),
        ...(record.rank === null ? {} : { rank_type: String(record.rank) }),
      };
      const item: JsonObject = account.game === 'genshin'
        ? { ...common, uigf_gacha_type: record.gachaType === '400' ? '301' : record.gachaType }
        : { ...common, gacha_id: record.gachaId || '' };
      // Catch invalid persisted data before producing a non-interoperable archive.
      readRecord(account.game, account.uid, item, 0, false);
      return item;
    });
    const key = GAME_KEYS[account.game];
    const group = (result[key] ??= []) as JsonObject[];
    group.push({
      uid: account.uid, timezone: timezone(account.timezone, account.uid), lang: language(account.lang), list,
    });
  }
  return JSON.stringify(result, null, 2);
}

export function classifyFiveStar(record: WishRecord, category: BannerCategory, timezone?: number): UpStatus {
  if (record.rank !== 5) return 'unknown';
  if (category.kind === 'standard' || category.kind === 'beginner') return 'standard';
  if (record.isUp !== undefined) return record.isUp ? 'up' : 'lost';
  if (record.autoUp?.signature === recordSignature(record, timezone)) return record.autoUp.status;
  return 'unknown';
}

export function calculateStats(records: WishRecord[], category: BannerCategory, timezone?: number): BannerStats {
  const ordered = records.filter(record => category.types.includes(record.gachaType)).sort(compareRecords);
  return calculateOrderedStats(ordered, category, timezone);
}

/** Same calculation, for an already filtered, chronologically ordered category. */
export function calculateOrderedStats(ordered: readonly WishRecord[], category: BannerCategory, timezone?: number): BannerStats {
  const stats: BannerStats = { total: ordered.length, fiveCount: 0, fourCount: 0, threeCount: 0, currentPity: 0, fiveStars: [], averagePity: null, upCount: 0, lostCount: 0, unknownCount: 0, nextGuarantee: null };
  let partial = false;
  for (const record of ordered) {
    if (record.rank === null) {
      partial = true;
      stats.currentPity = 0;
      continue;
    }
    stats.currentPity++;
    if (record.rank === 3) stats.threeCount++;
    else if (record.rank === 4) stats.fourCount++;
    else if (record.rank === 5) {
      stats.fiveCount++;
      const status = classifyFiveStar(record, category, timezone);
      stats.fiveStars.push({ record, pity: stats.currentPity, partial, status });
      if (status === 'up') stats.upCount++;
      else if (status === 'lost') stats.lostCount++;
      else if (status === 'unknown') stats.unknownCount++;
      stats.currentPity = 0;
      partial = false;
    }
  }
  if (partial) stats.currentPityPartial = true;
  const completeIntervals = stats.fiveStars.filter(pull => !pull.partial);
  stats.averagePity = completeIntervals.length ? completeIntervals.reduce((sum, pull) => sum + pull.pity, 0) / completeIntervals.length : null;
  stats.fiveStars.reverse();
  if (category.kind === 'character' || category.kind === 'weapon') {
    const latest = partial ? undefined : stats.fiveStars[0]?.status;
    stats.nextGuarantee = latest === 'lost' ? 'large' : latest === 'up' ? 'small' : 'unknown';
  } else if (category.kind === 'chronicled') {
    // The archive has no selected path or fate points, which reset between banners.
    stats.nextGuarantee = 'unknown';
  }
  return stats;
}

export function getAvatarUrl(record: WishRecord): string {
  const known = getCatalogAvatar(record.game, record.itemId, record.name);
  if (known) return known;
  // Future items can resolve by the official ID without borrowing another character's image.
  if (/^\d{1,12}$/.test(record.itemId) && (record.itemType === '角色' || record.game === 'genshin' && record.itemType === '武器')) return `cw-item:${record.game}:${record.itemType === '角色' ? 'character' : 'weapon'}:${record.itemId}`;
  if (record.game === 'starrail' && record.itemType === '光锥' && /^\d{5}$/.test(record.itemId)) return `https://enka.network/ui/hsr/SpriteOutput/LightConeMaxFigures/${record.itemId}.png`;
  const initials = record.name.slice(0, 2).replace(/[<>&"']/g, '');
  const glyph = record.itemType.includes('武器') || record.itemType.includes('光锥') ? '◇' : initials || '?';
  return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><rect width="128" height="128" rx="24" fill="#263445"/><path d="M15 107 107 15M15 15l92 92" stroke="#536674" stroke-width="1"/><text x="64" y="75" text-anchor="middle" font-family="sans-serif" font-size="36" fill="#d2e6df">${glyph}</text></svg>`)}`;
}
