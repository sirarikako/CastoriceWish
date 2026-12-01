import snapshot from './builtin-v1.json';
import { applyPublicUpdate, cachedBannerHashes, checkPublicBanners, parsePublicData, validateManifest } from './bannerPublic';
import { EMPTY_LIBRARY } from './bannerLibrary';
import { autoCalibrate } from './calibration';
import { resolveManifestUrl } from './banner-source.mjs';
import type { AppState, DesktopApi, GameId, PublicBannerUpdate, PublicManifest } from './types';

const games: GameId[] = ['genshin', 'starrail'];
export interface BuiltinSnapshot { manifestUrl: string; manifest: PublicManifest; updates: PublicBannerUpdate[]; checkedAt: string; }
export async function decodeBuiltinSnapshot(value: { manifestUrl: string; manifest: unknown; files: Partial<Record<GameId, string>> }): Promise<BuiltinSnapshot> {
  const manifest = validateManifest(value.manifest);
  const updates: PublicBannerUpdate[] = [];
  for (const game of games) {
    const meta = manifest.games[game], raw = value.files[game];
    if (!meta || typeof raw !== 'string') throw new Error('内置 v1 卡池快照不完整。');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
    const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    if (hash !== meta.sha256) throw new Error('内置 v1 卡池 SHA-256 不匹配。');
    const data: unknown = JSON.parse(raw);
    parsePublicData(data, game, meta.bannerCount, value.manifestUrl);
    updates.push({ game, sha256: hash, data });
  }
  return { manifestUrl: value.manifestUrl, manifest, updates, checkedAt: new Date().toISOString() };
}
let builtin: Promise<BuiltinSnapshot> | undefined;
export const loadBuiltinBanners = () => builtin ??= decodeBuiltinSnapshot(snapshot);
export interface BannerRefresh {
  manifestUrl: string;
  network?: Awaited<ReturnType<typeof checkPublicBanners>>;
  fallback?: BuiltinSnapshot;
  errors: string[];
}
export async function prepareBannerRefresh(state: AppState, desktop: Pick<DesktopApi, 'fetchBannerUpdates'>, loader = loadBuiltinBanners): Promise<BannerRefresh> {
  const result: BannerRefresh = { manifestUrl: resolveManifestUrl(state.settings.bannerManifestUrl), errors: [] };
  try { result.network = await checkPublicBanners(state, desktop); result.errors.push(...result.network.errors); }
  catch (error) { result.errors.push(error instanceof Error ? error.message : String(error)); }
  if (result.errors.length) {
    try { result.fallback = await loader(); }
    catch (error) { result.errors.push(error instanceof Error ? error.message : String(error)); }
  }
  return result;
}
export function applyBannerRefresh(state: AppState, result: BannerRefresh): { state: AppState; fallbackGames: GameId[] } {
  let library = state.bannerLibrary ?? EMPTY_LIBRARY;
  const fallbackGames: GameId[] = [];
  for (const game of games) {
    const network = result.network;
    const update = network?.updates.find(row => row.game === game);
    if (update && network) {
      library = applyPublicUpdate(library, update, network.manifest, network.manifestUrl, network.checkedAt);
      continue;
    }
    const meta = network?.manifest.games[game];
    if (meta && cachedBannerHashes({ ...state, bannerLibrary: library }, network!.manifestUrl)[game] === meta.sha256) {
      // Even unchanged game bytes must retain the fetched full manifest locally.
      library = { ...library, publicCache: { ...library.publicCache, [game]: { manifestUrl: network!.manifestUrl, sha256: meta.sha256, manifest: network!.manifest } } };
      continue;
    }
    if (network && !meta) continue; // Unpublished games retain their local data.
    const fallback = result.fallback;
    const candidate = fallback?.updates.find(row => row.game === game);
    if (!candidate || !fallback) continue;
    const local = library.publicCache?.[game];
    const rows = library.network.filter(row => row.game === game);
    const validLocal = local?.manifest && rows.length && rows.every(row => row.publicData);
    if (validLocal && Date.parse(local.manifest!.generatedAt) >= Date.parse(fallback.manifest.generatedAt)) continue;
    library = applyPublicUpdate(library, candidate, fallback.manifest, fallback.manifestUrl, fallback.checkedAt);
    fallbackGames.push(game);
  }
  const next = library === state.bannerLibrary ? state : { ...state, bannerLibrary: library };
  return { state: autoCalibrate(next), fallbackGames };
}
