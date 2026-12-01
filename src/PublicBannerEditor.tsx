import { useState } from 'react';
import { Plus, X } from 'lucide-react';
import Select from './Select';
import { getCatalogItems } from './core/avatarCatalog';
import { CATEGORY_LABELS, FATE_LIMITS, ITEM_TYPES, PHASES, POOL_LABELS, PUBLIC_MAPPINGS, PUBLIC_SERVERS, VARIANTS } from './core/bannerEditor';
import { allowsOpenEnd } from './core/banner-public-schema.mjs';
import type { GameId, PublicBanner, PublicItem, PublicNames } from './core/types';

const options = (values: Record<string, string>) => Object.entries(values).map(([value, label]) => ({ value, label }));
const itemLabels = { character: '角色', weapon: '武器', light_cone: '光锥' };
const languages: Record<string, string> = { 'zh-CN': '简体中文', 'zh-TW': '繁體中文', 'en-US': 'English', 'ja-JP': '日本語', 'ko-KR': '한국어', 'de-DE': 'Deutsch', 'fr-FR': 'Français', 'es-ES': 'Español', 'pt-PT': 'Português', 'ru-RU': 'Русский', 'id-ID': 'Bahasa Indonesia', 'th-TH': 'ไทย', 'vi-VN': 'Tiếng Việt', 'tr-TR': 'Türkçe', 'it-IT': 'Italiano', und: '语言未确定' };
function NamesEditor({ value, onChange, label, urls = false }: { value: PublicNames; onChange: (value: PublicNames) => void; label: string; urls?: boolean }) {
  const rows = Object.entries(value);
  const available = [...new Set([...Object.keys(languages), ...Object.keys(value)])];
  const nextLanguage = available.find(key => !Object.hasOwn(value, key));
  return <div className="public-names"><span className="public-field-title">{label}</span>{rows.map(([lang, text], index) => <div className="public-name-row" key={index}>
    <Select label={`${label}语言 ${index + 1}`} value={lang} options={available.filter(key => key === lang || !Object.hasOwn(value, key)).map(key => ({ value: key, label: `${languages[key] ?? key} · ${key}` }))} onChange={key => onChange(Object.fromEntries(rows.map((row, i) => i === index ? [key, text] : row)))} />
    <input aria-label={`${label}内容 ${index + 1}`} type={urls ? 'url' : 'text'} placeholder={urls ? 'https://…' : '已核实的名称'} value={text} onChange={event => onChange({ ...value, [lang]: event.target.value })} />
    <button type="button" className="icon-button" aria-label={`移除${label}语言 ${index + 1}`} onClick={() => onChange(Object.fromEntries(rows.filter((_, i) => i !== index)))}><X size={15} /></button>
  </div>)}<button className="secondary-button" type="button" disabled={!nextLanguage} onClick={() => { if (nextLanguage) onChange({ ...value, [nextLanguage]: '' }); }}><Plus size={14} />添加语言</button></div>;
}
function FeaturedEditor({ game, rank, value, onChange }: { game: GameId; rank: 4 | 5; value: PublicItem[] | null; onChange: (value: PublicItem[] | null) => void }) {
  const [selected, setSelected] = useState('');
  const catalog = getCatalogItems(game).filter(row => row.rank === rank);
  const label = rank === 5 ? '五星' : '四星';
  const types = ITEM_TYPES.filter(type => type !== (game === 'genshin' ? 'light_cone' : 'weapon'));
  const patch = (index: number, update: Partial<PublicItem>) => onChange(value!.map((row, i) => i === index ? { ...row, ...update } : row));
  return <section className="banner-items public-section" aria-label={`${label}名单编辑`}><h3>{label} UP / 可定轨名单</h3>
    <Select label={`${label}名单状态`} value={value === null ? 'unknown' : value.length ? 'list' : 'none'} options={options({ unknown: '未知（null）', none: '确认没有（空数组）', list: '已核实名单' })} onChange={mode => onChange(mode === 'unknown' ? null : mode === 'none' ? [] : value?.length ? value : [{ itemId: null, type: 'character', names: { 'zh-CN': '' } }])} />
    <p className="banner-note">未知与确认没有分别保存。集录 / 溯光的五星名单是全部可定轨候选；官方物品 ID 未知时留空。</p>
    {value?.map((row, index) => <div className="public-card" key={index}><div className="banner-form-grid">
      <label>{label}物品 ID<input aria-label={`${label}物品 ID ${index + 1}`} inputMode="numeric" value={row.itemId ?? ''} placeholder="未知留空；不自动生成" onChange={event => patch(index, { itemId: event.target.value || null })} /></label>
      <label>物品类别<Select label={`${label}物品类别 ${index + 1}`} value={row.type} options={types.map(value => ({ value, label: itemLabels[value as keyof typeof itemLabels] }))} onChange={type => patch(index, { type: type as PublicItem['type'] })} /></label>
    </div><NamesEditor label={`${label}物品 ${index + 1} 名称`} value={row.names} onChange={names => patch(index, { names })} /><button type="button" className="secondary-button" onClick={() => onChange(value.filter((_, i) => i !== index))}>移除此物品</button></div>)}
    <div className="banner-toolbar"><Select label={`${label}目录物品`} searchable value={selected} onChange={setSelected} options={[{ value: '', label: `搜索${label}角色、武器或光锥…` }, ...catalog.map(row => ({ value: row.id, label: `${row.name} · ${row.id}` }))]} />
      <button type="button" className="secondary-button" disabled={!selected} onClick={() => { const row = catalog.find(row => row.id === selected)!; if (value?.some(item => item.itemId === row.id)) return; onChange([...(value ?? []), { itemId: row.id, type: row.itemType === '角色' ? 'character' : game === 'genshin' ? 'weapon' : 'light_cone', names: { 'zh-CN': row.name } }]); setSelected(''); }}>添加目录物品</button>
      <button type="button" className="secondary-button" onClick={() => onChange([...(value ?? []), { itemId: null, type: 'character', names: { 'zh-CN': '' } }])}>手动添加物品</button></div>
  </section>;
}
export default function PublicBannerEditor({ initial, game, busy, onSave, onCancel }: { initial: PublicBanner; game: GameId; busy: boolean; onSave: (row: PublicBanner) => Promise<void>; onCancel: () => void }) {
  const [draft, setDraft] = useState(() => structuredClone(initial));
  const [gachaIdsText, setGachaIdsText] = useState(initial.gachaIds?.join(', ') ?? '');
  const [error, setError] = useState('');
  const patch = (update: Partial<PublicBanner>) => setDraft(row => ({ ...row, ...update }));
  const mapping = PUBLIC_MAPPINGS[game][draft.poolType];
  const permanent = ['standard', 'beginner'].includes(draft.poolType);
  const chronicled = game === 'genshin' && draft.poolType === 'chronicled';
  const fate = game === 'genshin' && ['weapon_event', 'chronicled'].includes(draft.poolType);
  function changePool(poolType: string) {
    const next = { ...draft, poolType, category: PUBLIC_MAPPINGS[game][poolType][2], gachaTypes: { raw: draft.gachaTypes.raw === null ? null : [PUBLIC_MAPPINGS[game][poolType][0]], uigf: [PUBLIC_MAPPINGS[game][poolType][1]] } };
    if (poolType === 'chronicled') next.variant = next.variant ?? 'chronicled'; else delete next.variant;
    if (!['chronicled', 'weapon_event'].includes(poolType)) delete next.fatePointLimit;
    if (['standard', 'beginner'].includes(poolType)) next.phase = null;
    setDraft(next);
  }
  return <form className="banner-editor public-editor" onSubmit={async event => { event.preventDefault(); setError(''); try { await onSave(draft); } catch (error) { setError(error instanceof Error ? error.message : String(error)); } }}>
    <p className="banner-note">public/v1 · schemaVersion 1 · {game === 'genshin' ? '原神' : '崩坏：星穹铁道'}。此处编辑同一内部 ID 的全部服务器情报，保存后立即更新本地卡池；导出 public/v1 可用于更新数据仓库。官方 ID 不自动编造。</p>
    <fieldset disabled={busy}>
      <section className="public-section"><h3>基本情报</h3><div className="banner-form-grid">
        <label>内部卡池 ID<input aria-label="内部卡池 ID" required readOnly={Boolean(initial.id)} pattern={game === 'genshin' ? 'gi-[0-9]{6,}' : 'hsr-[0-9]{6,}'} maxLength={100} value={draft.id} onChange={event => { if (!initial.id) patch({ id: event.target.value }); }} /><small>{initial.id ? '稳定唯一编号，已有卡池不可修改。' : '请填写已核实的唯一编号；不自动连番。'}</small></label>
        <label>所属游戏版本<input aria-label="所属游戏版本" value={draft.gameVersion ?? ''} maxLength={80} placeholder="6.0、月之一；未知留空" onChange={event => patch({ gameVersion: event.target.value || null })} /></label>
        <label>池种 poolType<Select label="情报池种" disabled={busy} value={draft.poolType} options={Object.keys(PUBLIC_MAPPINGS[game]).map(value => ({ value, label: `${POOL_LABELS[value]} · ${value}` }))} onChange={changePool} /></label>
        <label>展示分类 category<Select label="情报展示分类" disabled={busy} value={draft.category} options={[{ value: mapping[2], label: `${CATEGORY_LABELS[mapping[2]]} · ${mapping[2]}` }]} onChange={category => patch({ category })} /></label>
        <label>期数 phase<Select label="卡池期数" disabled={busy} value={String(draft.phase)} options={PHASES.filter(value => !permanent || value === null).map(value => ({ value: String(value), label: value === null ? '不适用 / 未确认（null）' : `第 ${value} 期` }))} onChange={value => patch({ phase: value === 'null' ? null : Number(value) })} /></label>
        {chronicled && <label>祈愿变体 variant<Select label="祈愿变体" disabled={busy} value={draft.variant!} options={VARIANTS.map(value => ({ value, label: value === 'chronicled' ? '集录祈愿' : '溯光祈愿' }))} onChange={variant => patch({ variant })} /></label>}
        {fate && <label>命定值上限<Select label="命定值上限" disabled={busy} value={draft.fatePointLimit === undefined ? 'omit' : String(draft.fatePointLimit)} options={[{ value: 'omit', label: '未提供（省略）' }, ...FATE_LIMITS.map(value => ({ value: String(value), label: value === null ? '未知（null）' : String(value) }))]} onChange={value => { const next = { ...draft }; if (value === 'omit') delete next.fatePointLimit; else next.fatePointLimit = value === 'null' ? null : Number(value); setDraft(next); }} /></label>}
      </div><NamesEditor label="卡池名称" value={draft.names} onChange={names => patch({ names })} /></section>
      <section className="public-section"><h3>官方抽卡类型</h3><div className="banner-form-grid">
        <label>原始类型 raw<Select label="官方原始类型" disabled={busy} value={draft.gachaTypes.raw?.[0] ?? 'null'} options={[{ value: 'null', label: '尚未核实（null）' }, { value: mapping[0], label: `已核实 · ${mapping[0]}` }]} onChange={value => patch({ gachaTypes: { ...draft.gachaTypes, raw: value === 'null' ? null : [value] } })} /></label>
        <label>UIGF 类型（随池种映射）<Select label="UIGF 类型" disabled={busy} value={draft.gachaTypes.uigf[0]} options={[{ value: mapping[1], label: mapping[1] }]} onChange={value => patch({ gachaTypes: { ...draft.gachaTypes, uigf: [value] } })} /></label>
        {game === 'starrail' && <label className="banner-span">官方 gacha_id（多个用逗号分隔，未知留空）<input aria-label="官方 gacha_id" value={gachaIdsText} placeholder="只能填写核实过的官方数字 ID" onChange={event => { setGachaIdsText(event.target.value); const next = { ...draft }; const ids = event.target.value.split(/[,，\s]+/).filter(Boolean); if (ids.length) next.gachaIds = ids; else delete next.gachaIds; setDraft(next); }} /></label>}
      </div></section>
      <FeaturedEditor game={game} rank={5} value={draft.featured.fiveStar} onChange={fiveStar => patch({ featured: { ...draft.featured, fiveStar } })} />
      <FeaturedEditor game={game} rank={4} value={draft.featured.fourStar} onChange={fourStar => patch({ featured: { ...draft.featured, fourStar } })} />
      <section className="public-section"><h3>各服务器开放时间</h3><p className="banner-note">全部输入 UTC+8 的实际时刻。开始包含边界，结束不包含边界；不会自动复制其他服务器时间。</p>
        {draft.regions.map((row, index) => { const update = (value: Partial<typeof row>) => patch({ regions: draft.regions.map((r, i) => i === index ? { ...r, ...value } : r) }); const time = (value: string) => value ? `${value.length === 16 ? value + ':00' : value}+08:00` : ''; return <div className="public-card" key={index}><div className="banner-form-grid">
          <label>服务器<Select label={`情报服务器 ${index + 1}`} disabled={busy} value={row.server} options={options(Object.fromEntries(Object.entries(PUBLIC_SERVERS).filter(([key]) => key === row.server || !draft.regions.some(r => r.server === key))))} onChange={server => update({ server })} /></label>
          <label>结束方式<Select label={`结束方式 ${index + 1}`} disabled={busy} value={row.endAt === null ? 'open' : 'time'} options={[{ value: 'time', label: '指定结束时刻' }, ...(allowsOpenEnd(game, draft.poolType) ? [{ value: 'open', label: '长期开放（null）' }] : [])]} onChange={value => update({ endAt: value === 'open' ? null : '' })} /></label>
          <label>开始时刻（UTC+8）<input aria-label={`情报开始时间 ${index + 1}`} type="datetime-local" step="1" required value={row.startAt.slice(0, 19)} onChange={event => update({ startAt: time(event.target.value) })} /></label>
          {row.endAt !== null && <label>结束时刻（不含此秒，UTC+8）<input aria-label={`情报结束时间 ${index + 1}`} type="datetime-local" step="1" required value={row.endAt.slice(0, 19)} onChange={event => update({ endAt: time(event.target.value) })} /></label>}
        </div><button className="secondary-button" type="button" onClick={() => patch({ regions: draft.regions.filter((_, i) => i !== index) })}>移除此服务器</button></div>; })}
        <button type="button" className="secondary-button" disabled={draft.regions.length >= 6} onClick={() => { const server = Object.keys(PUBLIC_SERVERS).find(key => !draft.regions.some(row => row.server === key)); if (server) patch({ regions: [...draft.regions, { server, startAt: '', endAt: '' }] }); }}><Plus size={14} />添加服务器</button>
      </section>
      <section className="public-section"><h3>来源与图片</h3>{draft.sources.map((row, index) => { const update = (value: Partial<typeof row>) => patch({ sources: draft.sources.map((r, i) => i === index ? { ...r, ...value } : r) }); return <div className="public-card" key={index}><div className="banner-form-grid">
        <label>来源 provider<input aria-label={`来源标识 ${index + 1}`} required value={row.provider} onChange={event => update({ provider: event.target.value })} /></label>
        <label>来源内部编号 externalId（可选）<input aria-label={`来源编号 ${index + 1}`} value={row.externalId ?? ''} onChange={event => { const next = { ...row }; if (event.target.value) next.externalId = event.target.value; else delete next.externalId; patch({ sources: draft.sources.map((r, i) => i === index ? next : r) }); }} /></label>
        <label className="banner-span">来源 HTTPS 链接（可选）<input aria-label={`来源链接 ${index + 1}`} type="url" value={row.url ?? ''} onChange={event => { const next = { ...row }; if (event.target.value) next.url = event.target.value; else delete next.url; patch({ sources: draft.sources.map((r, i) => i === index ? next : r) }); }} /></label>
      </div><button type="button" className="secondary-button" onClick={() => patch({ sources: draft.sources.filter((_, i) => i !== index) })}>移除此来源</button></div>; })}
        <button type="button" className="secondary-button" onClick={() => patch({ sources: [...draft.sources, { provider: 'manual' }] })}><Plus size={14} />添加来源</button>
        <NamesEditor label="卡池图片" urls value={draft.images ?? {}} onChange={images => { const next = { ...draft }; if (Object.keys(images).length) next.images = images; else delete next.images; setDraft(next); }} />
      </section>
    </fieldset>
    <details className="public-section"><summary>查看待保存的 Schema JSON</summary><pre className="public-json">{JSON.stringify(draft, null, 2)}</pre></details>
    {error && <p role="alert" className="banner-error">{error}</p>}
    <footer className="banner-footer"><button type="button" className="secondary-button" disabled={busy} onClick={onCancel}>返回列表</button><button type="submit" className="primary-button" disabled={busy}>{busy ? '保存中…' : '保存并更新卡池情报'}</button></footer>
  </form>;
}
