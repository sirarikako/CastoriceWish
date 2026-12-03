import { getCatalogItems } from './avatarCatalog';
import { effectiveBanners } from './bannerLibrary';
import type { AppState, GameId, WishRecord } from './types';

type Item = { id: string; name: string; itemType: string; rank: 3 | 4 | 5 };
const itemTypes = { character: '角色', weapon: '武器', light_cone: '光锥' };

/** Legacy/API records may omit item IDs; the bundled item catalog can predate new items.
 * Resolve missing metadata from exact, unambiguous catalog/v1 identities, never from a pool's
 * date or the fact that a pull is five-star. UP matching still runs separately afterwards.
 */
export function completeRecordMetadata(state: AppState): AppState {
  const byName = new Map<string, Map<string, Item>>();
  const byId = new Map<string, Map<string, Item>>();
  let avatarOverrides = state.settings.avatarOverrides;
  function add(game: GameId, item: Item, names = [item.name]) {
    const identity = `${item.id}:${item.itemType}:${item.rank}`;
    for (const [index, keys] of [[byId, [`${game}:${item.id}`]], [byName, names.filter(name => name.trim()).map(name => `${game}:${item.rank}:${name.trim()}`)]] as const) {
      for (const key of keys) {
        const matches = index.get(key) ?? new Map<string, Item>();
        matches.set(identity, item);
        index.set(key, matches);
      }
    }
  }
  for (const game of ['genshin', 'starrail'] as const) {
    for (const item of getCatalogItems(game)) add(game, item);
  }
  for (const banner of effectiveBanners(state.bannerLibrary)) {
    if (!banner.enabled || !banner.publicData) continue;
    for (const [rank, items] of [[5, banner.publicData.featured.fiveStar], [4, banner.publicData.featured.fourStar]] as const) {
      for (const item of items ?? []) {
        if (!item.itemId) continue;
        add(banner.game, { id: item.itemId, name: item.names['zh-CN'] ?? Object.values(item.names)[0], itemType: itemTypes[item.type], rank }, Object.values(item.names));
      }
    }
  }
  function complete(record: WishRecord): WishRecord {
    const missingType = !record.itemType || record.itemType === '未知';
    const missingName = !record.name || record.name === `未知物品 #${record.itemId}`;
    if (record.rank !== null && record.itemId && !missingType && !missingName) return record;
    // An existing ID is authoritative: a similar name must never replace it.
    const index = record.itemId ? byId : byName;
    const key = record.itemId ? `${record.game}:${record.itemId}` : `${record.game}:${record.rank}:${record.name.trim()}`;
    // A supplied item type may be localized. For a missing rank an exact ID
    // must resolve unambiguously even without comparing its translated label.
    const rankFromId = record.rank === null && Boolean(record.itemId);
    const matches = [...(index.get(key)?.values() ?? [])].filter(item =>
      (record.rank === null || record.rank === item.rank) && (rankFromId || missingType || item.itemType === record.itemType));
    if (matches.length !== 1) return record;
    const item = matches[0];
    const oldAvatar = avatarOverrides[`${record.game}:${record.name}`];
    const avatarKey = `${record.game}:${item.id}`;
    if (!record.itemId && oldAvatar && !avatarOverrides[avatarKey]) {
      avatarOverrides = { ...avatarOverrides, [avatarKey]: oldAvatar };
    }
    return { ...record, rank: record.rank ?? item.rank, itemId: record.itemId || item.id, itemType: missingType ? item.itemType : record.itemType, name: missingName ? item.name : record.name };
  }
  let changed = false;
  const accounts = state.accounts.map(account => {
    const records = account.records.map(complete);
    if (records.every((record, i) => record === account.records[i])) return account;
    changed = true;
    return { ...account, records };
  });
  return changed ? { ...state, accounts, ...(avatarOverrides === state.settings.avatarOverrides ? {} : { settings: { ...state.settings, avatarOverrides } }) } : state;
}
