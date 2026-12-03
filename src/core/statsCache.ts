import { calculateOrderedStats, categories, compareRecords } from './index';
import type { BannerStats, FiveStarPull, GameId, WishRecord } from './types';

export interface CategoryView {
  stats: BannerStats;
  // Preserve the archive's table order, including archives not yet normalized by import.
  newestRecords: WishRecord[];
  byRank: Record<'all' | '3' | '4' | '5', WishRecord[]>;
  fiveStarsById: Map<string, FiveStarPull>;
  occurrences: Map<string, number>;
}
export interface AccountView { categories: Map<string, CategoryView>; totalFive: number; }

/** Records are immutable in all archive edits. Weak keys never retain obsolete archives. */
export class StatsCache {
  private cache = new WeakMap<WishRecord[], Map<string, AccountView>>();
  readonly metrics = { builds: 0, calculations: 0, hits: 0 };

  get(game: GameId, uid: string, records: WishRecord[], timezone?: number): AccountView {
    const key = JSON.stringify([game, uid, timezone ?? null]);
    let variants = this.cache.get(records);
    const existing = variants?.get(key);
    if (existing) { this.metrics.hits++; return existing; }
    const banners = categories(game);
    const buckets = new Map(banners.map(category => [category.id, [] as WishRecord[]]));
    const byType = new Map(banners.flatMap(category => category.types.map(type => [type, buckets.get(category.id)!] as const)));
    let totalFive = 0;
    for (const record of records) {
      byType.get(record.gachaType)?.push(record);
      if (record.rank === 5) totalFive++;
    }
    const result: AccountView = { totalFive, categories: new Map() };
    for (const category of banners) {
      const bucket = buckets.get(category.id)!;
      const newestRecords = [...bucket].reverse();
      const byRank: CategoryView['byRank'] = { all: newestRecords, '3': [], '4': [], '5': [] };
      for (const record of newestRecords) {
        if (record.rank !== null) byRank[record.rank].push(record);
      }
      const stats = calculateOrderedStats(bucket.sort(compareRecords), category, timezone);
      const occurrences = new Map<string, number>();
      for (const pull of stats.fiveStars) {
        const item = pull.record.itemId || pull.record.name;
        occurrences.set(item, (occurrences.get(item) || 0) + 1);
      }
      result.categories.set(category.id, { stats, newestRecords, byRank, occurrences, fiveStarsById: new Map(stats.fiveStars.map(pull => [pull.record.id, pull])) });
      this.metrics.calculations++;
    }
    if (!variants) { variants = new Map(); this.cache.set(records, variants); }
    // Also bound variants if a caller deliberately shares an empty array across many accounts.
    if (variants.size >= 8) variants.delete(variants.keys().next().value!);
    variants.set(key, result);
    this.metrics.builds++;
    return result;
  }
}
export const statsCache = new StatsCache();
