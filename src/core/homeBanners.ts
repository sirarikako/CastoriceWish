import { effectiveBanners } from './bannerLibrary';
import { getAvatarUrl } from './index';
import { getCatalogItem } from './avatarCatalog';
import type { BannerLibrary, GameId, PublicItem } from './types';

const POOLS: Record<GameId, Record<string, { label: string; priority: number }>> = {
  genshin: { character_event: { label: '角色祈愿', priority: 0 }, character_event_2: { label: '角色祈愿', priority: 0 }, weapon_event: { label: '武器祈愿', priority: 1 } },
  starrail: { character_event: { label: '角色跃迁', priority: 0 }, light_cone_event: { label: '光锥跃迁', priority: 1 }, collab_character: { label: '联动角色跃迁', priority: 2 }, collab_light_cone: { label: '联动光锥跃迁', priority: 2 } },
};
export interface HomeBanner {
  id: string; game: GameId; name: string; type: string; priority: number;
  start: number; end: number | null; featured: PublicItem[];
}
export interface HomeBannerSelection { cards: HomeBanner[]; total: number; nextChange: number | null; }
export const publicName = (names: Record<string, string>) => names['zh-CN'] || Object.values(names).find(Boolean) || '名称待补充';

/** Read only the existing effective v1 library. Never fetch or reconstruct old schedules. */
export function currentHomeBanners(library: BannerLibrary | undefined, game: GameId, now = Date.now()): HomeBannerSelection {
  const unique = new Map<string, HomeBanner>();
  let nextChange: number | null = null;
  for (const row of effectiveBanners(library)) {
    const banner = row.publicData;
    if (row.game !== game || !row.enabled || row.region !== 'cn_official' || !banner) continue;
    const pool = POOLS[game][banner.poolType];
    const region = banner.regions.find(region => region.server === 'cn_official');
    if (!pool || !region) continue;
    // Projected HistoryBanner.end is inclusive (last second); v1 endAt is exclusive.
    const start = Date.parse(region.startAt), end = region.endAt === null ? null : Date.parse(region.endAt);
    if (!Number.isFinite(start) || end !== null && (!Number.isFinite(end) || end <= start)) continue;
    for (const boundary of [start, end]) if (boundary !== null && boundary > now && (nextChange === null || boundary < nextChange)) nextChange = boundary;
    if (now < start || end !== null && now >= end) continue;
    // gachaIds/server projections share the v1 ID. Separate light-cone pools keep their IDs.
    if (!unique.has(banner.id)) unique.set(banner.id, { id: banner.id, game, name: row.name, type: pool.label, priority: pool.priority, start, end, featured: banner.featured.fiveStar ?? [] });
  }
  const cards = [...unique.values()].sort((a, b) => a.priority - b.priority || b.start - a.start || a.id.localeCompare(b.id));
  return { cards: cards.slice(0, 3), total: cards.length, nextChange };
}

/** An absent/invalid ID must never activate getAvatarUrl's name lookup fallback. */
export function homeItemImage(game: GameId, item: PublicItem): string {
  if (!item.itemId || !/^\d{1,12}$/.test(item.itemId)) return '';
  const itemType = { character: '角色', weapon: '武器', light_cone: '光锥' }[item.type];
  if (game === 'genshin' && item.type === 'light_cone' || game === 'starrail' && item.type === 'weapon') return '';
  const known = getCatalogItem(game, item.itemId);
  if (known && known.itemType !== itemType) return '';
  return getAvatarUrl({ game, itemId: item.itemId, itemType, name: '', rank: 5, id: '', uid: '', gachaType: '', time: '' });
}

export function homeTime(time: number): string {
  return new Date(time + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
}
