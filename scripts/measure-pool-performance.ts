import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { calculateStats, categories } from '../src/core';
import { StatsCache } from '../src/core/statsCache';
import { syntheticRecords } from '../tests/helpers/performance-records';

// Deterministic synthetic accounts. Times measure data preparation, not WebView paint latency.
const percentile = (rows: number[], p: number) => [...rows].sort((a, b) => a - b)[Math.floor((rows.length - 1) * p)];
const measure = (action: (i: number) => void, n = 180) => {
  const samples: number[] = [];
  for (let i = 0; i < n; i++) { const start = performance.now(); action(i); samples.push(performance.now() - start); }
  return { visits: n, totalMs: samples.reduce((a, b) => a + b, 0), medianMs: percentile(samples, .5), p95Ms: percentile(samples, .95) };
};
const results = [];
for (const game of ['genshin', 'starrail'] as const) {
  const records = syntheticRecords(game, 60000);
  const banners = categories(game);
  // Warm JIT, then reproduce the previous App's current-category work + tab counts.
  for (const category of banners) calculateStats(records, category, 8);
  const before = measure(i => {
    const category = banners[i % 3];
    const categoryRecords = records.filter(r => category.types.includes(r.gachaType));
    const stats = calculateStats(records, category, 8);
    const counts = banners.map(c => records.filter(r => c.types.includes(r.gachaType)).length);
    const filtered = [...categoryRecords].reverse().filter(r => r.rank === 5);
    assert.equal(counts[i % 3], stats.total); assert.equal(filtered.length, stats.fiveCount);
  });
  const cache = new StatsCache();
  const start = performance.now();
  const view = cache.get(game, '100000001', records, 8);
  const coldBuildMs = performance.now() - start;
  const after = measure(i => {
    const current = cache.get(game, '100000001', records, 8).categories.get(banners[i % 3].id)!;
    assert.equal(current, view.categories.get(banners[i % 3].id));
    assert.equal(current.byRank['5'].length, current.stats.fiveCount);
  });
  results.push({ game, records: records.length, before, after, coldBuildMs, beforeCalculations: before.visits, afterCalculations: cache.metrics.calculations, afterSwitchCalculations: 0 });
}
console.log(JSON.stringify({ measuredAt: new Date().toISOString(), node: process.version, results }, null, 2));
