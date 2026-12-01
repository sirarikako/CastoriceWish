import validators from './banner-v1-validators.mjs';

export const PUBLIC_MAPPINGS = {
  genshin: { beginner: ['100', '100', 'beginner'], standard: ['200', '200', 'standard'], character_event: ['301', '301', 'character'], character_event_2: ['400', '301', 'character'], weapon_event: ['302', '302', 'weapon'], chronicled: ['500', '500', 'chronicled'] },
  starrail: { beginner: ['2', '2', 'beginner'], standard: ['1', '1', 'standard'], character_event: ['11', '11', 'character'], light_cone_event: ['12', '12', 'light_cone'], collab_character: ['21', '21', 'character'], collab_light_cone: ['22', '22', 'light_cone'] },
};
export const allowsOpenEnd = (game, poolType) => ['standard', 'beginner'].includes(poolType) || game === 'starrail' && ['collab_character', 'collab_light_cone'].includes(poolType);
export function validatePublicDataset(value) {
  if (value?.schemaVersion !== 1) throw new Error('卡池数据 schemaVersion 不受支持；当前仅支持 1。');
  if (!validators.dataset(value)) {
    const error = validators.dataset.errors?.[0];
    throw new Error(`卡池 JSON 不符合 v1 Schema：${error?.instancePath || '/'} ${error?.message ?? ''}。`);
  }
  if (value.banners.length > 10000) throw new Error('卡池数量超过 10000。');
  const seen = new Set();
  for (const banner of value.banners) {
    const fail = message => { throw new Error(`卡池 ${banner.id}：${message}`); };
    for (const raw of [...banner.sources.map(source => source.url).filter(Boolean), ...Object.values(banner.images ?? {})]) {
      const url = new URL(raw);
      if (url.username || url.password || /authkey/i.test(raw)) fail('图片或来源链接不能包含授权信息。');
    }
    if (seen.has(banner.id)) fail('内部 ID 重复。');
    seen.add(banner.id);
    const mapping = PUBLIC_MAPPINGS[value.game][banner.poolType];
    if (!mapping || banner.category !== mapping[2] || banner.gachaTypes.uigf.length !== 1 || banner.gachaTypes.uigf[0] !== mapping[1]
      || banner.gachaTypes.raw !== null && (banner.gachaTypes.raw.length !== 1 || banner.gachaTypes.raw[0] !== mapping[0])) fail('分类、池种和抽卡类型不匹配。');
    const permanent = ['standard', 'beginner'].includes(banner.poolType);
    const chronicled = value.game === 'genshin' && banner.poolType === 'chronicled';
    if (('variant' in banner) !== chronicled || 'fatePointLimit' in banner && !(value.game === 'genshin' && ['weapon_event', 'chronicled'].includes(banner.poolType))
      || permanent && banner.phase !== null) fail('期数、祈愿变体或命定值不适用于此池种。');
    if (new Set(banner.regions.map(r => r.server)).size !== banner.regions.length) fail('服务器重复。');
    for (const r of banner.regions) if (r.endAt === null ? !allowsOpenEnd(value.game, banner.poolType) : Date.parse(r.startAt) >= Date.parse(r.endAt)) fail('结束时刻必须晚于开始时刻；常驻、新手及星铁联动角色/光锥池允许长期开放。');
    for (const list of Object.values(banner.featured)) {
      if (list?.some(item => item.type === 'light_cone' && value.game !== 'starrail' || item.type === 'weapon' && value.game !== 'genshin')) fail('物品类别与游戏不匹配。');
      const ids = list?.filter(item => item.itemId !== null).map(item => item.itemId) ?? [];
      if (new Set(ids).size !== ids.length) fail('同星级名单含重复物品 ID。');
    }
  }
  return value;
}
