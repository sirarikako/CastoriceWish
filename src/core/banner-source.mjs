export const DEFAULT_BANNER_MANIFEST_URL = 'https://raw.githubusercontent.com/sirarikako/PolyxiaBannerData/main/public/v1/manifest.json';
const LEGACY_BANNER_MANIFEST_URL = 'https://raw.githubusercontent.com/sirarikako/CastoriceWishBannerData/main/public/v1/manifest.json';
// Resolve saved settings separately from cache provenance, which must keep its original source.
export function resolveManifestUrl(value) {
  const url = normalizeManifestUrl(value);
  return [LEGACY_BANNER_MANIFEST_URL, 'https://raw.githubusercontent.com/sirarikako/PolyciaBannerData/main/public/v1/manifest.json'].includes(url) ? DEFAULT_BANNER_MANIFEST_URL : url;
}
export function normalizeManifestUrl(value = DEFAULT_BANNER_MANIFEST_URL) {
  let url;
  try { url = new URL(value.trim()); } catch { throw new Error('卡池数据地址无效。'); }
  if (value.length > 2000 || !(url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) || url.username || url.password || url.search || url.hash || /authkey/i.test(value)) throw new Error('请填写不含授权信息、查询参数的 HTTPS 卡池地址（本机镜像可用 HTTP）。');
  if (url.hostname === 'github.com' && /^\/[^/]+\/[^/]+\/blob\//.test(url.pathname)) {
    url.hostname = 'raw.githubusercontent.com'; url.pathname = url.pathname.replace('/blob/', '/');
  }
  if (!url.pathname.endsWith('/manifest.json')) url.pathname = url.pathname.replace(/\/$/, '') + '/manifest.json';
  return url.href;
}
