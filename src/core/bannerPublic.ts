import { validateManifest } from './banner-manifest.mjs';
import { resolveManifestUrl } from './banner-source.mjs';
import { EMPTY_LIBRARY, validateBanner, validateLibrary } from './bannerLibrary';
import { PUBLIC_MAPPINGS as mappings, validatePublicDataset } from './banner-public-schema.mjs';
import type { AppState, BannerLibrary, BannerRegion, DesktopApi, GameId, HistoryBanner, PublicBannerUpdate, PublicNames } from './types';
export { validateManifest };
export type { PublicManifest as Manifest } from './types';
import type { PublicManifest as Manifest } from './types';
const servers: Record<string, [BannerRegion, number]> = { cn_official: ['cn_official', 8], cn_channel: ['cn_channel', 8], asia: ['asia', 8], tw_hk_mo: ['cht', 8], america: ['america', -5], europe: ['europe', 1] };
const name = (names: PublicNames) => names['zh-CN'] ?? Object.values(names)[0];
function version(value: unknown) {
  if ((value as { schemaVersion?: unknown })?.schemaVersion !== 1) throw new Error('卡池数据 schemaVersion 不受支持；当前仅支持 1，已忽略数据并保留本地卡池。');
}
export function parsePublicData(value: unknown, game: GameId, bannerCount: number, manifestUrl: string): HistoryBanner[] {
  version(value);
  const data = validatePublicDataset(value);
  if (data.game !== game || !data.banners.length || data.banners.length !== bannerCount || data.banners.length > 10000) throw new Error('卡池游戏或 bannerCount 不匹配，或数据为空。');
  const rows: HistoryBanner[] = [];
  const localTime = (time: string, zone: number, end = false) => new Date(Date.parse(time) + zone * 3600000 - (end ? 1000 : 0)).toISOString().slice(0, 19).replace('T', ' ');
  for (const banner of data.banners) {
    const mapping = mappings[game][banner.poolType];
    const chronicled = game === 'genshin' && banner.poolType === 'chronicled';
    const five = banner.featured.fiveStar;
    const complete = !!five?.length && five.every(item => item.itemId !== null);
    const up5 = (five ?? []).filter(item => item.itemId !== null).map(item => ({ id: item.itemId!, name: name(item.names) }));
    const sourceUrl = banner.sources.find(source => source.url)?.url ?? new URL(`${game}.json`, manifestUrl).href;
    for (const region of banner.regions) {
      const [server, zone] = servers[region.server];
      for (const gachaId of banner.gachaIds ?? ['']) rows.push(validateBanner({
        id: `v1:${banner.id}:${region.server}${gachaId ? `:${gachaId}` : ''}`, game, name: name(banner.names), gachaType: mapping[0], gachaId,
        gameVersion: banner.gameVersion, publicData: structuredClone(banner),
        region: server, timezone: zone, start: localTime(region.startAt, zone), end: region.endAt ? localTime(region.endAt, zone, true) : '9999-12-31 23:59:59',
        ...(region.endAt === null ? { openEnded: true } : {}), precision: 'exact', complete, enabled: true, up5, source: 'network', sourceUrl, updatedAt: data.generatedAt,
        ...((five ?? []).some(item => item.itemId === null) ? { unresolvedUp5: five!.filter(item => item.itemId === null).map(item => name(item.names)) } : {}),
        notes: `public/v1 · ${banner.id} · ${banner.gameVersion ?? '版本未知'} · ${banner.phase ?? '无'}期${banner.variant ? ` · ${banner.variant}` : ''}；各服务器独立排期；结束边界已转换为最后一秒。${!complete ? '五星名单或物品 ID 未知：已知物品可匹配 UP，未命中时保留待确认。' : ''}${chronicled ? '按当期五星名单判定 UP，不代表命中个人定轨目标。' : ''}`,
      }));
    }
  }
  return rows;
}
export function cachedBannerHashes(state: AppState, manifestUrl: string): Partial<Record<GameId, string>> {
  return Object.fromEntries(Object.entries(state.bannerLibrary?.publicCache ?? {}).filter(([game, cache]) => {
    const rows = state.bannerLibrary?.network.filter(row => row.game === game) ?? [];
    // Older caches discarded full metadata. Download them once even if bytes are unchanged.
    return cache.manifestUrl === manifestUrl && rows.length && rows.every(row => row.gameVersion !== undefined && row.publicData !== undefined);
  }).map(([game, cache]) => [game, cache.sha256]));
}
export function applyPublicUpdate(library: BannerLibrary, update: PublicBannerUpdate, manifest: Manifest, manifestUrl: string, checkedAt: string): BannerLibrary {
  const meta = manifest.games[update.game];
  if (!meta || meta.sha256 !== update.sha256) throw new Error('卡池摘要与 manifest 不匹配。');
  const rows = parsePublicData(update.data, update.game, meta.bannerCount, manifestUrl);
  return validateLibrary({ ...library, network: [...library.network.filter(row => row.game !== update.game), ...rows], fetchedAt: { ...library.fetchedAt, [update.game]: checkedAt }, publicCache: { ...library.publicCache, [update.game]: { manifestUrl, sha256: meta.sha256, manifest } } });
}
export async function checkPublicBanners(state: AppState, desktop: Pick<DesktopApi, 'fetchBannerUpdates'>) {
  const manifestUrl = resolveManifestUrl(state.settings.bannerManifestUrl);
  const result = await desktop.fetchBannerUpdates(manifestUrl, cachedBannerHashes(state, manifestUrl));
  const manifest = validateManifest(result.manifest);
  const errors = [...result.errors];
  const updates = result.updates.filter(update => {
    try { applyPublicUpdate(state.bannerLibrary ?? EMPTY_LIBRARY, update, manifest, manifestUrl, result.checkedAt); return true; }
    catch (error) { errors.push(`${update.game === 'genshin' ? '原神' : '星铁'}：${error instanceof Error ? error.message : String(error)}`); return false; }
  });
  return { ...result, manifest, manifestUrl, updates, errors };
}
