import schema from './schemas/banner-data.schema.json';
import { PUBLIC_MAPPINGS, validatePublicDataset } from './banner-public-schema.mjs';
import { bannerGroup, effectiveBanners, validateLibrary } from './bannerLibrary';
import { parsePublicData } from './bannerPublic';
import type { BannerLibrary, GameId, HistoryBanner, PublicBanner, PublicDataset } from './types';

export { PUBLIC_MAPPINGS };
export const PUBLIC_SERVERS: Record<string, string> = { cn_official: '国服官服', cn_channel: '国服渠道服', asia: '国际亚洲服', europe: '国际欧洲服', america: '国际美洲服', tw_hk_mo: '国际港澳台服' };
export const POOL_LABELS: Record<string, string> = { beginner: '新手池', standard: '常驻池', character_event: '角色活动池', character_event_2: '角色活动池-2', weapon_event: '武器活动池', chronicled: '集录 / 溯光祈愿', light_cone_event: '光锥活动池', collab_character: '联动角色池', collab_light_cone: '联动光锥池' };
export const CATEGORY_LABELS: Record<string, string> = { character: '角色', weapon: '武器', light_cone: '光锥', standard: '常驻', beginner: '新手', chronicled: '集录', collab_character: '联动角色', collab_light_cone: '联动光锥' };
export const PHASES = schema.$defs.banner.properties.phase.enum;
export const VARIANTS = schema.$defs.banner.properties.variant.enum;
export const FATE_LIMITS = schema.$defs.banner.properties.fatePointLimit.enum;
export const ITEM_TYPES = schema.$defs.item.properties.type.enum;
export function time8(date = new Date()): string { return new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 19) + '+08:00'; }
export const publicGroup = bannerGroup;
export function newPublicBanner(game: GameId): PublicBanner {
  const start = time8().slice(0, 10);
  const mapping = PUBLIC_MAPPINGS[game].character_event;
  return { id: '', gameVersion: null, phase: null, poolType: 'character_event', category: mapping[2], names: { 'zh-CN': '' },
    gachaTypes: { raw: null, uigf: [mapping[1]] }, featured: { fiveStar: null, fourStar: null },
    regions: [{ server: 'cn_official', startAt: `${start}T00:00:00+08:00`, endAt: `${start}T23:59:59+08:00` }], sources: [{ provider: 'manual' }] };
}
export function savePublicRevision(library: BannerLibrary, game: GameId, banner: PublicBanner, original?: HistoryBanner): BannerLibrary {
  const stableId = original?.publicData?.id;
  if (stableId && banner.id !== stableId) throw new Error('已有卡池的内部 ID 不可修改。');
  const group = original ? publicGroup(original) : `v1:${banner.id}`;
  if ([...library.network, ...library.manual].some(row => row.publicData?.id === banner.id && (original ? publicGroup(row) !== group : true))) throw new Error('内部 ID 已存在，请核对卡池编号。');
  const data: PublicDataset = { schemaVersion: 1, game, generatedAt: time8(), banners: [banner] };
  validatePublicDataset(data);
  const previous = new Map(effectiveBanners(library).map(row => [row.id, row]));
  const rows = parsePublicData(data, game, 1, 'https://example.invalid/public/v1/manifest.json').map(row => {
    const old = previous.get(row.id);
    const notes = old?.notes || original?.notes;
    return { ...row, source: 'manual' as const, sourceUrl: banner.sources.find(source => source.url)?.url ?? '', revisionOf: group, enabled: old?.enabled ?? original?.enabled ?? true,
      ...(notes && !notes.startsWith('public/v1 · ') ? { notes } : {}) };
  });
  return validateLibrary({ ...library, manual: [...library.manual.filter(row => publicGroup(row) !== group), ...rows] });
}
export function publicDatasets(library: BannerLibrary): PublicDataset[] {
  const result: PublicDataset[] = [];
  for (const game of ['genshin', 'starrail'] as const) {
    const banners = new Map<string, PublicBanner>();
    for (const row of effectiveBanners(library).filter(row => row.game === game && row.publicData)) {
      const banner = row.publicData!;
      if (banners.has(banner.id) && JSON.stringify(banners.get(banner.id)) !== JSON.stringify(banner)) throw new Error(`卡池 ${banner.id} 的多服情报不一致，请重新保存完整情报。`);
      banners.set(banner.id, banner);
    }
    if (banners.size) result.push(validatePublicDataset({ schemaVersion: 1, game, generatedAt: time8(), banners: [...banners.values()].sort((a, b) => a.id.localeCompare(b.id)) }));
  }
  if (!result.length) throw new Error('尚无完整 Schema 情报。请先更新卡池数据、导入 public/v1 JSON 或添加完整卡池。');
  return result;
}
export async function publicBundleFiles(library: BannerLibrary): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const games: Record<string, unknown> = {};
  for (const data of publicDatasets(library)) {
    const path = `${data.game}.json`;
    files[path] = JSON.stringify(data, null, 2) + '\n';
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(files[path]));
    games[data.game] = { path, sha256: Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join(''), bannerCount: data.banners.length };
  }
  files['manifest.json'] = JSON.stringify({ schemaVersion: 1, generatedAt: time8(), games }, null, 2) + '\n';
  return files;
}
export async function exportPublicBundle(library: BannerLibrary): Promise<Uint8Array> {
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  for (const [name, text] of Object.entries(await publicBundleFiles(library))) zip.file(name, text);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}
