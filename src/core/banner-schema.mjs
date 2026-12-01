// Framework-independent validation. Rebuild known fields before persistence.
import { normalizeManifestUrl } from './banner-source.mjs';
import { PUBLIC_MAPPINGS, validatePublicDataset } from './banner-public-schema.mjs';
import { validateManifest } from './banner-manifest.mjs';
const text = (value, max = 200, empty = false) => {
  if (typeof value !== 'string' || value.length > max || (!empty && !value.trim())) throw new Error('卡池数据包含无效文本。');
  return value;
};
export function validTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) return false;
  const date = new Date(value.replace(' ', 'T') + 'Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19).replace('T', ' ') === value;
}
export function validateBanner(value) {
  if (!value || !['genshin', 'starrail'].includes(value.game)) throw new Error('卡池游戏无效。');
  const types = value.game === 'genshin' ? ['301', '400', '302', '500'] : ['11', '12', '21', '22'];
    if (![...types, ...(value.game === 'genshin' ? ['100', '200'] : ['1', '2'])].includes(value.gachaType) || !['utc8', 'cn', 'cn_official', 'cn_channel', 'asia', 'cht', 'america', 'europe', 'unknown'].includes(value.region)) throw new Error('卡池类型或区服无效。');
  if (!(value.timezone === null || Number.isInteger(value.timezone) && value.timezone >= -12 && value.timezone <= 14)) throw new Error('卡池时区无效。');
  if (!validTime(value.start) || !validTime(value.end) || value.start >= value.end) throw new Error('卡池起止时间无效，结束时间必须晚于开始时间。');
  if (!['exact', 'date'].includes(value.precision) || typeof value.complete !== 'boolean' || typeof value.enabled !== 'boolean') throw new Error('卡池完整性信息无效。');
  if (!['builtin', 'network', 'manual'].includes(value.source)) throw new Error('卡池来源无效。');
  if (!Array.isArray(value.up5) || value.up5.length > 30) throw new Error('五星 UP 名单无效。');
  const up5 = value.up5.map(item => {
    if (!item || !/^\d{1,20}$/.test(item.id)) throw new Error('物品 ID 必须为数字。');
    return { id: item.id, name: text(item.name) };
  });
  if (new Set(up5.map(item => item.id)).size !== up5.length) throw new Error('五星 UP 名单存在重复物品。');
  if (value.complete && (!up5.length || value.precision !== 'exact' || value.region === 'unknown' || value.timezone === null)) throw new Error('完整卡池需要五星 UP 名单、区服、时区和准确时间。');
  const sourceUrl = text(value.sourceUrl, 2000, true);
  if (sourceUrl) {
    let url;
    try { url = new URL(sourceUrl); } catch { throw new Error('来源链接无效。'); }
    if (url.protocol !== 'https:' || url.username || url.password || /authkey/i.test(sourceUrl)) throw new Error('来源必须是普通 HTTPS 链接。');
  }
  const gachaId = text(value.gachaId ?? '', 80, true);
  if (gachaId && !/^\d+$/.test(gachaId)) throw new Error('真实卡池 ID 必须为数字，不能填写公告编号。');
  if (value.identityComplete !== undefined && typeof value.identityComplete !== 'boolean') throw new Error('卡池 ID 核实状态无效。');
  if (value.openEnded !== undefined && typeof value.openEnded !== 'boolean') throw new Error('长期卡池状态无效。');
  if (value.unresolvedUp5 !== undefined && (!Array.isArray(value.unresolvedUp5) || value.unresolvedUp5.length > 30)) throw new Error('待核实物品名单无效。');
  if (value.complete && value.unresolvedUp5?.length) throw new Error('完整卡池不能包含 ID 待核实的物品。');
  if (value.identityComplete && (!gachaId || !up5.length || value.game !== 'starrail')) throw new Error('按 ID 校准需要星铁真实卡池 ID 和完整五星名单。');
  if (value.publicData !== undefined) {
    validatePublicDataset({ schemaVersion: 1, game: value.game, generatedAt: '2026-01-01T00:00:00+08:00', banners: [value.publicData] });
    const metadata = value.publicData;
    const server = value.region === 'cht' ? 'tw_hk_mo' : value.region;
    const region = metadata.regions.find(row => row.server === server);
    const zone = server === 'america' ? -5 : server === 'europe' ? 1 : 8;
    const localTime = (time, end = false) => new Date(Date.parse(time) + zone * 3600000 - (end ? 1000 : 0)).toISOString().slice(0, 19).replace('T', ' ');
    const nameOf = names => names['zh-CN'] ?? Object.values(names)[0];
    const items = (metadata.featured.fiveStar ?? []).filter(item => item.itemId !== null).map(item => ({ id: item.itemId, name: nameOf(item.names) }));
    if (!region || value.id !== `v1:${metadata.id}:${server}${gachaId ? `:${gachaId}` : ''}` || value.name !== nameOf(metadata.names)
      || value.gameVersion !== undefined && value.gameVersion !== metadata.gameVersion || value.gachaType !== PUBLIC_MAPPINGS[value.game][metadata.poolType][0]
      || value.timezone !== zone || value.start !== localTime(region.startAt) || value.end !== (region.endAt === null ? '9999-12-31 23:59:59' : localTime(region.endAt, true))
      || JSON.stringify(up5) !== JSON.stringify(items) || Boolean(value.openEnded) !== (region.endAt === null)
      || (metadata.gachaIds ?? ['']).includes(gachaId) === false) throw new Error('简化字段与完整情报 JSON 不一致，请在完整卡池编辑器中修改情报后重新导出。');
  }
  return { id: text(value.id, 160), game: value.game, name: text(value.name), gachaType: value.gachaType,
    region: value.region, timezone: value.timezone, start: value.start, end: value.end,
    precision: value.precision, complete: value.complete, enabled: value.enabled, up5,
    source: value.source, sourceUrl, updatedAt: text(value.updatedAt, 40), gachaId, notes: text(value.notes ?? '', 2000, true),
    ...(value.publicData === undefined ? {} : { publicData: structuredClone(value.publicData) }),
    ...(value.revisionOf === undefined ? {} : { revisionOf: text(value.revisionOf, 160) }),
    ...(value.gameVersion === undefined ? {} : { gameVersion: value.gameVersion === null ? null : text(value.gameVersion, 80) }),
    ...(value.openEnded === undefined ? {} : { openEnded: value.openEnded === true }),
    ...(value.unresolvedUp5 === undefined ? {} : { unresolvedUp5: value.unresolvedUp5.map(name => text(name)) }),
    ...(value.identityComplete === undefined ? {} : { identityComplete: value.identityComplete }) };
}
export function validateLibrary(value) {
  if (value === undefined) return { network: [], manual: [], fetchedAt: {} };
  if (!value || typeof value !== 'object') throw new Error('卡池库无效。');
  const list = (rows, source) => {
    if (!Array.isArray(rows) || rows.length > 10000) throw new Error('卡池数量无效。');
    const result = rows.map(validateBanner);
    if (result.some(row => row.source !== source) || new Set(result.map(row => row.id)).size !== result.length) throw new Error('卡池来源不一致或编号重复。');
    return result;
  };
  const fetchedAt = {};
  for (const game of ['genshin', 'starrail']) if (value.fetchedAt?.[game] !== undefined) fetchedAt[game] = text(value.fetchedAt[game], 40);
  const publicCache = {};
  for (const game of ['genshin', 'starrail']) if (value.publicCache?.[game] !== undefined) {
    const cache = value.publicCache[game];
    if (!cache || !/^[a-f0-9]{64}$/.test(cache.sha256)) throw new Error('卡池缓存摘要无效。');
    publicCache[game] = { manifestUrl: normalizeManifestUrl(cache.manifestUrl), sha256: cache.sha256 };
    if (cache.manifest !== undefined) {
      const manifest = validateManifest(cache.manifest);
      if (manifest.games[game]?.sha256 !== cache.sha256) throw new Error('本地 manifest 与卡池缓存摘要不一致。');
      publicCache[game].manifest = manifest;
    }
  }
  return { network: list(value.network, 'network'), manual: list(value.manual, 'manual'), fetchedAt,
    ...(value.publicCache === undefined ? {} : { publicCache }) };
}
export function validateAutoUp(value) {
  if (value === undefined) return undefined;
  if (!value || !['up', 'lost', 'unknown'].includes(value.status)) throw new Error('自动 UP 判定无效。');
  return { status: value.status, reason: text(value.reason, 500), bannerId: text(value.bannerId, 160, true),
    bannerName: text(value.bannerName, 200, true), sourceUrl: text(value.sourceUrl, 2000, true), checkedAt: text(value.checkedAt, 40), signature: text(value.signature, 500) };
}
export function validateCalibrationBackup(value) {
  if (value === undefined || value === null) return undefined;
  if (!value || !Array.isArray(value.entries) || value.entries.length > 1000000) throw new Error('校准备份无效。');
  return { createdAt: text(value.createdAt, 40), entries: value.entries.map(row => ({
    key: text(row.key, 200), before: validateAutoUp(row.before), after: validateAutoUp(row.after),
  })) };
}
