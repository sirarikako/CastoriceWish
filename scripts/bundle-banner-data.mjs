import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { DEFAULT_BANNER_MANIFEST_URL } from '../src/core/banner-source.mjs';
import { validateManifest } from '../src/core/banner-manifest.mjs';
import { validatePublicDataset } from '../src/core/banner-public-schema.mjs';

// Download everything before replacing the embedded snapshot. Never ship a stale
// snapshot as a successful refresh, or mix files from two manifest generations.
export async function fetchBannerSnapshot(source = DEFAULT_BANNER_MANIFEST_URL, fetcher = fetch) {
  async function get(url, maximum) {
    const response = await fetcher(url, { headers: { 'Cache-Control': 'no-cache', 'User-Agent': 'CastoriceWish' }, signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`获取最新内置卡池失败：HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maximum) throw new Error('内置卡池文件过大。');
    return bytes;
  }
  const manifest = validateManifest(JSON.parse((await get(source, 65536)).toString('utf8')));
  const files = {};
  for (const game of ['genshin', 'starrail']) {
    const meta = manifest.games[game];
    if (!meta) throw new Error(`最新 manifest 缺少 ${game}，不能生成完整备用快照。`);
    const bytes = await get(new URL(meta.path, source), 16 * 1024 * 1024);
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== meta.sha256) throw new Error(`${game} 内置卡池 SHA-256 不匹配。`);
    const data = validatePublicDataset(JSON.parse(bytes.toString('utf8')));
    if (data.game !== game || !data.banners.length || data.banners.length !== meta.bannerCount) throw new Error(`${game} 内置卡池游戏或数量不匹配。`);
    files[game] = bytes.toString('utf8');
  }
  return { manifestUrl: source, fetchedAt: new Date().toISOString(), manifest, files };
}
export async function bundleBannerData() {
  const snapshot = await fetchBannerSnapshot();
  const destination = new URL('../src/core/builtin-v1.json', import.meta.url);
  const temporary = new URL('../src/core/builtin-v1.json.tmp', import.meta.url);
  await fs.writeFile(temporary, JSON.stringify(snapshot) + '\n');
  await fs.rename(temporary, destination);
  console.log(`已内置最新 v1 卡池：${snapshot.manifest.generatedAt}，原神 ${snapshot.manifest.games.genshin.bannerCount} / 星铁 ${snapshot.manifest.games.starrail.bannerCount}`);
  return { manifestUrl: snapshot.manifestUrl, fetchedAt: snapshot.fetchedAt, manifest: snapshot.manifest };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  bundleBannerData().catch(error => { console.error(error); process.exitCode = 1; });
}
